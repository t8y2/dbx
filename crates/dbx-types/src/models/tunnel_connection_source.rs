//! SSH tunnel layers that borrow their hop from a saved connection.
//!
//! DBX already lets one tunnel layer reference a shared profile
//! (`SshTunnelConfig::profile_id`, Settings > Tunnels). This module adds the
//! other common case: a user saved the bastion once as an SSH connection and
//! wants every tunnel to reuse it, so rotating the bastion password in one
//! place updates all of them instead of duplicating credentials per target.
//!
//! The translation is pure model work — `ConnectionConfig` in,
//! `SshTunnelConfig` out — so it lives beside the models and the async layer
//! resolver in `dbx-core` only has to supply the connection lookup.
//!
//! Only connections from the SSH plugin are accepted. Its
//! `connection-provider` form is the one place where a saved connection
//! carries a complete SSH hop (host/port/user plus key, agent or password),
//! and the mapping below is written against that form's field names
//! (`authentication`, `private_key_path`, `agent_socket`, ...). Other plugin
//! providers can opt in later by exposing an equivalent contract.

use std::collections::HashMap;

use serde_json::Value;

use super::connection::{ConnectionConfig, SshTunnelConfig, TransportLayerConfig};

/// Manifest id of the SSH connection provider.
pub const SSH_CONNECTION_PLUGIN_ID: &str = "io.dbx.ssh";
/// `connection-provider` database type offered by that plugin.
pub const SSH_CONNECTION_PLUGIN_TYPE: &str = "ssh";

/// Whether `config` is a saved connection the SSH plugin can dial as a hop.
///
/// Serial connections are excluded: they carry no TCP host, so they cannot
/// forward a tunnel. A connection whose `protocol` was never stored counts as
/// SSH, matching the provider's own default.
pub fn is_ssh_connection(config: &ConnectionConfig) -> bool {
    if config.plugin_id.as_deref() != Some(SSH_CONNECTION_PLUGIN_ID)
        || config.plugin_connection_type.as_deref() != Some(SSH_CONNECTION_PLUGIN_TYPE)
    {
        return false;
    }
    let protocol = external_str(config, "protocol");
    protocol.is_empty() || protocol == "ssh"
}

