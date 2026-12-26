//! Outbound-request policy for web tools.
//!
//! DBX is a database client, so anything a model sends to a third-party search
//! service is potential data exfiltration. These checks are the deterministic
//! backstop behind the system prompt rules: obvious credentials/connection
//! strings are refused outright, and `web_fetch` URLs may not target local or
//! private networks.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::OnceLock;

use regex::Regex;

use super::error::WebSearchError;

pub const MAX_QUERY_CHARS: usize = 500;
pub const MAX_URL_CHARS: usize = 2048;

/// Validates a `web_search` query: non-empty, bounded, and free of credential
/// or connection-string patterns. Returns the trimmed query on success.
pub fn validate_search_query(query: &str) -> Result<String, WebSearchError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(WebSearchError::InvalidArguments("search query cannot be empty".to_string()));
    }
    if trimmed.chars().count() > MAX_QUERY_CHARS {
        return Err(WebSearchError::InvalidArguments(format!(
            "search query is too long (max {MAX_QUERY_CHARS} characters)"
        )));
    }
    if contains_sensitive_data(trimmed) {
        return Err(WebSearchError::SensitiveDataDetected);
    }
    Ok(trimmed.to_string())
}

/// True when `text` looks like it carries credentials, secret tokens, or a
/// database connection string. Conservative by design: a false positive only
/// blocks one query and explains why.
pub fn contains_sensitive_data(text: &str) -> bool {
    sensitive_patterns().iter().any(|pattern| pattern.is_match(text))
}

fn sensitive_patterns() -> &'static Vec<Regex> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let sources = [
            // Database/connection-string schemes, including JDBC URLs.
            r"(?i)\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|mssql|sqlserver|oracle|jdbc|clickhouse|dameng|kingbase|highgo|opengauss|tidb|oceanbase|amqp|kafka)://",
            r"(?i)\bjdbc:",
            // Credentials embedded in any URL: `scheme://user:pass@host`.
            r"://[^\s/@]+:[^\s/@]*@",
            // Explicit credential assignments.
            r"(?i)\b(password|passwd|pwd)\s*[:=]\s*\S+",
            r"(?i)\b(api[_-]?key|secret|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*\S+",
            r"(?i)\bbearer\s+[a-z0-9._\-]{10,}",
            // Common secret token shapes.
            r"\bsk-(?:proj-)?[A-Za-z0-9_\-]{16,}",
            r"\bgh[pousr]_[A-Za-z0-9]{20,}",
            r"\bAKIA[0-9A-Z]{16}\b",
            r"\bxox[baprs]-[A-Za-z0-9\-]{10,}",
            r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.",
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
        ];
        sources.iter().filter_map(|source| Regex::new(source).ok()).collect()
    })
}

/// Query parameter names that conventionally carry credentials, session tokens
/// or signatures. Public documentation URLs never need these; rejecting them
/// keeps `web_fetch` from forwarding auth material that `web_search` refuses.
const SENSITIVE_QUERY_PARAMS: &[&str] = &[
    "access_token",
    "access_key",
    "accesskey",
    "api_key",
    "apikey",
    "api-key",
    "auth",
    "authorization",
    "client_secret",
    "key",
    "password",
    "passwd",
    "pwd",
    "session",
    "session_id",
    "sessionid",
    "sig",
    "signature",
    "token",
    "x-amz-credential",
    "x-amz-security-token",
    "x-amz-signature",
    "x-goog-signature",
];

fn query_param_is_sensitive(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SENSITIVE_QUERY_PARAMS.contains(&lower.as_str())
        || lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.ends_with("token")
}

/// Form-urlencoded decoding as specified for URL query/fragment components:
/// literal `+` becomes a space before percent escapes are decoded, so `%2B`
/// stays a literal plus sign.
fn form_decode(input: &str) -> String {
    let plus_replaced: String = input.chars().map(|c| if c == '+' { ' ' } else { c }).collect();
    percent_decode(&plus_replaced)
}

fn endpoint_params_look_sensitive(text: &str) -> bool {
    let Some(start) = text.find(['?', '#']) else {
        return false;
    };
    for part in text[start + 1..].split(['&', '#']) {
        let Some((name, value)) = part.split_once('=') else {
            continue;
        };
        let name = form_decode(name);
        let value = form_decode(value);
        if query_param_is_sensitive(&name)
            || contains_sensitive_data(&value)
            || contains_sensitive_data(&format!("{name}={value}"))
        {
            return true;
        }
    }
    false
}

