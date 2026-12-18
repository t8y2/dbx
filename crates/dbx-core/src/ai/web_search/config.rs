use serde::{Deserialize, Serialize};

use super::policy;
use super::types::WebSearchProviderKind;

pub const WEB_SEARCH_CONFIG_VERSION: u32 = 1;
pub const DEFAULT_TAVILY_ENDPOINT: &str = "https://api.tavily.com";
pub const DEFAULT_EXA_MCP_ENDPOINT: &str = "https://mcp.exa.ai/mcp";
pub const DEFAULT_DEEPSEEK_ENDPOINT: &str = "https://api.deepseek.com";
pub const MAX_RESULTS_HARD_LIMIT: usize = 10;

fn default_version() -> u32 {
    WEB_SEARCH_CONFIG_VERSION
}

fn default_endpoint() -> String {
    DEFAULT_TAVILY_ENDPOINT.to_string()
}

fn default_exa_mcp_endpoint() -> String {
    DEFAULT_EXA_MCP_ENDPOINT.to_string()
}

fn default_deepseek_endpoint() -> String {
    DEFAULT_DEEPSEEK_ENDPOINT.to_string()
}

fn default_max_results() -> u32 {
    5
}

fn default_max_search_calls() -> u32 {
    5
}

fn default_max_fetch_calls() -> u32 {
    3
}

fn default_timeout_seconds() -> u32 {
    20
}

fn default_max_fetch_chars() -> u32 {
    12_000
}