/// Builds the SSH hop described by a saved SSH connection.
///
/// Credentials are read from the connection's own fields: the login password
/// from `password`, secret-bound values (`private_key_passphrase`,
/// `private_key`) from `connection_secrets`, and everything else from
/// `external_config` using the SSH plugin's field keys.
///
/// Returns a hop with an empty `id`/`name`; the caller keeps the referencing
/// layer's identity so error messages and local-port rules still point at the
/// layer the user edited.
pub fn ssh_hop_from_connection(config: &ConnectionConfig) -> Result<SshTunnelConfig, String> {
    if !is_ssh_connection(config) {
        let protocol = external_str(config, "protocol");
        return Err(if protocol.is_empty() {
            "is not an SSH connection from the SSH plugin".to_string()
        } else {
            format!("uses the '{protocol}' protocol, not SSH")
        });
    }
    if config.host.trim().is_empty() {
        return Err("has no host".to_string());
    }
    if config.username.trim().is_empty() {
        return Err("has no username".to_string());
    }
    if !config.effective_transport_layers().is_empty() {
        return Err(
            "has its own tunnel layers, so it does not connect directly; pick a connection without tunnels".to_string()
        );
    }
    if has_jump_hosts(config) {
        return Err(
            "has its own ProxyJump chain, which DBX cannot flatten into a tunnel layer; pick a connection that connects directly"
                .to_string(),
        );
    }

    let authentication = {
        let value = external_str(config, "authentication");
        if value.is_empty() {
            "password"
        } else {
            value
        }
    };
    let password_source = external_str(config, "password_source");
    let key_path = external_str(config, "private_key_path").trim();
    let inline_key = config.connection_secrets.get("private_key").map(String::as_str).unwrap_or("").trim();
    let uses_key = matches!(authentication, "private-key" | "private-key-password" | "auto");
    if uses_key && key_path.is_empty() {
        return Err(if inline_key.is_empty() {
            "uses private key authentication but has no private key path".to_string()
        } else {
            "stores its private key as key content, which a tunnel layer cannot read; use a private key path instead"
                .to_string()
        });
    }
    if uses_key
        && config.connection_secrets.get("private_key_passphrase").is_none_or(|passphrase| passphrase.is_empty())
        && !external_str(config, "passphrase_command").trim().is_empty()
    {
        return Err(
            "reads its key passphrase from a local command, which a tunnel layer cannot run; store the passphrase on the connection instead"
                .to_string(),
        );
    }
    let password = config.password.as_str();
    let uses_password = matches!(authentication, "password" | "private-key-password" | "auto");
    if uses_password && password_source == "command" {
        return Err(
            "reads its password from a local command, which a tunnel layer cannot run; store the password on the connection or enter the hop credentials directly"
                .to_string(),
        );
    }
    // A connection saved without its password keeps it in the session store, not
    // in the config the resolver sees, so the hop would have no credential.
    if uses_password && !config.save_password && password.is_empty() {
        return Err(
            "does not save its password, so a tunnel layer cannot read it; save the password on the connection or enter the hop credentials directly"
                .to_string(),
        );
    }

    let (auth_method, use_ssh_agent, agent_socket) = match authentication {
        // An empty password falls back to the dialer's probe: private key,
        // password, agent, then interactive prompts. That keeps jump hosts
        // that only offer keyboard-interactive (2FA) usable.
        "password" => (if password.is_empty() { "" } else { "password" }, false, ""),
        "private-key" => ("key", false, ""),
        "private-key-password" => ("key+password", false, ""),
        "agent" => ("agent", true, external_str(config, "agent_socket")),
        "auto" => ("", true, external_str(config, "agent_socket")),
        "none" => ("none", false, ""),
        other => return Err(format!("uses an authentication method the tunnel layer does not support: '{other}'")),
    };

    Ok(SshTunnelConfig {
        source_connection_id: String::new(),
        id: String::new(),
        name: config.name.clone(),
        enabled: true,
        host: config.host.trim().to_string(),
        port: config.port,
        user: config.username.trim().to_string(),
        password: password.to_string(),
        key_path: key_path.to_string(),
        key_passphrase: config.connection_secrets.get("private_key_passphrase").cloned().unwrap_or_default(),
        connect_timeout_secs: external_u64(config, "connect_timeout_secs").min(300),
        expose_lan: false,
        local_port: None,
        use_ssh_agent,
        ssh_agent_sock_path: agent_socket.to_string(),
        ssh_agent_key_fingerprint: String::new(),
        auth_method: auth_method.to_string(),
        allow_exec_channel_proxy: false,
        proxy_command: String::new(),
        profile_id: String::new(),
    })
}

/// Replaces every SSH layer that references a saved connection with a concrete
/// hop built from that connection.
///
/// Fails closed, mirroring shared-profile resolution: a tunnel that silently
/// degrades to a direct connection would send the target's traffic somewhere
/// the user did not intend.
pub fn resolve_connection_source_layers(
    layers: Vec<TransportLayerConfig>,
    target_connection_id: &str,
    configs: &HashMap<String, ConnectionConfig>,
) -> Result<Vec<TransportLayerConfig>, String> {
    layers
        .into_iter()
        .map(|layer| {
            let source_id = layer.source_connection_id();
            if source_id.is_empty() {
                return Ok(layer);
            }
            if !layer.profile_id().is_empty() {
                return Err(
                    "A tunnel layer cannot reference both a shared profile and a saved connection. Keep only one source."
                        .to_string(),
                );
            }
            let Some(source) = configs.get(source_id) else {
                return Err(format!(
                    "Jump host connection '{source_id}' referenced by this connection no longer exists. Choose another saved connection in the tunnel settings."
                ));
            };
            let label = if source.name.trim().is_empty() { source_id } else { source.name.trim() };
            if source_id == target_connection_id || source.id == target_connection_id {
                return Err(format!("Connection '{label}' cannot use itself as its jump host."));
            }
            let hop = ssh_hop_from_connection(source).map_err(|error| format!("Jump host connection '{label}' {error}."))?;
            let mut resolved = TransportLayerConfig::Ssh(hop);
            if let TransportLayerConfig::Ssh(hop) = &mut resolved {
                hop.id = layer.id().to_string();
                hop.enabled = layer.enabled();
                hop.profile_id = String::new();
                hop.source_connection_id = source_id.to_string();
                // The fixed local port is a property of this connection's tunnel,
                // not of the borrowed hop, so it stays on the referencing layer.
                hop.local_port = layer_local_port(&layer);
                if !layer.name().is_empty() {
                    hop.name = layer.name().to_string();
                }
            }
            Ok(resolved)
        })
        .collect()
}

