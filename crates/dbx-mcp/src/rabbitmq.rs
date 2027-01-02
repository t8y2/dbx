//! RabbitMQ management tools: request types, argument validation and result
//! shaping. Authorization lives in `server.rs` (`run_rabbitmq_tool`) and the
//! `dbx-core` dispatch in `products.rs`.

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::server::ConnectionSelector;

const DEFAULT_LIMIT: u32 = 100;
const MAX_LIMIT: u32 = 500;
const ALL_VHOSTS: &str = "*";
/// AMQP sends names and routing keys as short strings.
const MAX_NAME_BYTES: usize = 255;
/// The reason travels in an AMQP short string next to the broker's own text.
const MAX_REASON_BYTES: usize = 200;
/// Queues named in one health check result.
#[cfg(feature = "mq-admin")]
const MAX_HEALTH_QUEUES: usize = 100;
const HEALTH_CHECKS: &[&str] = &[
    "alarms",
    "local_alarms",
    "virtual_hosts",
    "node_is_quorum_critical",
    "ready_to_serve_clients",
    "quorum_queues_without_leader",
    "port_listener",
];

/// How an operation uses the virtual host argument.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VhostArg {
    /// Broker-wide operation without a virtual host.
    None,
    /// Exactly one virtual host; blank means the connection default.
    One(Option<String>),
    /// Like `One`, but an explicit `*` lists every virtual host.
    OneOrAll(Option<String>),
}

impl VhostArg {
    /// The virtual host sent to the backend. The names `_rabbitmq` and
    /// `_flat_mq` are DBX markers that would silently fall back to the default,
    /// and so would a blank name. Any other name is used exactly as given.
    pub fn resolve(&self, configured: &str) -> Result<Option<String>, String> {
        let (requested, allow_all) = match self {
            Self::None => return Ok(None),
            Self::One(requested) => (requested, false),
            Self::OneOrAll(requested) => (requested, true),
        };
        let requested = optional_name("vhost", requested)?;
        let vhost = requested.as_deref().unwrap_or(configured);
        reject_path_segment("vhost", vhost)?;
        match vhost.trim() {
            ALL_VHOSTS if allow_all && requested.is_some() && vhost == ALL_VHOSTS => {}
            ALL_VHOSTS => return Err("vhost must name one virtual host; '*' is not allowed here.".into()),
            "_rabbitmq" | "_flat_mq" => return Err(format!("vhost '{vhost}' is reserved.")),
            _ => {}
        }
        Ok(Some(vhost.to_string()))
    }
}

/// One validated tool call, before authorization.
#[derive(Debug, Clone, PartialEq)]
pub struct RabbitMqCall {
    pub vhost: VhostArg,
    /// The queues whose sub-scopes authorize the call; every one of them must
    /// allow it. Empty on a write means the operation can affect any queue.
    pub queues: Vec<String>,
    /// Row limit for listings the broker does not page.
    pub limit: Option<usize>,
    pub args: Value,
}

impl RabbitMqCall {
    fn new(vhost: VhostArg, args: Value) -> Self {
        Self { vhost, queues: Vec::new(), limit: None, args }
    }

    fn for_queue(mut self, queue: String) -> Self {
        self.queues.push(queue);
        self
    }

    fn limited(mut self, limit: Option<u32>) -> Result<Self, String> {
        self.limit = Some(in_range("limit", limit)? as usize);
        Ok(self)
    }
}

/// A tool request that validates into a [`RabbitMqCall`].
pub trait RabbitMqRequest {
    fn selector(&self) -> &ConnectionSelector;
    fn call(&self) -> Result<RabbitMqCall, String>;
}

/// A value that is sent to the broker unchanged: whitespace is part of a
/// RabbitMQ name, so trimming it could address another resource.
fn required(field: &str, value: &str) -> Result<String, String> {
    if value.trim().is_empty() {
        return Err(format!("{field} must not be blank."));
    }
    Ok(value.to_string())
}

/// A queue, exchange or virtual host name, or a routing key.
fn within_amqp_limit(field: &str, value: &str) -> Result<(), String> {
    if value.len() > MAX_NAME_BYTES {
        return Err(format!("{field} must be at most {MAX_NAME_BYTES} bytes."));
    }
    Ok(())
}

/// The management API reads `.` and `..` as path steps, even when escaped, and
/// would address something else.
fn reject_path_segment(field: &str, value: &str) -> Result<(), String> {
    if matches!(value, "." | "..") {
        return Err(format!("{field} '{value}' cannot be addressed through the RabbitMQ management API."));
    }
    Ok(())
}

/// The name of a queue, exchange or virtual host.
fn required_name(field: &str, value: &str) -> Result<String, String> {
    within_amqp_limit(field, value)?;
    path_name(field, value)
}

/// The name of an object that only the management API addresses, such as a
/// policy or a client connection. AMQP does not limit its length.
fn path_name(field: &str, value: &str) -> Result<String, String> {
    reject_path_segment(field, value)?;
    required(field, value)
}

