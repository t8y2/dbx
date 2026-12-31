//! The message queue admin port — the abstraction all MQ systems implement.
//!
//! Commands and routes program against this trait only; concrete systems
//! (Pulsar today, Kafka / RocketMQ later) live in `adapters/`.

use async_trait::async_trait;

use crate::mq::types::*;

/// Unified management interface for message queue systems.
#[async_trait]
pub trait MessageQueueAdmin: Send + Sync {
    /// Capability flags so the frontend can show/hide functionality.
    fn capabilities(&self) -> MqCapabilities;

    fn system_kind(&self) -> MqSystemKind;

    /// Connectivity test; returns cluster/version info.
    async fn test_connection(&self) -> Result<MqClusterInfo, String>;

    /// When true, the adapter's build path already validated connectivity (e.g.
    /// RocketMQ agent `connect` RPC). Callers may skip an immediate follow-up
    /// `test_connection` on first build, but should still test on cache reuse.
    fn build_includes_connect_test(&self) -> bool {
        false
    }

    // ---- Tenants ----
    async fn list_tenants(&self) -> Result<Vec<TenantInfo>, String>;
    async fn get_tenant(&self, name: &str) -> Result<TenantInfo, String>;
    async fn create_tenant(&self, name: &str, cfg: TenantConfig) -> Result<(), String>;
    async fn update_tenant(&self, name: &str, cfg: TenantConfig) -> Result<(), String>;
    async fn delete_tenant(&self, name: &str, force: bool) -> Result<(), String>;

    // ---- Namespaces ----
    async fn list_namespaces(&self, tenant: &str) -> Result<Vec<NamespaceInfo>, String>;
    async fn create_namespace(&self, ns: &NamespaceRef, cfg: NamespaceConfig) -> Result<(), String>;
    async fn delete_namespace(&self, ns: &NamespaceRef, force: bool) -> Result<(), String>;
    async fn get_namespace_policies(&self, ns: &NamespaceRef) -> Result<serde_json::Value, String>;

    // ---- Topics ----
    async fn list_topics(&self, ns: &NamespaceRef, opts: ListTopicsOpts) -> Result<Vec<TopicInfo>, String>;

    /// Bounded topic listing for providers that support server-side paging.
    /// The legacy unbounded method remains available for existing callers and
    /// providers whose native APIs already return small lists.
    async fn list_topics_page(
        &self,
        _ns: &NamespaceRef,
        _opts: ListTopicsOpts,
        _pagination: MqListPageRequest,
    ) -> Result<MqListPage<TopicInfo>, String> {
        Err("Paged topic listing is not supported by this MQ system".to_string())
    }

    async fn create_topic(&self, topic: &TopicRef, partitions: Option<u32>) -> Result<(), String>;

