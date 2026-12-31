//! Apache RocketMQ admin adapter. Communicates with the Go native agent via
//! JSON-RPC over stdin/stdout. The agent uses `rocketmq-admin-go` plus direct
//! remoting calls for compatibility gaps in the upstream admin API.
//!
//! This adapter follows the same process-agent pattern as the other drivers:
//! 1. Spawn the native agent process via `AgentDriverClient`
//! 2. Perform JSON-RPC handshake + connect
//! 3. Delegate all `MessageQueueAdmin` trait methods to JSON-RPC calls

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::net::ToSocketAddrs;
use std::sync::RwLock;
use std::time::Duration;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio::time::timeout;

use crate::db::agent_driver::{AgentCallError, AgentDriverClient, AgentLaunchSpec};
use crate::mq::auth::MqAuth;
use crate::mq::config::MqAdminConfig;
use crate::mq::port::MessageQueueAdmin;
use crate::mq::types::*;

/// RocketMQ capabilities - no tenants/namespaces; supports topics, consumer groups,
/// ACLs, and message production.
const ROCKETMQ_CAPABILITIES: MqCapabilities = MqCapabilities {
    supports_list_topics: true,
    supports_create_topic: true,
    supports_delete_topic: true,
    supports_topic_stats: true,
    supports_broker_admin: true,
    supports_producer_listing: true,
    supports_tenants: false,
    supports_namespaces: false,
    supports_partitioned_topics: true,
    supports_subscriptions: true,
    supports_create_subscription: false,
    supports_reset_cursor: true,
    supports_skip_messages: false,
    supports_clear_backlog: true,
    supports_peek_messages: true,
    supports_expire_messages: false,
    supports_rate_limits: false,
    supports_backlog_quota: false,
    supports_retention: false,
    supports_permissions: true,
    supports_geo_replication: false,
    supports_token_management: false,
    supports_raw_admin_api: false,
    supports_send_message: true,
    supports_message_query: true,
    supports_dlq: true,
    supports_message_trace: true,
    supports_exchanges: false,
    supports_client_connections: false,
    supports_user_permissions: false,
    supports_policies: false,
    supports_cluster_monitoring: false,
};

/// Prefer one RPC for the full topic catalog.
///
/// Use a large *positive* limit (not `0`): older agents coerce `limit <= 0` back to 200,
/// which truncates catalogs (e.g. 338 topics → 200 rows → ~167 after type filters).
/// Current agents treat `limit <= 0` as "all"; a large positive limit returns the same
/// full page via normal pagination math without that version skew.
const TOPIC_LIST_FETCH_LIMIT: i32 = i32::MAX;
/// Fallback page size when an agent still returns a truncated first page (`topics.len() < total`).
const TOPIC_LIST_FALLBACK_PAGE_SIZE: i32 = 200;
/// Page size for consumer-group requests. The adapter follows the agent's `total`
/// instead of treating this page size as a catalog limit.
const CONSUMER_GROUP_LIST_PAGE_SIZE: i32 = 500;

pub struct RocketMqAdmin {
    client: Mutex<Option<AgentDriverClient>>,
    launch: AgentLaunchSpec,
    config: MqAdminConfig,
    capabilities: RwLock<MqCapabilities>,
}

fn connection_mode(cfg: &MqAdminConfig) -> &str {
    extra_str(&cfg.extra, "connectionMode").unwrap_or("remoting")
}

fn management_enabled(cfg: &MqAdminConfig) -> bool {
    cfg.extra.get("managementEnabled").and_then(|value| value.as_bool()).unwrap_or(false)
}

fn validate_connection_config(cfg: &MqAdminConfig) -> Result<(), String> {
    match connection_mode(cfg) {
        "remoting" if namesrv_addr(cfg).trim().is_empty() => {
            Err("RocketMQ namesrvAddr is required for remoting".into())
        }
        "remoting" => Ok(()),
        "proxy" => {
            let endpoint = extra_str(&cfg.extra, "proxyEndpoint").ok_or("RocketMQ proxyEndpoint is required")?;
            let (host, port) =
                parse_namesrv_target(endpoint).map_err(|_| "RocketMQ proxyEndpoint must be host:port")?;
            if port == 0
                || host.contains('/')
                || host.contains('@')
                || host.contains('?')
                || host.contains('#')
                || host.chars().any(char::is_whitespace)
                || endpoint.contains(';')
            {
                return Err("RocketMQ proxyEndpoint must be host:port".into());
            }
            // Optional management failure is handled independently by the agent.
            Ok(())
        }
        mode => Err(format!("Unsupported RocketMQ connectionMode '{mode}'")),
    }
}

fn validate_handshake(cfg: &MqAdminConfig, handshake: &serde_json::Value) -> Result<(), String> {
    if connection_mode(cfg) == "proxy"
        && !handshake
            .get("capabilities")
            .and_then(|value| value.as_array())
            .is_some_and(|caps| caps.iter().any(|value| value.as_str() == Some("rocketmq_proxy_grpc")))
    {
        return Err("RocketMQ Proxy requires rocketmq_proxy_grpc; upgrade the RocketMQ agent and retry".into());
    }
    Ok(())
}

fn messaging_only_capabilities(send: bool) -> MqCapabilities {
    MqCapabilities {
        supports_list_topics: false,
        supports_create_topic: false,
        supports_delete_topic: false,
        supports_topic_stats: false,
        supports_broker_admin: false,
        supports_producer_listing: false,
        supports_send_message: send,
        ..MqCapabilities::default()
    }
}

fn cluster_info_for_config(cfg: &MqAdminConfig, result: &serde_json::Value) -> Result<MqClusterInfo, String> {
    let mut info = cluster_info_from_agent_result(result);
    let is_proxy = connection_mode(cfg) == "proxy";
    let management_status = result.pointer("/channels/management/status").and_then(|value| value.as_str());
    let management_ready = management_enabled(cfg) && management_status == Some("ready");
    if is_proxy && !management_ready {
        info.capabilities = messaging_only_capabilities(true);
    }
    if let Some(reported) = result.get("capabilities") {
        let reported = reported.as_object().ok_or("RocketMQ agent capabilities must be an object")?;
        let mut merged = serde_json::to_value(info.capabilities).map_err(|error| error.to_string())?;
        for (key, value) in reported {
            merged[key] = value.clone();
        }
        info.capabilities =
            serde_json::from_value(merged).map_err(|error| format!("Invalid RocketMQ agent capabilities: {error}"))?;
    }
    if is_proxy && !management_ready {
        info.capabilities = messaging_only_capabilities(info.capabilities.supports_send_message);
    }
    if let Some(channels) = result.get("channels") {
        info.extra["channels"] = channels.clone();
    } else if is_proxy {
        info.extra["channels"] = serde_json::json!({
            "messaging": { "status": "ready" },
            "management": { "status": if management_enabled(cfg) { "degraded" } else { "disabled" } }
        });
    }
    Ok(info)
}

fn ensure_operation_supported(
    cfg: &MqAdminConfig,
    caps: MqCapabilities,
    method: &str,
    params: &serde_json::Value,
) -> Result<(), String> {
    if method == "test_connection" {
        return Ok(());
    }
    let supported = match method {
        "mq_send_message" => {
            if connection_mode(cfg) == "proxy" && params.get("partition").is_some_and(|value| !value.is_null()) {
                return Err("RocketMQ Proxy does not support selecting a partition".into());
            }
            caps.supports_send_message
        }
        "mq_list_topics" => caps.supports_list_topics,
        "mq_create_topic" => caps.supports_create_topic,
        "mq_delete_topic" => caps.supports_delete_topic,
        "mq_get_topic_stats" => caps.supports_topic_stats,
        "mq_list_producers" => caps.supports_producer_listing,
        "mq_peek_messages" => caps.supports_peek_messages,
        "mq_view_message" | "mq_query_message_by_key" | "mq_query_message_by_topic" => caps.supports_message_query,
        "mq_query_message_trace" => caps.supports_message_trace,
        "mq_list_consumer_groups"
        | "mq_describe_consumer_group"
        | "mq_get_subscription_group_config"
        | "mq_alter_subscription_group_config"
        | "mq_delete_consumer_group"
        | "mq_get_consumer_lag" => caps.supports_subscriptions,
        "mq_reset_consumer_group_offsets" => caps.supports_reset_cursor,
        "mq_list_acls" | "mq_create_acls" | "mq_delete_acls" => caps.supports_permissions,
        _ => caps.supports_broker_admin,
    };
    if supported {
        Ok(())
    } else {
        Err(format!("RocketMQ operation '{method}' is unsupported by the active channels"))
    }
}