/// Returns an error when a service endpoint string embeds credentials or
/// sensitive query/fragment data. Unlike [`validate_service_endpoint`] this
/// does not require a complete URL so inactive provider drafts with empty or
/// incomplete endpoints can still be saved, while credential-bearing strings
/// can never enter plaintext settings JSON.
pub fn validate_service_endpoint_credential_safety(raw: &str) -> Result<(), WebSearchError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let decoded = percent_decode(trimmed);
    if contains_sensitive_data(trimmed) || contains_sensitive_data(&decoded) {
        return Err(WebSearchError::SensitiveDataDetected);
    }
    if endpoint_params_look_sensitive(trimmed) || endpoint_params_look_sensitive(&decoded) {
        return Err(WebSearchError::SensitiveDataDetected);
    }
    if let Ok(url) = url::Url::parse(trimmed) {
        if !url.username().is_empty() || url.password().is_some() {
            return Err(WebSearchError::InvalidArguments("service endpoint must not contain credentials".to_string()));
        }
    }
    Ok(())
}

/// Validates the URL a model wants `web_fetch` to read. Only public http(s)
/// destinations without embedded credentials or sensitive query data are
/// allowed; fragments are stripped because they never reach an origin server
/// and must not be forwarded to the extract service either.
pub fn validate_fetch_url(raw: &str) -> Result<url::Url, WebSearchError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WebSearchError::InvalidArguments("url cannot be empty".to_string()));
    }
    if trimmed.chars().count() > MAX_URL_CHARS {
        return Err(WebSearchError::InvalidArguments(format!("url is too long (max {MAX_URL_CHARS} characters)")));
    }
    let mut url =
        url::Url::parse(trimmed).map_err(|error| WebSearchError::InvalidArguments(format!("invalid URL: {error}")))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(WebSearchError::InvalidArguments(format!(
                "unsupported URL scheme '{other}'; only http and https are allowed"
            )));
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(WebSearchError::PermissionDenied);
    }
    let Some(host) = url.host() else {
        return Err(WebSearchError::InvalidArguments("URL has no host".to_string()));
    };
    if host_is_blocked(&host) {
        return Err(WebSearchError::PermissionDenied);
    }
    url.set_fragment(None);
    let rendered = url.to_string();
    if contains_sensitive_data(&rendered) || contains_sensitive_data(&percent_decode(&rendered)) {
        return Err(WebSearchError::SensitiveDataDetected);
    }
    for (name, value) in url.query_pairs() {
        let name = name.to_ascii_lowercase();
        if query_param_is_sensitive(&name)
            || contains_sensitive_data(&value)
            || contains_sensitive_data(&format!("{name}={value}"))
        {
            return Err(WebSearchError::SensitiveDataDetected);
        }
    }
    Ok(url)
}

/// Decodes `%XX` escapes without treating `+` as a space, so percent-encoded
/// secrets are still visible to the pattern checks.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = |byte: u8| match byte {
                b'0'..=b'9' => Some(byte - b'0'),
                b'a'..=b'f' => Some(byte - b'a' + 10),
                b'A'..=b'F' => Some(byte - b'A' + 10),
                _ => None,
            };
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                decoded.push((high << 4) | low);
                index += 3;
                continue;
            }
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// User-configured provider endpoints may point at a private SearXNG instance,
/// so only the transport shape is validated (no embedded credentials).
pub fn validate_service_endpoint(raw: &str) -> Result<String, WebSearchError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(WebSearchError::InvalidArguments("service endpoint cannot be empty".to_string()));
    }
    if trimmed.chars().count() > MAX_URL_CHARS {
        return Err(WebSearchError::InvalidArguments(format!(
            "service endpoint is too long (max {MAX_URL_CHARS} characters)"
        )));
    }
    let url = url::Url::parse(trimmed)
        .map_err(|error| WebSearchError::InvalidArguments(format!("invalid service endpoint URL: {error}")))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(WebSearchError::InvalidArguments(format!(
                "unsupported service endpoint scheme '{other}'; only http and https are allowed"
            )));
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(WebSearchError::InvalidArguments("service endpoint must not contain credentials".to_string()));
    }
    if url.host_str().is_none() {
        return Err(WebSearchError::InvalidArguments("service endpoint has no host".to_string()));
    }
    validate_service_endpoint_credential_safety(trimmed)?;
    Ok(trimmed.to_string())
}