/// Like [`optional_name`], for a name that is only compared with listed rows.
fn filter(field: &str, value: &Option<String>) -> Result<Option<String>, String> {
    value.as_deref().filter(|value| !value.is_empty()).map(|value| required(field, value)).transpose()
}

/// An omitted or empty name means "not given"; a blank one is a mistake.
fn optional_name(field: &str, value: &Option<String>) -> Result<Option<String>, String> {
    value.as_deref().filter(|value| !value.is_empty()).map(|value| required_name(field, value)).transpose()
}

/// Queue arguments, refused when AMQP cannot carry one unchanged.
fn queue_arguments(value: &Option<Map<String, Value>>) -> Result<Map<String, Value>, String> {
    let arguments = value.clone().unwrap_or_default();
    #[cfg(feature = "mq-admin")]
    dbx_core::mq::adapters::rabbitmq::validate_amqp_arguments(&arguments)?;
    Ok(arguments)
}

/// Binding arguments, which must also identify the binding again.
fn binding_arguments(value: &Option<Map<String, Value>>) -> Result<Map<String, Value>, String> {
    let arguments = value.clone().unwrap_or_default();
    #[cfg(feature = "mq-admin")]
    dbx_core::mq::adapters::rabbitmq::validate_binding_arguments(&arguments)?;
    Ok(arguments)
}

fn optional(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|value| !value.is_empty())
}

fn one_of<'a>(field: &str, value: &'a str, allowed: &[&str]) -> Result<&'a str, String> {
    let value = value.trim();
    if allowed.contains(&value) {
        Ok(value)
    } else {
        Err(format!("{field} must be one of: {}.", allowed.join(", ")))
    }
}

fn in_range(field: &str, value: Option<u32>) -> Result<u32, String> {
    let value = value.unwrap_or(DEFAULT_LIMIT);
    if (1..=MAX_LIMIT).contains(&value) {
        Ok(value)
    } else {
        Err(format!("{field} must be 1..{MAX_LIMIT}."))
    }
}

/// `MqListPageRequest` JSON for the paged core listings.
fn pagination(
    page: Option<u32>,
    page_size: Option<u32>,
    search: &Option<String>,
    sort: &str,
    descending: bool,
) -> Result<Value, String> {
    let page = page.unwrap_or(1);
    if page == 0 {
        return Err("page must be at least 1.".into());
    }
    Ok(json!({
        "page": page,
        "pageSize": in_range("page_size", page_size)?,
        "search": optional(search),
        "sort": sort,
        "sortDescending": descending,
    }))
}

/// What a confirmation dialog adds to the arguments when they do not say how far
/// the operation reaches.
#[cfg(feature = "mq-admin")]
pub fn approval_notice(operation: &str) -> Option<&'static str> {
    (operation == "move_messages").then_some(
        "This does not move a fixed set of messages. RabbitMQ counts the source queue when the move starts, \
         after this approval, and keeps running until it has moved that many messages. If the queue is in use, that number and the \
         messages moved can differ from what the queue holds now.",
    )
}

macro_rules! impl_selector {
    () => {
        fn selector(&self) -> &ConnectionSelector {
            &self.selector
        }
    };
}

/// Broker-wide operations: list_vhosts, get_overview, list_nodes.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqBrokerRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
}

impl RabbitMqRequest for RabbitMqBrokerRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        Ok(RabbitMqCall::new(VhostArg::None, json!({})))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqListQueuesRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(
        description = "Virtual host; omit for the connection's configured one, or * for all",
        extend("type" = "string")
    )]
    pub vhost: Option<String>,
    #[schemars(description = "One-based page (default 1)", extend("type" = "integer"))]
    pub page: Option<u32>,
    #[schemars(description = "Rows per page (default 100, max 500)", extend("type" = "integer"))]
    pub page_size: Option<u32>,
    #[schemars(description = "Only queues whose name contains this text", extend("type" = "string"))]
    pub search: Option<String>,
    #[schemars(
        description = "Sort key (default name)",
        extend("type" = "string", "enum" = ["name", "messages_ready"])
    )]
    pub sort: Option<String>,
    #[schemars(description = "Sort descending (default false)", extend("type" = "boolean"))]
    pub descending: Option<bool>,
}

impl RabbitMqRequest for RabbitMqListQueuesRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let sort = match one_of("sort", optional(&self.sort).unwrap_or("name"), &["name", "messages_ready"])? {
            "messages_ready" => "messagesReady",
            _ => "name",
        };
        let page = pagination(self.page, self.page_size, &self.search, sort, self.descending.unwrap_or(false))?;
        Ok(RabbitMqCall::new(VhostArg::OneOrAll(self.vhost.clone()), json!({ "pagination": page })))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqListExchangesRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(
        description = "Virtual host; omit for the connection's configured one, or * for all",
        extend("type" = "string")
    )]
    pub vhost: Option<String>,
    #[schemars(description = "One-based page (default 1)", extend("type" = "integer"))]
    pub page: Option<u32>,
    #[schemars(description = "Rows per page (default 100, max 500)", extend("type" = "integer"))]
    pub page_size: Option<u32>,
    #[schemars(description = "Only exchanges whose name contains this text", extend("type" = "string"))]
    pub search: Option<String>,
}

