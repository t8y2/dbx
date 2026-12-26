use std::fmt;

/// Unified failure modes of the web search service. Messages are user/model
/// facing English text; never include raw third-party responses or credentials.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebSearchError {
    Disabled,
    ProviderNotConfigured,
    UnsupportedOperation,
    InvalidArguments(String),
    PermissionDenied,
    SensitiveDataDetected,
    AuthenticationFailed,
    RateLimited,
    QuotaExceeded,
    Timeout,
    Cancelled,
    BudgetExceeded,
    NetworkError,
    ProtocolError(String),
    InvalidResponse(String),
    ProviderError(String),
}

impl WebSearchError {
    /// Stable machine-readable code, handy for logs and tests.
    pub fn code(&self) -> &'static str {
        match self {
            WebSearchError::Disabled => "disabled",
            WebSearchError::ProviderNotConfigured => "provider_not_configured",
            WebSearchError::UnsupportedOperation => "unsupported_operation",
            WebSearchError::InvalidArguments(_) => "invalid_arguments",
            WebSearchError::PermissionDenied => "permission_denied",
            WebSearchError::SensitiveDataDetected => "sensitive_data_detected",
            WebSearchError::AuthenticationFailed => "authentication_failed",
            WebSearchError::RateLimited => "rate_limited",
            WebSearchError::QuotaExceeded => "quota_exceeded",
            WebSearchError::Timeout => "timeout",
            WebSearchError::Cancelled => "cancelled",
            WebSearchError::BudgetExceeded => "budget_exceeded",
            WebSearchError::NetworkError => "network_error",
            WebSearchError::ProtocolError(_) => "protocol_error",
            WebSearchError::InvalidResponse(_) => "invalid_response",
            WebSearchError::ProviderError(_) => "provider_error",
        }
    }
}

impl fmt::Display for WebSearchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WebSearchError::Disabled => write!(f, "web search is disabled in settings"),
            WebSearchError::ProviderNotConfigured => {
                write!(f, "the selected web search provider is not configured")
            }
            WebSearchError::UnsupportedOperation => {
                write!(f, "the selected web search provider does not support this operation")
            }
            WebSearchError::InvalidArguments(message) => write!(f, "{message}"),
            WebSearchError::PermissionDenied => write!(f, "web search is not permitted for this run"),
            WebSearchError::SensitiveDataDetected => write!(
                f,
                "the request appears to contain credentials or connection details and was blocked; remove sensitive data and try again"
            ),
            WebSearchError::AuthenticationFailed => {
                write!(f, "the web search service rejected the credentials; check the API key")
            }
            WebSearchError::RateLimited => write!(f, "the web search service rate limit was reached"),
            WebSearchError::QuotaExceeded => write!(f, "the web search service quota is exhausted"),
            WebSearchError::Timeout => write!(f, "the web search request timed out"),
            WebSearchError::Cancelled => write!(f, "the web search request was cancelled"),
            WebSearchError::BudgetExceeded => {
                write!(f, "the web search call or content budget for this run was exceeded")
            }
            WebSearchError::NetworkError => {
                write!(f, "unable to reach the web search service; check the network or proxy")
            }
            WebSearchError::ProtocolError(message) => write!(f, "web search protocol error: {message}"),
            WebSearchError::InvalidResponse(message) => write!(f, "invalid web search response: {message}"),
            WebSearchError::ProviderError(message) => write!(f, "web search service error: {message}"),
        }
    }
}

impl std::error::Error for WebSearchError {}
