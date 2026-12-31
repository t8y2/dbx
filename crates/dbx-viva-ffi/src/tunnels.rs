//! The way to a database: SSH tunnels, proxies and the profiles connections share.

use dbx_core::connection::AppState;
use dbx_core::db::ssh_tunnel::AgentIdentityInfo;
use dbx_core::models::connection::TransportLayerConfig;
use dbx_core::ssh_config::SshConfigHostEntry;
use serde::Deserialize;

use crate::connections::ConnectionDraft;
use crate::session::Session;

#[derive(Deserialize)]
pub(crate) struct Profiles {
    profiles: Vec<TransportLayerConfig>,
}

#[derive(Deserialize)]
pub(crate) struct Profile {
    profile: TransportLayerConfig,
}

#[derive(Deserialize)]
pub(crate) struct Agent {
    socket: String,
}

impl Session {
    pub(crate) fn tunnel_profiles(&self) -> Result<Vec<TransportLayerConfig>, String> {
        self.run(|state| async move { state.storage.load_tunnel_profiles().await })
    }

    pub(crate) fn save_tunnel_profiles(&self, request: Profiles) -> Result<(), String> {
        self.run(move |state| async move { state.storage.save_tunnel_profiles(&request.profiles).await })
    }

    pub(crate) fn test_tunnel_profile(&self, request: Profile) -> Result<String, String> {
        self.run(move |state| async move { state.test_tunnel_profile(&request.profile).await })
    }

    /// Log in to the SSH servers of a draft without going on to its database.
    pub(crate) fn test_tunnel(&self, draft: ConnectionDraft) -> Result<String, String> {
        self.run(move |state| async move {
            let config = draft.resolved(&state).await?;
            AppState::test_connection_ssh_tunnel(&state, &config.canonicalized()).await
        })
    }

    /// The hosts of the user's SSH configuration.
    pub(crate) fn ssh_hosts(&self) -> Result<Vec<SshConfigHostEntry>, String> {
        dbx_core::ssh_config::list_hosts()
    }

    pub(crate) fn ssh_agent_keys(&self, agent: Agent) -> Result<Vec<AgentIdentityInfo>, String> {
        self.run(move |_| async move { dbx_core::db::ssh_tunnel::list_agent_identities(&agent.socket).await })
    }
}