fn default_max_total_result_chars() -> u32 {
    40_000
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchLimits {
    #[serde(default = "default_max_results")]
    pub max_results: u32,
    #[serde(default = "default_max_search_calls")]
    pub max_search_calls: u32,
    #[serde(default = "default_max_fetch_calls")]
    pub max_fetch_calls: u32,
    #[serde(default = "default_timeout_seconds")]
    pub timeout_seconds: u32,
    #[serde(default = "default_max_fetch_chars")]
    pub max_fetch_chars: u32,
    #[serde(default = "default_max_total_result_chars")]
    pub max_total_result_chars: u32,
}

impl Default for WebSearchLimits {
    fn default() -> Self {
        Self {
            max_results: default_max_results(),
            max_search_calls: default_max_search_calls(),
            max_fetch_calls: default_max_fetch_calls(),
            timeout_seconds: default_timeout_seconds(),
            max_fetch_chars: default_max_fetch_chars(),
            max_total_result_chars: default_max_total_result_chars(),
        }
    }
}

impl WebSearchLimits {
    /// Clamp every budget field into a safe range. The stored JSON is user
    /// editable on disk, so the service never trusts it verbatim.
    pub fn clamped(&self) -> Self {
        Self {
            max_results: self.max_results.clamp(1, MAX_RESULTS_HARD_LIMIT as u32),
            max_search_calls: self.max_search_calls.clamp(1, 20),
            max_fetch_calls: self.max_fetch_calls.clamp(0, 10),
            timeout_seconds: self.timeout_seconds.clamp(5, 60),
            max_fetch_chars: self.max_fetch_chars.clamp(1_000, 50_000),
            max_total_result_chars: self.max_total_result_chars.clamp(2_000, 200_000),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TavilyAuthMode {
    /// Anonymous free-tier access (`X-Tavily-Access-Mode: keyless`).
    #[default]
    Keyless,
    ApiKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TavilyConfig {
    #[serde(default)]
    pub auth_mode: TavilyAuthMode,
    /// Required once a `tavily` object exists: a missing endpoint means the
    /// stored config is incomplete or corrupt, so deserialization fails and the
    /// caller falls back to the disabled default instead of silently using the
    /// public endpoint with an old API key.
    pub endpoint: String,
    /// Stored through the encrypted secret store; never in app-settings JSON.
    #[serde(default)]
    pub api_key: String,
}

impl Default for TavilyConfig {
    fn default() -> Self {
        Self { auth_mode: TavilyAuthMode::Keyless, endpoint: default_endpoint(), api_key: String::new() }
    }
}

impl TavilyConfig {
    pub fn is_configured(&self) -> bool {
        match self.auth_mode {
            TavilyAuthMode::Keyless => true,
            TavilyAuthMode::ApiKey => !self.api_key.trim().is_empty(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExaMcpAuthMode {
    /// Hosted Exa MCP works anonymously with rate limits.
    #[default]
    Anonymous,
    ApiKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExaMcpConfig {
    #[serde(default)]
    pub auth_mode: ExaMcpAuthMode,
    /// Required once an `exa_mcp` object exists, like Tavily: a missing
    /// endpoint means the stored config is incomplete or corrupt, so loading
    /// fails closed instead of sending a stored key to the public default.
    pub endpoint: String,
    /// Stored through the encrypted secret store; never in app-settings JSON.
    #[serde(default)]
    pub api_key: String,
}

impl Default for ExaMcpConfig {
    fn default() -> Self {
        Self { auth_mode: ExaMcpAuthMode::Anonymous, endpoint: default_exa_mcp_endpoint(), api_key: String::new() }
    }
}

impl ExaMcpConfig {
    pub fn is_configured(&self) -> bool {
        if self.endpoint.trim().is_empty() {
            return false;
        }
        match self.auth_mode {
            ExaMcpAuthMode::Anonymous => true,
            ExaMcpAuthMode::ApiKey => !self.api_key.trim().is_empty(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepSeekConfig {
    /// Required once a `deepseek` object exists; see [`ExaMcpConfig::endpoint`].
    pub endpoint: String,
    /// Stored through the encrypted secret store; never in app-settings JSON.
    #[serde(default)]
    pub api_key: String,
}

impl Default for DeepSeekConfig {
    fn default() -> Self {
        Self { endpoint: default_deepseek_endpoint(), api_key: String::new() }
    }
}

impl DeepSeekConfig {
    pub fn is_configured(&self) -> bool {
        !self.endpoint.trim().is_empty() && !self.api_key.trim().is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearXngConfig {
    /// Self-hosted SearXNG base URL; empty until the user configures one.
    #[serde(default)]
    pub endpoint: String,
}

impl SearXngConfig {
    pub fn is_configured(&self) -> bool {
        !self.endpoint.trim().is_empty()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchProvidersConfig {
    #[serde(default)]
    pub tavily: TavilyConfig,
    #[serde(rename = "exa_mcp", default)]
    pub exa_mcp: ExaMcpConfig,
    #[serde(default)]
    pub deepseek: DeepSeekConfig,
    #[serde(default)]
    pub searxng: SearXngConfig,
}

fn normalize_service_endpoint(raw: &str) -> String {
    let trimmed = raw.trim();
    match policy::validate_service_endpoint(trimmed) {
        Ok(endpoint) => endpoint,
        Err(_) => trimmed.to_string(),
    }
}

fn validate_api_key_length(key: &str) -> Result<(), String> {
    if key.chars().count() > 512 {
        return Err("API key is too long".to_string());
    }
    Ok(())
}

/// How the composer's web search toggle behaves after a message is sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebSearchToggleMode {
    /// The Globe toggle authorizes a single message and resets after send.
    #[default]
    PerMessage,
    /// The Globe toggle stays on until the user turns it off; the frontend
    /// remembers the on/off choice locally across messages and restarts.
    Sticky,
}

/// Global web search settings. Independent from AI provider configurations:
/// any tool-capable model can use any configured search provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchConfig {
    #[serde(default = "default_version")]
    pub version: u32,
    /// Master switch. Default false: no web tools and no outbound requests.
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub active_provider: WebSearchProviderKind,
    #[serde(default)]
    pub toggle_mode: WebSearchToggleMode,
    #[serde(default)]
    pub providers: WebSearchProvidersConfig,
    #[serde(default)]
    pub limits: WebSearchLimits,
}

impl Default for WebSearchConfig {
    fn default() -> Self {
        Self {
            version: WEB_SEARCH_CONFIG_VERSION,
            enabled: false,
            active_provider: WebSearchProviderKind::Tavily,
            toggle_mode: WebSearchToggleMode::PerMessage,
            providers: WebSearchProvidersConfig::default(),
            limits: WebSearchLimits::default(),
        }
    }
}

impl WebSearchConfig {
    /// Normalizes untrusted stored/passed values into a usable snapshot:
    /// trims strings, clamps limits and drops a stale API key in keyless mode.
    /// An invalid endpoint is preserved (not rewritten to the public default),
    /// so [`Self::validate`] can reject it instead of silently sending data to
    /// another service.
    pub fn normalized(&self) -> Self {
        let mut copy = self.clone();
        copy.version = self.version;
        copy.limits = self.limits.clamped();
        let tavily = &mut copy.providers.tavily;
        tavily.endpoint = normalize_service_endpoint(&tavily.endpoint);
        tavily.api_key = tavily.api_key.trim().to_string();
        if tavily.auth_mode == TavilyAuthMode::Keyless {
            tavily.api_key.clear();
        }
        let exa_mcp = &mut copy.providers.exa_mcp;
        exa_mcp.endpoint = normalize_service_endpoint(&exa_mcp.endpoint);
        exa_mcp.api_key = exa_mcp.api_key.trim().to_string();
        if exa_mcp.auth_mode == ExaMcpAuthMode::Anonymous {
            exa_mcp.api_key.clear();
        }
        let deepseek = &mut copy.providers.deepseek;
        deepseek.endpoint = normalize_service_endpoint(&deepseek.endpoint);
        deepseek.api_key = deepseek.api_key.trim().to_string();
        copy.providers.searxng.endpoint = normalize_service_endpoint(&copy.providers.searxng.endpoint);
        copy
    }

    /// Validates user-supplied or stored values. Must run on the raw config
    /// before [`Self::normalized`] is trusted for network use. Only the active
    /// provider is validated so switching providers never requires clearing or
    /// fixing credentials that belong to another, currently inactive provider.
    pub fn validate(&self) -> Result<(), String> {
        if self.version != WEB_SEARCH_CONFIG_VERSION {
            return Err(format!(
                "unsupported web search config version {}; expected {}",
                self.version, WEB_SEARCH_CONFIG_VERSION
            ));
        }
        match self.active_provider {
            WebSearchProviderKind::Tavily => {
                policy::validate_service_endpoint(&self.providers.tavily.endpoint)
                    .map_err(|error| error.to_string())?;
                let api_key = self.providers.tavily.api_key.trim();
                if self.providers.tavily.auth_mode == TavilyAuthMode::ApiKey && api_key.is_empty() {
                    return Err("API key is required when the Tavily authentication mode is API key".to_string());
                }
                validate_api_key_length(api_key)
            }
            WebSearchProviderKind::ExaMcp => {
                policy::validate_service_endpoint(&self.providers.exa_mcp.endpoint)
                    .map_err(|error| error.to_string())?;
                let api_key = self.providers.exa_mcp.api_key.trim();
                if self.providers.exa_mcp.auth_mode == ExaMcpAuthMode::ApiKey && api_key.is_empty() {
                    return Err("API key is required when the Exa MCP authentication mode is API key".to_string());
                }
                validate_api_key_length(api_key)
            }
            WebSearchProviderKind::DeepSeek => {
                policy::validate_service_endpoint(&self.providers.deepseek.endpoint)
                    .map_err(|error| error.to_string())?;
                let api_key = self.providers.deepseek.api_key.trim();
                if api_key.is_empty() {
                    return Err("API key is required for DeepSeek web search".to_string());
                }
                validate_api_key_length(api_key)
            }
            WebSearchProviderKind::SearXng => policy::validate_service_endpoint(&self.providers.searxng.endpoint)
                .map(|_| ())
                .map_err(|error| error.to_string()),
        }
    }

    /// Rejects embedded credentials or sensitive query/fragment values in
    /// every provider endpoint, including inactive providers whose endpoints
    /// are persisted verbatim into non-secret settings JSON. Empty or
    /// incomplete inactive drafts are allowed; usability checks for the active
    /// provider stay in [`Self::validate`]. Error messages name the provider
    /// without echoing the endpoint or secret value.
    pub fn validate_endpoint_credential_safety(&self) -> Result<(), String> {
        let endpoints = [
            ("Tavily", &self.providers.tavily.endpoint),
            ("Exa MCP", &self.providers.exa_mcp.endpoint),
            ("DeepSeek", &self.providers.deepseek.endpoint),
            ("SearXNG", &self.providers.searxng.endpoint),
        ];
        for (provider, endpoint) in endpoints {
            policy::validate_service_endpoint_credential_safety(endpoint)
                .map_err(|_| format!("{provider} service endpoint must not contain credentials or sensitive data"))?;
        }
        Ok(())
    }

    /// Whether the active provider has enough configuration to run.
    pub fn is_provider_configured(&self) -> bool {
        match self.active_provider {
            WebSearchProviderKind::Tavily => self.providers.tavily.is_configured(),
            WebSearchProviderKind::ExaMcp => self.providers.exa_mcp.is_configured(),
            WebSearchProviderKind::DeepSeek => self.providers.deepseek.is_configured(),
            WebSearchProviderKind::SearXng => self.providers.searxng.is_configured(),
        }
    }

    /// Global enable plus a valid, configured provider.
    pub fn is_usable(&self) -> bool {
        self.enabled && self.validate().is_ok() && self.is_provider_configured()
    }
}

/// Secret-free capability snapshot for consumers that only need to know
/// whether the composer toggle should appear, without receiving the API key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchStatus {
    pub enabled: bool,
    pub configured: bool,
    pub usable: bool,
    pub active_provider: WebSearchProviderKind,
    pub toggle_mode: WebSearchToggleMode,
}

impl WebSearchStatus {
    pub fn from_config(config: &WebSearchConfig) -> Self {
        let valid = config.validate().is_ok();
        let configured = valid && config.is_provider_configured();
        Self {
            enabled: config.enabled,
            configured,
            usable: config.enabled && configured,
            active_provider: config.active_provider,
            toggle_mode: config.toggle_mode,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_disabled_with_safe_limits() {
        let config = WebSearchConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.version, WEB_SEARCH_CONFIG_VERSION);
        assert_eq!(config.active_provider, WebSearchProviderKind::Tavily);
        assert_eq!(config.toggle_mode, WebSearchToggleMode::PerMessage);
        assert_eq!(config.providers.tavily.auth_mode, TavilyAuthMode::Keyless);
        assert_eq!(config.providers.tavily.endpoint, DEFAULT_TAVILY_ENDPOINT);
        assert_eq!(config.limits.max_results, 5);
        assert_eq!(config.limits.max_search_calls, 5);
        assert_eq!(config.limits.max_fetch_calls, 3);
        assert_eq!(config.limits.timeout_seconds, 20);
        assert_eq!(config.limits.max_fetch_chars, 12_000);
        assert_eq!(config.limits.max_total_result_chars, 40_000);
    }

    #[test]
    fn limits_are_clamped_into_safe_ranges() {
        let limits = WebSearchLimits {
            max_results: 99,
            max_search_calls: 0,
            max_fetch_calls: 99,
            timeout_seconds: 1,
            max_fetch_chars: 10,
            max_total_result_chars: 1_000_000,
        }
        .clamped();
        assert_eq!(limits.max_results, MAX_RESULTS_HARD_LIMIT as u32);
        assert_eq!(limits.max_search_calls, 1);
        assert_eq!(limits.max_fetch_calls, 10);
        assert_eq!(limits.timeout_seconds, 5);
        assert_eq!(limits.max_fetch_chars, 1_000);
        assert_eq!(limits.max_total_result_chars, 200_000);
    }

    #[test]
    fn invalid_endpoint_is_preserved_for_validation_not_rewritten() {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
        config.providers.tavily.api_key = "tvly-custom".to_string();
        config.providers.tavily.endpoint = "ftp://example.com".to_string();
        let normalized = config.normalized();
        assert_eq!(normalized.providers.tavily.endpoint, "ftp://example.com");
        assert!(normalized.validate().is_err());
        assert!(!normalized.is_usable(), "an invalid persisted endpoint must never be treated as usable");
        let status = WebSearchStatus::from_config(&normalized);
        assert!(status.enabled);
        assert!(!status.configured);
        assert!(!status.usable);

        config.providers.tavily.endpoint = "https://api.tavily.com/".to_string();
        assert_eq!(config.normalized().providers.tavily.endpoint, "https://api.tavily.com");
    }

    #[test]
    fn unsupported_config_version_is_rejected() {
        let mut config = WebSearchConfig::default();
        config.version = WEB_SEARCH_CONFIG_VERSION + 1;
        assert!(config.validate().is_err());
        assert!(!config.is_usable());
    }

    #[test]
    fn keyless_mode_drops_stale_api_key() {
        let mut config = WebSearchConfig::default();
        config.providers.tavily.auth_mode = TavilyAuthMode::Keyless;
        config.providers.tavily.api_key = "tvly-stale".to_string();
        let normalized = config.normalized();
        assert!(normalized.providers.tavily.api_key.is_empty());
    }

    #[test]
    fn toggle_mode_defaults_per_message_and_round_trips_sticky() {
        let defaults = WebSearchConfig::default();
        assert_eq!(defaults.toggle_mode, WebSearchToggleMode::PerMessage);
        assert_eq!(WebSearchStatus::from_config(&defaults).toggle_mode, WebSearchToggleMode::PerMessage);

        let legacy = serde_json::json!({ "version": 1, "enabled": false, "activeProvider": "tavily" });
        let parsed: WebSearchConfig = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.toggle_mode, WebSearchToggleMode::PerMessage);

        let sticky = serde_json::json!({
            "version": 1,
            "enabled": true,
            "activeProvider": "tavily",
            "toggleMode": "sticky"
        });
        let parsed: WebSearchConfig = serde_json::from_value(sticky).unwrap();
        assert_eq!(parsed.toggle_mode, WebSearchToggleMode::Sticky);
        assert_eq!(WebSearchStatus::from_config(&parsed).toggle_mode, WebSearchToggleMode::Sticky);
        assert_eq!(serde_json::to_value(&parsed.normalized()).unwrap()["toggleMode"], "sticky");
    }

    #[test]
    fn stored_tavily_config_without_endpoint_is_rejected() {
        let stored = serde_json::json!({
            "version": 1,
            "enabled": true,
            "activeProvider": "tavily",
            "providers": { "tavily": { "authMode": "api_key" } }
        });
        assert!(serde_json::from_value::<WebSearchConfig>(stored).is_err());
        // A truly empty/default config still builds its default endpoint.
        assert_eq!(WebSearchConfig::default().providers.tavily.endpoint, DEFAULT_TAVILY_ENDPOINT);
    }

    #[test]
    fn stored_exa_and_deepseek_configs_without_endpoint_are_rejected() {
        let exa_without_endpoint = serde_json::json!({
            "version": 1,
            "enabled": true,
            "activeProvider": "exa_mcp",
            "providers": { "exa_mcp": { "authMode": "api_key", "apiKey": "exa-orphan" } }
        });
        assert!(serde_json::from_value::<WebSearchConfig>(exa_without_endpoint).is_err());
        let deepseek_without_endpoint = serde_json::json!({
            "version": 1,
            "enabled": true,
            "activeProvider": "deepseek",
            "providers": { "deepseek": { "apiKey": "sk-orphan" } }
        });
        assert!(serde_json::from_value::<WebSearchConfig>(deepseek_without_endpoint).is_err());
        // An absent provider object still uses the full default (with endpoint).
        let absent_provider = serde_json::json!({ "version": 1, "enabled": false, "activeProvider": "tavily" });
        let parsed: WebSearchConfig = serde_json::from_value(absent_provider).unwrap();
        assert_eq!(parsed.providers.exa_mcp.endpoint, DEFAULT_EXA_MCP_ENDPOINT);
        assert_eq!(parsed.providers.deepseek.endpoint, DEFAULT_DEEPSEEK_ENDPOINT);
        assert_eq!(parsed.providers.searxng.endpoint, "");
    }

    #[test]
    fn api_key_mode_requires_key_to_validate() {
        let mut config = WebSearchConfig::default();
        config.providers.tavily.auth_mode = TavilyAuthMode::ApiKey;
        assert!(config.validate().is_err());
        assert!(!config.is_provider_configured());
        config.providers.tavily.api_key = " tvly-test ".to_string();
        assert!(config.validate().is_ok());
        assert!(config.is_provider_configured());
        assert!(!config.is_usable(), "global enable is still required");
    }

    #[test]
    fn keyless_tavily_is_configured_but_not_enabled_by_default() {
        let config = WebSearchConfig::default();
        assert!(config.is_provider_configured());
        assert!(!config.is_usable());
    }

    #[test]
    fn non_default_providers_have_expected_defaults() {
        let config = WebSearchConfig::default();
        assert_eq!(config.providers.exa_mcp.auth_mode, ExaMcpAuthMode::Anonymous);
        assert_eq!(config.providers.exa_mcp.endpoint, DEFAULT_EXA_MCP_ENDPOINT);
        assert!(config.providers.exa_mcp.is_configured());
        assert_eq!(config.providers.deepseek.endpoint, DEFAULT_DEEPSEEK_ENDPOINT);
        assert!(config.providers.deepseek.api_key.is_empty());
        assert!(!config.providers.deepseek.is_configured());
        assert!(config.providers.searxng.endpoint.is_empty());
        assert!(!config.providers.searxng.is_configured());
    }

    #[test]
    fn exa_mcp_anonymous_is_usable_and_api_key_mode_requires_key() {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        config.active_provider = WebSearchProviderKind::ExaMcp;
        assert!(config.validate().is_ok());
        assert!(config.is_usable(), "hosted Exa MCP works anonymously");

        config.providers.exa_mcp.auth_mode = ExaMcpAuthMode::ApiKey;
        assert!(config.validate().is_err());
        assert!(!config.is_provider_configured());
        config.providers.exa_mcp.api_key = " exa-test ".to_string();
        assert!(config.validate().is_ok());
        assert!(config.is_usable());

        // Anonymous mode never keeps a stale key after normalization.
        config.providers.exa_mcp.auth_mode = ExaMcpAuthMode::Anonymous;
        config.providers.exa_mcp.api_key = "exa-stale".to_string();
        let normalized = config.normalized();
        assert!(normalized.providers.exa_mcp.api_key.is_empty());
        assert!(normalized.validate().is_ok());
    }

    #[test]
    fn deepseek_requires_endpoint_and_api_key() {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        config.active_provider = WebSearchProviderKind::DeepSeek;
        assert!(config.validate().is_err());
        assert!(!config.is_usable());

        config.providers.deepseek.api_key = " sk-test ".to_string();
        assert!(config.validate().is_ok());
        assert!(config.is_usable());

        config.providers.deepseek.endpoint = "ftp://invalid.example".to_string();
        assert!(config.validate().is_err());
        assert!(!config.is_usable());
        let normalized = config.normalized();
        assert_eq!(normalized.providers.deepseek.endpoint, "ftp://invalid.example");
        assert!(normalized.validate().is_err());
    }

    #[test]
    fn searxng_requires_explicit_endpoint_and_rejects_invalid_one() {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        config.active_provider = WebSearchProviderKind::SearXng;
        assert!(config.validate().is_err(), "empty SearXNG endpoint is not usable");
        assert!(!config.is_usable());

        config.providers.searxng.endpoint = "http://searxng.internal:8080/".to_string();
        let normalized = config.normalized();
        assert_eq!(normalized.providers.searxng.endpoint, "http://searxng.internal:8080");
        assert!(normalized.validate().is_ok());
        assert!(normalized.is_usable());

        config.providers.searxng.endpoint = "ftp://bad.example".to_string();
        assert!(config.validate().is_err());
        assert!(!config.is_usable());
    }

    #[test]
    fn inactive_provider_credentials_do_not_block_switching() {
        let mut config = WebSearchConfig::default();
        config.enabled = true;
        config.active_provider = WebSearchProviderKind::Tavily;
        // Inactive providers may be half-configured or invalid; only the
        // active provider is required to validate.
        config.providers.deepseek.endpoint = "ftp://broken.example".to_string();
        config.providers.exa_mcp.auth_mode = ExaMcpAuthMode::ApiKey;
        assert!(config.validate().is_ok());
        assert!(config.is_usable());

        config.active_provider = WebSearchProviderKind::ExaMcp;
        assert!(config.validate().is_err());
        config.active_provider = WebSearchProviderKind::DeepSeek;
        assert!(config.validate().is_err());
    }

    #[test]
    fn provided_limits_and_provider_endpoints_are_normalized() {
        let mut config = WebSearchConfig::default();
        config.providers.exa_mcp.endpoint = " https://mcp.exa.ai/mcp/ ".to_string();
        config.providers.deepseek.endpoint = " https://api.deepseek.com/ ".to_string();
        let normalized = config.normalized();
        assert_eq!(normalized.providers.exa_mcp.endpoint, DEFAULT_EXA_MCP_ENDPOINT);
        assert_eq!(normalized.providers.deepseek.endpoint, DEFAULT_DEEPSEEK_ENDPOINT);
    }
}
