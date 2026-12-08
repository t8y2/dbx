//! Read-only ActiveMQ Classic management through its Jolokia endpoint.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use reqwest::{header, redirect, Client, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};

use crate::mq::auth::{MqAuth, TokenCache};
use crate::mq::config::MqAdminConfig;
use crate::mq::port::MessageQueueAdmin;
use crate::mq::types::*;

const BROKER_MBEAN: &str = "org.apache.activemq:type=Broker,brokerName=*";
const QUEUE_ATTRIBUTES: [&str; 7] =
    ["Name", "QueueSize", "ConsumerCount", "ProducerCount", "EnqueueCount", "DequeueCount", "InFlightCount"];
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PAYLOAD_BYTES: usize = 64 * 1024;

pub struct ActiveMqAdmin {
    endpoint: Url,
    origin: String,
    authority: String,
    http: Client,
    auth: MqAuth,
    token_cache: TokenCache,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct QueueAttributes {
    name: String,
    queue_size: i64,
    consumer_count: u32,
    producer_count: u32,
    enqueue_count: i64,
    dequeue_count: i64,
    in_flight_count: i64,
}

#[derive(Deserialize)]
struct JolokiaResponse {
    status: u16,
    value: Option<Value>,
    error_type: Option<String>,
}

impl JolokiaResponse {
    fn into_value<T: DeserializeOwned>(self) -> Result<T, String> {
        if self.status != 200 {
            return Err(jolokia_error(self.status));
        }
        let value = self.value.ok_or("ActiveMQ Jolokia response is missing its value")?;
        serde_json::from_value(value).map_err(|error| format!("Unexpected ActiveMQ Jolokia value: {error}"))
    }
}

impl ActiveMqAdmin {
    pub fn new(config: MqAdminConfig) -> Result<Self, String> {
        let mut endpoint = Url::parse(&config.admin_url).map_err(|_| "Invalid ActiveMQ Jolokia URL".to_string())?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || endpoint.host().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(
                "ActiveMQ requires an HTTP(S) Jolokia URL without credentials, query parameters or a fragment".into()
            );
        }
        let origin = endpoint.origin().ascii_serialization();
        let authority = origin[endpoint.scheme().len() + 3..].to_string();
        let mut builder = crate::db::http_client_builder(config.connect_timeout())
            .use_rustls_tls()
            .redirect(redirect::Policy::none())
            .danger_accept_invalid_certs(config.tls_skip_verify);
        if let Some(timeout) = config.rpc_timeout() {
            builder = builder.timeout(timeout);
        }
        if let Some(target) = config.connect_override.as_ref() {
            let ip = target.host.parse::<IpAddr>().map_err(|_| "Invalid ActiveMQ transport address".to_string())?;
            let host = endpoint.host_str().ok_or("ActiveMQ Jolokia URL has no host")?;
            match host.trim_matches(['[', ']']).parse::<IpAddr>() {
                Err(_) => builder = builder.resolve(host, SocketAddr::new(ip, target.port)),
                Ok(original_ip) => {
                    if endpoint.scheme() == "https" && !config.tls_skip_verify && original_ip != ip {
                        return Err("Use a DNS hostname for HTTPS ActiveMQ connections through a tunnel".into());
                    }
                    endpoint.set_ip_host(ip).map_err(|_| "Invalid ActiveMQ transport address".to_string())?;
                }
            }
            endpoint.set_port(Some(target.port)).map_err(|_| "Invalid ActiveMQ transport port".to_string())?;
        }
        let http = builder.build().map_err(|error| format!("Could not initialize ActiveMQ HTTP client: {error}"))?;
        Ok(Self { endpoint, origin, authority, http, auth: config.auth, token_cache: TokenCache::default() })
    }