impl RabbitMqRequest for RabbitMqListExchangesRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let page = pagination(self.page, self.page_size, &self.search, "name", false)?;
        Ok(RabbitMqCall::new(VhostArg::OneOrAll(self.vhost.clone()), json!({ "pagination": page })))
    }
}

/// One queue: get_queue, list_consumers, purge_queue, delete_queue.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqQueueRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Queue name")]
    pub queue: String,
}

impl RabbitMqRequest for RabbitMqQueueRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let queue = required_name("queue", &self.queue)?;
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), json!({ "queue": queue })).for_queue(queue))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqListBindingsRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(
        description = "Virtual host; omit for the connection's configured one, or * for all",
        extend("type" = "string")
    )]
    pub vhost: Option<String>,
    #[schemars(description = "Only bindings from this source exchange", extend("type" = "string"))]
    pub exchange: Option<String>,
    #[schemars(description = "Only bindings to this queue", extend("type" = "string"))]
    pub queue: Option<String>,
    #[schemars(description = "Maximum rows (default 100, max 500)", extend("type" = "integer"))]
    pub limit: Option<u32>,
}

impl RabbitMqRequest for RabbitMqListBindingsRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let args = json!({
            "exchange": optional_name("exchange", &self.exchange)?,
            "queue": optional_name("queue", &self.queue)?,
        });
        RabbitMqCall::new(VhostArg::OneOrAll(self.vhost.clone()), args).limited(self.limit)
    }
}

/// Vhost-wide listings without a filter: list_policies, list_connections.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqListRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(
        description = "Virtual host; omit for the connection's configured one, or * for all",
        extend("type" = "string")
    )]
    pub vhost: Option<String>,
    #[schemars(description = "Maximum rows (default 100, max 500)", extend("type" = "integer"))]
    pub limit: Option<u32>,
}

impl RabbitMqRequest for RabbitMqListRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        RabbitMqCall::new(VhostArg::OneOrAll(self.vhost.clone()), json!({})).limited(self.limit)
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqListChannelsRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(
        description = "Virtual host; omit for the connection's configured one, or * for all",
        extend("type" = "string")
    )]
    pub vhost: Option<String>,
    #[schemars(
        description = "Only channels of this client connection, as named by dbx_rabbitmq_list_connections",
        extend("type" = "string")
    )]
    pub connection: Option<String>,
    #[schemars(description = "Maximum rows (default 100, max 500)", extend("type" = "integer"))]
    pub limit: Option<u32>,
}

impl RabbitMqRequest for RabbitMqListChannelsRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let args = json!({ "connection": filter("connection", &self.connection)? });
        RabbitMqCall::new(VhostArg::OneOrAll(self.vhost.clone()), args).limited(self.limit)
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqCreateQueueRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Queue name")]
    pub queue: String,
    #[schemars(description = "Survive a broker restart (default true)", extend("type" = "boolean"))]
    pub durable: Option<bool>,
    #[schemars(
        description = "Queue arguments, e.g. x-queue-type, x-dead-letter-exchange, x-message-ttl (a number). Strings, booleans, 64-bit integers, floats, arrays, objects and null (AMQP void) keep their type",
        extend("type" = "object")
    )]
    pub arguments: Option<Map<String, Value>>,
}

impl RabbitMqRequest for RabbitMqCreateQueueRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let queue = required_name("queue", &self.queue)?;
        let args = json!({
            "queue": queue,
            "durable": self.durable.unwrap_or(true),
            "arguments": queue_arguments(&self.arguments)?,
        });
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args).for_queue(queue))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqCreateExchangeRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Exchange name")]
    pub exchange: String,
    #[serde(rename = "type")]
    #[schemars(description = "Exchange type", extend("enum" = ["direct", "fanout", "topic", "headers"]))]
    pub exchange_type: String,
    #[schemars(description = "Survive a broker restart (default true)", extend("type" = "boolean"))]
    pub durable: Option<bool>,
    #[schemars(description = "Delete when the last binding is removed (default false)", extend("type" = "boolean"))]
    pub auto_delete: Option<bool>,
}

impl RabbitMqRequest for RabbitMqCreateExchangeRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let args = json!({
            "name": required_name("exchange", &self.exchange)?,
            "type": one_of("type", &self.exchange_type, &["direct", "fanout", "topic", "headers"])?,
            "durable": self.durable.unwrap_or(true),
            "autoDelete": self.auto_delete.unwrap_or(false),
        });
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqDeleteExchangeRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Exchange name")]
    pub exchange: String,
}

