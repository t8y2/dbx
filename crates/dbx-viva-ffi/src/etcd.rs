//! What etcd has beside its keys: watches, leases, users and the state of its members, as
//! `etcd.rs` of the web server has them.

use dbx_core::agent_kv::{
    EtcdDefragResponse, EtcdLeaseListResponse, EtcdPreflightRequest, EtcdWatchPollResponse, EtcdWatchStartRequest,
    EtcdWatchStartResponse, KvInt64, KvStatusResponse, etcd_auth_call_core, etcd_compact_core,
    etcd_consume_preflight_core, etcd_defrag_core, etcd_lease_call_core, etcd_lease_list_core, etcd_preflight_core,
    etcd_watch_poll_core, etcd_watch_start_core, etcd_watch_stop_core, kv_status_core,
};
use dbx_core::connection::AppState;
use dbx_core::db::agent_driver::AgentKvMethod;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Value, json};

use crate::kv::ensure_writable;
use crate::methods::with;
use crate::session::{Session, configured};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchStart {
    connection_id: String,
    #[serde(flatten)]
    request: EtcdWatchStartRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Watch {
    connection_id: String,
    watch_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Leases {
    connection_id: String,
    limit: usize,
    continuation: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    connection_id: String,
}

/// What the user of a connection may do with the keys. `known` is false when the server did not
/// tell, and this is what the web client takes for it then.
#[derive(Debug, Default, PartialEq, Serialize)]
struct Access {
    known: bool,
    admin: bool,
    anywhere: bool,
    grants: Vec<Value>,
}

impl Access {
    fn full() -> Self {
        Access { known: true, admin: true, anywhere: true, grants: Vec::new() }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Compact {
    connection_id: String,
    revision: KvInt64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Defrag {
    connection_id: String,
    endpoints: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Operation {
    connection_id: String,
    operation: String,
    params: Value,
}

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    match method {
        "etcd.watchStart" => with(params, |request| session.etcd_watch_start(request)),
        "etcd.watchPoll" => with(params, |request| session.etcd_watch_poll(request)),
        "etcd.watchStop" => with(params, |request| session.etcd_watch_stop(request)),
        "etcd.leases" => with(params, |request| session.etcd_leases(request)),
        "etcd.lease" => with(params, |request| session.etcd_lease(request)),
        "etcd.status" => with(params, |request| session.etcd_status(request)),
        "etcd.compact" => with(params, |request| session.etcd_compact(request)),
        "etcd.defrag" => with(params, |request| session.etcd_defrag(request)),
        "etcd.auth" => with(params, |request| session.etcd_auth(request)),
        "etcd.access" => with(params, |request| session.etcd_access(request)),
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

/// Lets the core check a change that cannot be taken back: that the agent can do it, and that
/// it is the same cluster. The client has asked the user before.
async fn approve(state: &AppState, id: &str, action: &str, params: &Value) -> Result<(), String> {
    let request = EtcdPreflightRequest { action: action.to_string(), params: params.clone() };
    let approval = etcd_preflight_core(state, id, request).await?;
    etcd_consume_preflight_core(state, id, action, params, &approval.token, &approval.confirmation_text).await
}

impl Session {
    fn etcd_watch_start(&self, watch: WatchStart) -> Result<EtcdWatchStartResponse, String> {
        self.run(move |state| async move { etcd_watch_start_core(&state, &watch.connection_id, watch.request).await })
    }

    fn etcd_watch_poll(&self, watch: Watch) -> Result<EtcdWatchPollResponse, String> {
        self.run(move |state| async move { etcd_watch_poll_core(&state, &watch.connection_id, &watch.watch_id).await })
    }

    fn etcd_watch_stop(&self, watch: Watch) -> Result<Value, String> {
        self.run(move |state| async move { etcd_watch_stop_core(&state, &watch.connection_id, &watch.watch_id).await })
    }

    fn etcd_leases(&self, leases: Leases) -> Result<EtcdLeaseListResponse, String> {
        self.run(move |state| async move {
            etcd_lease_list_core(&state, &leases.connection_id, leases.limit, leases.continuation.as_deref()).await
        })
    }

    fn etcd_lease(&self, lease: Operation) -> Result<Value, String> {
        self.run(move |state| async move {
            let Operation { connection_id: id, operation, params } = lease;
            let method = match operation.as_str() {
                "get" => AgentKvMethod::LeaseGet,
                "grant" => AgentKvMethod::LeaseGrant,
                "keepalive" => AgentKvMethod::LeaseKeepalive,
                "revoke" => AgentKvMethod::LeaseRevoke,
                _ => return Err(format!("Unknown operation of a lease: {operation}")),
            };
            if operation != "get" {
                ensure_writable(&state, &id, "Lease operation").await?;
            }
            if operation == "revoke" {
                approve(&state, &id, "lease_revoke", &params).await?;
            }
            etcd_lease_call_core(&state, &id, method, params).await
        })
    }

    fn etcd_status(&self, connection: Connection) -> Result<KvStatusResponse, String> {
        self.run(move |state| async move { kv_status_core(&state, &connection.connection_id).await })
    }

    fn etcd_compact(&self, compact: Compact) -> Result<Value, String> {
        self.run(move |state| async move {
            let id = &compact.connection_id;
            ensure_writable(&state, id, "Compaction").await?;
            approve(&state, id, "compact", &json!({ "revision": compact.revision })).await?;
            etcd_compact_core(&state, id, compact.revision).await
        })
    }

    fn etcd_defrag(&self, defrag: Defrag) -> Result<EtcdDefragResponse, String> {
        self.run(move |state| async move {
            let id = &defrag.connection_id;
            ensure_writable(&state, id, "Defragmentation").await?;
            approve(&state, id, "defrag", &json!({ "endpoints": defrag.endpoints })).await?;
            etcd_defrag_core(&state, id, defrag.endpoints).await
        })
    }

    fn etcd_auth(&self, auth: Operation) -> Result<Value, String> {
        self.run(move |state| async move {
            let Operation { connection_id: id, operation, params } = auth;
            let (method, changes) = auth_method(&operation)?;
            if changes {
                ensure_writable(&state, &id, "Auth operation").await?;
                approve(&state, &id, &format!("auth_{operation}"), &params).await?;
            }
            etcd_auth_call_core(&state, &id, method, params).await
        })
    }

    fn etcd_access(&self, connection: Connection) -> Result<Access, String> {
        self.run(move |state| async move {
            let id = &connection.connection_id;
            let config = configured(&state, id).await?;
            let (user, v2) = (config.username.trim(), config.driver_profile.as_deref() == Some("etcd-v2"));
            if user == "root" {
                return Ok(Access::full());
            }
            // The v2 API cannot tell who somebody without a name is.
            let unknown = Access { anywhere: v2, ..Access::default() };
            if v2 && user.is_empty() {
                return Ok(unknown);
            }
            Ok(access(&state, id, if v2 { user } else { "" }).await.unwrap_or(unknown))
        })
    }
}

/// The method of an operation on users and roles, and whether it changes something.
fn auth_method(operation: &str) -> Result<(AgentKvMethod, bool), String> {
    Ok(match operation {
        "user_list" => (AgentKvMethod::AuthUserList, false),
        "user_get" => (AgentKvMethod::AuthUserGet, false),
        "user_add" => (AgentKvMethod::AuthUserAdd, true),
        "user_delete" => (AgentKvMethod::AuthUserDelete, true),
        "user_change_password" => (AgentKvMethod::AuthUserChangePassword, true),
        "user_grant_role" => (AgentKvMethod::AuthUserGrantRole, true),
        "user_revoke_role" => (AgentKvMethod::AuthUserRevokeRole, true),
        "role_list" => (AgentKvMethod::AuthRoleList, false),
        "role_get" => (AgentKvMethod::AuthRoleGet, false),
        "role_add" => (AgentKvMethod::AuthRoleAdd, true),
        "role_delete" => (AgentKvMethod::AuthRoleDelete, true),
        "role_grant_permission" => (AgentKvMethod::AuthRoleGrantPermission, true),
        "role_revoke_permission" => (AgentKvMethod::AuthRoleRevokePermission, true),
        _ => return Err(format!("Unknown operation of etcd Auth: {operation}")),
    })
}

/// What the roles of a user allow. Without a name it is the user that the agent is connected as.
async fn access(state: &AppState, id: &str, user: &str) -> Result<Access, String> {
    let params = if user.is_empty() { json!({}) } else { json!({ "user": user }) };
    let user = etcd_auth_call_core(state, id, AgentKvMethod::AuthUserGet, params).await?;
    let roles = user["roles"].as_array().cloned().unwrap_or_default();
    if user["authEnabled"] == false || roles.iter().any(|role| role == "root") {
        return Ok(Access::full());
    }
    let mut access = Access { known: true, ..Access::default() };
    for role in roles {
        let role = etcd_auth_call_core(state, id, AgentKvMethod::AuthRoleGet, json!({ "role": role })).await?;
        let permissions = role["permissions"].as_array().cloned().unwrap_or_default();
        access.grants.extend(permissions.into_iter().filter(|permission| permission["access"] != "read"));
    }
    Ok(access)
}

#[cfg(test)]
mod tests {
    use super::auth_method;
    use dbx_core::agent_kv::etcd_is_dangerous_action;

    #[test]
    fn every_change_of_users_and_roles_is_approved() {
        for operation in
            "user_list user_get user_add user_delete user_change_password user_grant_role user_revoke_role \
                          role_list role_get role_add role_delete role_grant_permission role_revoke_permission"
                .split_whitespace()
        {
            let (_, changes) = auth_method(operation).unwrap();
            assert_eq!(changes, etcd_is_dangerous_action(&format!("auth_{operation}")), "{operation}");
        }
        assert!(auth_method("user_rename").is_err());
    }
}