    async fn request(&self, request: Value) -> Result<JolokiaResponse, String> {
        let request = self
            .http
            .post(self.endpoint.clone())
            .header(header::ORIGIN, &self.origin)
            .header(header::HOST, &self.authority)
            .json(&request);
        let request = self.auth.apply(request, &self.http, &self.token_cache).await?;
        let mut response = request
            .send()
            .await
            .map_err(|error| format!("ActiveMQ Jolokia request failed: {}", error.without_url()))?;
        let status = response.status();
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            return Err(jolokia_error(status.as_u16()));
        }

        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| format!("Could not read ActiveMQ Jolokia response: {}", error.without_url()))?
        {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err("ActiveMQ Jolokia response exceeds 8 MiB".into());
            }
            body.extend_from_slice(&chunk);
        }
        let decoded: JolokiaResponse = serde_json::from_slice(&body).map_err(|error| {
            if status.is_success() {
                format!("Invalid ActiveMQ Jolokia response: {error}")
            } else {
                jolokia_error(status.as_u16())
            }
        })?;
        if !status.is_success() && decoded.status != status.as_u16() {
            return Err(jolokia_error(status.as_u16()));
        }
        Ok(decoded)
    }

    async fn broker_mbean(&self) -> Result<String, String> {
        let matches: Vec<String> =
            self.request(json!({"type": "search", "mbean": BROKER_MBEAN})).await?.into_value()?;
        match matches.as_slice() {
            [broker] => Ok(broker.clone()),
            [] => Err("No ActiveMQ Classic broker was found through this Jolokia endpoint".into()),
            _ => Err("This Jolokia endpoint must expose a single ActiveMQ Classic broker".into()),
        }
    }

    async fn queue_snapshot(&self) -> Result<HashMap<String, QueueAttributes>, String> {
        let broker = self.broker_mbean().await?;
        let mbean = format!("{broker},destinationType=Queue,destinationName=*");
        let response = self.request(json!({"type": "read", "mbean": mbean, "attribute": QUEUE_ATTRIBUTES})).await?;
        if response.status == 404
            && response.error_type.as_deref() == Some("javax.management.InstanceNotFoundException")
        {
            return Ok(HashMap::new());
        }
        response.into_value()
    }

    async fn find_queue(&self, name: &str) -> Result<(String, QueueAttributes), String> {
        self.queue_snapshot()
            .await?
            .into_iter()
            .find(|(_, attrs)| attrs.name == name)
            .ok_or_else(|| format!("ActiveMQ queue '{name}' was not found"))
    }
}

fn jolokia_error(status: u16) -> String {
    match status {
        401 => "ActiveMQ Jolokia authentication failed (401)".into(),
        403 => "ActiveMQ Jolokia denied the request (403). Check allowed client addresses, management permissions, and Origin".into(),
        404 => "ActiveMQ Jolokia endpoint or management resource was not found (404)".into(),
        _ => format!("ActiveMQ Jolokia request failed ({status})"),
    }
}

fn peeked_message(position: u32, value: &Value) -> (PeekedMessage, bool) {
    let text = value.get("Text").and_then(Value::as_str);
    let mut payload = Vec::new();
    let mut incomplete = false;
    if let Some(text) = text {
        let mut end = text.len().min(MAX_PAYLOAD_BYTES);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        incomplete = end < text.len();
        payload.extend_from_slice(&text.as_bytes()[..end]);
    } else if let Some(bytes) = value.get("BodyPreview").and_then(Value::as_array) {
        payload.extend(
            bytes
                .iter()
                .take(MAX_PAYLOAD_BYTES)
                .filter_map(|byte| byte.as_i64().filter(|n| (-128..=255).contains(n)).map(|n| n as u8)),
        );
        incomplete = payload.len() < bytes.len()
            || value.get("BodyLength").and_then(Value::as_u64).is_some_and(|count| count > payload.len() as u64);
    }

    let properties = [
        "StringProperties",
        "BooleanProperties",
        "ByteProperties",
        "ShortProperties",
        "IntProperties",
        "LongProperties",
        "FloatProperties",
        "DoubleProperties",
    ]
    .into_iter()
    .filter_map(|key| value.get(key).and_then(Value::as_object))
    .flatten()
    .map(|(key, entry)| {
        let value = entry.get("value").unwrap_or(entry);
        (key.clone(), value.as_str().map_or_else(|| value.to_string(), str::to_string))
    })
    .collect();
    let headers = value
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, value)| key.starts_with("JMS") && !value.is_null())
        .map(|(key, value)| (key.clone(), value.as_str().map_or_else(|| value.to_string(), str::to_string)))
        .collect();
    let publish_time = value.get("JMSTimestamp").and_then(|timestamp| {
        timestamp
            .as_i64()
            .and_then(chrono::DateTime::from_timestamp_millis)
            .map(|time| time.to_rfc3339())
            .or_else(|| timestamp.as_str().map(str::to_string))
    });

    (
        PeekedMessage {
            position,
            message_id: value.get("JMSMessageID").and_then(Value::as_str).map(str::to_string),
            publish_time,
            redelivered: value.get("JMSRedelivered").and_then(Value::as_bool),
            properties,
            headers,
            payload_base64: BASE64.encode(&payload),
            payload_text: String::from_utf8(payload).ok(),
            ..Default::default()
        },
        incomplete,
    )
}