impl RabbitMqRequest for RabbitMqDeleteExchangeRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let args = json!({ "name": required_name("exchange", &self.exchange)? });
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args))
    }
}

/// One binding: bind, unbind.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqBindingRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Source exchange")]
    pub source: String,
    #[schemars(description = "Destination queue or exchange")]
    pub destination: String,
    #[schemars(
        description = "Destination kind (default queue)",
        extend("type" = "string", "enum" = ["queue", "exchange"])
    )]
    pub destination_type: Option<String>,
    #[schemars(description = "Routing key (default empty)", extend("type" = "string"))]
    pub routing_key: Option<String>,
    #[schemars(description = "Binding arguments, e.g. for a headers exchange; same value types as queue arguments, but a nested object can have only one key", extend("type" = "object"))]
    pub arguments: Option<Map<String, Value>>,
}

impl RabbitMqRequest for RabbitMqBindingRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let destination = required_name("destination", &self.destination)?;
        let routing_key = self.routing_key.as_deref().unwrap_or_default();
        within_amqp_limit("routing_key", routing_key)?;
        let kind = optional(&self.destination_type).unwrap_or("queue");
        let kind = one_of("destination_type", kind, &["queue", "exchange"])?;
        let args = json!({
            "source": required_name("source", &self.source)?,
            "destination": destination,
            "destinationType": kind,
            "routingKey": routing_key,
            "arguments": binding_arguments(&self.arguments)?,
        });
        let call = RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args);
        Ok(if kind == "queue" { call.for_queue(destination) } else { call })
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqSetPolicyRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Policy name")]
    pub name: String,
    #[schemars(description = "Regular expression matched against queue or exchange names")]
    pub pattern: String,
    #[schemars(description = "Policy definition, e.g. {\"max-length\": 1000}", extend("type" = "object"))]
    pub definition: Map<String, Value>,
    #[schemars(description = "Higher wins when several policies match (default 0)", extend("type" = "integer"))]
    pub priority: Option<i32>,
    #[schemars(
        description = "What the policy applies to (default queues)",
        extend("type" = "string", "enum" = ["queues", "exchanges", "all"])
    )]
    pub apply_to: Option<String>,
}

impl RabbitMqRequest for RabbitMqSetPolicyRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        // Whitespace is significant in a regular expression, so it is kept.
        required("pattern", &self.pattern)?;
        let apply_to = optional(&self.apply_to).unwrap_or("queues");
        let args = json!({
            "name": path_name("name", &self.name)?,
            "pattern": self.pattern,
            "definition": self.definition,
            "priority": self.priority.unwrap_or(0),
            "applyTo": one_of("apply_to", apply_to, &["queues", "exchanges", "all"])?,
        });
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqDeletePolicyRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Policy name")]
    pub name: String,
}

impl RabbitMqRequest for RabbitMqDeletePolicyRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let args = json!({ "name": path_name("name", &self.name)? });
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqHealthCheckRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(
        description = "Health check to run (default alarms)",
        extend("type" = "string", "enum" = [
            "alarms", "local_alarms", "virtual_hosts", "node_is_quorum_critical", "ready_to_serve_clients",
            "quorum_queues_without_leader", "port_listener"
        ])
    )]
    pub check: Option<String>,
    #[schemars(
        description = "Port as the broker itself listens on; only for port_listener, and required there",
        extend("type" = "integer")
    )]
    pub port: Option<u32>,
}

impl RabbitMqRequest for RabbitMqHealthCheckRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let check = one_of("check", optional(&self.check).unwrap_or("alarms"), HEALTH_CHECKS)?;
        let mut args = json!({ "check": check });
        match (check, self.port) {
            ("port_listener", Some(port @ 1..=65535)) => args["port"] = json!(port),
            ("port_listener", _) => return Err("port must be 1..65535 for the port_listener check.".into()),
            (_, None) => {}
            (_, Some(_)) => return Err("port is only used by the port_listener check.".into()),
        }
        Ok(RabbitMqCall::new(VhostArg::None, args))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqMoveMessagesRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Queue to take the messages from; how many is its length when RabbitMQ starts the move")]
    pub source_queue: String,
    #[schemars(description = "Existing queue in the same virtual host to put them in")]
    pub destination_queue: String,
}

impl RabbitMqRequest for RabbitMqMoveMessagesRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let source = required_name("source_queue", &self.source_queue)?;
        let destination = required_name("destination_queue", &self.destination_queue)?;
        if source == destination {
            return Err("source_queue and destination_queue must be different.".into());
        }
        let args = json!({ "sourceQueue": source, "destinationQueue": destination });
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args).for_queue(source).for_queue(destination))
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct RabbitMqCloseConnectionRequest {
    #[serde(flatten)]
    pub selector: ConnectionSelector,
    #[schemars(description = "Virtual host; omit for the connection's configured one", extend("type" = "string"))]
    pub vhost: Option<String>,
    #[schemars(description = "Client connection, as named by dbx_rabbitmq_list_connections")]
    pub name: String,
    #[schemars(description = "Reason shown to the client and in the broker log", extend("type" = "string"))]
    pub reason: Option<String>,
}

