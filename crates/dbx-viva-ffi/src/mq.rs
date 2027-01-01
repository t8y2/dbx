//! Message queues: what the console of a Kafka, RabbitMQ, RocketMQ or Pulsar server asks.
//! It calls what the web server's `/mq` routes call. The core checks before a write whether
//! the connection takes one.

use std::sync::Arc;

use dbx_core::connection::AppState;
use dbx_core::models::connection::{ConnectionConfig, DatabaseType};
use dbx_core::mq::config::MqAdminConfig;
use dbx_core::mq::service::*;
use dbx_core::mq::{
    AuthAction, BacklogQuota, DispatchRate, ListTopicsOpts, MqBindingInfo, MqListPageRequest, MqPolicyInfo,
    MqRawRequest, MqTokenIssueRequest, NamespaceConfig, NamespaceRef, PeekMessagesOptions, PolicyScope, PublishRate,
    ResetPosition, RetentionPolicy, SendMessageRequest, SkipCount, SubscribeRate, TenantConfig, TopicRef,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};

use crate::methods::with;
use crate::session::{Session, configured};

/// Decode the parameters of each method, open its connection and call the core with it.
macro_rules! methods {
    ($session:expr, $method:expr, $params:expr;
     $($name:literal { $($field:ident: $kind:ty),* } => |$request:ident| $call:ident($($argument:expr),*);)*) => {
        match $method {
            $($name => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Request {
                    connection_id: String,
                    $($field: $kind,)*
                }
                with($params, |$request: Request| $session.run(move |state| async move {
                    open(&state, &$request.connection_id).await?;
                    $call(&state, &$request.connection_id $(, $argument)*).await
                }))
            })*
            method => Err(format!("Unknown DBX method: {method}")),
        }
    };
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    #[serde(alias = "id")]
    connection_id: String,
}

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    if method == "mq.open" {
        return with(params, |connection: Connection| {
            session.run(move |state| async move { open(&state, &connection.connection_id).await })
        });
    }
    if method == "mq.protobuf" {
        return with(params, crate::mq_script::preview);
    }
    methods! { session, method, params;
        "mq.info" {} => |r| mq_test_connection_core();
        "mq.tenants" {} => |r| mq_list_tenants_core();
        "mq.createTenant" { name: String, cfg: TenantConfig } => |r| mq_create_tenant_core(&r.name, r.cfg);
        "mq.updateTenant" { name: String, cfg: TenantConfig } => |r| mq_update_tenant_core(&r.name, r.cfg);
        "mq.deleteTenant" { name: String, force: bool } => |r| mq_delete_tenant_core(&r.name, r.force);
        "mq.namespaces" { tenant: String } => |r| mq_list_namespaces_core(&r.tenant);
        "mq.createNamespace" { ns: NamespaceRef, cfg: NamespaceConfig } => |r| mq_create_namespace_core(r.ns, r.cfg);
        "mq.deleteNamespace" { ns: NamespaceRef, force: bool } => |r| mq_delete_namespace_core(r.ns, r.force);
        "mq.namespacePolicies" { ns: NamespaceRef } => |r| mq_get_namespace_policies_core(r.ns);

        "mq.topics" { ns: NamespaceRef, opts: ListTopicsOpts } => |r| mq_list_topics_core(r.ns, r.opts);
        "mq.topicPage" { ns: NamespaceRef, opts: ListTopicsOpts, pagination: MqListPageRequest } =>
            |r| mq_list_topics_page_core(r.ns, r.opts, r.pagination);
        "mq.createTopic" { topic: TopicRef, partitions: Option<u32> } => |r| mq_create_topic_core(r.topic, r.partitions);
        "mq.deleteTopic" { topic: TopicRef, force: bool } => |r| mq_delete_topic_core(r.topic, r.force);
        "mq.setPartitions" { topic: TopicRef, partitions: u32 } => |r| mq_update_partitions_core(r.topic, r.partitions);
        "mq.topicStats" { topic: TopicRef } => |r| mq_get_topic_stats_core(r.topic);
        "mq.topicInternals" { topic: TopicRef } => |r| mq_get_topic_internal_stats_core(r.topic);
        "mq.messageCounts" { topic_names: Vec<String> } => |r| mq_get_topic_message_counts_core(r.topic_names);
        "mq.setTopicConfig" { topic: TopicRef, configs: Value } => |r| mq_alter_topic_config_core(r.topic, r.configs);

        "mq.subscriptions" { topic: TopicRef } => |r| mq_list_subscriptions_core(r.topic);
        "mq.enrichedSubscriptions" { topic: TopicRef } => |r| mq_enrich_subscriptions_core(r.topic);
        "mq.kafkaGroups" {} => |r| mq_get_kafka_consumer_group_snapshot_core();
        "mq.createSubscription" { topic: TopicRef, sub: String, pos: ResetPosition } =>
            |r| mq_create_subscription_core(r.topic, r.sub, r.pos);
        "mq.skipMessages" { topic: TopicRef, sub: String, count: SkipCount } =>
            |r| mq_skip_messages_core(r.topic, r.sub, r.count);
        "mq.expireMessages" { topic: TopicRef, sub: String, expire_seconds: i64 } =>
            |r| mq_expire_messages_core(r.topic, r.sub, r.expire_seconds);
        "mq.groupConfig" { group_id: String } => |r| mq_get_consumer_group_config_core(r.group_id);
        "mq.setGroupConfig" { group_id: String, config: Value } =>
            |r| mq_alter_consumer_group_config_core(r.group_id, r.config);
        "mq.deleteSubscription" { topic: TopicRef, sub: String, force: bool } =>
            |r| mq_delete_subscription_core(r.topic, r.sub, r.force);
        "mq.resetCursor" { topic: TopicRef, sub: String, pos: ResetPosition } =>
            |r| mq_reset_cursor_core(r.topic, r.sub, r.pos);
        "mq.clearBacklog" { topic: TopicRef, sub: String } => |r| mq_clear_backlog_core(r.topic, r.sub);
        "mq.backlog" { topic: TopicRef, sub: Option<String> } => |r| mq_get_backlog_core(r.topic, r.sub);
        "mq.producers" { topic: TopicRef } => |r| mq_list_producers_core(r.topic);
        "mq.consumers" { topic: TopicRef, sub: String } => |r| mq_list_consumers_core(r.topic, r.sub);

        "mq.peek" { topic: TopicRef, sub: String, count: u32, options: Option<PeekMessagesOptions> } =>
            |r| mq_peek_messages_core(r.topic, r.sub, r.count, r.options);
        "mq.send" { req: SendMessageRequest } => |r| mq_send_message_core(r.req);

        "mq.viewMessage" { topic: TopicRef, msg_id: String } => |r| mq_view_message_core(r.topic, r.msg_id);
        "mq.messagesByKey" { topic: TopicRef, key: String, begin: i64, end: i64, max_num: u32 } =>
            |r| mq_query_messages_by_key_core(r.topic, r.key, r.begin, r.end, r.max_num);
        "mq.messagesByTopic" { topic: TopicRef, begin: i64, end: i64, max_num: u32 } =>
            |r| mq_query_messages_by_topic_core(r.topic, r.begin, r.end, r.max_num);
        "mq.trace" { msg_id: String, trace_topic: Option<String> } =>
            |r| mq_query_message_trace_core(r.msg_id, r.trace_topic);
        "mq.topicRoute" { topic: TopicRef } => |r| mq_get_topic_route_core(r.topic);
        "mq.skipAccumulation" { topic: TopicRef } => |r| mq_skip_topic_accumulation_core(r.topic);

        "mq.exchanges" { ns: NamespaceRef, pagination: MqListPageRequest } =>
            |r| mq_list_exchanges_page_core(r.ns, r.pagination);
        "mq.createExchange" { ns: NamespaceRef, name: String, kind: String, durable: bool, auto_delete: bool } =>
            |r| mq_create_exchange_core(r.ns, &r.name, &r.kind, r.durable, r.auto_delete);
        "mq.deleteExchange" { ns: NamespaceRef, name: String } => |r| mq_delete_exchange_core(r.ns, &r.name);
        "mq.bindings" { ns: NamespaceRef, exchange: Option<String> } => |r| mq_list_bindings_core(r.ns, r.exchange, None);
        "mq.bind" { ns: NamespaceRef, binding: MqBindingInfo } => |r| mq_bind_core(r.ns, r.binding);
        "mq.unbind" { ns: NamespaceRef, binding: MqBindingInfo } => |r| mq_unbind_core(r.ns, r.binding);
        "mq.connections" { ns: NamespaceRef } => |r| mq_list_client_connections_core(r.ns);
        "mq.channels" { ns: NamespaceRef, connection: String } => |r| mq_list_client_channels_core(r.ns, Some(r.connection));
        "mq.closeConnection" { ns: NamespaceRef, name: String } => |r| mq_close_client_connection_core(r.ns, &r.name);
        "mq.users" {} => |r| mq_list_users_core();
        "mq.createUser" { name: String, password: String, tags: Vec<String> } =>
            |r| mq_create_user_core(&r.name, &r.password, r.tags);
        "mq.deleteUser" { name: String } => |r| mq_delete_user_core(&r.name);
        "mq.userPermissions" { ns: NamespaceRef } => |r| mq_list_user_permissions_core(r.ns);
        "mq.grantUser" { ns: NamespaceRef, user: String, configure: String, write: String, read: String } =>
            |r| mq_grant_user_permission_core(r.ns, &r.user, &r.configure, &r.write, &r.read);
        "mq.revokeUser" { ns: NamespaceRef, user: String } => |r| mq_revoke_user_permission_core(r.ns, &r.user);
        "mq.hostPolicies" { ns: NamespaceRef } => |r| mq_list_policies_core(r.ns);
        "mq.setHostPolicy" { ns: NamespaceRef, policy: MqPolicyInfo } => |r| mq_set_policy_core(r.ns, r.policy);
        "mq.deleteHostPolicy" { ns: NamespaceRef, name: String } => |r| mq_delete_policy_core(r.ns, &r.name);
        "mq.overview" {} => |r| mq_get_overview_core();
        "mq.nodes" {} => |r| mq_list_nodes_core();

        "mq.unload" { topic: TopicRef } => |r| mq_unload_topic_core(r.topic);

        "mq.cluster" {} => |r| mq_get_cluster_info_core();
        "mq.brokerConfig" { broker_id: i32 } => |r| mq_get_broker_config_core(r.broker_id);

        "mq.policies" { scope: PolicyScope } => |r| mq_get_effective_policies_core(r.scope);
        "mq.setRetention" { scope: PolicyScope, retention: RetentionPolicy } => |r| mq_set_retention_core(r.scope, r.retention);
        "mq.setPublishRate" { scope: PolicyScope, rate: PublishRate } => |r| mq_set_publish_rate_core(r.scope, r.rate);
        "mq.setDispatchRate" { scope: PolicyScope, rate: DispatchRate } => |r| mq_set_dispatch_rate_core(r.scope, r.rate);
        "mq.setSubscribeRate" { scope: PolicyScope, rate: SubscribeRate } => |r| mq_set_subscribe_rate_core(r.scope, r.rate);
        "mq.setBacklogQuota" { scope: PolicyScope, quota: BacklogQuota } => |r| mq_set_backlog_quota_core(r.scope, r.quota);
        "mq.permissions" { scope: PolicyScope } => |r| mq_list_permissions_core(r.scope);
        "mq.grant" { scope: PolicyScope, role: String, actions: Vec<AuthAction> } =>
            |r| mq_grant_permission_core(r.scope, r.role, r.actions);
        "mq.revoke" { scope: PolicyScope, role: String } => |r| mq_revoke_permission_core(r.scope, r.role);
        "mq.issueToken" { req: MqTokenIssueRequest } => |r| mq_issue_token_core(r.req);
        "mq.tokens" { subject: Option<String> } => |r| mq_list_token_records_core(r.subject);
        "mq.raw" { req: MqRawRequest } => |r| mq_raw_request_core(r.req);
    }
}

