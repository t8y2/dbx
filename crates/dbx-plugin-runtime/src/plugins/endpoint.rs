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
/// directly, unless the host is a full URL. In that case the URL determines
/// the tunnel target even when an old port is stored. Hostless providers
/// that store an HTTP(S) endpoint in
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
        if trimmed_host.contains("://") {
            // A complete host URL supplies its own scheme. Protocol overrides
            // only apply to the separate hostless endpoint field below.
            let endpoint = parse_endpoint_host_port(trimmed_host, None)
                .map_err(|err| format!("Invalid plugin connection host endpoint: {err}"))?;
            return Ok(Some(endpoint));
        }
        if config.port > 0 {
            return Ok(Some((unbracket_host(trimmed_host).to_string(), config.port)));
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

// Validate the original spelling before resolving or rewriting either kind of
// endpoint. URL parsers can repair an empty authority or treat '\' as '/'.
fn parse_endpoint_url(trimmed: &str) -> Result<Option<(reqwest::Url, Option<u16>)>, String> {
    if trimmed.is_empty() {
        return Err("endpoint is empty".to_string());
    }
    if trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("endpoint must not contain whitespace or control characters".to_string());
    }

    if trimmed.contains('\\') {
        return Err("endpoint must not contain a backslash".to_string());
    }
    let Some((_, after_scheme)) = trimmed.split_once("://") else {
        return Ok(None);
    };
    if after_scheme.starts_with('/') {
        return Err("malformed URL authority".to_string());
    }
    let url = reqwest::Url::parse(trimmed).map_err(|err| format!("invalid URL ({err})"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("unsupported URL scheme '{}' (expected http or https)", url.scheme()));
    }
    Ok(Some((url, extract_explicit_authority_port(after_scheme)?)))
}