impl RabbitMqRequest for RabbitMqCloseConnectionRequest {
    impl_selector!();
    fn call(&self) -> Result<RabbitMqCall, String> {
        let mut args = json!({ "name": path_name("name", &self.name)? });
        if let Some(reason) = optional(&self.reason) {
            // It is sent as an HTTP header.
            if reason.len() > MAX_REASON_BYTES || reason.chars().any(char::is_control) {
                return Err(format!("reason must be one line of at most {MAX_REASON_BYTES} bytes."));
            }
            args["reason"] = json!(reason);
        }
        Ok(RabbitMqCall::new(VhostArg::One(self.vhost.clone()), args))
    }
}

/// Overview fields aggregated over every queue on the broker.
#[cfg(feature = "mq-admin")]
const QUEUE_AGGREGATES: &[&str] =
    &["totalQueues", "totalConsumers", "messagesReady", "messagesUnacked", "publishRate", "deliverRate", "ackRate"];

/// Whether every queue a shovel or federation row names is visible. AMQP 1.0
/// addresses can name a queue in several ways, so they count as hidden.
#[cfg(feature = "mq-admin")]
fn names_only_visible_queues(row: &Value, visible: &dyn Fn(&str) -> bool) -> bool {
    ["srcQueue", "destQueue", "queue", "upstreamQueue"]
        .iter()
        .all(|key| row[*key].is_null() || row[*key].as_str().is_some_and(visible))
        && row["srcAddress"].is_null()
        && row["destAddress"].is_null()
}

