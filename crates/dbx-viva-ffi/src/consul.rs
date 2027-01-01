//! Consul: what its keys, services, health checks, sessions and the rest of its pages ask of
//! an agent. It calls what the web server's `/consul` routes call, which also refuse to write
//! on a read-only connection. The keys themselves are in `kv.rs`.

use dbx_core::agent_kv::KvInt64;
use dbx_core::connection::AppState;
use dbx_core::consul::{self, mesh};
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use serde_json::value::RawValue;
use serde_json::{Value, json};

use crate::connections::ConnectionSummary;
use crate::methods::with;
use crate::nacos::On;
use crate::session::{Session, configured};

/// Whether a method asks the server of a connection, which these do not wait for.
pub(crate) fn connects(method: &str) -> bool {
    method
        .strip_prefix("consul.")
        .is_some_and(|name| !["cancelSearch", "searchProgress", "cancelWatch", "scope"].contains(&name))
}

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    // A function of the core with what it takes after the connection: nothing, or values by
    // name that the body of the request has, alone or in a list.
    macro_rules! core {
        ($path:path) => {
            with(params, |request: On<Value>| {
                session.run(move |state| async move { $path(&state, &request.connection_id).await })
            })
        };
        ($path:path, |$($name:ident)+: $body:ty| $($argument:expr),+) => {
            with(params, |request: On<$body>| {
                let (id, core!(@ $($name)+)) = request.body()?;
                session.run(move |state| async move { $path(&state, &id, $($argument),+).await })
            })
        };
        (@ $name:ident) => { $name };
        (@ $($name:ident)+) => { ($($name),+) };
    }
    match method {
        "consul.capabilities" => core!(consul::consul_capabilities_core),
        "consul.datacenters" => core!(consul::consul_catalog_datacenters_core),
        "consul.scope" => with(params, |request: On<consul::ConsulScope>| {
            let (id, scope) = request.body()?;
            session.consul_scope(&id, &scope)
        }),

        "consul.search" => core!(consul::consul_search_core, |search: consul::ConsulSearchRequest| search),
        "consul.searchProgress" => with(params, |request: On<(consul::ConsulScope, u64, String)>| {
            let (id, (scope, generation, search)) = request.body()?;
            Ok(consul::consul_search_progress_core(&id, &scope, generation, &search))
        }),
        "consul.cancelSearch" => with(params, |request: On<(consul::ConsulScope, u64, String)>| {
            let (id, (scope, generation, search)) = request.body()?;
            Ok(consul::consul_cancel_search_core(&id, &scope, generation, &search))
        }),
        "consul.export" => core!(consul::consul_export_bundle_core, |scope: consul::ConsulExportRequest| scope),
        "consul.importPreview" => {
            core!(consul::consul_import_preview_core, |import: consul::ConsulImportRequest| import)
        }
        "consul.import" => core!(consul::consul_import_execute_core, |import: consul::ConsulImportRequest| import),
        "consul.deletePrefixPreview" => core!(consul::consul_delete_prefix_preview_core, |prefix: String| &prefix),
        "consul.deletePrefix" => {
            core!(consul::consul_delete_prefix_execute_core, |request: consul::ConsulDeletePrefixRequest| request)
        }
        "consul.watchKeys" => core!(consul::consul_blocking_query_core, |watch: consul::ConsulBlockingRequest| watch),
        "consul.watch" => core!(consul::consul_domain_watch_core, |watch: consul::ConsulDomainWatchRequest| watch),
        "consul.cancelWatch" => with(params, |request: On<(consul::ConsulScope, u64, String)>| {
            let (id, (scope, generation, watch)) = request.body()?;
            Ok(consul::consul_cancel_blocking_core(&id, &scope, generation, &watch))
        }),

        "consul.leader" => core!(consul::consul_status_leader_core),
        "consul.peers" => core!(consul::consul_status_peers_core),
        "consul.agent" => core!(consul::consul_agent_self_core),
        "consul.members" => core!(consul::consul_agent_members_core, |wan: bool| wan, None),
        "consul.services" => core!(consul::consul_catalog_services_core, |_all: Value| Default::default()),
        "consul.nodes" => core!(consul::consul_catalog_nodes_core, |_all: Value| Default::default()),
        "consul.serviceNodes" => {
            core!(consul::consul_catalog_service_nodes_core, |service: String| &service, Default::default())
        }
        "consul.nodeServices" => {
            core!(consul::consul_catalog_node_services_core, |node: String| &node, Default::default())
        }
        "consul.localServices" => core!(consul::consul_agent_services_core),
        "consul.localService" => core!(consul::consul_agent_service_core, |service: String| &service),
        "consul.localChecks" => core!(consul::consul_agent_checks_core),
        "consul.registerService" => {
            core!(consul::consul_agent_register_service_core, |service: consul::ConsulAgentServiceRegistration| service)
        }
        "consul.deregisterService" => core!(consul::consul_agent_deregister_service_core, |service: String| &service),
        "consul.maintainService" => core!(
            consul::consul_agent_service_maintenance_core,
            |service enable reason: (String, bool, String)| &service, enable, Some(&reason)
        ),
        "consul.registerCheck" => {
            core!(consul::consul_agent_register_check_core, |check: consul::ConsulAgentCheckRegistration| check)
        }
        "consul.deregisterCheck" => core!(consul::consul_agent_deregister_check_core, |check: String| &check),
        "consul.passCheck" => core!(
            consul::consul_agent_update_ttl_core,
            |check status: (String, consul::ConsulCheckStatus)| &check, status, None
        ),
        "consul.healthOfNode" => core!(consul::consul_health_node_core, |node: String| &node, Default::default()),
        "consul.healthOfService" => {
            core!(consul::consul_health_checks_core, |service: String| &service, Default::default())
        }
        "consul.instances" => {
            core!(consul::consul_health_service_core, |service: String| &service, None, Default::default())
        }
        "consul.healthInState" => core!(consul::consul_health_state_core, |state: String| &state, Default::default()),

        "consul.sessions" => core!(consul::consul_sessions_core, |_all: Value| Default::default()),
        "consul.sessionKeys" => core!(consul::consul_session_keys_core, |session: String| &session),
        "consul.sessionImpact" => core!(consul::consul_session_destroy_impact_core, |session: String| &session),
        "consul.createSession" => {
            core!(consul::consul_create_session_core, |session: consul::ConsulSessionCreateRequest| session)
        }
        "consul.renewSession" => core!(consul::consul_renew_session_core, |session: String| &session),
        "consul.destroySession" => {
            core!(consul::consul_destroy_session_core, |session: consul::ConsulSessionDestroyRequest| session)
        }
        "consul.lock" => core!(consul::consul_acquire_lock_core, |lock: consul::ConsulLockRequest| lock),
        "consul.unlock" => {
            core!(consul::consul_release_lock_core, |key session: (String, String)| &key, &session)
        }

        "consul.aclList" => core!(consul::consul_acl_list_core, |kind: consul::ConsulAclKind| kind),
        "consul.acl" => core!(consul::consul_acl_get_core, |kind id: (consul::ConsulAclKind, String)| kind, &id),
        "consul.aclApply" => core!(
            consul::consul_acl_apply_core,
            |id item: (Option<String>, consul::ConsulAclWrite)| id.as_deref(), item
        ),
        "consul.aclDelete" => {
            core!(consul::consul_acl_delete_core, |kind id: (consul::ConsulAclKind, String)| kind, &id)
        }
        "consul.aclReferences" => {
            core!(consul::consul_acl_references_core, |kind id: (consul::ConsulAclKind, String)| kind, &id)
        }
        "consul.aclClone" => core!(
            consul::consul_acl_token_clone_core,
            |id token: (String, consul::ConsulAclTokenClone)| &id, token
        ),
        "consul.enterpriseList" => {
            core!(consul::consul_enterprise_list_core, |kind: consul::ConsulEnterpriseKind| kind)
        }
        "consul.enterpriseApply" => core!(
            consul::consul_enterprise_apply_core,
            |name item: (Option<String>, consul::ConsulEnterpriseWrite)| name.as_deref(), item
        ),
        "consul.enterpriseImpact" => core!(
            consul::consul_enterprise_impact_core,
            |kind name: (consul::ConsulEnterpriseKind, String)| kind, &name
        ),
        "consul.enterpriseDelete" => core!(
            consul::consul_enterprise_delete_core,
            |kind name: (consul::ConsulEnterpriseKind, String)| kind, &name
        ),

        "consul.meshConfigs" => core!(mesh::consul_mesh_config_list_core, |kind: String| &kind),
        "consul.meshConfigApply" => {
            core!(mesh::consul_mesh_config_apply_core, |entry: mesh::ConsulConfigEntryApply| entry)
        }
        "consul.meshConfigDelete" => core!(
            mesh::consul_mesh_config_delete_core,
            |kind name index: (String, String, u64)| &kind, &name, index
        ),
        "consul.discoveryChain" => core!(mesh::consul_mesh_discovery_chain_core, |service: String| &service),
        "consul.exportedServices" => core!(mesh::consul_mesh_exported_services_list_core),
        "consul.exportedServicesApply" => core!(
            mesh::consul_mesh_exported_services_apply_core,
            |name index raw: (String, u64, Value)| &name, index, raw
        ),
        "consul.intentions" => core!(mesh::consul_mesh_intentions_list_core),
        "consul.intention" => {
            core!(mesh::consul_mesh_intention_get_exact_core, |item: mesh::ConsulIntentionExactRequest| item)
        }
        "consul.intentionUpsert" => core!(mesh::consul_mesh_intention_upsert_core, |item: mesh::ConsulIntention| item),
        "consul.intentionDelete" => core!(mesh::consul_mesh_intention_delete_core, |id: String| &id),
        "consul.intentionDeleteExact" => {
            core!(mesh::consul_mesh_intention_delete_exact_core, |item: mesh::ConsulIntentionExactRequest| item)
        }
        "consul.intentionMatch" => {
            core!(mesh::consul_mesh_intention_match_core, |of: mesh::ConsulIntentionMatchRequest| of)
        }
        "consul.intentionCheck" => {
            core!(mesh::consul_mesh_intention_check_core, |of: mesh::ConsulIntentionCheckRequest| of)
        }
        "consul.peerings" => core!(mesh::consul_mesh_peering_list_core),
        "consul.peeringToken" => {
            core!(mesh::consul_mesh_peering_generate_token_core, |peer: mesh::ConsulPeeringGenerateRequest| peer)
        }
        "consul.peeringEstablish" => {
            core!(mesh::consul_mesh_peering_establish_core, |peer: mesh::ConsulPeeringEstablishRequest| peer)
        }
        "consul.peeringDelete" => core!(mesh::consul_mesh_peering_delete_core, |name: String| &name),

        "consul.queries" => core!(consul::consul_prepared_query_list_core),
        "consul.query" => core!(consul::consul_prepared_query_read_core, |id: String| &id),
        "consul.queryCreate" => {
            core!(consul::consul_prepared_query_create_core, |query: consul::ConsulPreparedQueryInput| query)
        }
        "consul.queryUpdate" => core!(
            consul::consul_prepared_query_update_core,
            |id query: (String, consul::ConsulPreparedQueryInput)| &id, query
        ),
        "consul.queryDelete" => core!(consul::consul_prepared_query_delete_core, |id: String| &id),
        "consul.queryExecute" => {
            core!(consul::consul_prepared_query_execute_core, |query: consul::ConsulPreparedQueryExecuteRequest| query)
        }
        "consul.queryExplain" => core!(consul::consul_prepared_query_explain_core, |query: String| &query),
        "consul.events" => core!(consul::consul_event_list_core, |_all: Value| None),
        "consul.eventFire" => core!(consul::consul_event_fire_core, |event: consul::ConsulEventFireRequest| event),
        "consul.coordinates" => core!(consul::consul_coordinate_nodes_core),

        "consul.operatorRead" => core!(consul::consul_operator_read_core, |kind: consul::ConsulOperatorReadKind| kind),
        "consul.snapshot" => core!(consul::consul_snapshot_generate_core),
        "consul.snapshotRestore" => {
            core!(consul::consul_snapshot_restore_core, |from: consul::ConsulSnapshotRestoreRequest| from)
        }
        "consul.autopilotUpdate" => core!(
            consul::consul_autopilot_update_core,
            |update confirmation: (consul::ConsulAutopilotUpdate, String)| update, &confirmation
        ),
        "consul.raftTransfer" => core!(consul::consul_raft_transfer_core, |to: consul::ConsulRaftWriteRequest| to),
        "consul.raftRemove" => core!(consul::consul_raft_remove_core, |peer: consul::ConsulRaftWriteRequest| peer),
        "consul.keyringWrite" => core!(consul::consul_keyring_write_core, |key: consul::ConsulKeyringWriteRequest| key),
        "consul.licenseWrite" => {
            core!(consul::consul_license_write_core, |license: consul::ConsulLicenseWriteRequest| license)
        }
        _ => Err(format!("Unknown DBX method: {method}")),
    }
}