fn unsupported() -> String {
    "ActiveMQ Classic only supports reading queue information and previewing messages".into()
}

#[async_trait]
impl MessageQueueAdmin for ActiveMqAdmin {
    fn capabilities(&self) -> MqCapabilities {
        MqCapabilities {
            supports_create_topic: false,
            supports_delete_topic: false,
            supports_broker_admin: false,
            supports_producer_listing: false,
            supports_peek_messages: true,
            ..MqCapabilities::default()
        }
    }

    fn system_kind(&self) -> MqSystemKind {
        MqSystemKind::ActiveMq
    }

    async fn test_connection(&self) -> Result<MqClusterInfo, String> {
        let broker = self.broker_mbean().await?;
        let info: Value = self
            .request(json!({
                "type": "read", "mbean": broker, "attribute": ["BrokerName", "BrokerVersion"]
            }))
            .await?
            .into_value()?;
        Ok(MqClusterInfo {
            system_kind: self.system_kind(),
            server_version: info.get("BrokerVersion").and_then(Value::as_str).map(str::to_string),
            resolved_profile: "activemq-classic".to_string(),
            version_detection: "probed".to_string(),
            capabilities: self.capabilities(),
            extra: json!({"brokerName": info.get("BrokerName")}),
        })
    }

    async fn list_tenants(&self) -> Result<Vec<TenantInfo>, String> {
        Ok(Vec::new())
    }

    async fn get_tenant(&self, _name: &str) -> Result<TenantInfo, String> {
        Err(unsupported())
    }

    async fn create_tenant(&self, _name: &str, _cfg: TenantConfig) -> Result<(), String> {
        Err(unsupported())
    }

    async fn update_tenant(&self, _name: &str, _cfg: TenantConfig) -> Result<(), String> {
        Err(unsupported())
    }

    async fn delete_tenant(&self, _name: &str, _force: bool) -> Result<(), String> {
        Err(unsupported())
    }

    async fn list_namespaces(&self, _tenant: &str) -> Result<Vec<NamespaceInfo>, String> {
        Ok(Vec::new())
    }

    async fn create_namespace(&self, _ns: &NamespaceRef, _cfg: NamespaceConfig) -> Result<(), String> {
        Err(unsupported())
    }

    async fn delete_namespace(&self, _ns: &NamespaceRef, _force: bool) -> Result<(), String> {
        Err(unsupported())
    }

    async fn get_namespace_policies(&self, _ns: &NamespaceRef) -> Result<Value, String> {
        Err(unsupported())
    }