fn cluster_info_from_agent_result(result: &serde_json::Value) -> MqClusterInfo {
    let cluster_id = result.get("clusterId").and_then(|v| v.as_str()).map(String::from);
    let brokers = result.get("brokers").cloned().unwrap_or(serde_json::json!([]));

    // When the broker has no authorizer configured, disable permissions in the UI
    // so the frontend hides the tab instead of showing raw errors.
    let acl_enabled = result.get("aclEnabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let mut caps = ROCKETMQ_CAPABILITIES;
    if !acl_enabled {
        caps.supports_permissions = false;
    }

    MqClusterInfo {
        system_kind: MqSystemKind::RocketMq,
        server_version: None,
        resolved_profile: "rocketmq-agent".to_string(),
        version_detection: "agent".to_string(),
        capabilities: caps,
        extra: serde_json::json!({
            "clusterId": cluster_id,
            "brokers": brokers,
        }),
    }
}

impl RocketMqAdmin {
    /// Spawn the RocketMQ native agent, perform handshake, and connect.
    ///
    /// Callers probe the configured messaging endpoint before invoking this so
    /// the connect-timeout wall covers only process spawn + handshake + connect.
    pub async fn new(cfg: MqAdminConfig, launch: AgentLaunchSpec) -> Result<Self, String> {
        validate_connection_config(&cfg)?;
        let (client, capabilities) = Self::spawn_connected_client(&cfg, launch.clone()).await?;
        log::info!("RocketMQ admin connected via agent (namesrv: {})", namesrv_addr(&cfg));
        Ok(Self { client: Mutex::new(Some(client)), launch, config: cfg, capabilities: RwLock::new(capabilities) })
    }

    async fn spawn_connected_client(
        cfg: &MqAdminConfig,
        launch: AgentLaunchSpec,
    ) -> Result<(AgentDriverClient, MqCapabilities), String> {
        let mut client = AgentDriverClient::spawn(launch).await?;

        // Handshake / connect use Advanced connect timeout; ops RPC keep query timeout.
        let handshake: serde_json::Value =
            client.call_with_timeout("handshake", serde_json::json!({}), Some(cfg.connect_timeout())).await?;
        validate_handshake(cfg, &handshake)?;

        // Build the connection params from MqAdminConfig
        let conn_params = build_connection_params(cfg);
        let connect_params = serde_json::json!({ "connection": conn_params });
        let result: serde_json::Value =
            client.call_with_timeout("connect", connect_params, Some(cfg.adapter_connect_timeout())).await?;
        let capabilities = cluster_info_for_config(cfg, &result)?.capabilities;
        Ok((client, capabilities))
    }

    /// Send a JSON-RPC call to the RocketMQ agent and deserialize the result.
    async fn call<T: DeserializeOwned + Send + 'static>(
        &self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<T, String> {
        let mut client = self.client.lock().await;
        self.call_locked(&mut client, method, params, self.config.rpc_timeout()).await
    }

    async fn call_locked<T: DeserializeOwned + Send + 'static>(
        &self,
        slot: &mut Option<AgentDriverClient>,
        method: &str,
        params: serde_json::Value,
        budget: Option<Duration>,
    ) -> Result<T, String> {
        if slot.is_none() {
            let deadline = self.config.adapter_connect_timeout();
            let (client, capabilities) =
                timeout(deadline, Self::spawn_connected_client(&self.config, self.launch.clone()))
                    .await
                    .map_err(|_| format!("Message queue connect timed out after {}s", deadline.as_secs()))??;
            *self.capabilities.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = capabilities;
            *slot = Some(client);
        }
        // 重连后的管理通道可能降级，发送请求前按新的能力检查。
        ensure_operation_supported(&self.config, self.capabilities(), method, &params)?;
        // 调用被取消时由当前任务释放进程，避免下次沿用缺少响应读取端的管道。结果未知的请求不能重放。
        let mut client = slot.take().expect("connected RocketMQ agent");
        let result = client.call_typed_with_timeout(method, params, budget).await;
        if !matches!(
            &result,
            Err(AgentCallError::Transport { .. } | AgentCallError::Timeout { .. } | AgentCallError::Canceled { .. })
        ) {
            *slot = Some(client);
        }
        result.map_err(AgentCallError::into_legacy_string)
    }

    /// Send a JSON-RPC call that returns `{ok: true}` on success.
    async fn call_ok(&self, method: &str, params: serde_json::Value) -> Result<(), String> {
        let _: serde_json::Value = self.call(method, params).await?;
        Ok(())
    }

    async fn list_all_cluster_consumer_groups(&self, enrich: bool) -> Result<Vec<SubscriptionInfo>, String> {
        collect_paginated_consumer_group_pages(|offset| {
            self.call("mq_list_consumer_groups", rocketmq_cluster_consumer_group_page_params(offset, enrich))
        })
        .await
    }

    async fn list_all_topic_consumer_groups(&self, topic: &str, enrich: bool) -> Result<Vec<SubscriptionInfo>, String> {
        collect_paginated_consumer_group_pages(|offset| {
            self.call("mq_list_consumer_groups", rocketmq_topic_consumer_group_page_params(topic, offset, enrich))
        })
        .await
    }
}