fn parse_endpoint_host_port(raw_value: &str, protocol_override: Option<&str>) -> Result<(String, u16), String> {
    let trimmed = raw_value.trim();
    if let Some((mut url, explicit_port)) = parse_endpoint_url(trimmed)? {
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
    if let Some((mut url, _)) = parse_endpoint_url(trimmed)? {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn plugin_config(host: &str, port: u16, external: Option<serde_json::Value>) -> ConnectionConfig {
        serde_json::from_value(serde_json::json!({
            "id": "s3-test",
            "name": "S3 Test",
            "db_type": "plugin",
            "host": host,
            "port": port,
            "username": "ak",
            "password": "",
            "database": null,
            "plugin_id": "io.github.t8y2.s3",
            "plugin_connection_provider": "io.github.t8y2.s3.connection",
            "plugin_connection_type": "s3",
            "external_config": external
        }))
        .unwrap()
    }

    fn s3_provider() -> PluginConnectionProviderContribution {
        serde_json::from_value(serde_json::json!({
            "id": "io.github.t8y2.s3.connection",
            "label": "S3 connection",
            "database_type": "s3",
            "fields": [
                {
                    "key": "endpoint_protocol",
                    "label": "Endpoint protocol",
                    "type": "select",
                    "default": "https",
                    "binding": "config",
                    "required": true,
                    "options": [
                        { "value": "https", "label": "HTTPS" },
                        { "value": "http", "label": "HTTP" }
                    ]
                },
                {
                    "key": "endpoint",
                    "label": "Endpoint host",
                    "type": "text",
                    "default": "s3.amazonaws.com",
                    "binding": "config",
                    "required": true
                }
            ]
        }))
        .unwrap()
    }

    #[test]
    fn s3_schemeless_endpoint_uses_protocol_default_and_explicit_ports() {
        let provider = s3_provider();
        let cases = [
            (
                serde_json::json!({ "endpoint": "s3.amazonaws.com", "endpoint_protocol": "https" }),
                "s3.amazonaws.com",
                443,
            ),
            (serde_json::json!({ "endpoint": "s3.internal", "endpoint_protocol": "http" }), "s3.internal", 80),
            (
                serde_json::json!({ "endpoint": "minio.internal:9000", "endpoint_protocol": "http" }),
                "minio.internal",
                9000,
            ),
            (
                serde_json::json!({ "endpoint": "minio.internal:9000", "endpoint_protocol": "https" }),
                "minio.internal",
                9000,
            ),
            (serde_json::json!({ "endpoint": "s3.internal/" , "endpoint_protocol": "http" }), "s3.internal", 80),
            (serde_json::json!({ "endpoint": "s3.amazonaws.com" }), "s3.amazonaws.com", 443),
        ];
        for (external, expected_host, expected_port) in cases {
            let config = plugin_config("", 0, Some(external.clone()));
            assert_eq!(
                resolve_plugin_remote_endpoint(&config, Some(&provider)).unwrap(),
                Some((expected_host.to_string(), expected_port)),
                "external={external}"
            );
        }
    }

    #[test]
    fn full_url_endpoint_handles_http_https_explicit_ports_and_protocol_override() {
        let provider = s3_provider();
        let cases = [
            (serde_json::json!({ "endpoint": "http://minio.internal" }), None, "minio.internal", 80),
            (serde_json::json!({ "endpoint": "https://s3.amazonaws.com" }), None, "s3.amazonaws.com", 443),
            (
                serde_json::json!({ "endpoint": "https://minio.internal:9443/prefix?a=1#frag" }),
                None,
                "minio.internal",
                9443,
            ),
            (
                serde_json::json!({ "endpoint": "http://s3.internal", "endpoint_protocol": "https" }),
                Some(&provider),
                "s3.internal",
                443,
            ),
            (
                serde_json::json!({ "endpoint": "http://s3.internal:80", "endpoint_protocol": "https" }),
                Some(&provider),
                "s3.internal",
                80,
            ),
            (
                serde_json::json!({ "endpoint": "https://s3.internal", "endpoint_protocol": "http" }),
                Some(&provider),
                "s3.internal",
                80,
            ),
        ];
        for (external, prov, expected_host, expected_port) in cases {
            let config = plugin_config("", 0, Some(external.clone()));
            assert_eq!(
                resolve_plugin_remote_endpoint(&config, prov).unwrap(),
                Some((expected_host.to_string(), expected_port)),
                "external={external}"
            );
        }
    }

    #[test]
    fn ipv6_endpoints_unbracket_for_tunnel_and_bracket_on_rewrite() {
        let provider = s3_provider();
        for (external, expected_host, expected_port) in [
            (serde_json::json!({ "endpoint": "[::1]:9000", "endpoint_protocol": "http" }), "::1", 9000),
            (serde_json::json!({ "endpoint": "[2001:db8::1]", "endpoint_protocol": "https" }), "2001:db8::1", 443),
            (serde_json::json!({ "endpoint": "2001:db8::1", "endpoint_protocol": "https" }), "2001:db8::1", 443),
            (serde_json::json!({ "endpoint": "http://[::1]:9000" }), "::1", 9000),
            (serde_json::json!({ "endpoint": "https://[2001:db8::1]" }), "2001:db8::1", 443),
        ] {
            let config = plugin_config("", 0, Some(external.clone()));
            assert_eq!(
                resolve_plugin_remote_endpoint(&config, Some(&provider)).unwrap(),
                Some((expected_host.to_string(), expected_port)),
                "external={external}"
            );
        }

        let schemeless = plugin_config(
            "",
            0,
            Some(serde_json::json!({ "endpoint": "[2001:db8::1]:9000", "endpoint_protocol": "http" })),
        );
        assert_eq!(
            rewrite_plugin_endpoint_for_tunnel(&schemeless, Some(&provider), "127.0.0.1", 54321).unwrap(),
            Some(("endpoint".to_string(), "127.0.0.1:54321".to_string()))
        );
        assert_eq!(
            rewrite_plugin_endpoint_for_tunnel(&schemeless, Some(&provider), "::1", 54321).unwrap(),
            Some(("endpoint".to_string(), "[::1]:54321".to_string()))
        );

        let full_url =
            plugin_config("", 0, Some(serde_json::json!({ "endpoint": "https://[2001:db8::1]:9443/v1?x=1#top" })));
        assert_eq!(
            rewrite_plugin_endpoint_for_tunnel(&full_url, None, "127.0.0.1", 54321).unwrap(),
            Some(("endpoint".to_string(), "https://127.0.0.1:54321/v1?x=1#top".to_string()))
        );
        assert_eq!(
            rewrite_plugin_endpoint_for_tunnel(&full_url, None, "::1", 54321).unwrap(),
            Some(("endpoint".to_string(), "https://[::1]:54321/v1?x=1#top".to_string()))
        );

        let override_port_80 = plugin_config(
            "",
            0,
            Some(serde_json::json!({ "endpoint": "http://minio.internal:9000", "endpoint_protocol": "https" })),
        );
        assert_eq!(
            rewrite_plugin_endpoint_for_tunnel(&override_port_80, Some(&provider), "127.0.0.1", 80).unwrap(),
            Some(("endpoint".to_string(), "https://127.0.0.1:80".to_string()))
        );
    }

    #[test]
    fn rejects_invalid_and_unsafe_plugin_endpoints_with_clear_errors() {
        let invalid_endpoints = [
            "ftp://minio.internal:21",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "mailto:user@example.com",
            "/etc/passwd",
            "foo/bar",
            "http://",
            "https://:9000",
            ":9000",
            "minio.internal:0",
            "http://minio.internal:0",
            "minio.internal:99999",
            "minio.internal:abc",
            "minio.internal:",
            "http://minio.internal:",
            "minio.internal\n9000",
            "minio.internal 9000",
            "host1:9000,host2:9000",
            "host1,host2",
            "[::1",
        ];
        for raw in invalid_endpoints {
            let config = plugin_config("", 0, Some(serde_json::json!({ "endpoint": raw })));
            let err = resolve_plugin_remote_endpoint(&config, None).unwrap_err();
            assert!(err.contains("Invalid plugin connection endpoint 'endpoint'"), "raw={raw:?} err={err}");
        }

        let bad_proto =
            plugin_config("", 0, Some(serde_json::json!({ "endpoint": "s3.internal", "endpoint_protocol": "ftp" })));
        let err = resolve_plugin_remote_endpoint(&bad_proto, None).unwrap_err();
        assert!(err.contains("unsupported endpoint protocol"), "err={err}");
    }

    #[test]
    fn rejects_repaired_hostless_urls_on_both_resolution_and_rewrite() {
        let provider = s3_provider();
        for raw in ["https:///host", r"http://host\path", r"\host", "http://[::1]:"] {
            let config = plugin_config("", 0, Some(serde_json::json!({ "endpoint": raw })));
            assert!(resolve_plugin_remote_endpoint(&config, Some(&provider)).is_err(), "{raw}");
            assert!(rewrite_plugin_endpoint_for_tunnel(&config, Some(&provider), "127.0.0.1", 54321).is_err(), "{raw}");
        }
    }

    #[test]
    fn host_bound_urls_resolve_the_same_target_with_or_without_a_stored_port() {
        for port in [0, 8080] {
            for (url, host, expected) in [
                ("https://xxx.cn/app/", "xxx.cn", 443),
                ("http://example.org", "example.org", 80),
                ("https://[2001:db8::1]:8443/path", "2001:db8::1", 8443),
                ("http://[::1]:80", "::1", 80),
            ] {
                let config = plugin_config(url, port, None);
                assert_eq!(resolve_plugin_remote_endpoint(&config, None).unwrap(), Some((host.into(), expected)));
            }
            for protocol in ["http", "ftp"] {
                let config = plugin_config(
                    "https://example.org/app",
                    port,
                    Some(serde_json::json!({ "endpoint_protocol": protocol })),
                );
                assert_eq!(resolve_plugin_remote_endpoint(&config, None).unwrap(), Some(("example.org".into(), 443)));
            }
            for invalid in [
                "ftp://host",
                "http://host:",
                "https://[::1]:",
                "https://host:0",
                "https://host:65536",
                "https:///host",
                r"http://host\path",
            ] {
                let config = plugin_config(invalid, port, None);
                assert!(resolve_plugin_remote_endpoint(&config, None).is_err(), "{invalid}");
            }
        }
        let plain = plugin_config("[::1]", 8080, None);
        assert_eq!(resolve_plugin_remote_endpoint(&plain, None).unwrap(), Some(("::1".into(), 8080)));
        assert_eq!(resolve_plugin_remote_endpoint(&plugin_config("example.org", 0, None), None).unwrap(), None);
    }

    #[test]
    fn respects_host_binding_manifest_defaults_visibility_and_blank_values() {
        let provider = s3_provider();

        // Non-empty config.host + port > 0 takes precedence and never rewrites external_config.
        let host_bound = plugin_config("bastion.internal", 22, Some(serde_json::json!({ "endpoint": "s3.internal" })));
        assert_eq!(
            resolve_plugin_remote_endpoint(&host_bound, Some(&provider)).unwrap(),
            Some(("bastion.internal".to_string(), 22))
        );
        assert_eq!(rewrite_plugin_endpoint_for_tunnel(&host_bound, Some(&provider), "127.0.0.1", 54321).unwrap(), None);

        // Host-bound URL with port == 0 extracts host and port.
        let host_url = plugin_config("https://s3.internal:9443", 0, None);
        assert_eq!(resolve_plugin_remote_endpoint(&host_url, None).unwrap(), Some(("s3.internal".to_string(), 9443)));

        // Explicit blank endpoint does not fall back to manifest default.
        let blank = plugin_config("", 0, Some(serde_json::json!({ "endpoint": "   " })));
        assert_eq!(resolve_plugin_remote_endpoint(&blank, Some(&provider)).unwrap(), None);

        // Omitted or null endpoint uses visible manifest default.
        let omitted = plugin_config("", 0, Some(serde_json::json!({})));
        assert_eq!(
            resolve_plugin_remote_endpoint(&omitted, Some(&provider)).unwrap(),
            Some(("s3.amazonaws.com".to_string(), 443))
        );
        let null_endpoint = plugin_config("", 0, Some(serde_json::json!({ "endpoint": null })));
        assert_eq!(
            resolve_plugin_remote_endpoint(&null_endpoint, Some(&provider)).unwrap(),
            Some(("s3.amazonaws.com".to_string(), 443))
        );

        // Conditional hidden endpoint is ignored.
        let conditional_provider: PluginConnectionProviderContribution = serde_json::from_value(serde_json::json!({
            "id": "cond.connection",
            "label": "Conditional",
            "database_type": "cond",
            "fields": [
                {
                    "key": "mode",
                    "label": "Mode",
                    "type": "select",
                    "default": "local",
                    "options": [{ "value": "local", "label": "Local" }, { "value": "remote", "label": "Remote" }]
                },
                {
                    "key": "endpoint",
                    "label": "Endpoint",
                    "type": "text",
                    "visible_when": { "field": "mode", "one_of": ["remote"] }
                }
            ]
        }))
        .unwrap();
        let hidden =
            plugin_config("", 0, Some(serde_json::json!({ "mode": "local", "endpoint": "https://s3.internal:9000" })));
        assert_eq!(resolve_plugin_remote_endpoint(&hidden, Some(&conditional_provider)).unwrap(), None);

        // `endpoint` takes precedence over `url`; unrelated keys like `public_url_base` are ignored.
        let multi_key = plugin_config(
            "",
            0,
            Some(serde_json::json!({
                "endpoint": "minio.internal:9000",
                "endpoint_protocol": "http",
                "url": "https://other.internal:8443",
                "public_url_base": "https://cdn.example.com"
            })),
        );
        assert_eq!(
            resolve_plugin_remote_endpoint(&multi_key, None).unwrap(),
            Some(("minio.internal".to_string(), 9000))
        );
        let unrelated_only =
            plugin_config("", 0, Some(serde_json::json!({ "public_url_base": "https://cdn.example.com" })));
        assert_eq!(resolve_plugin_remote_endpoint(&unrelated_only, None).unwrap(), None);
    }
}