    async fn list_topics(&self, _ns: &NamespaceRef, _opts: ListTopicsOpts) -> Result<Vec<TopicInfo>, String> {
        let mut queues = self
            .queue_snapshot()
            .await?
            .into_values()
            .map(|attributes| TopicInfo {
                name: attributes.name.clone(),
                short_name: attributes.name,
                message_count: Some(attributes.queue_size),
                consumer_count: Some(i64::from(attributes.consumer_count)),
                persistent: true,
                ..Default::default()
            })
            .collect::<Vec<_>>();
        queues.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(queues)
    }

    async fn create_topic(&self, _topic: &TopicRef, _partitions: Option<u32>) -> Result<(), String> {
        Err(unsupported())
    }

    async fn delete_topic(&self, _topic: &TopicRef, _force: bool) -> Result<(), String> {
        Err(unsupported())
    }

    async fn update_partitions(&self, _topic: &TopicRef, _partitions: u32) -> Result<(), String> {
        Err(unsupported())
    }

    async fn get_topic_stats(&self, topic: &TopicRef) -> Result<TopicStats, String> {
        let (_, queue) = self.find_queue(&topic.topic).await?;
        Ok(TopicStats {
            backlog_size: queue.queue_size,
            msg_in_counter: queue.enqueue_count,
            msg_out_counter: queue.dequeue_count,
            subscription_count: queue.consumer_count,
            producer_count: queue.producer_count,
            rates_unavailable: true,
            raw: json!({
                "QueueSize": queue.queue_size,
                "ConsumerCount": queue.consumer_count,
                "ProducerCount": queue.producer_count,
                "EnqueueCount": queue.enqueue_count,
                "DequeueCount": queue.dequeue_count,
                "InFlightCount": queue.in_flight_count
            }),
            ..Default::default()
        })
    }

    async fn get_topic_internal_stats(&self, topic: &TopicRef) -> Result<Value, String> {
        Ok(self.get_topic_stats(topic).await?.raw)
    }

    async fn list_subscriptions(&self, _topic: &TopicRef) -> Result<Vec<SubscriptionInfo>, String> {
        Err(unsupported())
    }

    async fn create_subscription(&self, _topic: &TopicRef, _sub: &str, _pos: ResetPosition) -> Result<(), String> {
        Err(unsupported())
    }

    async fn delete_subscription(&self, _topic: &TopicRef, _sub: &str, _force: bool) -> Result<(), String> {
        Err(unsupported())
    }

    async fn skip_messages(&self, _topic: &TopicRef, _sub: &str, _count: SkipCount) -> Result<(), String> {
        Err(unsupported())
    }

    async fn reset_cursor(&self, _topic: &TopicRef, _sub: &str, _pos: ResetPosition) -> Result<(), String> {
        Err(unsupported())
    }

    async fn clear_backlog(&self, _topic: &TopicRef, _sub: &str) -> Result<(), String> {
        Err(unsupported())
    }

    async fn peek_messages(
        &self,
        topic: &TopicRef,
        _sub: &str,
        count: u32,
        _options: PeekMessagesOptions,
    ) -> Result<PeekMessagesResult, String> {
        let (mbean, _) = self.find_queue(&topic.topic).await?;
        let messages: Vec<Value> =
            self.request(json!({"type": "exec", "mbean": mbean, "operation": "browse()"})).await?.into_value()?;
        let mut result = PeekMessagesResult::default();
        for (index, message) in messages.iter().take(count as usize).enumerate() {
            let (message, incomplete) = peeked_message(index as u32 + 1, message);
            result.messages.push(message);
            result.incomplete |= incomplete;
        }
        Ok(result)
    }

    async fn expire_messages(&self, _topic: &TopicRef, _sub: &str, _expire_seconds: i64) -> Result<(), String> {
        Err(unsupported())
    }

    async fn list_producers(&self, _topic: &TopicRef) -> Result<Vec<ProducerInfo>, String> {
        Err(unsupported())
    }

    async fn list_consumers(&self, _topic: &TopicRef, _sub: &str) -> Result<Vec<ConsumerInfo>, String> {
        Err(unsupported())
    }

    async fn unload_topic(&self, _topic: &TopicRef) -> Result<(), String> {
        Err(unsupported())
    }