/// Open a connection to a message queue, which shows it as open. The core would make one for
/// each call on its own, and nobody would see that.
async fn open(state: &Arc<AppState>, id: &str) -> Result<(), String> {
    if configured(state, id).await?.db_type != DatabaseType::MessageQueue {
        return Err("The connection is not to a message queue".into());
    }
    state.get_or_create_pool(id, None).await.map(drop)
}

/// Close what is open to a connection. The core keeps the client of a message queue for the
/// next connection, which would then go where this one went.
pub(crate) async fn forget(state: &AppState, id: &str) {
    state.mq_registry.drop_connection(id).await;
}

/// What the interface has to know of a message queue before it is asked, as JSON.
pub(crate) fn look(config: &ConnectionConfig) -> Option<String> {
    if config.db_type != DatabaseType::MessageQueue {
        return None;
    }
    let stored: MqAdminConfig = serde_json::from_value(config.external_config.clone()?).ok()?;
    let extra = |names: [&str; 2]| names.iter().find_map(|name| stored.extra[name].as_str()).map(str::trim);
    Some(
        json!({
            "system": stored.system_kind,
            "virtualHost": extra(["virtualHost", "virtual_host"]),
            "cluster": extra(["clusterName", "cluster_name"]),
            "nameServers": extra(["namesrvAddr", "namesrv_addr"]),
            "proxied": stored.extra["connectionMode"] == "proxy",
            "managed": stored.extra["managementEnabled"] == true,
        })
        .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_look_of_a_queue_has_no_secret() {
        let config = |external: Value| -> ConnectionConfig {
            serde_json::from_value(json!({
                "id": "a", "name": "Queue", "db_type": "mq", "host": "a", "port": 5672, "username": "", "password": "",
                "external_config": external,
            }))
            .unwrap()
        };
        let auth = json!({"kind": "basic", "username": "me", "password": "tortoise"});
        let seen = look(&config(json!({
            "systemKind": "rabbitmq", "adminUrl": "", "auth": auth, "extra": {"addresses": "a", "virtualHost": " orders "},
        })))
        .unwrap();
        let seen: Value = serde_json::from_str(&seen).unwrap();
        assert_eq!((&seen["system"], &seen["virtualHost"]), (&json!("rabbitmq"), &json!("orders")));
        assert!(!seen.to_string().contains("tortoise"));
        assert!(look(&config(json!({"systemKind": "abacus"}))).is_none());
    }
}