#[async_trait]
impl MessageQueueAdmin for RocketMqAdmin {
    fn capabilities(&self) -> MqCapabilities {
        *self.capabilities.read().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn system_kind(&self) -> MqSystemKind {
        MqSystemKind::RocketMq
    }

    fn build_includes_connect_test(&self) -> bool {
        true
    }

    async fn test_connection(&self) -> Result<MqClusterInfo, String> {
        let conn_params = build_connection_params(&self.config);
        let mut client = self.client.lock().await;
        let result: serde_json::Value = self
            .call_locked(
                &mut client,
                "test_connection",
                serde_json::json!({ "connection": conn_params }),
                Some(self.config.adapter_connect_timeout()),
            )
            .await?;

        let info = cluster_info_for_config(&self.config, &result)?;
        *self.capabilities.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = info.capabilities;
        Ok(info)
    }

    // ---- Tenants (not supported by RocketMQ) ----

    async fn list_tenants(&self) -> Result<Vec<TenantInfo>, String> {
        Ok(Vec::new())
    }

    async fn get_tenant(&self, _name: &str) -> Result<TenantInfo, String> {
        Err("RocketMQ does not support tenants".to_string())
    }

    async fn create_tenant(&self, _name: &str, _cfg: TenantConfig) -> Result<(), String> {
        Err("RocketMQ does not support tenants".to_string())
    }

    async fn update_tenant(&self, _name: &str, _cfg: TenantConfig) -> Result<(), String> {
        Err("RocketMQ does not support tenants".to_string())
    }

    async fn delete_tenant(&self, _name: &str, _force: bool) -> Result<(), String> {
        Err("RocketMQ does not support tenants".to_string())
    }

    // ---- Namespaces (not supported by RocketMQ) ----

    async fn list_namespaces(&self, _tenant: &str) -> Result<Vec<NamespaceInfo>, String> {
        Ok(Vec::new())
    }

    async fn create_namespace(&self, _ns: &NamespaceRef, _cfg: NamespaceConfig) -> Result<(), String> {
        Err("RocketMQ does not support namespaces".to_string())
    }

    async fn delete_namespace(&self, _ns: &NamespaceRef, _force: bool) -> Result<(), String> {
        Err("RocketMQ does not support namespaces".to_string())
    }

    async fn get_namespace_policies(&self, _ns: &NamespaceRef) -> Result<serde_json::Value, String> {
        Err("RocketMQ does not support namespaces".to_string())
    }

    // ---- Topics ----

    async fn list_topics(&self, _ns: &NamespaceRef, _opts: ListTopicsOpts) -> Result<Vec<TopicInfo>, String> {
        // Prefer a single RPC so the agent builds the catalog once. If the agent still
        // truncates (old coerce-to-200 behavior), page the remainder using `total`.
        let result: serde_json::Value = self
            .call(
                "mq_list_topics",
                serde_json::json!({
                    "keyword": "",
                    "limit": TOPIC_LIST_FETCH_LIMIT,
                    "offset": 0,
                }),
            )
            .await?;

        let mut all = topic_infos_from_agent_list_response(&result);
        let total = agent_list_total(&result, all.len());
        let mut offset = all.len();
        while (offset as u64) < total {
            let page: serde_json::Value = self
                .call(
                    "mq_list_topics",
                    serde_json::json!({
                        "keyword": "",
                        "limit": TOPIC_LIST_FALLBACK_PAGE_SIZE,
                        "offset": offset,
                    }),
                )
                .await?;
            let batch = topic_infos_from_agent_list_response(&page);
            if batch.is_empty() {
                break;
            }
            offset = offset.saturating_add(batch.len());
            all.extend(batch);
        }
        Ok(all)
    }

    async fn create_topic(&self, topic: &TopicRef, partitions: Option<u32>) -> Result<(), String> {
        let mut params = rocketmq_topic_admin_params(topic, partitions);
        params["replicationFactor"] = serde_json::json!(1);
        if let Some(message_type) = topic.message_type.as_deref().filter(|value| !value.is_empty()) {
            params["messageType"] = serde_json::json!(message_type);
        }
        self.call_ok("mq_create_topic", params).await
    }

    async fn delete_topic(&self, topic: &TopicRef, _force: bool) -> Result<(), String> {
        let mut params = serde_json::json!({ "name": topic.topic });
        if let Some(broker_name) = topic.broker_name.as_deref().filter(|value| !value.is_empty()) {
            params["brokerName"] = serde_json::json!(broker_name);
        }
        self.call_ok("mq_delete_topic", params).await
    }

    async fn update_partitions(&self, topic: &TopicRef, partitions: u32) -> Result<(), String> {
        let mut params = serde_json::json!({
            "name": topic.topic,
            "totalPartitions": partitions,
            "readQueueNums": topic.read_queue_nums.unwrap_or(partitions),
            "writeQueueNums": topic.write_queue_nums.unwrap_or(partitions),
        });
        if let Some(broker_name) = topic.broker_name.as_deref().filter(|value| !value.is_empty()) {
            params["brokerName"] = serde_json::json!(broker_name);
        }
        self.call_ok("mq_update_partitions", params).await
    }

    async fn get_topic_stats(&self, topic: &TopicRef) -> Result<TopicStats, String> {
        let result: serde_json::Value =
            self.call("mq_get_topic_stats", serde_json::json!({ "name": topic.topic })).await?;

        let total_messages = result.get("totalMessages").and_then(|v| v.as_i64()).unwrap_or(0);
        let _partitions = result.get("partitions").and_then(|v| v.as_u64()).unwrap_or(0) as u32;

        Ok(TopicStats {
            msg_rate_in: 0.0,
            msg_rate_out: 0.0,
            msg_throughput_in: 0.0,
            msg_throughput_out: 0.0,
            storage_size: 0,
            backlog_size: 0,
            msg_in_counter: total_messages,
            msg_out_counter: 0,
            subscription_count: 0,
            producer_count: 0,
            rates_unavailable: false,
            raw: result,
        })
    }

    async fn get_topic_internal_stats(&self, topic: &TopicRef) -> Result<serde_json::Value, String> {
        self.call("mq_get_topic_config", rocketmq_topic_name_params(topic)).await
    }

    async fn get_topic_route(&self, topic: &TopicRef) -> Result<serde_json::Value, String> {
        self.call("mq_get_topic_route", rocketmq_topic_name_params(topic)).await
    }

    async fn alter_topic_config(&self, topic: &TopicRef, configs: serde_json::Value) -> Result<(), String> {
        let mut params = rocketmq_topic_name_params(topic);
        params["configs"] = configs;
        self.call_ok("mq_alter_topic_config", params).await
    }

    async fn skip_topic_accumulation(&self, topic: &TopicRef) -> Result<serde_json::Value, String> {
        self.call("mq_skip_topic_accumulation", serde_json::json!({ "topic": topic.topic })).await
    }

    async fn view_message(&self, topic: &TopicRef, msg_id: &str) -> Result<serde_json::Value, String> {
        self.call("mq_view_message", serde_json::json!({ "topic": topic.topic, "msgId": msg_id })).await
    }

    async fn query_messages_by_key(
        &self,
        topic: &TopicRef,
        key: &str,
        begin: i64,
        end: i64,
        max_num: u32,
    ) -> Result<serde_json::Value, String> {
        self.call(
            "mq_query_message_by_key",
            serde_json::json!({
                "topic": topic.topic,
                "key": key,
                "begin": begin,
                "end": end,
                "maxNum": max_num,
            }),
        )
        .await
    }

    async fn query_messages_by_topic(
        &self,
        topic: &TopicRef,
        begin: i64,
        end: i64,
        max_num: u32,
    ) -> Result<serde_json::Value, String> {
        self.call(
            "mq_query_message_by_topic",
            serde_json::json!({
                "topic": topic.topic,
                "begin": begin,
                "end": end,
                "maxNum": max_num,
            }),
        )
        .await
    }

    async fn query_message_trace(&self, msg_id: &str, trace_topic: Option<&str>) -> Result<serde_json::Value, String> {
        let mut params = serde_json::json!({ "msgId": msg_id });
        if let Some(topic) = trace_topic.filter(|value| !value.is_empty()) {
            params["traceTopic"] = serde_json::json!(topic);
        }
        self.call("mq_query_message_trace", params).await
    }

    // ---- Subscriptions (mapped to consumer groups) ----

    async fn list_subscriptions(&self, topic: &TopicRef) -> Result<Vec<SubscriptionInfo>, String> {
        if topic.topic.is_empty() {
            // Fast path: names/types only. UI enrichs online members/topics in a second pass.
            return self.list_all_cluster_consumer_groups(false).await;
        }

        // Topic path: skip list enrich; batch lag in one agent RPC (no N+1).
        self.list_all_topic_consumer_groups(&topic.topic, false).await
    }

    async fn enrich_subscriptions(&self, topic: &TopicRef) -> Result<Vec<SubscriptionInfo>, String> {
        if topic.topic.is_empty() {
            // Cluster-wide second pass fills memberCount/topics after the fast list paint.
            return self.list_all_cluster_consumer_groups(true).await;
        }

        // Topic path: skip list enrich; batch lag in one agent RPC (no N+1).
        self.list_all_topic_consumer_groups(&topic.topic, true).await
    }

    async fn create_subscription(&self, _topic: &TopicRef, _sub: &str, _pos: ResetPosition) -> Result<(), String> {
        Err("RocketMQ consumer groups are created automatically when consumers join".to_string())
    }

    async fn delete_subscription(&self, _topic: &TopicRef, sub: &str, _force: bool) -> Result<(), String> {
        self.call_ok("mq_delete_consumer_group", serde_json::json!({ "groupId": sub })).await
    }

    async fn skip_messages(&self, _topic: &TopicRef, _sub: &str, _count: SkipCount) -> Result<(), String> {
        Err("RocketMQ does not support skipping messages directly".to_string())
    }

    async fn reset_cursor(&self, topic: &TopicRef, sub: &str, pos: ResetPosition) -> Result<(), String> {
        let params = reset_cursor_params(topic, sub, pos)?;
        self.call_ok("mq_reset_consumer_group_offsets", params).await
    }

    async fn clear_backlog(&self, topic: &TopicRef, sub: &str) -> Result<(), String> {
        // Clearing backlog = resetting offsets to latest
        self.call_ok(
            "mq_reset_consumer_group_offsets",
            serde_json::json!({
                "groupId": sub,
                "topic": topic.topic,
                "position": "latest",
            }),
        )
        .await
    }

    async fn peek_messages(
        &self,
        topic: &TopicRef,
        _sub: &str,
        count: u32,
        options: PeekMessagesOptions,
    ) -> Result<PeekMessagesResult, String> {
        let conn_params = build_connection_params(&self.config);
        let mut params = serde_json::json!({
            "topic": topic.topic,
            "count": count,
            "connection": conn_params,
        });
        // Omit partition/offset so the agent defaults to all partitions + earliest.
        // Do not coerce missing values to 0 ? that forced PARTITION 0 OFFSET 0 UX.
        if let Some(partition) = options.partition {
            params["partition"] = serde_json::json!(partition);
        }
        if let Some(offset) = options.offset {
            params["offset"] = serde_json::json!(offset);
        }
        let result: serde_json::Value = self.call("mq_peek_messages", params).await?;

        let messages = result.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        Ok(PeekMessagesResult::complete(
            messages.into_iter().enumerate().map(|(idx, m)| peeked_message_from_agent_json(idx, &m)).collect(),
        ))
    }

    async fn expire_messages(&self, _topic: &TopicRef, _sub: &str, _expire_seconds: i64) -> Result<(), String> {
        Err("RocketMQ does not support expiring messages on a subscription".to_string())
    }

    async fn get_consumer_group_config(&self, group_id: &str) -> Result<serde_json::Value, String> {
        self.call("mq_get_subscription_group_config", serde_json::json!({ "groupId": group_id })).await
    }

    async fn alter_consumer_group_config(&self, group_id: &str, config: serde_json::Value) -> Result<(), String> {
        let mut params = config.as_object().cloned().unwrap_or_default();
        params.insert("groupId".to_string(), serde_json::json!(group_id));
        self.call_ok("mq_alter_subscription_group_config", serde_json::Value::Object(params)).await
    }

    // ---- Producers / consumers ----

    async fn list_producers(&self, topic: &TopicRef) -> Result<Vec<ProducerInfo>, String> {
        let result: serde_json::Value =
            self.call("mq_list_producers", serde_json::json!({ "topic": topic.topic })).await?;
        let producers = result.get("producers").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        Ok(producers
            .into_iter()
            .map(|p| ProducerInfo {
                producer_id: p.get("producerId").and_then(|v| v.as_i64()).unwrap_or(0),
                producer_name: p.get("producerName").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                msg_rate_in: p.get("msgRateIn").and_then(|v| v.as_f64()).unwrap_or(0.0),
                msg_throughput_in: p.get("msgThroughputIn").and_then(|v| v.as_f64()).unwrap_or(0.0),
                address: p.get("address").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                client_version: p.get("clientVersion").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
            })
            .collect())
    }

    async fn list_consumers(&self, _topic: &TopicRef, sub: &str) -> Result<Vec<ConsumerInfo>, String> {
        let result: serde_json::Value =
            self.call("mq_describe_consumer_group", serde_json::json!({ "groupId": sub })).await?;

        let members = result.get("members").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        Ok(members
            .into_iter()
            .map(|m| ConsumerInfo {
                consumer_name: m.get("memberId").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                msg_rate_out: 0.0,
                msg_throughput_out: 0.0,
                available_permits: 0,
                address: m.get("host").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
                client_version: String::new(),
            })
            .collect())
    }

    async fn unload_topic(&self, _topic: &TopicRef) -> Result<(), String> {
        Err("RocketMQ does not support unloading topics".to_string())
    }

    // ---- Rate limits / quotas / retention ----

    async fn set_publish_rate(&self, _scope: &PolicyScope, _rate: PublishRate) -> Result<(), String> {
        Err("RocketMQ does not support publish rate limits via AdminClient".to_string())
    }

    async fn set_dispatch_rate(&self, _scope: &PolicyScope, _rate: DispatchRate) -> Result<(), String> {
        Err("RocketMQ does not support dispatch rate limits via AdminClient".to_string())
    }

    async fn set_subscribe_rate(&self, _scope: &PolicyScope, _rate: SubscribeRate) -> Result<(), String> {
        Err("RocketMQ does not support subscribe rate limits via AdminClient".to_string())
    }

    async fn set_backlog_quota(&self, _scope: &PolicyScope, _quota: BacklogQuota) -> Result<(), String> {
        Err("RocketMQ does not support backlog quotas via AdminClient".to_string())
    }

    async fn set_retention(&self, scope: &PolicyScope, retention: RetentionPolicy) -> Result<(), String> {
        let topic_name = match scope {
            PolicyScope::Topic { topic, .. } => topic.clone(),
            PolicyScope::Namespace { .. } => return Err("RocketMQ retention can only be set on topics".to_string()),
        };

        let retention_ms = if retention.retention_time_in_minutes < 0 {
            "-1".to_string()
        } else {
            (retention.retention_time_in_minutes as i64 * 60 * 1000).to_string()
        };

        let mut configs = vec![serde_json::json!({ "key": "retention.ms", "value": retention_ms })];
        if retention.retention_size_in_mb >= 0 {
            let retention_bytes = (retention.retention_size_in_mb as i64 * 1024 * 1024).to_string();
            configs.push(serde_json::json!({ "key": "retention.bytes", "value": retention_bytes }));
        }

        self.call_ok(
            "mq_alter_topic_config",
            serde_json::json!({
                "name": topic_name,
                "configs": configs,
            }),
        )
        .await
    }

    async fn get_effective_policies(&self, scope: &PolicyScope) -> Result<serde_json::Value, String> {
        let topic_name = match scope {
            PolicyScope::Topic { topic, .. } => topic.clone(),
            PolicyScope::Namespace { .. } => return Err("RocketMQ does not support namespace policies".to_string()),
        };
        self.call("mq_get_topic_config", serde_json::json!({ "name": topic_name })).await
    }

    // ---- Permissions (mapped to RocketMQ ACLs) ----

    async fn grant_permission(&self, scope: &PolicyScope, role: &str, actions: Vec<AuthAction>) -> Result<(), String> {
        let (resource_type, resource_name) = match scope {
            PolicyScope::Topic { topic, .. } => ("TOPIC", topic.clone()),
            PolicyScope::Namespace { .. } => ("TOPIC", "*".to_string()),
        };

        let acls: Vec<serde_json::Value> = actions
            .into_iter()
            .map(|action| {
                let operation = match action {
                    AuthAction::Produce => "WRITE",
                    AuthAction::Consume => "READ",
                    _ => "ALL",
                };
                serde_json::json!({
                    "resourceType": resource_type,
                    "resourceName": resource_name,
                    "patternType": "LITERAL",
                    "principal": format!("User:{}", role),
                    "host": "*",
                    "operation": operation,
                    "permissionType": "ALLOW",
                })
            })
            .collect();

        self.call_ok("mq_create_acls", serde_json::json!({ "acls": acls })).await
    }

    async fn revoke_permission(&self, scope: &PolicyScope, role: &str) -> Result<(), String> {
        let (resource_type, resource_name) = match scope {
            PolicyScope::Topic { topic, .. } => ("TOPIC", topic.clone()),
            PolicyScope::Namespace { .. } => ("TOPIC", "*".to_string()),
        };

        self.call_ok(
            "mq_delete_acls",
            serde_json::json!({
                "filters": [{
                    "resourceType": resource_type,
                    "resourceName": resource_name,
                    "principal": format!("User:{}", role),
                }]
            }),
        )
        .await
    }

    async fn list_permissions(&self, scope: &PolicyScope) -> Result<PermissionMap, String> {
        let (resource_type, resource_name) = match scope {
            PolicyScope::Topic { topic, .. } => ("TOPIC", topic.clone()),
            PolicyScope::Namespace { .. } => ("TOPIC", "*".to_string()),
        };

        let result: serde_json::Value = self
            .call(
                "mq_list_acls",
                serde_json::json!({
                    "resourceType": resource_type,
                    "resourceName": resource_name,
                }),
            )
            .await?;

        let acls = result.get("acls").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let mut permissions: PermissionMap = HashMap::new();

        for acl in acls {
            let principal = acl.get("principal").and_then(|v| v.as_str()).unwrap_or_default();
            let role = principal.strip_prefix("User:").unwrap_or(principal).to_string();
            let operation = acl.get("operation").and_then(|v| v.as_str()).unwrap_or_default();
            let action = match operation {
                "WRITE" => AuthAction::Produce,
                "READ" => AuthAction::Consume,
                _ => continue,
            };
            permissions.entry(role).or_default().push(action);
        }
        Ok(permissions)
    }

    // ---- Monitoring ----

    async fn get_backlog(&self, topic: &TopicRef, sub: Option<&str>) -> Result<BacklogStats, String> {
        let group_id = sub.ok_or("Consumer group name (subscription) is required for RocketMQ backlog")?;
        let result: serde_json::Value = self
            .call(
                "mq_get_consumer_lag",
                serde_json::json!({
                    "groupId": group_id,
                    "topic": topic.topic,
                }),
            )
            .await?;

        // Agent omits totalLag on probe failure; never coerce that to healthy zero backlog.
        if result.get("totalLag").and_then(|v| v.as_i64()).is_none() {
            return Err(format!("RocketMQ consumer lag unavailable for group '{group_id}' on topic '{}'", topic.topic));
        }

        Ok(backlog_stats_from_consumer_lag(&result))
    }

    async fn get_cluster_info(&self) -> Result<ClusterInfo, String> {
        let result: serde_json::Value = self.call("mq_describe_cluster", serde_json::json!({})).await?;

        let cluster_id = result.get("clusterId").and_then(|v| v.as_str()).map(String::from);
        let broker_count = result.get("nodeCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32;

        let controller = result.get("controller").filter(|v| !v.is_null());
        let controller_id = controller.and_then(|v| v.get("id")).and_then(|v| v.as_i64()).map(|v| v as i32);
        let controller_host = controller.and_then(|v| v.get("host")).and_then(|v| v.as_str()).map(|host| {
            let port = controller.and_then(|v| v.get("port")).and_then(|v| v.as_i64()).unwrap_or(0);
            format!("{}:{}", host, port)
        });

        let brokers = result
            .get("brokers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|node| {
                        Some(BrokerNode {
                            id: node.get("id")?.as_i64()? as i32,
                            host: node.get("host")?.as_str()?.to_string(),
                            port: node.get("port")?.as_i64()? as i32,
                            rack: node.get("rack").and_then(|v| v.as_str()).map(String::from),
                            broker_name: node.get("brokerName").and_then(|v| v.as_str()).map(String::from),
                            role: node.get("role").and_then(|v| v.as_str()).map(String::from),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(ClusterInfo { cluster_id, broker_count, controller_id, controller_host, brokers, raw: result })
    }

    // ---- Raw request (not supported for RocketMQ) ----

    async fn raw_request(&self, _req: MqRawRequest) -> Result<MqRawResponse, String> {
        Err("RocketMQ does not have a REST admin API; raw requests are not supported".to_string())
    }

    // ---- Message production ----

    async fn send_message(&self, req: SendMessageRequest) -> Result<SendMessageResponse, String> {
        let params = serde_json::json!({
            "topic": req.topic,
            "key": req.key,
            "payloadBase64": req.payload_base64,
            "headers": req.headers,
            "partition": req.partition,
        });
        let result: serde_json::Value = self.call("mq_send_message", params).await?;

        Ok(SendMessageResponse {
            topic: result.get("topic").and_then(|v| v.as_str()).unwrap_or(&req.topic).to_string(),
            partition: result.get("partition").and_then(|v| v.as_i64()).map(|value| value as i32),
            offset: result.get("offset").and_then(|v| v.as_i64()).unwrap_or(0),
            timestamp: result.get("timestamp").and_then(|v| v.as_i64()).map(|v| v.to_string()),
        })
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn topic_info_from_agent_value(t: &serde_json::Value) -> TopicInfo {
    let name = t.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let partitions = t.get("partitions").and_then(|v| v.as_u64()).map(|v| v as u32);
    TopicInfo {
        name: name.clone(),
        short_name: name,
        partitioned: partitions.map(|p| p > 1).unwrap_or(false),
        partitions,
        persistent: true,
        internal: t.get("internal").and_then(|v| v.as_bool()).unwrap_or(false),
        message_type: t.get("messageType").and_then(|v| v.as_str()).map(String::from),
        namespace: None,
        message_count: None,
        messages_ready: None,
        messages_unacked: None,
        ..Default::default()
    }
}

fn topic_infos_from_agent_list_response(response: &serde_json::Value) -> Vec<TopicInfo> {
    response.get("topics").and_then(|v| v.as_array()).into_iter().flatten().map(topic_info_from_agent_value).collect()
}

/// Prefer agent-reported `total`; fall back to the page length when absent.
fn agent_list_total(response: &serde_json::Value, page_len: usize) -> u64 {
    response.get("total").and_then(|v| v.as_u64()).unwrap_or(page_len as u64)
}

fn rocketmq_cluster_consumer_group_page_params(offset: usize, enrich: bool) -> serde_json::Value {
    serde_json::json!({
        "limit": CONSUMER_GROUP_LIST_PAGE_SIZE,
        "offset": offset,
        "enrich": enrich,
    })
}

fn rocketmq_topic_consumer_group_page_params(topic: &str, offset: usize, enrich: bool) -> serde_json::Value {
    serde_json::json!({
        "topic": topic,
        "limit": CONSUMER_GROUP_LIST_PAGE_SIZE,
        "offset": offset,
        "enrich": enrich,
        "includeLag": true,
    })
}

/// Collect all pages from the agent while preserving its sorted order.
///
/// The offset advances by the number of rows actually returned, rather than the
/// requested limit, so this also works with older agents that cap the page size.
async fn collect_paginated_consumer_group_pages<F, Fut>(mut fetch_page: F) -> Result<Vec<SubscriptionInfo>, String>
where
    F: FnMut(usize) -> Fut,
    Fut: Future<Output = Result<serde_json::Value, String>>,
{
    let mut subscriptions = Vec::new();
    let mut seen_group_names = HashSet::new();
    let mut offset = 0usize;

    loop {
        let response = fetch_page(offset).await?;
        let groups = response.get("groups").and_then(|value| value.as_array()).cloned().unwrap_or_default();
        let page_len = groups.len();
        if page_len == 0 {
            break;
        }

        let previous_len = subscriptions.len();
        for group in &groups {
            let subscription = rocketmq_subscription_from_group(group);
            if seen_group_names.insert(subscription.name.clone()) {
                subscriptions.push(subscription);
            }
        }
        // A broken agent may ignore offset and repeat a page. Do not spin or
        // return duplicate rows in that case.
        if subscriptions.len() == previous_len {
            break;
        }

        let next_offset = match offset.checked_add(page_len) {
            Some(next_offset) if next_offset > offset => next_offset,
            _ => break,
        };
        offset = next_offset;
        if (offset as u64) >= agent_list_total(&response, page_len) {
            break;
        }
    }

    Ok(subscriptions)
}

/// Extract RocketMQ NameServer address from MqAdminConfig.extra.
fn namesrv_addr(cfg: &MqAdminConfig) -> String {
    extra_str(&cfg.extra, "namesrvAddr").or_else(|| extra_str(&cfg.extra, "namesrv_addr")).unwrap_or("").to_string()
}

fn extra_str<'a>(extra: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    extra.get(key).and_then(|v| v.as_str()).filter(|v| !v.trim().is_empty())
}

fn rocketmq_topic_name_params(topic: &TopicRef) -> serde_json::Value {
    let mut params = serde_json::json!({ "name": topic.topic });
    if let Some(broker_name) = topic.broker_name.as_deref().filter(|value| !value.is_empty()) {
        params["brokerName"] = serde_json::json!(broker_name);
    }
    params
}

fn rocketmq_topic_admin_params(topic: &TopicRef, partitions: Option<u32>) -> serde_json::Value {
    let read_queues = topic.read_queue_nums.or(partitions).unwrap_or(8);
    let write_queues = topic.write_queue_nums.unwrap_or(read_queues);
    let mut params = serde_json::json!({
        "name": topic.topic,
        "partitions": read_queues,
        "readQueueNums": read_queues,
        "writeQueueNums": write_queues,
    });
    if let Some(perm) = topic.perm {
        params["perm"] = serde_json::json!(perm);
    }
    if let Some(broker_name) = topic.broker_name.as_deref().filter(|value| !value.is_empty()) {
        params["brokerName"] = serde_json::json!(broker_name);
    }
    params
}

/// Build the connection params JSON from MqAdminConfig for the native agent.
fn build_connection_params(cfg: &MqAdminConfig) -> serde_json::Value {
    let extra = &cfg.extra;
    let (access_key, secret_key) = match &cfg.auth {
        MqAuth::Basic { username, password } => (username.as_str(), password.as_str()),
        _ => ("", ""),
    };

    serde_json::json!({
        "connection_mode": connection_mode(cfg),
        "proxy_endpoint": extra_str(extra, "proxyEndpoint").unwrap_or(""),
        "proxy_tls": extra.get("proxyTls").and_then(|v| v.as_bool()).unwrap_or(true),
        "management_enabled": management_enabled(cfg),
        "proxy_dial_endpoint": cfg.connect_override.as_ref().map(|endpoint| {
            if endpoint.host.contains(':') { format!("[{}]:{}", endpoint.host, endpoint.port) }
            else { format!("{}:{}", endpoint.host, endpoint.port) }
        }),
        "namesrv_addr": namesrv_addr(cfg),
        "cluster_name": extra_str(extra, "clusterName")
            .or_else(|| extra_str(extra, "cluster_name"))
            .unwrap_or(""),
        "broker_addr": extra_str(extra, "brokerAddr")
            .or_else(|| extra_str(extra, "broker_addr"))
            .unwrap_or(""),
        "access_key": access_key,
        "secret_key": secret_key,
        "tls_skip_verify": cfg.tls_skip_verify,
        "request_timeout_ms": cfg.request_timeout_ms(),
        "connect_timeout_ms": cfg.connect_timeout_ms(),
        "socks_proxy": cfg.socks_proxy.as_ref().map(|proxy| serde_json::json!({
            "host": proxy.host,
            "port": proxy.port,
            "username": proxy.username,
            "password": proxy.password,
        })),
    })
}

fn reset_cursor_params(topic: &TopicRef, sub: &str, pos: ResetPosition) -> Result<serde_json::Value, String> {
    match pos {
        ResetPosition::Earliest => Ok(serde_json::json!({
            "groupId": sub,
            "topic": topic.topic,
            "position": "earliest",
        })),
        ResetPosition::Latest => Ok(serde_json::json!({
            "groupId": sub,
            "topic": topic.topic,
            "position": "latest",
        })),
        ResetPosition::Timestamp { timestamp_ms } => Ok(serde_json::json!({
            "groupId": sub,
            "topic": topic.topic,
            "position": "timestamp",
            "timestampMs": timestamp_ms,
        })),
        ResetPosition::PartitionOffset { .. } => {
            Err("RocketMQ does not support cursor reset by Kafka partition offset".to_string())
        }
        ResetPosition::MessageId { .. } => {
            Err("RocketMQ does not support cursor reset by Pulsar message id".to_string())
        }
    }
}

#[cfg(test)]
fn rocketmq_subscription_for_topic(
    group_id: &str,
    topic: &str,
    desc: &serde_json::Value,
    lag: Option<&serde_json::Value>,
) -> Option<SubscriptionInfo> {
    let has_active_assignment = desc
        .get("members")
        .and_then(|v| v.as_array())
        .map(|members| {
            members.iter().any(|member| {
                member
                    .get("assignments")
                    .and_then(|v| v.as_array())
                    .map(|assignments| {
                        assignments.iter().any(|a| a.get("topic").and_then(|v| v.as_str()) == Some(topic))
                    })
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);
    let has_committed_offsets = lag
        .and_then(|v| v.get("partitions"))
        .and_then(|v| v.as_array())
        .map(|partitions| !partitions.is_empty())
        .unwrap_or(false);

    if !has_active_assignment && !has_committed_offsets {
        return None;
    }

    Some(SubscriptionInfo {
        name: group_id.to_string(),
        sub_type: "consumer-group".to_string(),
        msg_backlog: lag.and_then(|v| v.get("totalLag")).and_then(|v| v.as_i64()).unwrap_or(0),
        msg_rate_out: 0.0,
        msg_throughput_out: 0.0,
        consumers: Vec::new(),
        topics: Vec::new(),
        online_members: None,
        consumer_group_type: None,
        message_model: None,
        backlog_unavailable: None,
    })
}

fn rocketmq_subscription_from_group(group: &serde_json::Value) -> SubscriptionInfo {
    let group_id = group.get("groupId").and_then(|v| v.as_str()).unwrap_or_default();
    // Match agent classify: missing dump → UNKNOWN, not silent NORMAL (FIFO hide risk).
    let group_type = group.get("groupType").and_then(|v| v.as_str()).unwrap_or("UNKNOWN").to_string();
    let message_model = group.get("messageModel").and_then(|v| v.as_str()).map(String::from);
    let online_members = group.get("memberCount").and_then(|v| v.as_u64()).map(|v| v as u32);
    let topics = group
        .get("topics")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>())
        .unwrap_or_default();
    let lag_failed = group.get("totalLagFailed").and_then(|v| v.as_bool()).unwrap_or(false);
    let total_lag = group.get("totalLag").and_then(|v| v.as_i64());
    SubscriptionInfo {
        name: group_id.to_string(),
        sub_type: group_type.clone(),
        // Probe failure: keep 0 but set backlog_unavailable so topic-list UI shows "-".
        msg_backlog: total_lag.unwrap_or(0),
        msg_rate_out: 0.0,
        msg_throughput_out: 0.0,
        consumers: Vec::new(),
        topics,
        online_members,
        consumer_group_type: Some(group_type),
        message_model,
        backlog_unavailable: if lag_failed || (group.get("totalLag").is_some() && total_lag.is_none()) {
            Some(true)
        } else {
            None
        },
    }
}

/// Fail fast on an unreachable messaging endpoint before starting the agent.
/// Optional management is deliberately left to the agent and may degrade independently.
pub(crate) async fn probe_before_connect(cfg: &MqAdminConfig, budget: Duration) -> Result<(), String> {
    validate_connection_config(cfg)?;
    let is_proxy = connection_mode(cfg) == "proxy";
    let target = if is_proxy {
        cfg.connect_override
            .as_ref()
            .map(|endpoint| {
                if endpoint.host.contains(':') {
                    format!("[{}]:{}", endpoint.host, endpoint.port)
                } else {
                    format!("{}:{}", endpoint.host, endpoint.port)
                }
            })
            .unwrap_or_else(|| extra_str(&cfg.extra, "proxyEndpoint").unwrap_or("").to_string())
    } else {
        namesrv_addr(cfg)
    };
    let result = if let Some(proxy) = &cfg.socks_proxy {
        probe_namesrv_via_socks5(&target, proxy, budget).await
    } else {
        probe_namesrv_tcp(&target, budget).await
    };
    result.map_err(|error| {
        if is_proxy {
            error.replace("NameServer", "Proxy").replace("namesrv_addr", "proxyEndpoint")
        } else {
            error
        }
    })
}

async fn probe_namesrv_via_socks5(
    namesrv: &str,
    proxy: &crate::mq::config::MqSocksProxy,
    budget: Duration,
) -> Result<(), String> {
    let targets: Vec<String> =
        namesrv.split(';').map(str::trim).filter(|part| !part.is_empty()).map(str::to_string).collect();
    if targets.is_empty() {
        return Err("RocketMQ namesrv_addr is empty".to_string());
    }

    let deadline = tokio::time::Instant::now() + budget;
    let per_attempt =
        if targets.len() <= 1 { budget } else { (budget / targets.len() as u32).max(Duration::from_millis(500)) };
    let mut last_error = String::new();
    for target in targets {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let (host, port) = match parse_namesrv_target(&target) {
            Ok(endpoint) => endpoint,
            Err(error) => {
                last_error = error;
                continue;
            }
        };
        let attempt = remaining.min(per_attempt);
        match timeout(
            attempt,
            crate::db::proxy_tunnel::connect_via_socks5_proxy(
                &proxy.host,
                proxy.port,
                &proxy.username,
                &proxy.password,
                &host,
                port,
            ),
        )
        .await
        {
            Ok(Ok(_stream)) => return Ok(()),
            Ok(Err(error)) => {
                last_error = format!("Cannot reach RocketMQ NameServer {target} through SOCKS5 proxy: {error}");
            }
            Err(_) => {
                last_error = format!(
                    "RocketMQ NameServer {target} connect through SOCKS5 proxy timed out after {}ms",
                    attempt.as_millis()
                );
            }
        }
    }
    Err(if last_error.is_empty() {
        format!("RocketMQ NameServer connect through SOCKS5 proxy timed out after {}s", budget.as_secs())
    } else {
        last_error
    })
}

fn parse_namesrv_target(target: &str) -> Result<(String, u16), String> {
    let target = target.trim();
    let (host, port) = if let Some(rest) = target.strip_prefix('[') {
        let (host, port) =
            rest.split_once("]:").ok_or_else(|| format!("RocketMQ NameServer address '{target}' is invalid"))?;
        (host, port)
    } else {
        target.rsplit_once(':').ok_or_else(|| format!("RocketMQ NameServer address '{target}' is invalid"))?
    };
    if host.trim().is_empty() {
        return Err(format!("RocketMQ NameServer address '{target}' is invalid"));
    }
    let port = port
        .trim()
        .parse::<u16>()
        .map_err(|_| format!("RocketMQ NameServer address '{target}' has an invalid port"))?;
    Ok((host.trim().to_string(), port))
}

/// Probe NameServer addresses so connect fails before spawning the JVM agent.
/// Tries each `;`-separated host (and each resolved IP) within the shared budget,
/// matching RocketMQ client HA behavior instead of failing on the first dead node.
async fn probe_namesrv_tcp(namesrv: &str, budget: Duration) -> Result<(), String> {
    let hosts: Vec<String> =
        namesrv.split(';').map(str::trim).filter(|part| !part.is_empty()).map(str::to_string).collect();
    if hosts.is_empty() {
        return Err("RocketMQ namesrv_addr is empty".to_string());
    }

    let deadline = tokio::time::Instant::now() + budget;
    // Multi-NS HA: share budget across hosts so a blackholed first node leaves time for later ones.
    // Floor 500ms; no hard 3s cap so Advanced connect timeout can raise the per-host attempt.
    let per_attempt =
        if hosts.len() <= 1 { budget } else { (budget / hosts.len() as u32).max(Duration::from_millis(500)) };
    let mut last_error = String::new();
    for host in &hosts {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        // DNS resolution is blocking; keep it off the async runtime.
        let host_for_resolve = host.clone();
        let addrs = match tokio::task::spawn_blocking(move || {
            host_for_resolve
                .to_socket_addrs()
                .map(|iter| iter.collect::<Vec<_>>())
                .map_err(|e| format!("RocketMQ NameServer address '{host_for_resolve}' is invalid: {e}"))
        })
        .await
        {
            Ok(Ok(addrs)) => addrs,
            Ok(Err(e)) => {
                last_error = e;
                continue;
            }
            Err(e) => {
                last_error = format!("RocketMQ NameServer resolve task failed: {e}");
                continue;
            }
        };
        if addrs.is_empty() {
            last_error = format!("RocketMQ NameServer address '{host}' did not resolve");
            continue;
        }
        for addr in addrs {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let attempt = remaining.min(per_attempt);
            match timeout(attempt, TcpStream::connect(addr)).await {
                Ok(Ok(_stream)) => return Ok(()),
                Ok(Err(e)) => {
                    last_error = format!("Cannot reach RocketMQ NameServer {host}: {e}");
                }
                Err(_) => {
                    last_error =
                        format!("RocketMQ NameServer {host} connect timed out after {}ms", attempt.as_millis());
                }
            }
        }
    }
    Err(if last_error.is_empty() {
        format!("RocketMQ NameServer connect timed out after {}s", budget.as_secs())
    } else {
        last_error
    })
}

fn peeked_message_from_agent_json(idx: usize, message: &serde_json::Value) -> PeekedMessage {
    let mut properties = HashMap::new();
    if let Some(partition) = message.get("partition").and_then(|v| v.as_i64()) {
        properties.insert("partition".to_string(), partition.to_string());
    }
    // RocketMQ MsgId lives in messageId; queue offset is a separate field used by DLQ/topic peek UIs.
    if let Some(offset) = message.get("offset").and_then(|v| v.as_i64()) {
        properties.insert("offset".to_string(), offset.to_string());
    }
    if let Some(tag) = message.get("tag").and_then(|v| v.as_str()) {
        if !tag.is_empty() {
            properties.insert("tag".to_string(), tag.to_string());
        }
    }
    PeekedMessage {
        position: (idx + 1) as u32,
        message_id: message.get("messageId").and_then(|v| v.as_str()).map(String::from),
        key: message.get("key").and_then(|v| v.as_str()).map(String::from),
        publish_time: message.get("timestamp").and_then(|v| v.as_i64()).map(|v| v.to_string()),
        event_time: None,
        exchange: None,
        redelivered: None,
        properties,
        headers: message
            .get("headers")
            .and_then(|v| v.as_object())
            .map(|obj| obj.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect())
            .unwrap_or_default(),
        payload_base64: message.get("payloadBase64").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        payload_text: message.get("payloadText").and_then(|v| v.as_str()).map(String::from),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mq::auth::MqAuth;
    use crate::mq::config::MqSocksProxy;
    use crate::mq::types::MqSystemKind;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn rocketmq_config(extra: serde_json::Value, auth: MqAuth) -> MqAdminConfig {
        MqAdminConfig {
            system_kind: MqSystemKind::RocketMq,
            admin_url: String::new(),
            auth,
            management_auth: None,
            tls_skip_verify: false,
            tls: None,
            pinned_version: None,
            token_signing: None,
            connect_override: None,
            management_connect_override: None,
            socks_proxy: None,
            query_timeout_secs: crate::mq::config::DEFAULT_MQ_QUERY_TIMEOUT_SECS,
            connect_timeout_secs: crate::mq::config::DEFAULT_MQ_CONNECT_TIMEOUT_SECS,
            extra,
        }
    }

    async fn recovery_admin(proxy: bool) -> (RocketMqAdmin, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("agent.py");
        let calls = dir.path().join("calls.txt");
        std::fs::write(
            &script,
            r#"import json, os, sys, time

reconnected = os.path.exists(sys.argv[1])
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    with open(sys.argv[1], "a") as calls:
        calls.write(method + "\n")
    reply = {"jsonrpc": "2.0", "id": request["id"], "result": {}}
    if method == "handshake":
        reply["result"] = {"capabilities": ["rocketmq_proxy_grpc"]}
    if method == "connect":
        reply["result"] = {"channels": {"management": {"status": "degraded" if reconnected else "ready"}}}
    if method in ("mq_create_topic", "mq_get_topic_route"):
        time.sleep(30)
    if method == "mq_delete_topic":
        sys.exit(1)
    if method == "mq_get_topic_config":
        del reply["result"]
        reply["error"] = {"code": -1, "message": "Topic authorization failed"}
    if method == "mq_list_topics":
        reply["result"] = {"topics": [{"name": "orders"}]}
    print(json.dumps(reply), flush=True)
"#,
        )
        .unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        let launch = AgentLaunchSpec::new(python)
            .with_args([script.to_string_lossy().to_string(), calls.to_string_lossy().to_string()]);
        let mut cfg = rocketmq_config(
            serde_json::json!({
                "namesrvAddr": "broker:9876",
                "connectionMode": if proxy { "proxy" } else { "remoting" },
                "proxyEndpoint": "broker:8081",
                "managementEnabled": true
            }),
            MqAuth::None,
        );
        cfg.query_timeout_secs = 1;
        (RocketMqAdmin::new(cfg, launch).await.unwrap(), dir)
    }

    async fn recovered_topics(admin: &RocketMqAdmin) {
        let ns = NamespaceRef { tenant: "_flat_mq".into(), namespace: "_flat_mq".into() };
        let topics = admin.list_topics(&ns, ListTopicsOpts::default()).await.unwrap();
        assert_eq!(topics[0].name, "orders");
    }

    #[tokio::test]
    async fn rocketmq_recovers_once_for_concurrent_topic_reads_after_timeout() {
        let (admin, dir) = recovery_admin(false).await;
        let topic = TopicRef { topic: "events".into(), ..Default::default() };
        let error = admin.create_topic(&topic, None).await.unwrap_err();
        assert!(error.contains("timed out"), "{error}");

        tokio::join!(recovered_topics(&admin), recovered_topics(&admin));

        let calls = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
        assert_eq!(
            calls.lines().collect::<Vec<_>>(),
            ["handshake", "connect", "mq_create_topic", "handshake", "connect", "mq_list_topics", "mq_list_topics"]
        );
    }

    #[tokio::test]
    async fn rocketmq_rechecks_proxy_capabilities_after_process_exit() {
        let (admin, dir) = recovery_admin(true).await;
        let topic = TopicRef { topic: "events".into(), ..Default::default() };
        assert!(admin.capabilities().supports_delete_topic);
        admin.delete_topic(&topic, false).await.unwrap_err();

        let error = admin.delete_topic(&topic, false).await.unwrap_err();

        assert!(error.contains("unsupported by the active channels"), "{error}");
        assert!(!admin.capabilities().supports_delete_topic);
        let calls = std::fs::read_to_string(dir.path().join("calls.txt")).unwrap();
        assert_eq!(
            calls.lines().collect::<Vec<_>>(),
            ["handshake", "connect", "mq_delete_topic", "handshake", "connect"]
        );
    }

    #[tokio::test]
    async fn rocketmq_keeps_client_after_business_error_but_replaces_abandoned_reader() {
        let (admin, dir) = recovery_admin(false).await;
        let topic = TopicRef { topic: "events".into(), ..Default::default() };
        let error = admin.get_topic_internal_stats(&topic).await.unwrap_err();
        assert!(error.contains("authorization failed"), "{error}");
        recovered_topics(&admin).await;
        let calls = dir.path().join("calls.txt");
        assert_eq!(std::fs::read_to_string(&calls).unwrap().lines().filter(|line| *line == "connect").count(), 1);

        let canceled = timeout(Duration::from_millis(100), admin.get_topic_route(&topic)).await;
        assert!(canceled.is_err());
        admin.test_connection().await.unwrap();
        recovered_topics(&admin).await;

        let calls = std::fs::read_to_string(calls).unwrap();
        assert_eq!(calls.lines().filter(|line| *line == "connect").count(), 2);
        assert_eq!(calls.lines().filter(|line| *line == "test_connection").count(), 1);
    }

    #[tokio::test]
    async fn rocketmq_proxy_official_agent_integration() {
        if std::env::var("ROCKETMQ_PROXY_INTEGRATION").as_deref() != Ok("1") {
            return;
        }
        let program = std::env::var("DBX_ROCKETMQ_AGENT_PATH").expect("DBX_ROCKETMQ_AGENT_PATH is required");
        let endpoint = std::env::var("ROCKETMQ_PROXY_ENDPOINT").unwrap_or_else(|_| "127.0.0.1:18081".into());
        let topic = std::env::var("ROCKETMQ_PROXY_TOPIC").unwrap_or_else(|_| "DBX_PROXY_TEST".into());
        for management in [false, true] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let management_endpoint = listener.local_addr().unwrap().to_string();
            let blackhole = tokio::spawn(async move {
                let mut streams = Vec::new();
                while let Ok((stream, _)) = listener.accept().await {
                    streams.push(stream);
                }
            });
            let mut cfg = rocketmq_config(
                serde_json::json!({
                    "connectionMode": "proxy", "proxyEndpoint": endpoint, "proxyTls": false,
                    "managementEnabled": management,
                    "namesrvAddr": if management { management_endpoint.as_str() } else { "" }
                }),
                MqAuth::None,
            );
            cfg.connect_timeout_secs = 10;
            cfg.query_timeout_secs = 1;
            let budget = cfg.adapter_connect_timeout();
            let admin = timeout(budget, RocketMqAdmin::new(cfg, AgentLaunchSpec::new(&program)))
                .await
                .expect("Rust outer connection deadline exceeded")
                .expect("Proxy connect");
            let info = admin.test_connection().await.expect("Proxy test_connection");
            assert!(info.capabilities.supports_send_message);
            assert!(!info.capabilities.supports_list_topics);
            assert_eq!(
                serde_json::to_value(admin.capabilities()).unwrap(),
                serde_json::to_value(info.capabilities).unwrap()
            );
            assert_eq!(info.extra["channels"]["messaging"]["status"], "ready");
            assert_eq!(
                info.extra["channels"]["management"]["status"],
                if management { "degraded" } else { "disabled" }
            );
            let request: SendMessageRequest = serde_json::from_value(serde_json::json!({
                "topic": topic, "payloadBase64": "UnVzdCBQcm94eSBpbnRlZ3JhdGlvbg=="
            }))
            .unwrap();
            let result = admin.send_message(request).await.expect("Proxy ordinary send");
            assert_eq!(result.topic, topic);
            assert!(
                serde_json::to_value(result).unwrap().get("partition").is_none(),
                "Proxy must not invent its selected queue"
            );
            blackhole.abort();
        }
    }

    #[test]
    fn proxy_connection_contract_defaults_and_logical_endpoint() {
        let legacy = rocketmq_config(serde_json::json!({}), MqAuth::None);
        let params = build_connection_params(&legacy);
        assert_eq!(params["connection_mode"], "remoting");
        assert_eq!(params["proxy_tls"], true);
        assert_eq!(params["management_enabled"], false);
        let mut proxy = rocketmq_config(
            serde_json::json!({
                "connectionMode": "proxy", "proxyEndpoint": "proxy.internal:8081"
            }),
            MqAuth::None,
        );
        proxy.connect_override = Some(crate::mq::config::MqConnectOverride { host: "127.0.0.1".into(), port: 32100 });
        let params = build_connection_params(&proxy);
        assert_eq!(params["proxy_endpoint"], "proxy.internal:8081");
        assert_eq!(params["proxy_dial_endpoint"], "127.0.0.1:32100");
    }

    #[test]
    fn proxy_requires_agent_handshake_capability() {
        let proxy = rocketmq_config(serde_json::json!({ "connectionMode": "proxy" }), MqAuth::None);
        assert!(validate_handshake(&proxy, &serde_json::json!({})).unwrap_err().contains("upgrade"));
        assert!(validate_handshake(&proxy, &serde_json::json!({ "capabilities": ["rocketmq_proxy_grpc"] })).is_ok());
        let legacy = rocketmq_config(serde_json::json!({}), MqAuth::None);
        assert!(validate_handshake(&legacy, &serde_json::json!({})).is_ok());
    }

    #[test]
    fn proxy_channels_disable_management_and_preserve_send() {
        let cfg = rocketmq_config(serde_json::json!({ "connectionMode": "proxy" }), MqAuth::None);
        let info = cluster_info_for_config(
            &cfg,
            &serde_json::json!({
                "channels": { "messaging": { "status": "ready" }, "management": { "status": "disabled" } },
                "capabilities": { "supportsSendMessage": true, "supportsListTopics": false }
            }),
        )
        .unwrap();
        assert!(info.capabilities.supports_send_message);
        assert!(!info.capabilities.supports_list_topics);
        assert!(!info.capabilities.supports_peek_messages);
        assert!(!info.capabilities.supports_subscriptions);
        assert_eq!(info.extra["channels"]["management"]["status"], "disabled");
        assert!(ensure_operation_supported(&cfg, info.capabilities, "mq_list_topics", &serde_json::json!({})).is_err());
        assert!(ensure_operation_supported(&cfg, info.capabilities, "mq_send_message", &serde_json::json!({})).is_ok());
        assert!(ensure_operation_supported(
            &cfg,
            info.capabilities,
            "mq_send_message",
            &serde_json::json!({ "partition": 0 })
        )
        .is_err());
    }

    #[test]
    fn proxy_degraded_management_never_restores_admin_from_reported_flags() {
        let cfg = rocketmq_config(
            serde_json::json!({
                "connectionMode": "proxy", "managementEnabled": true
            }),
            MqAuth::None,
        );
        let result = serde_json::json!({
            "channels": { "messaging": { "status": "ready" }, "management": { "status": "degraded", "error": "unreachable" } },
            "capabilities": { "supportsSendMessage": true, "supportsListTopics": true, "supportsPeekMessages": true }
        });
        let info = cluster_info_for_config(&cfg, &result).unwrap();
        assert!(info.capabilities.supports_send_message);
        assert!(!info.capabilities.supports_list_topics);
        assert!(!info.capabilities.supports_broker_admin);
        assert_eq!(info.extra["channels"], result["channels"]);
        for method in [
            "mq_peek_messages",
            "mq_query_message_by_key",
            "mq_query_message_trace",
            "mq_list_consumer_groups",
            "mq_describe_cluster",
            "mq_list_producers",
            "mq_delete_topic",
        ] {
            assert!(
                ensure_operation_supported(&cfg, info.capabilities, method, &serde_json::json!({})).is_err(),
                "{method}"
            );
        }
    }

    #[test]
    fn proxy_ready_management_uses_actual_agent_capabilities() {
        let cfg = rocketmq_config(
            serde_json::json!({
                "connectionMode": "proxy", "managementEnabled": true
            }),
            MqAuth::None,
        );
        let info = cluster_info_for_config(&cfg, &serde_json::json!({
            "channels": { "management": { "status": "ready" } },
            "capabilities": { "supportsListTopics": true, "supportsMessageQuery": false, "supportsProducerListing": false }
        })).unwrap();
        assert!(info.capabilities.supports_list_topics);
        assert!(!info.capabilities.supports_message_query);
        assert!(!info.capabilities.supports_producer_listing);
    }

    #[test]
    fn proxy_validation_accepts_no_nameserver_and_rejects_invalid_modes_or_endpoints() {
        let cfg = rocketmq_config(
            serde_json::json!({ "connectionMode": "proxy", "proxyEndpoint": "proxy.internal:8081" }),
            MqAuth::None,
        );
        assert!(validate_connection_config(&cfg).is_ok());
        for extra in [
            serde_json::json!({ "connectionMode": "grpc" }),
            serde_json::json!({ "connectionMode": "proxy" }),
            serde_json::json!({ "connectionMode": "proxy", "proxyEndpoint": "https://proxy:8081" }),
            serde_json::json!({ "connectionMode": "proxy", "proxyEndpoint": "proxy:0" }),
        ] {
            assert!(validate_connection_config(&rocketmq_config(extra, MqAuth::None)).is_err());
        }
    }

    #[test]
    fn legacy_capability_fields_default_true_when_missing() {
        let mut value = serde_json::to_value(ROCKETMQ_CAPABILITIES).unwrap();
        for key in [
            "supportsListTopics",
            "supportsCreateTopic",
            "supportsDeleteTopic",
            "supportsTopicStats",
            "supportsBrokerAdmin",
            "supportsProducerListing",
        ] {
            value.as_object_mut().unwrap().remove(key);
        }
        let caps: MqCapabilities = serde_json::from_value(value).unwrap();
        assert!(caps.supports_list_topics && caps.supports_create_topic && caps.supports_delete_topic);
        assert!(caps.supports_topic_stats && caps.supports_broker_admin && caps.supports_producer_listing);
    }

    #[tokio::test]
    async fn proxy_probe_dials_proxy_without_nameserver() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let cfg = rocketmq_config(
            serde_json::json!({
                "connectionMode": "proxy", "proxyEndpoint": listener.local_addr().unwrap().to_string()
            }),
            MqAuth::None,
        );
        probe_before_connect(&cfg, Duration::from_secs(1)).await.unwrap();
    }

    #[tokio::test]
    async fn proxy_probe_uses_dial_override_without_rewriting_tls_endpoint() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let cfg = rocketmq_config(
            serde_json::json!({
                "connectionMode": "proxy", "proxyEndpoint": "unresolvable.invalid:8081", "proxyTls": true,
                "namesrvAddr": "unresolvable.invalid:9876", "managementEnabled": true
            }),
            MqAuth::None,
        )
        .with_connect_override("127.0.0.1", listener.local_addr().unwrap().port());
        probe_before_connect(&cfg, Duration::from_secs(1)).await.unwrap();
        let params = build_connection_params(&cfg);
        assert_eq!(params["proxy_endpoint"], "unresolvable.invalid:8081");
        assert_eq!(params["proxy_tls"], true);
    }

    #[tokio::test]
    async fn probe_namesrv_rejects_empty_address_list() {
        let err = probe_namesrv_tcp(" ; ; ", Duration::from_millis(200)).await.expect_err("empty");
        assert!(err.contains("empty"), "{err}");
    }

    #[tokio::test]
    async fn probe_namesrv_uses_socks_proxy_for_logical_target() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let proxy_port = listener.local_addr().unwrap().port();
        let (target_tx, target_rx) = tokio::sync::oneshot::channel();
        let proxy_task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut greeting = [0_u8; 3];
            stream.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [0x05, 0x01, 0x00]);
            stream.write_all(&[0x05, 0x00]).await.unwrap();

            let mut request = [0_u8; 10];
            stream.read_exact(&mut request).await.unwrap();
            assert_eq!(&request[..4], &[0x05, 0x01, 0x00, 0x01]);
            let host = std::net::Ipv4Addr::new(request[4], request[5], request[6], request[7]).to_string();
            let port = u16::from_be_bytes([request[8], request[9]]);
            let _ = target_tx.send((host, port));
            stream.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await.unwrap();
        });

        let mut cfg = rocketmq_config(serde_json::json!({ "namesrvAddr": "172.19.191.166:9876" }), MqAuth::None);
        cfg.socks_proxy = Some(MqSocksProxy {
            host: "127.0.0.1".to_string(),
            port: proxy_port,
            username: String::new(),
            password: String::new(),
        });

        probe_before_connect(&cfg, Duration::from_secs(2)).await.unwrap();

        assert_eq!(target_rx.await.unwrap(), ("172.19.191.166".to_string(), 9876));
        proxy_task.await.unwrap();
    }

    #[test]
    fn connection_params_map_namesrv_and_acl_credentials() {
        let cfg = rocketmq_config(
            serde_json::json!({
                "namesrvAddr": "127.0.0.1:9876",
                "clusterName": "DefaultCluster"
            }),
            MqAuth::Basic { username: "rocket".to_string(), password: "secret".to_string() },
        );

        let params = build_connection_params(&cfg);

        assert_eq!(params.get("namesrv_addr").and_then(|v| v.as_str()), Some("127.0.0.1:9876"));
        assert_eq!(params.get("cluster_name").and_then(|v| v.as_str()), Some("DefaultCluster"));
        assert_eq!(params.get("access_key").and_then(|v| v.as_str()), Some("rocket"));
        assert_eq!(params.get("secret_key").and_then(|v| v.as_str()), Some("secret"));
        assert_eq!(params.get("request_timeout_ms").and_then(|v| v.as_u64()), Some(30_000));
        assert_eq!(
            params.get("connect_timeout_ms").and_then(|v| v.as_u64()),
            Some(crate::mq::config::DEFAULT_MQ_CONNECT_TIMEOUT_SECS.saturating_mul(1000).max(1_000))
        );
    }

    #[test]
    fn connection_params_respect_explicit_auth_including_none_and_empty_basic() {
        for (auth, expected_ak, expected_sk) in [
            (MqAuth::None, "", ""),
            (MqAuth::Basic { username: String::new(), password: String::new() }, "", ""),
            (MqAuth::Basic { username: "auth-ak".into(), password: "auth-sk".into() }, "auth-ak", "auth-sk"),
        ] {
            let cfg = rocketmq_config(serde_json::json!({ "accessKey": "stale-ak", "secretKey": "stale-sk" }), auth);
            let params = build_connection_params(&cfg);
            assert_eq!(params["access_key"], expected_ak);
            assert_eq!(params["secret_key"], expected_sk);
        }
    }

    #[test]
    fn connection_params_follow_advanced_timeouts() {
        let mut cfg = rocketmq_config(serde_json::json!({ "namesrvAddr": "127.0.0.1:9876" }), MqAuth::None);
        cfg.query_timeout_secs = 120;
        cfg.connect_timeout_secs = 15;

        let params = build_connection_params(&cfg);
        assert_eq!(params.get("request_timeout_ms").and_then(|v| v.as_u64()), Some(120_000));
        assert_eq!(params.get("connect_timeout_ms").and_then(|v| v.as_u64()), Some(15_000));
    }

    #[test]
    fn connection_params_include_runtime_socks_proxy() {
        let mut cfg = rocketmq_config(serde_json::json!({ "namesrvAddr": "mq.internal:9876" }), MqAuth::None);
        cfg.socks_proxy = Some(MqSocksProxy {
            host: "127.0.0.1".to_string(),
            port: 41080,
            username: "proxy-user".to_string(),
            password: "proxy-secret".to_string(),
        });

        let params = build_connection_params(&cfg);

        assert_eq!(params.pointer("/socks_proxy/host").and_then(|v| v.as_str()), Some("127.0.0.1"));
        assert_eq!(params.pointer("/socks_proxy/port").and_then(|v| v.as_u64()), Some(41080));
        assert_eq!(params.pointer("/socks_proxy/username").and_then(|v| v.as_str()), Some("proxy-user"));
        assert_eq!(params.pointer("/socks_proxy/password").and_then(|v| v.as_str()), Some("proxy-secret"));
    }

    #[test]
    fn parse_namesrv_target_accepts_ipv4_domain_and_ipv6() {
        assert_eq!(parse_namesrv_target("172.19.191.166:9876").unwrap(), ("172.19.191.166".to_string(), 9876));
        assert_eq!(parse_namesrv_target("mq.internal:9876").unwrap(), ("mq.internal".to_string(), 9876));
        assert_eq!(parse_namesrv_target("[2001:db8::1]:9876").unwrap(), ("2001:db8::1".to_string(), 9876));
    }

    #[test]
    fn reset_cursor_params_preserve_timestamp_position() {
        let topic = TopicRef {
            tenant: "_flat_mq".to_string(),
            namespace: "_flat_mq".to_string(),
            topic: "events".to_string(),
            persistent: true,
            partitioned: None,
            message_type: None,
            ..TopicRef::default()
        };

        let params = reset_cursor_params(&topic, "group-a", ResetPosition::Timestamp { timestamp_ms: 1710000000000 })
            .expect("timestamp reset should be supported");

        assert_eq!(params.get("groupId").and_then(|v| v.as_str()), Some("group-a"));
        assert_eq!(params.get("position").and_then(|v| v.as_str()), Some("timestamp"));
    }

    #[test]
    fn reset_cursor_params_rejects_kafka_partition_offsets() {
        let topic = TopicRef {
            tenant: "_rocketmq".to_string(),
            namespace: "default".to_string(),
            topic: "events".to_string(),
            persistent: true,
            partitioned: None,
            message_type: None,
            ..TopicRef::default()
        };

        let error = reset_cursor_params(&topic, "group-a", ResetPosition::PartitionOffset { partition: 0, offset: 9 })
            .expect_err("RocketMQ must not reinterpret Kafka partition offsets");
        assert!(error.contains("Kafka partition offset"));
    }

    #[test]
    fn rocketmq_subscription_for_topic_includes_offline_group_with_committed_offsets() {
        let desc = serde_json::json!({ "groupId": "orders-service", "members": [] });
        let lag = serde_json::json!({
            "totalLag": 7,
            "partitions": [{ "partition": 0, "currentOffset": 3, "endOffset": 10, "lag": 7 }]
        });

        let sub = rocketmq_subscription_for_topic("orders-service", "orders", &desc, Some(&lag))
            .expect("committed offsets should make an inactive group visible");

        assert_eq!(sub.name, "orders-service");
        assert_eq!(sub.msg_backlog, 7);
    }

    #[test]
    fn rocketmq_subscription_from_group_marks_failed_lag_unavailable() {
        let group = serde_json::json!({
            "groupId": "lag-fail",
            "groupType": "NORMAL",
            "totalLagFailed": true
        });
        let sub = rocketmq_subscription_from_group(&group);
        assert_eq!(sub.msg_backlog, 0);
        assert_eq!(sub.backlog_unavailable, Some(true));
    }

    #[test]
    fn rocketmq_subscription_from_group_defaults_missing_type_to_unknown() {
        let group = serde_json::json!({ "groupId": "no-type" });
        let sub = rocketmq_subscription_from_group(&group);
        assert_eq!(sub.sub_type, "UNKNOWN");
        assert_eq!(sub.consumer_group_type.as_deref(), Some("UNKNOWN"));
    }

    #[test]
    fn rocketmq_subscription_from_group_maps_offline_topic_consumer() {
        let group = serde_json::json!({
            "groupId": "cs-pt-test-group",
            "groupType": "NORMAL",
            "messageModel": "CLUSTERING",
            "memberCount": 0,
            "topics": ["CS-PT"]
        });

        let sub = rocketmq_subscription_from_group(&group);

        assert_eq!(sub.name, "cs-pt-test-group");
        assert_eq!(sub.sub_type, "NORMAL");
        assert_eq!(sub.consumer_group_type.as_deref(), Some("NORMAL"));
        assert_eq!(sub.message_model.as_deref(), Some("CLUSTERING"));
        assert_eq!(sub.online_members, Some(0));
    }

    #[test]
    fn topic_infos_from_agent_list_response_parses_full_catalog() {
        let topics: Vec<serde_json::Value> = (0..341)
            .map(|i| serde_json::json!({ "name": format!("topic-{i}"), "partitions": 4, "messageType": "UNSPECIFIED" }))
            .collect();
        let response = serde_json::json!({ "topics": topics, "total": 341, "offset": 0, "limit": i32::MAX });
        let parsed = topic_infos_from_agent_list_response(&response);
        assert_eq!(parsed.len(), 341);
        assert_eq!(agent_list_total(&response, parsed.len()), 341);
        assert_eq!(parsed.first().map(|t| t.name.as_str()), Some("topic-0"));
        assert_eq!(parsed.last().map(|t| t.name.as_str()), Some("topic-340"));
        assert_eq!(parsed[0].message_type.as_deref(), Some("UNSPECIFIED"));
    }

    #[test]
    fn agent_list_total_detects_truncated_first_page() {
        let page: Vec<serde_json::Value> =
            (0..200).map(|i| serde_json::json!({ "name": format!("topic-{i}"), "partitions": 4 })).collect();
        let response = serde_json::json!({ "topics": page, "total": 338, "offset": 0, "limit": 200 });
        let parsed = topic_infos_from_agent_list_response(&response);
        assert_eq!(parsed.len(), 200);
        assert_eq!(agent_list_total(&response, parsed.len()), 338);
        assert!((parsed.len() as u64) < agent_list_total(&response, parsed.len()));
    }

    #[test]
    fn cluster_consumer_group_page_params_include_offset_and_enrichment() {
        let fast = rocketmq_cluster_consumer_group_page_params(0, false);
        assert_eq!(fast.get("limit").and_then(|value| value.as_i64()), Some(500));
        assert_eq!(fast.get("offset").and_then(|value| value.as_u64()), Some(0));
        assert_eq!(fast.get("enrich").and_then(|value| value.as_bool()), Some(false));

        let enriched = rocketmq_cluster_consumer_group_page_params(500, true);
        assert_eq!(enriched.get("offset").and_then(|value| value.as_u64()), Some(500));
        assert_eq!(enriched.get("enrich").and_then(|value| value.as_bool()), Some(true));
    }

    #[tokio::test]
    async fn topic_consumer_group_pagination_loads_list_and_enrich_pages() {
        let groups: Vec<serde_json::Value> = (1..=201)
            .map(|index| serde_json::json!({ "groupId": format!("group-{index:04}"), "groupType": "NORMAL" }))
            .collect();
        let total = groups.len();

        for enrich in [false, true] {
            let mut offsets = Vec::new();
            let subscriptions = collect_paginated_consumer_group_pages(|offset| {
                offsets.push(offset);
                let params = rocketmq_topic_consumer_group_page_params("orders", offset, enrich);
                assert_eq!(params.get("topic").and_then(|value| value.as_str()), Some("orders"));
                assert_eq!(params.get("limit").and_then(|value| value.as_i64()), Some(500));
                assert_eq!(params.get("offset").and_then(|value| value.as_u64()), Some(offset as u64));
                assert_eq!(params.get("enrich").and_then(|value| value.as_bool()), Some(enrich));
                assert_eq!(params.get("includeLag").and_then(|value| value.as_bool()), Some(true));

                let end = offset.saturating_add(200).min(total);
                let page = groups[offset..end].to_vec();
                async move { Ok(serde_json::json!({ "groups": page, "total": total })) }
            })
            .await
            .expect("topic consumer group pages should be collected");

            assert_eq!(offsets, vec![0, 200]);
            assert_eq!(subscriptions.len(), 201);
            assert_eq!(subscriptions[200].name, "group-0201");
        }
    }

    #[tokio::test]
    async fn consumer_group_pagination_loads_groups_after_first_page() {
        let groups: Vec<serde_json::Value> = (1..=1000)
            .map(|index| serde_json::json!({ "groupId": format!("group-{index:04}"), "groupType": "NORMAL" }))
            .chain(std::iter::once(serde_json::json!({
                "groupId": "z-target-group",
                "groupType": "NORMAL"
            })))
            .collect();
        let total = groups.len();
        let mut offsets = Vec::new();

        let subscriptions = collect_paginated_consumer_group_pages(|offset| {
            offsets.push(offset);
            let end = offset.saturating_add(CONSUMER_GROUP_LIST_PAGE_SIZE as usize).min(total);
            let page = groups[offset..end].to_vec();
            async move {
                Ok(serde_json::json!({
                    "groups": page,
                    "total": total,
                    "offset": offset,
                    "limit": CONSUMER_GROUP_LIST_PAGE_SIZE,
                }))
            }
        })
        .await
        .expect("all consumer group pages should be collected");

        assert_eq!(offsets, vec![0, 500, 1000]);
        assert_eq!(subscriptions.len(), 1001);
        assert_eq!(subscriptions[500].name, "group-0501");
        assert_eq!(subscriptions.last().map(|subscription| subscription.name.as_str()), Some("z-target-group"));
        let unique_names = subscriptions.iter().map(|subscription| subscription.name.as_str()).collect::<HashSet<_>>();
        assert_eq!(unique_names.len(), subscriptions.len());
    }

    #[tokio::test]
    async fn consumer_group_pagination_advances_by_actual_page_length() {
        let groups: Vec<serde_json::Value> = (1..=500)
            .map(|index| serde_json::json!({ "groupId": format!("group-{index:03}"), "groupType": "NORMAL" }))
            .chain(std::iter::once(serde_json::json!({
                "groupId": "z-target-group",
                "groupType": "NORMAL"
            })))
            .collect();
        let total = groups.len();
        let actual_page_size = 200usize;
        let mut offsets = Vec::new();

        let subscriptions = collect_paginated_consumer_group_pages(|offset| {
            offsets.push(offset);
            let end = offset.saturating_add(actual_page_size).min(total);
            let page = groups[offset..end].to_vec();
            async move {
                Ok(serde_json::json!({
                    "groups": page,
                    "total": total,
                    "offset": offset,
                    "limit": CONSUMER_GROUP_LIST_PAGE_SIZE,
                }))
            }
        })
        .await
        .expect("short agent pages should still be collected");

        assert_eq!(offsets, vec![0, 200, 400]);
        assert_eq!(subscriptions.len(), 501);
        assert_eq!(subscriptions.last().map(|subscription| subscription.name.as_str()), Some("z-target-group"));
    }

    #[tokio::test]
    async fn consumer_group_pagination_stops_on_empty_or_repeated_pages() {
        let first_page = vec![serde_json::json!({ "groupId": "group-1", "groupType": "NORMAL" })];
        let mut empty_page_calls = Vec::new();
        let subscriptions = collect_paginated_consumer_group_pages(|offset| {
            empty_page_calls.push(offset);
            let groups = if empty_page_calls.len() == 1 { first_page.clone() } else { Vec::new() };
            async move { Ok(serde_json::json!({ "groups": groups, "total": u64::MAX, "offset": offset })) }
        })
        .await
        .expect("an empty page should finish pagination");
        assert_eq!(empty_page_calls, vec![0, 1]);
        assert_eq!(subscriptions.len(), 1);

        let mut repeated_page_calls = Vec::new();
        let subscriptions = collect_paginated_consumer_group_pages(|offset| {
            repeated_page_calls.push(offset);
            let groups = first_page.clone();
            async move { Ok(serde_json::json!({ "groups": groups, "total": u64::MAX, "offset": offset })) }
        })
        .await
        .expect("a repeated page should finish pagination");
        assert_eq!(repeated_page_calls, vec![0, 1]);
        assert_eq!(subscriptions.len(), 1);
    }

    #[test]
    fn peeked_message_from_agent_json_maps_msg_id_tag_and_offset() {
        let message = serde_json::json!({
            "messageId": "0BC16699165C03B925DB8A404E2D****",
            "partition": 2,
            "offset": 15,
            "timestamp": 1710000000000_i64,
            "key": "order-1",
            "tag": "cs-pt-dlq-test",
            "headers": { "TAGS": "cs-pt-dlq-test" },
            "payloadBase64": "",
            "payloadText": "dlq message"
        });

        let peeked = peeked_message_from_agent_json(0, &message);

        assert_eq!(peeked.message_id.as_deref(), Some("0BC16699165C03B925DB8A404E2D****"));
        assert_eq!(peeked.key.as_deref(), Some("order-1"));
        assert_eq!(peeked.properties.get("partition").map(String::as_str), Some("2"));
        assert_eq!(peeked.properties.get("offset").map(String::as_str), Some("15"));
        assert_eq!(peeked.properties.get("tag").map(String::as_str), Some("cs-pt-dlq-test"));
        assert_eq!(peeked.publish_time.as_deref(), Some("1710000000000"));
    }

    #[test]
    fn cluster_info_from_agent_result_parses_acl_and_brokers() {
        let result = serde_json::json!({
            "ok": true,
            "clusterId": "DefaultCluster",
            "brokers": [{"brokerName": "broker-a"}],
            "aclEnabled": false
        });
        let info = super::cluster_info_from_agent_result(&result);
        assert_eq!(info.system_kind, MqSystemKind::RocketMq);
        assert!(!info.capabilities.supports_permissions);
        assert_eq!(info.extra.get("clusterId").and_then(|v| v.as_str()), Some("DefaultCluster"));
    }
}