    async fn set_publish_rate(&self, _scope: &PolicyScope, _rate: PublishRate) -> Result<(), String> {
        Err(unsupported())
    }

    async fn set_dispatch_rate(&self, _scope: &PolicyScope, _rate: DispatchRate) -> Result<(), String> {
        Err(unsupported())
    }

    async fn set_subscribe_rate(&self, _scope: &PolicyScope, _rate: SubscribeRate) -> Result<(), String> {
        Err(unsupported())
    }

    async fn set_backlog_quota(&self, _scope: &PolicyScope, _quota: BacklogQuota) -> Result<(), String> {
        Err(unsupported())
    }

    async fn set_retention(&self, _scope: &PolicyScope, _policy: RetentionPolicy) -> Result<(), String> {
        Err(unsupported())
    }

    async fn get_effective_policies(&self, _scope: &PolicyScope) -> Result<Value, String> {
        Err(unsupported())
    }

    async fn grant_permission(
        &self,
        _scope: &PolicyScope,
        _role: &str,
        _actions: Vec<AuthAction>,
    ) -> Result<(), String> {
        Err(unsupported())
    }

    async fn revoke_permission(&self, _scope: &PolicyScope, _role: &str) -> Result<(), String> {
        Err(unsupported())
    }

    async fn list_permissions(&self, _scope: &PolicyScope) -> Result<PermissionMap, String> {
        Err(unsupported())
    }

    async fn get_backlog(&self, topic: &TopicRef, _sub: Option<&str>) -> Result<BacklogStats, String> {
        let (_, queue) = self.find_queue(&topic.topic).await?;
        Ok(BacklogStats { msg_backlog: queue.queue_size, ..Default::default() })
    }