fn host_is_blocked(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(v4) => ipv4_is_blocked(*v4),
        url::Host::Ipv6(v6) => ipv6_is_blocked(*v6),
        url::Host::Domain(domain) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            normalized == "localhost"
                || normalized.ends_with(".localhost")
                || normalized.ends_with(".local")
                || normalized.ends_with(".internal")
                || normalized.ends_with(".home.arpa")
        }
    }
}

fn ipv6_is_blocked(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return ipv4_is_blocked(mapped);
    }
    // IPv4-compatible `::a.b.c.d` addresses reach the same IPv4 targets.
    if let Some(compatible) = ipv4_compatible(v6) {
        return ipv4_is_blocked(compatible);
    }
    v6.is_loopback() || v6.is_unspecified() || v6.is_unique_local() || v6.is_unicast_link_local() || v6.is_multicast()
}

fn ipv4_compatible(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let segments = v6.segments();
    if segments[..6].iter().all(|segment| *segment == 0) {
        let [a, b] = segments[6].to_be_bytes();
        let [c, d] = segments[7].to_be_bytes();
        return Some(Ipv4Addr::new(a, b, c, d));
    }
    None
}

fn ipv4_is_blocked(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_unspecified()
        || v4.is_multicast()
        || v4.is_documentation()
        || octets[0] == 0
        // Carrier-grade NAT 100.64.0.0/10.
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        // IETF protocol assignments 192.0.0.0/24 (includes metadata-style anycast).
        || (octets[0] == 192 && octets[1] == 0 && octets[2] == 0)
        // Benchmarking 198.18.0.0/15.
        || (octets[0] == 198 && (octets[1] == 18 || octets[1] == 19))
        // Reserved 240.0.0.0/4.
        || octets[0] >= 240
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_public_documentation_queries() {
        assert!(validate_search_query("PostgreSQL GIN vs GiST index documentation").is_ok());
        assert!(validate_search_query("  ORA-01780 string literal required  ").is_ok());
        assert!(validate_search_query("MySQL error code 1064 version 8.0").is_ok());
    }

    #[test]
    fn rejects_empty_and_oversized_queries() {
        assert!(matches!(validate_search_query("   "), Err(WebSearchError::InvalidArguments(_))));
        let long = "a".repeat(MAX_QUERY_CHARS + 1);
        assert!(matches!(validate_search_query(&long), Err(WebSearchError::InvalidArguments(_))));
    }

    #[test]
    fn rejects_credentials_and_connection_strings() {
        for query in [
            "postgres://app:hunter2@db.internal:5432/prod latency",
            "connect via jdbc:postgresql://host/db fails",
            "mysql://root@10.0.0.5 error",
            "password=hunter2 issue",
            "api_key: abc123 timeout",
            "Authorization bearer abcdefghijklmnop",
            "key sk-proj-abcdefghijklmnopqrstuvwx",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "AKIAABCDEFGHIJKLMNOP",
            "-----BEGIN RSA PRIVATE KEY-----",
            "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.x",
        ] {
            assert!(contains_sensitive_data(query), "should reject: {query}");
        }
    }

    #[test]
    fn allows_ordinary_database_questions() {
        for query in [
            "how to reset password for postgres user",
            "PostgreSQL error token does not exist",
            "MySQL secret key management best practices",
            "Oracle ORA-01017 invalid username/password",
        ] {
            assert!(!contains_sensitive_data(query), "should allow: {query}");
        }
    }

    #[test]
    fn fetch_url_allows_public_http_and_https() {
        assert!(validate_fetch_url("https://www.postgresql.org/docs/current/indexes.html").is_ok());
        assert!(validate_fetch_url("http://example.com/page?x=1").is_ok());
        let stripped = validate_fetch_url("https://example.com/page?x=1#section").unwrap();
        assert_eq!(stripped.as_str(), "https://example.com/page?x=1");
    }

    #[test]
    fn fetch_url_rejects_sensitive_query_data_and_encoded_secrets() {
        for url in [
            "https://example.com/doc?access_token=abc123",
            "https://example.com/doc?api_key=abc123",
            "https://example.com/doc?password=hunter2",
            "https://example.com/doc?key=value",
            "https://example.com/doc?q=connect%20via%20postgres://app:hunter2@db.example/prod",
            "https://example.com/doc?x=sk-proj-abcdefghijklmnopqrstuvwx",
            "https://example.com/doc?token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        ] {
            assert!(
                matches!(validate_fetch_url(url), Err(WebSearchError::SensitiveDataDetected)),
                "should reject: {url}"
            );
        }
        assert!(validate_fetch_url("https://example.com/doc?version=16&lang=en").is_ok());
    }

    #[test]
    fn fetch_url_rejects_non_http_schemes_and_credentials() {
        for url in
            ["file:///etc/passwd", "ftp://example.com/a", "javascript:alert(1)", "https://user:pass@example.com/"]
        {
            assert!(validate_fetch_url(url).is_err(), "should reject: {url}");
        }
    }

    #[test]
    fn fetch_url_rejects_local_and_private_targets() {
        for url in [
            "http://localhost:8080/admin",
            "http://foo.localhost/",
            "http://printer.local/",
            "http://127.0.0.1/",
            "http://127.1/",
            "http://2130706433/",
            "http://0x7f000001/",
            "http://10.0.0.5/",
            "http://172.16.5.4/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/",
            "http://[::1]/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:10.0.0.1]/",
            "http://0.0.0.0/",
            "http://metadata.google.internal/",
        ] {
            assert!(validate_fetch_url(url).is_err(), "should reject: {url}");
        }
    }

    #[test]
    fn service_endpoint_accepts_private_hosts_but_not_credentials() {
        assert_eq!(validate_service_endpoint("https://api.tavily.com/").unwrap(), "https://api.tavily.com");
        assert_eq!(validate_service_endpoint("http://searxng.internal:8080/").unwrap(), "http://searxng.internal:8080");
        assert_eq!(
            validate_service_endpoint("https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa").unwrap(),
            "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa"
        );
        assert!(validate_service_endpoint("https://user:pass@api.tavily.com").is_err());
        assert!(validate_service_endpoint("ftp://api.tavily.com").is_err());
        assert!(validate_service_endpoint("   ").is_err());
        for endpoint in [
            "https://mcp.exa.ai/mcp?exaApiKey=secret",
            "https://api.example.com/mcp?api_key=secret",
            "https://api.example.com/mcp?access_token=secret",
            "https://api.example.com/mcp?q=sk-proj-abcdefghijklmnopqrstuvwx",
            "https://api.example.com/mcp?q=Bearer%20abcdefghijklmno",
            "https://api.example.com/mcp?q=Bearer+abcdefghijklmno",
            "https://api.example.com/mcp#access_token=secret",
        ] {
            assert!(
                matches!(validate_service_endpoint(endpoint), Err(WebSearchError::SensitiveDataDetected)),
                "should reject: {endpoint}"
            );
        }
    }

    #[test]
    fn credential_safety_allows_empty_drafts_but_rejects_embedded_secrets() {
        assert!(validate_service_endpoint_credential_safety("").is_ok());
        assert!(validate_service_endpoint_credential_safety("   ").is_ok());
        assert!(validate_service_endpoint_credential_safety("not a complete url").is_ok());
        assert!(validate_service_endpoint_credential_safety("https://mcp.exa.ai/mcp?tools=web_search_exa").is_ok());
        assert!(validate_service_endpoint_credential_safety(
            "https://mcp.exa.ai/mcp?tools=web_search_exa+web_fetch_exa&version=c%2B%2B"
        )
        .is_ok());
        for endpoint in [
            "https://mcp.exa.ai/mcp?exaApiKey=secret",
            "https://api.example.com?q=Bearer%20abcdefghijklmno",
            "https://api.example.com?q=Bearer+abcdefghijklmno",
            "https://api.example.com#access_token=secret",
            "https://user:pass@api.example.com",
            "https://user@api.example.com",
            "not a url password=hunter2",
        ] {
            assert!(
                validate_service_endpoint_credential_safety(endpoint).is_err(),
                "should reject credential-bearing endpoint: {endpoint}"
            );
        }
    }
}