/// What the application shows of a connection to Consul beside what every connection has, as
/// JSON. It has no secrets.
pub(crate) fn look(config: &ConnectionConfig) -> Option<String> {
    if config.db_type != DatabaseType::Consul {
        return None;
    }
    let mut look = config.external_config.clone().unwrap_or_default();
    // An agent is only written to directly.
    look["tunnelled"] = json!(config.transport_layers.iter().any(|layer| layer.enabled()));
    Some(look.to_string())
}

/// Give a key another name, or its value to another key as well, if it is as it was read.
pub(crate) async fn rename(
    state: &AppState,
    id: &str,
    key: &str,
    name: &str,
    revision: Option<KvInt64>,
    copy: bool,
) -> Result<(), String> {
    let revision = revision.ok_or("CONSUL_CAS_REQUIRED: Source key has no ModifyIndex")?;
    let reply = consul::consul_rename_key_core(state, id, key, name, revision, copy).await?;
    if reply.committed {
        return Ok(());
    }
    let errors: Vec<_> = reply.errors.iter().map(|error| format!("[{}] {}", error.op_index, error.message)).collect();
    let detail = if errors.is_empty() { "Consul rejected the transaction".to_string() } else { errors.join("; ") };
    Err(format!("CONSUL_TXN_CONFLICT: {detail}"))
}

impl Session {
    /// Keep another datacenter, partition and namespace for a connection, which the next
    /// request goes to.
    fn consul_scope(&self, id: &str, scope: &consul::ConsulScope) -> Result<ConnectionSummary, String> {
        let config = self.wait(configured(&self.state, id))?;
        let mut external = config.external_config.unwrap_or_default();
        for (name, value) in
            [("datacenter", &scope.datacenter), ("partition", &scope.partition), ("namespace", &scope.namespace)]
        {
            let value = value.trim();
            external[name] = if value.is_empty() { Value::Null } else { value.into() };
        }
        let changes = json!({"config": {"id": id, "external_config": external}});
        self.save_connection(serde_json::from_value(changes).map_err(|error| error.to_string())?)
    }
}
