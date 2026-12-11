use std::net::Ipv6Addr;

use crate::models::connection::ConnectionConfig;

use super::host::plugin_field_is_visible;
use super::{PluginConnectionProviderContribution, PluginFormFieldBinding};

const PLUGIN_ENDPOINT_KEYS: &[&str] =
    &["endpoint", "endpoint_url", "endpointUrl", "server_url", "serverUrl", "base_url", "baseUrl", "url"];

const PLUGIN_ENDPOINT_PROTOCOL_KEYS: &[&str] = &["endpoint_protocol", "endpointProtocol"];

/// Resolves the remote `(host, port)` target for a plugin connection using a
/// static transport layer (SSH tunnel, proxy tunnel, or HTTP tunnel).
///
/// Connections with a `host`-bound endpoint use `config.host` / `config.port`
/// directly. Hostless providers that store an HTTP(S) endpoint in
/// `external_config` (such as S3 Browser's `endpoint` + `endpoint_protocol` or
/// Object Storage's `endpoint` URL) have their target host and port extracted
/// from that field, applying standard default ports (`http` -> 80, `https` ->
/// 443) when no port is explicit.
pub fn resolve_plugin_remote_endpoint(
    config: &ConnectionConfig,
    provider: Option<&PluginConnectionProviderContribution>,
) -> Result<Option<(String, u16)>, String> {
    let trimmed_host = config.host.trim();
    if !trimmed_host.is_empty() {
        if config.port > 0 {
            return Ok(Some((unbracket_host(trimmed_host).to_string(), config.port)));
        }
        if trimmed_host.contains("://") {
            let protocol = resolve_endpoint_protocol(config, provider)?;
            let endpoint = parse_endpoint_host_port(trimmed_host, protocol.as_deref())
                .map_err(|err| format!("Invalid plugin connection host endpoint: {err}"))?;
            return Ok(Some(endpoint));
        }
        return Ok(None);
    }

    let Some((field_key, raw_value)) = find_endpoint_field(config, provider) else {
        return Ok(None);
    };
    let protocol = resolve_endpoint_protocol(config, provider)?;
    let endpoint = parse_endpoint_host_port(&raw_value, protocol.as_deref())
        .map_err(|err| format!("Invalid plugin connection endpoint '{field_key}': {err}"))?;
    Ok(Some(endpoint))
}

/// Rewrites a hostless plugin connection's `external_config` endpoint field to
/// point at the local static-tunnel endpoint `(runtime_host, runtime_port)`.
///
/// Returns `Ok(Some((field_key, rewritten_value)))` when an endpoint field was
/// found and rewritten, or `Ok(None)` when the connection does not rely on an
/// `external_config` endpoint field.
pub(crate) fn rewrite_plugin_endpoint_for_tunnel(
    config: &ConnectionConfig,
    provider: Option<&PluginConnectionProviderContribution>,
    runtime_host: &str,
    runtime_port: u16,
) -> Result<Option<(String, String)>, String> {
    if !config.host.trim().is_empty() || runtime_host.trim().is_empty() || runtime_port == 0 {
        return Ok(None);
    }
    let Some((field_key, raw_value)) = find_endpoint_field(config, provider) else {
        return Ok(None);
    };
    let protocol = resolve_endpoint_protocol(config, provider)?;
    let rewritten = rewrite_endpoint_value(&raw_value, protocol.as_deref(), runtime_host.trim(), runtime_port)
        .map_err(|err| format!("Failed to rewrite plugin connection endpoint '{field_key}': {err}"))?;
    Ok(Some((field_key, rewritten)))
}

