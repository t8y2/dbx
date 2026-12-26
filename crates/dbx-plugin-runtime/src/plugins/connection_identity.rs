//! Public identity of a saved connection-provider contribution. Listing a
//! connection must work offline, including when the plugin was removed.
use crate::models::connection::{ConnectionConfig, DatabaseType};
use serde::Serialize;

use super::manifest::valid_identifier;

/// Only plugin-owned connections participate in plugin discovery and binding.
/// Imported native profiles can still carry old plugin fields.
pub fn connection_plugin_id(config: &ConnectionConfig) -> Option<&str> {
    config.plugin_id.as_deref().filter(|id| config.db_type == DatabaseType::Plugin && valid_identifier(id))
}

/// Identifiers from the saved manifest binding, independent of permissions
/// and runtime availability. Never project provider configuration or secrets.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PluginConnectionIdentity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_connection_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_connection_type: Option<String>,
}

impl From<&ConnectionConfig> for PluginConnectionIdentity {
    fn from(config: &ConnectionConfig) -> Self {
        if config.db_type != DatabaseType::Plugin {
            return Self::default();
        }
        let identifier = |value: &Option<String>| value.as_ref().filter(|id| valid_identifier(id)).cloned();
        Self {
            plugin_id: connection_plugin_id(config).map(str::to_owned),
            plugin_connection_provider: identifier(&config.plugin_connection_provider),
            plugin_connection_type: identifier(&config.plugin_connection_type),
        }
    }
}
