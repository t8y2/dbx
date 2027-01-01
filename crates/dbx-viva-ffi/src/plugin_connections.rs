//! The connections that plugins provide: what the dialog asks the plugin for.

use dbx_core::connection::{AppState, PoolKind};
use dbx_core::models::connection::{ConnectionConfig, ConnectionTestResult};
use dbx_core::plugins::PluginConnectionActionResult;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::connections::ConnectionDraft;
use crate::session::Session;

#[derive(Deserialize)]
pub(crate) struct ActionOn {
    draft: ConnectionDraft,
    action: String,
}

/// What a field of the form offers, which only the plugin knows.
#[derive(Deserialize)]
pub(crate) struct OptionsOf {
    plugin: String,
    method: String,
    locale: String,
}

/// Have the plugin try a connection, without one that is open: run_prepared_temporary_connection_test.
pub(crate) async fn test(
    state: &AppState,
    id: &str,
    config: &ConnectionConfig,
) -> Result<ConnectionTestResult, String> {
    let attempt = state.connection_endpoint_attempt(id, config).await?;
    let result = async {
        let endpoint = attempt.endpoint?;
        state.plugin_host.test_connection(config, &endpoint.host, endpoint.port, endpoint.proxy).await
    };
    let result = result.await;
    state.reset_connection_transport_if_current(id, &attempt.stamp).await;
    result
}

/// Connect again when the program of the plugin has ended since, by itself or not. The one that
/// takes its place knows nothing of the connections.
pub(crate) async fn revive(state: &AppState, id: &str) -> Result<(), String> {
    let ended = |pool: &PoolKind| matches!(pool, PoolKind::PluginConnection(handle) if handle.connection_id == id && !handle.is_running());
    if state.with_connection_pools(|pools| pools.values().any(ended)).await {
        state.drop_connection_pools_without_close_checked(id).await?;
        state.get_or_create_pool(id, None).await?;
    }
    Ok(())
}

impl Session {
    pub(crate) fn plugin_act(&self, on: ActionOn) -> Result<PluginConnectionActionResult, String> {
        self.run(move |state| async move {
            let config = on.draft.resolved(&state).await?;
            state.invoke_plugin_connection_action(config, &on.action).await
        })
    }

    pub(crate) fn plugin_options(&self, of: OptionsOf) -> Result<Value, String> {
        self.run(move |state| async move {
            state.plugin_host.invoke(&of.plugin, &of.method, json!({"locale": of.locale}), None, None).await
        })
    }
}