fn find_endpoint_field(
    config: &ConnectionConfig,
    provider: Option<&PluginConnectionProviderContribution>,
) -> Option<(String, String)> {
    let external = config.external_config.as_ref().and_then(serde_json::Value::as_object);
    for &key in PLUGIN_ENDPOINT_KEYS {
        if let Some(provider) = provider {
            if let Some(field) = provider.fields.iter().find(|field| field.key == key) {
                if field.effective_binding() != PluginFormFieldBinding::Config
                    || !plugin_field_is_visible(field, config, provider)
                {
                    continue;
                }
            }
        }
        if let Some(raw) = external.and_then(|object| object.get(key)) {
            match raw {
                serde_json::Value::String(value) => {
                    if !value.trim().is_empty() {
                        return Some((key.to_string(), value.clone()));
                    }
                    // Explicitly cleared value must not fall back to a manifest default.
                    continue;
                }
                serde_json::Value::Null => {}
                _ => continue,
            }
        }
        if let Some(provider) = provider {
            if let Some(default) = provider
                .fields
                .iter()
                .find(|field| {
                    field.key == key
                        && field.effective_binding() == PluginFormFieldBinding::Config
                        && plugin_field_is_visible(field, config, provider)
                })
                .and_then(|field| field.default.as_ref())
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.trim().is_empty())
            {
                return Some((key.to_string(), default.to_string()));
            }
        }
    }
    None
}

fn resolve_endpoint_protocol(
    config: &ConnectionConfig,
    provider: Option<&PluginConnectionProviderContribution>,
) -> Result<Option<String>, String> {
    let external = config.external_config.as_ref().and_then(serde_json::Value::as_object);
    for &key in PLUGIN_ENDPOINT_PROTOCOL_KEYS {
        if let Some(provider) = provider {
            if let Some(field) = provider.fields.iter().find(|field| field.key == key) {
                if field.effective_binding() != PluginFormFieldBinding::Config
                    || !plugin_field_is_visible(field, config, provider)
                {
                    continue;
                }
            }
        }
        if let Some(raw) = external.and_then(|object| object.get(key)) {
            match raw {
                serde_json::Value::String(value) => {
                    let trimmed = value.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    return normalize_http_protocol(trimmed).map(Some);
                }
                serde_json::Value::Null => {}
                _ => continue,
            }
        }
        if let Some(provider) = provider {
            if let Some(default) = provider
                .fields
                .iter()
                .find(|field| {
                    field.key == key
                        && field.effective_binding() == PluginFormFieldBinding::Config
                        && plugin_field_is_visible(field, config, provider)
                })
                .and_then(|field| field.default.as_ref())
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.trim().is_empty())
            {
                return normalize_http_protocol(default.trim()).map(Some);
            }
        }
    }
    Ok(None)
}

fn normalize_http_protocol(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if matches!(normalized.as_str(), "http" | "https") {
        Ok(normalized)
    } else {
        Err(format!("unsupported endpoint protocol '{raw}' (expected http or https)"))
    }
}

fn parse_endpoint_host_port(raw_value: &str, protocol_override: Option<&str>) -> Result<(String, u16), String> {
    let trimmed = raw_value.trim();
    if trimmed.is_empty() {
        return Err("endpoint is empty".to_string());
    }
    if trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("endpoint must not contain whitespace or control characters".to_string());
    }

    if let Some((_, after_scheme)) = trimmed.split_once("://") {
        let mut url = reqwest::Url::parse(trimmed).map_err(|err| format!("invalid URL ({err})"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(format!("unsupported URL scheme '{}' (expected http or https)", url.scheme()));
        }
        let explicit_port = extract_explicit_authority_port(after_scheme)?;
        if let Some(proto) = protocol_override {
            let _ = url.set_scheme(proto);
        }
        let host = validated_url_host(&url)?;
        let port = explicit_port.or_else(|| url.port_or_known_default()).ok_or("URL is missing a port")?;
        if port == 0 {
            return Err("endpoint port must be between 1 and 65535".to_string());
        }
        return Ok((host, port));
    }

    if trimmed.starts_with('/') {
        return Err("endpoint must be a host or HTTP(S) URL, not a path".to_string());
    }
    if trimmed.contains('@') {
        return Err("schemeless endpoint must not contain userinfo".to_string());
    }
    if trimmed.contains('?') || trimmed.contains('#') {
        return Err("schemeless endpoint must not contain query or fragment".to_string());
    }
    let host_port = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if host_port.is_empty() || host_port.contains('/') {
        return Err("schemeless endpoint must be a host or host:port without a path".to_string());
    }

    let scheme = protocol_override.unwrap_or("https");
    let (synthetic, explicit_port) = if host_port.parse::<Ipv6Addr>().is_ok() {
        (format!("{scheme}://[{host_port}]"), None)
    } else {
        let explicit_port = extract_explicit_authority_port(host_port)?;
        (format!("{scheme}://{host_port}"), explicit_port)
    };
    let url = reqwest::Url::parse(&synthetic).map_err(|err| format!("invalid host or port ({err})"))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("schemeless endpoint must be a host or host:port".to_string());
    }
    let host = validated_url_host(&url)?;
    let port = explicit_port.or_else(|| url.port_or_known_default()).ok_or("endpoint is missing a port")?;
    if port == 0 {
        return Err("endpoint port must be between 1 and 65535".to_string());
    }
    Ok((host, port))
}