fn external_str<'a>(config: &'a ConnectionConfig, key: &str) -> &'a str {
    config.external_config.as_ref().and_then(|value| value.get(key)).and_then(Value::as_str).unwrap_or("")
}

fn layer_local_port(layer: &TransportLayerConfig) -> Option<u16> {
    match layer {
        TransportLayerConfig::Ssh(ssh) => ssh.local_port,
        _ => None,
    }
}

fn external_u64(config: &ConnectionConfig, key: &str) -> u64 {
    match config.external_config.as_ref().and_then(|value| value.get(key)) {
        Some(Value::Number(number)) => number.as_u64().unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

/// The SSH plugin's advanced `jump_hosts` chain lives in `external_config`;
/// the tunnel layer cannot honour it, so such a connection is not reusable.
fn has_jump_hosts(config: &ConnectionConfig) -> bool {
    match config.external_config.as_ref().and_then(|value| value.get("jump_hosts")) {
        Some(Value::Array(entries)) => !entries.is_empty(),
        Some(Value::String(text)) => !text.trim().is_empty(),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ssh_connection(id: &str) -> ConnectionConfig {
        serde_json::from_value(json!({
            "id": id,
            "name": "Bastion",
            "db_type": "plugin",
            "host": "bastion.internal",
            "port": 2222,
            "username": "ops",
            "password": "login-secret",
            "plugin_id": SSH_CONNECTION_PLUGIN_ID,
            "plugin_connection_type": SSH_CONNECTION_PLUGIN_TYPE,
            "external_config": {
                "protocol": "ssh",
                "authentication": "password",
                "connect_timeout_secs": 20
            }
        }))
        .expect("fixture deserializes")
    }

    fn source_layer(connection_id: &str) -> TransportLayerConfig {
        serde_json::from_value(json!({
            "type": "ssh",
            "id": "layer-1",
            "enabled": true,
            "source_connection_id": connection_id
        }))
        .expect("layer fixture deserializes")
    }

    fn configs(connections: Vec<ConnectionConfig>) -> HashMap<String, ConnectionConfig> {
        connections.into_iter().map(|config| (config.id.clone(), config)).collect()
    }

    #[test]
    fn password_connection_becomes_a_hop() {
        let hop = ssh_hop_from_connection(&ssh_connection("bastion")).expect("hop");

        assert_eq!(hop.host, "bastion.internal");
        assert_eq!(hop.port, 2222);
        assert_eq!(hop.user, "ops");
        assert_eq!(hop.password, "login-secret");
        assert_eq!(hop.auth_method, "password");
        assert_eq!(hop.connect_timeout_secs, 20);
        assert!(!hop.use_ssh_agent);
    }

    #[test]
    fn private_key_connection_carries_path_and_passphrase() {
        let mut config = ssh_connection("bastion");
        config.password = String::new();
        config.external_config = Some(json!({
            "protocol": "ssh",
            "authentication": "private-key",
            "private_key_path": "/keys/bastion"
        }));
        config.connection_secrets.insert("private_key_passphrase".to_string(), "unlock".to_string());

        let hop = ssh_hop_from_connection(&config).expect("hop");

        assert_eq!(hop.key_path, "/keys/bastion");
        assert_eq!(hop.key_passphrase, "unlock");
        assert_eq!(hop.auth_method, "key");
    }

    #[test]
    fn agent_connection_carries_the_custom_socket() {
        let mut config = ssh_connection("bastion");
        config.password = String::new();
        config.external_config = Some(json!({
            "protocol": "ssh",
            "authentication": "agent",
            "agent_socket": "/tmp/agent.sock"
        }));

        let hop = ssh_hop_from_connection(&config).expect("hop");

        assert_eq!(hop.auth_method, "agent");
        assert!(hop.use_ssh_agent);
        assert_eq!(hop.ssh_agent_sock_path, "/tmp/agent.sock");
    }

    #[test]
    fn auto_authentication_probes_every_stored_credential() {
        let mut config = ssh_connection("bastion");
        config.external_config = Some(json!({
            "protocol": "ssh",
            "authentication": "auto",
            "private_key_path": "/keys/bastion"
        }));

        let hop = ssh_hop_from_connection(&config).expect("hop");

        // Empty auth_method is the tunnel dialer's probe mode: key, then
        // password, then agent, plus interactive prompts.
        assert_eq!(hop.auth_method, "");
        assert_eq!(hop.key_path, "/keys/bastion");
        assert_eq!(hop.password, "login-secret");
    }

    #[test]
    fn password_command_is_rejected() {
        let mut config = ssh_connection("bastion");
        config.external_config = Some(json!({
            "protocol": "ssh",
            "authentication": "password",
            "password_source": "command",
            "password_command": "pass show bastion"
        }));

        let error = ssh_hop_from_connection(&config).expect_err("rejected");
        assert!(error.contains("local command"), "{error}");
    }

    #[test]
    fn connection_that_does_not_save_its_password_is_rejected() {
        let mut config = ssh_connection("bastion");
        config.save_password = false;
        config.password = String::new();

        let error = ssh_hop_from_connection(&config).expect_err("rejected");
        assert!(error.contains("does not save its password"), "{error}");
    }

    #[test]
    fn inline_private_key_content_is_rejected() {
        let mut config = ssh_connection("bastion");
        config.password = String::new();
        config.external_config = Some(json!({
            "protocol": "ssh",
            "authentication": "private-key"
        }));
        config.connection_secrets.insert("private_key".to_string(), "-----BEGIN OPENSSH PRIVATE KEY-----".to_string());

        let error = ssh_hop_from_connection(&config).expect_err("rejected");
        assert!(error.contains("private key"), "{error}");
    }

    #[test]
    fn non_ssh_protocol_is_rejected() {
        let mut config = ssh_connection("serial");
        config.external_config = Some(json!({ "protocol": "serial" }));

        assert!(!is_ssh_connection(&config));
        assert!(ssh_hop_from_connection(&config).is_err());
    }

    #[test]
    fn resolve_replaces_the_layer_and_keeps_its_identity() {
        let mut layer = source_layer("bastion");
        if let TransportLayerConfig::Ssh(ssh) = &mut layer {
            ssh.name = "Office bastion".to_string();
            ssh.local_port = Some(6000);
        }
        let resolved =
            resolve_connection_source_layers(vec![layer], "target", &configs(vec![ssh_connection("bastion")]))
                .expect("resolved");
        let TransportLayerConfig::Ssh(hop) = &resolved[0] else { panic!("ssh layer") };

        assert_eq!(hop.id, "layer-1");
        assert_eq!(hop.name, "Office bastion");
        assert_eq!(hop.source_connection_id, "bastion");
        assert_eq!(hop.host, "bastion.internal");
        assert_eq!(hop.password, "login-secret");
        assert_eq!(hop.local_port, Some(6000), "the referencing layer keeps its fixed local port");
    }

    #[test]
    fn resolve_fails_closed_on_missing_connection() {
        let error = resolve_connection_source_layers(vec![source_layer("gone")], "target", &configs(Vec::new()))
            .expect_err("missing");

        assert!(error.contains("gone"), "{error}");
        assert!(error.contains("no longer exists"), "{error}");
    }

    #[test]
    fn resolve_rejects_self_reference() {
        let error = resolve_connection_source_layers(
            vec![source_layer("target")],
            "target",
            &configs(vec![ssh_connection("target")]),
        )
        .expect_err("self");

        assert!(error.contains("itself"), "{error}");
    }

    #[test]
    fn resolve_rejects_a_hop_that_needs_its_own_tunnel() {
        let mut nested = ssh_connection("nested");
        nested.transport_layers = vec![source_layer("bastion")];

        let error = resolve_connection_source_layers(vec![source_layer("nested")], "target", &configs(vec![nested]))
            .expect_err("nested");

        assert!(error.contains("tunnel layers"), "{error}");
    }

    #[test]
    fn resolve_rejects_both_profile_and_connection() {
        let mut layer = source_layer("bastion");
        if let TransportLayerConfig::Ssh(ssh) = &mut layer {
            ssh.profile_id = "profile-1".to_string();
        }

        let error = resolve_connection_source_layers(vec![layer], "target", &configs(vec![ssh_connection("bastion")]))
            .expect_err("both");

        assert!(error.contains("profile"), "{error}");
    }
}