    async fn raw_request(&self, _req: MqRawRequest) -> Result<MqRawResponse, String> {
        Err(unsupported())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn jolokia_operation_errors_surface_even_when_http_succeeded() {
        let response: JolokiaResponse = serde_json::from_str(r#"{"status":403,"error":"internal details"}"#).unwrap();
        let error = response.into_value::<Value>().unwrap_err();
        assert!(error.contains("403"));
        assert!(!error.contains("internal details"));
    }

    #[test]
    fn maps_text_and_binary_message_previews() {
        let (text, incomplete) = peeked_message(
            1,
            &json!({
                "JMSMessageID": "ID:1",
                "JMSTimestamp": "2023-11-14T22:13:20Z",
                "Text": "待处理",
                "JMSRedelivered": false,
                "StringProperties": {"trace": "a12"},
                "IntProperties": {"attempt": {"key": "attempt", "value": 3}}
            }),
        );
        assert_eq!(text.message_id.as_deref(), Some("ID:1"));
        assert_eq!(text.publish_time.as_deref(), Some("2023-11-14T22:13:20Z"));
        assert_eq!(text.redelivered, Some(false));
        assert_eq!(text.properties["attempt"], "3");
        assert_eq!(text.properties["trace"], "a12");
        assert_eq!(text.payload_text.as_deref(), Some("待处理"));
        assert!(!incomplete);

        let (bytes, incomplete) = peeked_message(2, &json!({"BodyPreview": [-1, 15, 127], "BodyLength": 2048}));
        assert_eq!(BASE64.decode(bytes.payload_base64).unwrap(), [255, 15, 127]);
        assert_eq!(bytes.payload_text, None);
        assert!(incomplete);
    }

    #[tokio::test]
    async fn handles_an_empty_broker_and_browses_the_discovered_queue_over_the_transport_override() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let broker = "org.apache.activemq:brokerName=fixture,type=Broker";
        let queue =
            "org.apache.activemq:brokerName=fixture,destinationName=orders_v2/eu,destinationType=Queue,type=Broker";
        let server = tokio::spawn(async move {
            let search = json!({"type": "search", "mbean": BROKER_MBEAN});
            let broker_found = json!({"status": 200, "value": [broker]});
            let read = json!({
                "type": "read",
                "mbean": format!("{broker},destinationType=Queue,destinationName=*"),
                "attribute": QUEUE_ATTRIBUTES
            });
            let requests = [
                (search.clone(), broker_found.clone()),
                (
                    read.clone(),
                    json!({"status": 404, "value": null, "error_type": "javax.management.InstanceNotFoundException"}),
                ),
                (search, broker_found),
                (
                    read,
                    json!({"status": 200, "value": { (queue): {
                        "Name": "orders:v2/eu", "QueueSize": 2, "ConsumerCount": 0,
                        "ProducerCount": 0, "EnqueueCount": 2, "DequeueCount": 0, "InFlightCount": 0
                    }}}),
                ),
                (
                    json!({"type": "exec", "mbean": queue, "operation": "browse()"}),
                    json!({"status": 200, "value": [
                        {"JMSMessageID": "ID:one", "Text": "first"},
                        {"JMSMessageID": "ID:two", "Text": "second"}
                    ]}),
                ),
            ];
            for (expected, response) in requests {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let (header_end, content_length) =
                    loop {
                        let mut chunk = [0; 1024];
                        let len = stream.read(&mut chunk).await.unwrap();
                        assert_ne!(len, 0);
                        raw.extend_from_slice(&chunk[..len]);
                        if let Some(offset) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                            let headers = std::str::from_utf8(&raw[..offset]).unwrap();
                            let basic = format!("Basic {}", BASE64.encode("viewer:pass"));
                            assert!(headers.lines().any(|line| line.split_once(": ").is_some_and(
                                |(name, value)| name.eq_ignore_ascii_case("authorization") && value == basic
                            )));
                            let headers = headers.to_ascii_lowercase();
                            assert!(headers.starts_with("post /api/jolokia http/1.1\r\n"));
                            assert!(headers.contains("\r\nhost: classic.test:8161"));
                            assert!(headers.contains("\r\norigin: http://classic.test:8161"));
                            let length = headers
                                .lines()
                                .find_map(|line| line.strip_prefix("content-length: "))
                                .unwrap()
                                .parse::<usize>()
                                .unwrap();
                            break (offset + 4, length);
                        }
                    };
                while raw.len() < header_end + content_length {
                    let mut chunk = [0; 1024];
                    let len = stream.read(&mut chunk).await.unwrap();
                    assert_ne!(len, 0);
                    raw.extend_from_slice(&chunk[..len]);
                }
                assert_eq!(
                    serde_json::from_slice::<Value>(&raw[header_end..header_end + content_length]).unwrap(),
                    expected
                );
                let body = response.to_string();
                stream.write_all(format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                ).as_bytes()).await.unwrap();
            }
        });
        let adapter = ActiveMqAdmin::new(
            MqAdminConfig {
                system_kind: MqSystemKind::ActiveMq,
                admin_url: "http://classic.test:8161/api/jolokia".into(),
                auth: MqAuth::Basic { username: "viewer".into(), password: "pass".into() },
                tls_skip_verify: false,
                tls: None,
                pinned_version: None,
                token_signing: None,
                connect_override: None,
                management_connect_override: None,
                socks_proxy: None,
                query_timeout_secs: 2,
                connect_timeout_secs: 2,
                extra: Value::Null,
            }
            .with_connect_override("127.0.0.1", port),
        )
        .unwrap();
        let ns = NamespaceRef { tenant: String::new(), namespace: String::new() };
        assert!(adapter.list_topics(&ns, ListTopicsOpts::default()).await.unwrap().is_empty());
        let topic = TopicRef { topic: "orders:v2/eu".into(), ..Default::default() };
        let result = adapter.peek_messages(&topic, "", 1, PeekMessagesOptions::default()).await.unwrap();
        assert_eq!(result.messages.len(), 1);
        assert_eq!(result.messages[0].payload_text.as_deref(), Some("first"));
        assert!(!result.incomplete);
        server.await.unwrap();
    }
}