fn extract_explicit_authority_port(after_scheme: &str) -> Result<Option<u16>, String> {
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if let Some(rest) = host_port.strip_prefix('[') {
        let Some(close) = rest.find(']') else {
            return Err("unclosed IPv6 bracket in endpoint".to_string());
        };
        let suffix = &rest[close + 1..];
        if let Some(raw_port) = suffix.strip_prefix(':') {
            return parse_nonzero_port(raw_port).map(Some);
        }
        return Ok(None);
    }
    if let Some((_, raw_port)) = host_port.rsplit_once(':') {
        return parse_nonzero_port(raw_port).map(Some);
    }
    Ok(None)
}

fn parse_nonzero_port(raw_port: &str) -> Result<u16, String> {
    if raw_port.is_empty() {
        return Err("endpoint port must not be empty".to_string());
    }
    let port = raw_port.parse::<u16>().map_err(|_| "endpoint port must be between 1 and 65535".to_string())?;
    if port == 0 {
        return Err("endpoint port must be between 1 and 65535".to_string());
    }
    Ok(port)
}

fn validated_url_host(url: &reqwest::Url) -> Result<String, String> {
    let host_str = url.host_str().ok_or("endpoint is missing a host")?;
    let host = unbracket_host(host_str);
    if host.is_empty() {
        return Err("endpoint is missing a host".to_string());
    }
    if host.contains(',') || host.contains(';') {
        return Err("endpoint must specify a single host".to_string());
    }
    Ok(host.to_string())
}

fn rewrite_endpoint_value(
    raw_value: &str,
    protocol_override: Option<&str>,
    runtime_host: &str,
    runtime_port: u16,
) -> Result<String, String> {
    let trimmed = raw_value.trim();
    let formatted_host = format_authority_host(runtime_host);
    if trimmed.contains("://") {
        let mut url = reqwest::Url::parse(trimmed).map_err(|err| format!("invalid URL ({err})"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(format!("unsupported URL scheme '{}' (expected http or https)", url.scheme()));
        }
        let had_trailing_slash = trimmed.ends_with('/') && url.query().is_none() && url.fragment().is_none();
        let had_empty_path =
            matches!(url.path(), "" | "/") && !had_trailing_slash && url.query().is_none() && url.fragment().is_none();
        if let Some(proto) = protocol_override {
            let _ = url.set_scheme(proto);
        }
        url.set_host(Some(&formatted_host)).map_err(|_| "invalid tunnel host".to_string())?;
        url.set_port(Some(runtime_port)).map_err(|_| "invalid tunnel port".to_string())?;
        let mut rewritten = url.to_string();
        if had_empty_path && rewritten.ends_with('/') {
            rewritten.pop();
        }
        return Ok(rewritten);
    }
    Ok(format!("{formatted_host}:{runtime_port}"))
}

fn unbracket_host(host: &str) -> &str {
    host.strip_prefix('[').and_then(|inner| inner.strip_suffix(']')).unwrap_or(host)
}

fn format_authority_host(host: &str) -> String {
    let bare = unbracket_host(host);
    if bare.contains(':') {
        format!("[{bare}]")
    } else {
        bare.to_string()
    }
}