    /// Declare a queue with broker arguments (RabbitMQ). Argument values keep
    /// their JSON types: brokers reject e.g. a string `x-message-ttl`.
    async fn create_queue(
        &self,
        _topic: &TopicRef,
        _durable: bool,
        _arguments: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(), String> {
        Err("Queue arguments are not supported by this MQ system".to_string())
    }

    async fn delete_topic(&self, topic: &TopicRef, force: bool) -> Result<(), String>;
    async fn update_partitions(&self, topic: &TopicRef, partitions: u32) -> Result<(), String>;
    async fn get_topic_stats(&self, topic: &TopicRef) -> Result<TopicStats, String>;
    async fn get_topic_message_counts(
        &self,
        _topic_names: &[String],
    ) -> Result<std::collections::HashMap<String, u64>, String> {
        Err("Topic message estimates are not supported by this MQ system".to_string())
    }
    async fn get_topic_internal_stats(&self, topic: &TopicRef) -> Result<serde_json::Value, String>;

    async fn get_topic_route(&self, _topic: &TopicRef) -> Result<serde_json::Value, String> {
        Err("Topic route is not supported by this MQ system".to_string())
    }

    // ---- Exchanges / bindings (RabbitMQ) ----

    async fn list_exchanges(&self, _ns: &NamespaceRef) -> Result<Vec<MqExchangeInfo>, String> {
        Err("Exchanges are not supported by this MQ system".to_string())
    }

    async fn list_exchanges_page(
        &self,
        _ns: &NamespaceRef,
        _pagination: MqListPageRequest,
    ) -> Result<MqListPage<MqExchangeInfo>, String> {
        Err("Paged exchange listing is not supported by this MQ system".to_string())
    }

    async fn create_exchange(
        &self,
        _ns: &NamespaceRef,
        _name: &str,
        _exchange_type: &str,
        _durable: bool,
        _auto_delete: bool,
    ) -> Result<(), String> {
        Err("Exchanges are not supported by this MQ system".to_string())
    }

    async fn delete_exchange(&self, _ns: &NamespaceRef, _name: &str) -> Result<(), String> {
        Err("Exchanges are not supported by this MQ system".to_string())
    }

    async fn list_bindings(
        &self,
        _ns: &NamespaceRef,
        _exchange: Option<&str>,
        _queue: Option<&str>,
    ) -> Result<Vec<MqBindingInfo>, String> {
        Err("Bindings are not supported by this MQ system".to_string())
    }

    async fn bind_queue(&self, _ns: &NamespaceRef, _binding: &MqBindingInfo) -> Result<(), String> {
        Err("Bindings are not supported by this MQ system".to_string())
    }

    async fn unbind_queue(&self, _ns: &NamespaceRef, _binding: &MqBindingInfo) -> Result<(), String> {
        Err("Bindings are not supported by this MQ system".to_string())
    }

    // ---- Client connections / channels (RabbitMQ) ----

    async fn list_client_connections(&self, _ns: &NamespaceRef) -> Result<Vec<MqClientConnectionInfo>, String> {
        Err("Client connections are not supported by this MQ system".to_string())
    }

    async fn list_client_channels(
        &self,
        _ns: &NamespaceRef,
        _connection: Option<String>,
    ) -> Result<Vec<MqChannelInfo>, String> {
        Err("Client channels are not supported by this MQ system".to_string())
    }

    /// `reason` is shown to the disconnected client.
    async fn close_client_connection(
        &self,
        _ns: &NamespaceRef,
        _name: &str,
        _reason: Option<&str>,
    ) -> Result<(), String> {
        Err("Closing client connections is not supported by this MQ system".to_string())
    }

    async fn alter_topic_config(&self, _topic: &TopicRef, _configs: serde_json::Value) -> Result<(), String> {
        Err("Alter topic config is not supported by this MQ system".to_string())
    }

    async fn skip_topic_accumulation(&self, _topic: &TopicRef) -> Result<serde_json::Value, String> {
        Err("Skip topic accumulation is not supported by this MQ system".to_string())
    }

    async fn view_message(&self, _topic: &TopicRef, _msg_id: &str) -> Result<serde_json::Value, String> {
        Err("View message is not supported by this MQ system".to_string())
    }

    async fn query_messages_by_key(
        &self,
        _topic: &TopicRef,
        _key: &str,
        _begin: i64,
        _end: i64,
        _max_num: u32,
    ) -> Result<serde_json::Value, String> {
        Err("Message query is not supported by this MQ system".to_string())
    }

    async fn query_messages_by_topic(
        &self,
        _topic: &TopicRef,
        _begin: i64,
        _end: i64,
        _max_num: u32,
    ) -> Result<serde_json::Value, String> {
        Err("Message query is not supported by this MQ system".to_string())
    }

    async fn query_message_trace(
        &self,
        _msg_id: &str,
        _trace_topic: Option<&str>,
    ) -> Result<serde_json::Value, String> {
        Err("Message trace is not supported by this MQ system".to_string())
    }

    // ---- Subscriptions ----
    async fn list_subscriptions(&self, topic: &TopicRef) -> Result<Vec<SubscriptionInfo>, String>;

    /// Second-pass enrichment for subscription rows (e.g. RocketMQ online members/topics).
    /// Default reuses [`list_subscriptions`]; RocketMQ overrides with `enrich: true`.
    async fn enrich_subscriptions(&self, topic: &TopicRef) -> Result<Vec<SubscriptionInfo>, String> {
        self.list_subscriptions(topic).await
    }

    /// Kafka-only cluster-wide consumer group snapshot. Other MQ systems keep
    /// the default unsupported response instead of leaking Kafka concepts into
    /// their existing subscription APIs.
    async fn get_kafka_consumer_group_snapshot(&self) -> Result<KafkaConsumerGroupSnapshot, String> {
        Err("Kafka consumer group snapshots are not supported by this MQ system".to_string())
    }

    async fn create_subscription(&self, topic: &TopicRef, sub: &str, pos: ResetPosition) -> Result<(), String>;
    async fn delete_subscription(&self, topic: &TopicRef, sub: &str, force: bool) -> Result<(), String>;
    async fn skip_messages(&self, topic: &TopicRef, sub: &str, count: SkipCount) -> Result<(), String>;
    async fn reset_cursor(&self, topic: &TopicRef, sub: &str, pos: ResetPosition) -> Result<(), String>;
    async fn clear_backlog(&self, topic: &TopicRef, sub: &str) -> Result<(), String>;
    async fn peek_messages(
        &self,
        topic: &TopicRef,
        sub: &str,
        count: u32,
        options: PeekMessagesOptions,
    ) -> Result<PeekMessagesResult, String>;
    async fn expire_messages(&self, topic: &TopicRef, sub: &str, expire_seconds: i64) -> Result<(), String>;

    /// RocketMQ: read subscription group config from broker metadata.
    async fn get_consumer_group_config(&self, _group_id: &str) -> Result<serde_json::Value, String> {
        Err("Consumer group config is not supported by this MQ system".to_string())
    }

    /// RocketMQ: update subscription group config on brokers.
    async fn alter_consumer_group_config(&self, _group_id: &str, _config: serde_json::Value) -> Result<(), String> {
        Err("Consumer group config is not supported by this MQ system".to_string())
    }

    // ---- Producers / consumers (runtime, read from stats) ----
    async fn list_producers(&self, topic: &TopicRef) -> Result<Vec<ProducerInfo>, String>;
    async fn list_consumers(&self, topic: &TopicRef, sub: &str) -> Result<Vec<ConsumerInfo>, String>;
    /// Unload a topic (Pulsar has no per-connection kill; unload is the closest).
    async fn unload_topic(&self, topic: &TopicRef) -> Result<(), String>;

    // ---- Rate limits / quotas / retention ----
    async fn set_publish_rate(&self, scope: &PolicyScope, rate: PublishRate) -> Result<(), String>;
    async fn set_dispatch_rate(&self, scope: &PolicyScope, rate: DispatchRate) -> Result<(), String>;
    async fn set_subscribe_rate(&self, scope: &PolicyScope, rate: SubscribeRate) -> Result<(), String>;
    async fn set_backlog_quota(&self, scope: &PolicyScope, quota: BacklogQuota) -> Result<(), String>;
    async fn set_retention(&self, scope: &PolicyScope, retention: RetentionPolicy) -> Result<(), String>;
    async fn get_effective_policies(&self, scope: &PolicyScope) -> Result<serde_json::Value, String>;

    // ---- Permissions (who can produce / consume) ----
    async fn grant_permission(&self, scope: &PolicyScope, role: &str, actions: Vec<AuthAction>) -> Result<(), String>;
    async fn revoke_permission(&self, scope: &PolicyScope, role: &str) -> Result<(), String>;
    async fn list_permissions(&self, scope: &PolicyScope) -> Result<PermissionMap, String>;

    // ---- Monitoring ----
    async fn get_backlog(&self, topic: &TopicRef, sub: Option<&str>) -> Result<BacklogStats, String>;

    /// Cluster-level info for the Broker monitoring panel.
    async fn get_cluster_info(&self) -> Result<ClusterInfo, String> {
        Err("Cluster info is not supported by this MQ system".to_string())
    }

    async fn get_broker_config(&self, _broker_id: i32) -> Result<serde_json::Value, String> {
        Err("Broker configuration is not supported by this MQ system".to_string())
    }

    /// Escape hatch: proxy an arbitrary admin REST call. Covers any endpoint the
    /// typed methods do not.
    async fn raw_request(&self, req: MqRawRequest) -> Result<MqRawResponse, String>;

    // ---- Users & virtual-host permissions (RabbitMQ) ----

    async fn list_users(&self) -> Result<Vec<MqUserInfo>, String> {
        Err("User management is not supported by this MQ system".to_string())
    }

    async fn create_user(&self, _name: &str, _password: &str, _tags: Vec<String>) -> Result<(), String> {
        Err("User management is not supported by this MQ system".to_string())
    }

    async fn delete_user(&self, _name: &str) -> Result<(), String> {
        Err("User management is not supported by this MQ system".to_string())
    }

    async fn list_user_permissions(&self, _ns: &NamespaceRef) -> Result<Vec<MqVhostPermission>, String> {
        Err("User permissions are not supported by this MQ system".to_string())
    }

    async fn grant_user_permission(
        &self,
        _ns: &NamespaceRef,
        _user: &str,
        _configure: &str,
        _write: &str,
        _read: &str,
    ) -> Result<(), String> {
        Err("User permissions are not supported by this MQ system".to_string())
    }

    async fn revoke_user_permission(&self, _ns: &NamespaceRef, _user: &str) -> Result<(), String> {
        Err("User permissions are not supported by this MQ system".to_string())
    }

    // ---- Policies (RabbitMQ) ----

    async fn list_policies(&self, _ns: &NamespaceRef) -> Result<Vec<MqPolicyInfo>, String> {
        Err("Policies are not supported by this MQ system".to_string())
    }

    async fn set_policy(&self, _ns: &NamespaceRef, _policy: &MqPolicyInfo) -> Result<(), String> {
        Err("Policies are not supported by this MQ system".to_string())
    }

    async fn delete_policy(&self, _ns: &NamespaceRef, _name: &str) -> Result<(), String> {
        Err("Policies are not supported by this MQ system".to_string())
    }

    // ---- Cluster monitoring (RabbitMQ) ----

    /// Broker-wide queue totals and message rates.
    async fn get_overview(&self) -> Result<MqOverviewInfo, String> {
        Err("Cluster overview is not supported by this MQ system".to_string())
    }

    /// Cluster node listing with resource usage.
    async fn list_nodes(&self) -> Result<Vec<MqNodeInfo>, String> {
        Err("Cluster node monitoring is not supported by this MQ system".to_string())
    }

    // ---- Diagnostics (RabbitMQ) ----

    /// Run one broker health check. A failed check is a result, not an error.
    async fn health_check(&self, _check: &str, _port: Option<u16>) -> Result<serde_json::Value, String> {
        Err("Health checks are not supported by this MQ system".to_string())
    }

    /// Raft state of every member of a quorum queue.
    async fn get_quorum_status(&self, _topic: &TopicRef) -> Result<serde_json::Value, String> {
        Err("Quorum status is not supported by this MQ system".to_string())
    }

    async fn list_shovels(&self, _ns: &NamespaceRef) -> Result<Vec<serde_json::Value>, String> {
        Err("Shovels are not supported by this MQ system".to_string())
    }

    async fn list_federation_links(&self, _ns: &NamespaceRef) -> Result<Vec<serde_json::Value>, String> {
        Err("Federation is not supported by this MQ system".to_string())
    }

    /// Start moving the ready messages of one queue to another one in the same
    /// namespace. The move continues in the background.
    async fn move_messages(
        &self,
        _ns: &NamespaceRef,
        _source: &str,
        _destination: &str,
    ) -> Result<serde_json::Value, String> {
        Err("Moving messages is not supported by this MQ system".to_string())
    }

    // ---- Message production ----

    /// Produce a message to a topic. Adapters that do not support message
    /// production (e.g. admin-only systems) return an error by default.
    async fn send_message(&self, _req: SendMessageRequest) -> Result<SendMessageResponse, String> {
        Err("Message production is not supported by this MQ system".to_string())
    }
}