/// Drops rows about hidden queues, then pages or limits what is left.
/// `queue_visible` is `None` when the policy cannot hide any queue. When it is
/// set, counts that would include hidden queues are left out, and
/// `hasMore`/`truncated` describe the visible rows only.
#[cfg(feature = "mq-admin")]
pub fn shape_result(
    operation: &str,
    mut value: Value,
    unfiltered_page: Option<Value>,
    limit: Option<usize>,
    queue_visible: Option<&dyn Fn(&str) -> bool>,
) -> Result<Value, String> {
    use dbx_core::mq::{adapters::rabbitmq::paginate_topic_infos, MqListPageRequest, TopicInfo};
    if let Some(visible) = queue_visible {
        match operation {
            "list_queues" => {
                let request = serde_json::from_value::<MqListPageRequest>(unfiltered_page.unwrap_or_default())
                    .map_err(|error| error.to_string())?;
                let mut queues = serde_json::from_value::<Vec<TopicInfo>>(value).map_err(|error| error.to_string())?;
                queues.retain(|queue| visible(&queue.name));
                value =
                    serde_json::to_value(paginate_topic_infos(queues, &request)).map_err(|error| error.to_string())?;
                if let Some(page) = value.as_object_mut() {
                    page.remove("totalCount");
                }
            }
            "list_bindings" => {
                if let Some(rows) = value.as_array_mut() {
                    rows.retain(|row| {
                        row["destinationType"] == "exchange" || row["destination"].as_str().is_some_and(visible)
                    });
                }
            }
            "list_shovels" | "list_federation_links" => {
                if let Some(rows) = value.as_array_mut() {
                    rows.retain(|row| names_only_visible_queues(row, visible));
                    // Broker error text can name any queue.
                    for row in rows.iter_mut().filter_map(Value::as_object_mut) {
                        row.remove("reason");
                        row.remove("error");
                    }
                }
            }
            "health_check" => {
                let about_queues = value["check"].as_str().is_some_and(|check| check.contains("quorum"));
                if let Some(details) = value["details"].as_object_mut().filter(|_| about_queues) {
                    details.retain(|key, _| key == "queues");
                    if let Some(queues) = details.get_mut("queues") {
                        let rows = queues.as_array().cloned().unwrap_or_default();
                        *queues = rows.into_iter().filter(|row| row["name"].as_str().is_some_and(visible)).collect();
                    }
                }
            }
            "get_overview" => {
                if let Some(overview) = value.as_object_mut() {
                    overview.retain(|key, _| !QUEUE_AGGREGATES.contains(&key.as_str()));
                }
            }
            _ => {}
        }
    }
    if operation == "health_check" {
        if let Some(queues) = value.pointer_mut("/details/queues").and_then(Value::as_array_mut) {
            if queues.len() > MAX_HEALTH_QUEUES {
                queues.truncate(MAX_HEALTH_QUEUES);
                value["details"]["queuesTruncated"] = json!(true);
            }
        }
    }
    let Some(limit) = limit else { return Ok(value) };
    let Value::Array(mut items) = value else {
        return Err("Unexpected RabbitMQ listing response.".into());
    };
    let total = items.len();
    items.truncate(limit);
    let mut page = json!({ "items": items, "truncated": total > limit });
    let filtered = matches!(operation, "list_bindings" | "list_shovels" | "list_federation_links");
    if queue_visible.is_none() || !filtered {
        page["totalCount"] = json!(total);
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call<T: RabbitMqRequest + for<'de> Deserialize<'de>>(value: Value) -> Result<RabbitMqCall, String> {
        serde_json::from_value::<T>(value).unwrap().call()
    }

    #[test]
    fn vhost_defaults_to_the_connection_and_rejects_reserved_names() {
        for blank in [None, Some(String::new())] {
            assert_eq!(VhostArg::One(blank.clone()).resolve("orders").unwrap().as_deref(), Some("orders"));
            assert_eq!(VhostArg::OneOrAll(blank).resolve("/").unwrap().as_deref(), Some("/"));
        }
        assert_eq!(VhostArg::None.resolve("_rabbitmq").unwrap(), None, "broker-wide calls ignore the vhost");
        for exact in [" qa ", "QA", "a/b"] {
            assert_eq!(VhostArg::One(Some(exact.into())).resolve("/").unwrap().as_deref(), Some(exact));
            assert_eq!(VhostArg::One(None).resolve(exact).unwrap().as_deref(), Some(exact));
        }
        for unusable in ["  ", ".", ".."] {
            assert!(VhostArg::One(Some(unusable.into())).resolve("/").is_err(), "{unusable:?}");
        }
        assert!(VhostArg::One(Some("v".repeat(256))).resolve("/").is_err());
        assert!(VhostArg::OneOrAll(Some(" * ".into())).resolve("/").is_err());
        assert_eq!(VhostArg::OneOrAll(Some("*".into())).resolve("/").unwrap().as_deref(), Some("*"));
        assert!(VhostArg::One(Some(" * ".into())).resolve("/").is_err());
        assert!(VhostArg::OneOrAll(None).resolve("*").is_err(), "all vhosts must be asked for explicitly");
        for reserved in ["_rabbitmq", " _flat_mq "] {
            assert!(VhostArg::One(Some(reserved.into())).resolve("/").is_err());
            assert!(VhostArg::OneOrAll(Some(reserved.into())).resolve("/").is_err());
            assert!(VhostArg::One(None).resolve(reserved).is_err());
        }
    }

    #[test]
    fn blank_names_and_out_of_range_values_are_rejected() {
        for (name, result) in [
            ("queue", call::<RabbitMqQueueRequest>(json!({"queue":" "}))),
            ("queue path step", call::<RabbitMqQueueRequest>(json!({"queue":".."}))),
            ("long queue", call::<RabbitMqQueueRequest>(json!({"queue":"é".repeat(128)}))),
            (
                "long key",
                call::<RabbitMqBindingRequest>(json!({"source":"e", "destination":"q", "routing_key":"k".repeat(256)})),
            ),
            ("queue filter", call::<RabbitMqListBindingsRequest>(json!({"queue":" "}))),
            ("connection filter", call::<RabbitMqListChannelsRequest>(json!({"connection":" "}))),
            ("create queue", call::<RabbitMqCreateQueueRequest>(json!({"queue":""}))),
            ("exchange", call::<RabbitMqCreateExchangeRequest>(json!({"exchange":" ", "type":"topic"}))),
            ("type", call::<RabbitMqCreateExchangeRequest>(json!({"exchange":"e", "type":"x-delayed"}))),
            ("delete exchange", call::<RabbitMqDeleteExchangeRequest>(json!({"exchange":""}))),
            ("source", call::<RabbitMqBindingRequest>(json!({"source":"", "destination":"q"}))),
            ("destination", call::<RabbitMqBindingRequest>(json!({"source":"e", "destination":" "}))),
            (
                "destination_type",
                call::<RabbitMqBindingRequest>(json!({"source":"e", "destination":"q", "destination_type":"topic"})),
            ),
            ("policy name", call::<RabbitMqSetPolicyRequest>(json!({"name":" ", "pattern":".*", "definition":{}}))),
            ("pattern", call::<RabbitMqSetPolicyRequest>(json!({"name":"p", "pattern":" ", "definition":{}}))),
            (
                "apply_to",
                call::<RabbitMqSetPolicyRequest>(
                    json!({"name":"p", "pattern":".*", "definition":{}, "apply_to":"topics"}),
                ),
            ),
            ("delete policy", call::<RabbitMqDeletePolicyRequest>(json!({"name":""}))),
            ("page", call::<RabbitMqListQueuesRequest>(json!({"page":0}))),
            ("page_size", call::<RabbitMqListQueuesRequest>(json!({"page_size":501}))),
            ("exchange page_size", call::<RabbitMqListExchangesRequest>(json!({"page_size":0}))),
            ("sort", call::<RabbitMqListQueuesRequest>(json!({"sort":"messages"}))),
            ("bindings limit", call::<RabbitMqListBindingsRequest>(json!({"limit":0}))),
            ("list limit", call::<RabbitMqListRequest>(json!({"limit":501}))),
            ("channels limit", call::<RabbitMqListChannelsRequest>(json!({"limit":0}))),
            ("check", call::<RabbitMqHealthCheckRequest>(json!({"check":"../users"}))),
            ("missing port", call::<RabbitMqHealthCheckRequest>(json!({"check":"port_listener"}))),
            ("port 0", call::<RabbitMqHealthCheckRequest>(json!({"check":"port_listener", "port":0}))),
            ("port range", call::<RabbitMqHealthCheckRequest>(json!({"check":"port_listener", "port":65536}))),
            ("unused port", call::<RabbitMqHealthCheckRequest>(json!({"port":5672}))),
            ("move source", call::<RabbitMqMoveMessagesRequest>(json!({"source_queue":" ", "destination_queue":"b"}))),
            (
                "move destination",
                call::<RabbitMqMoveMessagesRequest>(json!({"source_queue":"a", "destination_queue":""})),
            ),
            (
                "move to itself",
                call::<RabbitMqMoveMessagesRequest>(json!({"source_queue":"a", "destination_queue":"a"})),
            ),
            ("connection name", call::<RabbitMqCloseConnectionRequest>(json!({"name":" "}))),
            ("reason header", call::<RabbitMqCloseConnectionRequest>(json!({"name":"c", "reason":"a\r\nX-Evil: 1"}))),
            ("reason length", call::<RabbitMqCloseConnectionRequest>(json!({"name":"c", "reason":"x".repeat(201)}))),
        ] {
            assert!(result.is_err(), "{name} must be rejected");
        }
    }

    #[test]
    fn names_outside_amqp_can_be_longer_than_a_short_string() {
        let long = "n".repeat(300);
        let policy = call::<RabbitMqDeletePolicyRequest>(json!({ "name": long })).unwrap();
        assert_eq!(policy.args["name"], json!(long));
        let channels = call::<RabbitMqListChannelsRequest>(json!({ "connection": long })).unwrap();
        assert_eq!(channels.args["connection"], json!(long));
        let close = call::<RabbitMqCloseConnectionRequest>(json!({ "name": long })).unwrap();
        assert_eq!(close.args["name"], json!(long));
        assert!(call::<RabbitMqDeletePolicyRequest>(json!({"name":".."})).is_err());
    }

    #[cfg(feature = "mq-admin")]
    #[test]
    fn arguments_are_kept_exactly_or_rejected() {
        let queue = |arguments: &str| {
            let request = format!(r#"{{"queue":"q","arguments":{arguments}}}"#);
            serde_json::from_str::<RabbitMqCreateQueueRequest>(&request).unwrap().call()
        };
        let binding = |arguments: &str| {
            let request = format!(r#"{{"source":"e","destination":"q","arguments":{arguments}}}"#);
            serde_json::from_str::<RabbitMqBindingRequest>(&request).unwrap().call()
        };
        let exact = r#"{"s":"1","b":false,"i":9223372036854775807,"f":0.1,"one":1.0,"a":[1,[2.5]],"t":{"n":{"x":true}},"v":null}"#;
        for call in [queue(exact), binding(exact)] {
            assert_eq!(call.unwrap().args["arguments"].to_string(), exact);
        }
        for bad in ["9223372036854775808", "1e400", "[1e400]", r#"{"a":9223372036854775808}"#] {
            let bad = format!(r#"{{"bad":{bad}}}"#);
            assert!(queue(&bad).unwrap_err().contains("argument 'bad'"), "{bad}");
            assert!(binding(&bad).is_err(), "{bad}");
        }
        let table = r#"{"t":{"a":1,"b":2}}"#;
        assert!(queue(table).is_ok());
        assert!(binding(table).unwrap_err().contains("only one key"), "it could not be removed again");
    }

    #[test]
    fn only_queue_operations_carry_a_queue_scope() {
        let queue = call::<RabbitMqQueueRequest>(json!({"queue":" orders "})).unwrap();
        // The authorized name and the executed one are the same, unchanged.
        assert_eq!((queue.queues, &queue.args["queue"]), (vec![" orders ".to_string()], &json!(" orders ")));
        let bind = call::<RabbitMqBindingRequest>(json!({"source":"e", "destination":" q "})).unwrap();
        assert_eq!((bind.queues, &bind.args["destination"]), (vec![" q ".to_string()], &json!(" q ")));
        let exchange =
            call::<RabbitMqBindingRequest>(json!({"source":"e", "destination":"q", "destination_type":"exchange"}))
                .unwrap();
        assert!(exchange.queues.is_empty(), "an exchange binding can reach any queue");
        let moved =
            call::<RabbitMqMoveMessagesRequest>(json!({"source_queue":" a ", "destination_queue":"b"})).unwrap();
        assert_eq!(moved.queues, [" a ", "b"]);
        let close = call::<RabbitMqCloseConnectionRequest>(json!({"name":"c"})).unwrap();
        assert!(close.queues.is_empty(), "a connection can use any queue");
    }

    #[cfg(feature = "mq-admin")]
    #[test]
    fn filtered_results_never_reveal_hidden_queues() {
        let visible = |queue: &str| queue != "secret";
        let queues = json!(["a", "secret", "z"]
            .map(|name| json!({"name":name, "shortName":name, "partitioned":false, "persistent":true})));
        let page = |number: u32| Some(json!({"page":number, "pageSize":1, "sort":"name", "sortDescending":false}));
        let first = shape_result("list_queues", queues.clone(), page(1), None, Some(&visible)).unwrap();
        let second = shape_result("list_queues", queues, page(2), None, Some(&visible)).unwrap();
        assert_eq!((&first["items"][0]["name"], &first["hasMore"]), (&json!("a"), &json!(true)));
        // No gap where the hidden queue was, and it does not count as "more".
        assert_eq!((&second["items"][0]["name"], &second["hasMore"]), (&json!("z"), &json!(false)));
        assert!(first.get("totalCount").is_none() && second.get("totalCount").is_none());

        let bindings = json!([
            {"source":"e", "destination":"a", "destinationType":"queue"},
            {"source":"e", "destination":"secret", "destinationType":"queue"},
            {"source":"e", "destination":"secret", "destinationType":"exchange"}
        ]);
        let filtered = shape_result("list_bindings", bindings.clone(), None, Some(2), Some(&visible)).unwrap();
        assert_eq!(filtered["items"], json!([bindings[0], bindings[2]]));
        assert_eq!(filtered["truncated"], false, "the dropped row must not show up as truncation");
        assert!(filtered.get("totalCount").is_none());
        let all = shape_result("list_bindings", bindings, None, Some(2), None).unwrap();
        assert_eq!((&all["totalCount"], &all["truncated"]), (&json!(3), &json!(true)));

        let shovels = json!([
            {"name":"open", "srcQueue":"a", "destExchange":"e", "reason":"no queue 'secret'"},
            {"name":"from", "srcQueue":"secret", "destQueue":"a"},
            {"name":"to", "srcQueue":"a", "destQueue":"secret"},
            {"name":"address", "srcQueue":"a", "destAddress":"/queues/secret"},
            {"name":"stopped", "state":"terminated"}
        ]);
        let filtered = shape_result("list_shovels", shovels.clone(), None, Some(9), Some(&visible)).unwrap();
        assert_eq!(
            filtered,
            json!({
                "items":[
                    {"name":"open", "srcQueue":"a", "destExchange":"e"},
                    {"name":"stopped", "state":"terminated"}
                ],
                "truncated":false
            })
        );
        let all = shape_result("list_shovels", shovels.clone(), None, Some(9), None).unwrap();
        assert_eq!((&all["items"], &all["totalCount"]), (&shovels, &json!(5)));
        let links = json!([
            {"id":"exchange", "exchange":"e"},
            {"id":"local", "queue":"secret", "upstreamQueue":"a"},
            {"id":"upstream", "queue":"a", "upstreamQueue":"secret"},
            {"id":"open", "queue":"a", "upstreamQueue":"z", "error":"secret"}
        ]);
        let filtered = shape_result("list_federation_links", links, None, Some(9), Some(&visible)).unwrap();
        assert_eq!(
            filtered["items"],
            json!([{"id":"exchange", "exchange":"e"}, {"id":"open", "queue":"a", "upstreamQueue":"z"}])
        );

        let health = json!({
            "check":"node_is_quorum_critical", "healthy":false, "reason":"r",
            "details":{"queues":[{"name":"a"}, {"name":"secret"}, "secret"], "other":"secret"}
        });
        assert_eq!(
            shape_result("health_check", health.clone(), None, None, Some(&visible)).unwrap(),
            json!({
                "check":"node_is_quorum_critical", "healthy":false, "reason":"r", "details":{"queues":[{"name":"a"}]}
            })
        );
        assert_eq!(shape_result("health_check", health, None, None, None).unwrap()["details"]["other"], "secret");
        let port = json!({"check":"port_listener", "healthy":false, "details":{"missing":1}});
        assert_eq!(shape_result("health_check", port.clone(), None, None, Some(&visible)).unwrap(), port);
        let many = json!({"check":"alarms", "details":{"queues":vec![json!({"name":"a"}); MAX_HEALTH_QUEUES + 1]}});
        let many = shape_result("health_check", many, None, None, None).unwrap();
        assert_eq!(many["details"]["queues"].as_array().unwrap().len(), MAX_HEALTH_QUEUES);
        assert_eq!(many["details"]["queuesTruncated"], true);

        let overview = json!({"totalQueues":3, "messagesReady":9, "publishRate":1.5, "totalExchanges":7});
        assert_eq!(
            shape_result("get_overview", overview.clone(), None, None, Some(&visible)).unwrap(),
            json!({"totalExchanges":7})
        );
        assert_eq!(shape_result("get_overview", overview.clone(), None, None, None).unwrap(), overview);
    }
}
