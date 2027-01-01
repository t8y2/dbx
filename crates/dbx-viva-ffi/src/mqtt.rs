//! MQTT: what the console of a broker asks. It does what `src-tauri/src/commands/mqtt_cmd.rs`
//! of the desktop client does; the web server has no routes for it.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;

use dbx_core::connection::{AppState, PoolKind};
use dbx_core::models::connection::DatabaseType;
use dbx_core::mqtt::client::MqttClient;
use dbx_core::mqtt::service;
use dbx_core::mqtt::types::{
    MqttBrokerInfo, MqttMessage, MqttMessageDirection, MqttPublishRequest, MqttQoS, MqttSavedTopic,
};
use dbx_core::persistence::storage::MQTT_MESSAGE_HISTORY_MAX_MESSAGES;
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::value::{RawValue, to_raw_value};

use crate::methods::with;
use crate::session::{Session, configured};

const LIVE_MESSAGES: usize = 200;

/// Whether a method opens its connection. Asking for news must not do that, or a connection
/// the user has closed would come back by itself.
pub(crate) fn connects(method: &str) -> bool {
    method.starts_with("mqtt.") && method != "mqtt.poll"
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    #[serde(alias = "id")]
    connection_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Topic {
    connection_id: String,
    topic: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    connection_id: String,
    topic: String,
    qos: MqttQoS,
    no_local: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TopicConfig {
    connection_id: String,
    config: MqttSavedTopic,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Publication {
    connection_id: String,
    request: MqttPublishRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Retention {
    connection_id: String,
    minutes: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Deletion {
    connection_id: String,
    message: MqttMessage,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Poll {
    connection_id: String,
    /// Messages of one of these count, or all when there is none.
    topics: Vec<String>,
    /// What was answered last, which is not sent again.
    #[serde(default)]
    known: String,
    messages: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    info: MqttBrokerInfo,
    subscribed: Vec<(String, MqttQoS)>,
    saved: Vec<MqttSavedTopic>,
}

#[derive(Serialize)]
struct News {
    status: Status,
    version: String,
    messages: Option<Box<RawValue>>,
}

pub(crate) fn call(session: &Session, method: &str, params: &str) -> Result<Box<RawValue>, String> {
    match method {
        "mqtt.open" => with(params, |r: Connection| {
            session.run(|state| async move { Ok(status(&*open(&state, &r.connection_id).await?).await) })
        }),
        "mqtt.poll" => with(params, |r: Poll| session.run(|state| async move { poll(&state, r).await })),
        "mqtt.subscribe" => with(params, |r: Subscription| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                service::subscribe(&client, &r.topic, r.qos, r.no_local).await?;
                keep_topics(&state, &r.connection_id, &client).await
            })
        }),
        "mqtt.unsubscribe" => with(params, |r: Topic| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                service::unsubscribe(&client, &r.topic).await?;
                keep_topics(&state, &r.connection_id, &client).await
            })
        }),
        "mqtt.saveTopic" => with(params, |r: TopicConfig| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                client.save_topic_config(r.config).await?;
                keep_topics(&state, &r.connection_id, &client).await
            })
        }),
        "mqtt.deleteTopic" => with(params, |r: Topic| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                client.delete_topic_config(&r.topic).await?;
                keep_topics(&state, &r.connection_id, &client).await
            })
        }),
        "mqtt.publish" => with(params, |r: Publication| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                let _history = client.lock_message_history().await;
                let sent = service::publish(&client, &r.request).await?;
                if let Err(error) = state.storage.append_mqtt_sent_message(&r.connection_id, &sent).await {
                    eprintln!("The history of MQTT misses a message that was sent: {error}");
                }
                Ok(())
            })
        }),
        "mqtt.retention" => with(params, |r: Retention| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                let Some(minutes) = r.minutes else {
                    return state.storage.mqtt_message_retention_minutes(&r.connection_id).await;
                };
                let _history = client.lock_message_history().await;
                let oldest = state.storage.set_mqtt_message_retention_minutes(&r.connection_id, minutes).await?;
                client.prune_messages_before(oldest).await;
                Ok(minutes)
            })
        }),
        "mqtt.clear" => with(params, |r: Connection| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                let _history = client.lock_message_history().await;
                service::clear_messages(&client).await?;
                state.storage.clear_mqtt_message_history(&r.connection_id).await
            })
        }),
        "mqtt.deleteMessage" => with(params, |r: Deletion| {
            session.run(|state| async move {
                let client = open(&state, &r.connection_id).await?;
                let _history = client.lock_message_history().await;
                state.storage.delete_mqtt_message_history_entry(&r.connection_id, &r.message).await?;
                service::delete_message(&client, &r.message).await;
                Ok(())
            })
        }),
        method => Err(format!("Unknown DBX method: {method}")),
    }
}

async fn connected(state: &AppState, id: &str) -> Result<Arc<MqttClient>, String> {
    match state.pool_handle(id).await {
        Some(PoolKind::Mqtt(client)) => Ok(client),
        _ => Err("The connection is not open".into()),
    }
}

async fn open(state: &Arc<AppState>, id: &str) -> Result<Arc<MqttClient>, String> {
    if configured(state, id).await?.db_type != DatabaseType::Mqtt {
        return Err("The connection is not to an MQTT broker".into());
    }
    state.get_or_create_pool(id, None).await?;
    connected(state, id).await
}

async fn status(client: &MqttClient) -> Status {
    Status {
        info: client.broker_info().await,
        subscribed: client.list_topics().await,
        saved: client.desired_topic_configs().await,
    }
}

/// Write the subscriptions to the connection, which subscribes again when it is opened.
async fn keep_topics(state: &AppState, id: &str, client: &MqttClient) -> Result<(), String> {
    let topics = serde_json::to_value(client.desired_topic_configs().await).map_err(|error| error.to_string())?;
    match state.storage.save_connection_mqtt_saved_topics(id, topics.clone()).await {
        // A connection of the command line is in no store. Its subscriptions last as long as it.
        Err(error) if !error.starts_with("Connection config not found") => return Err(error),
        _ => {}
    }
    if let Some(config) = state.configs.write().await.get_mut(id) {
        let external = config.external_config.get_or_insert_with(|| json!({}));
        external
            .as_object_mut()
            .ok_or("The settings of the connection are no object")?
            .insert("savedTopics".into(), topics);
    }
    Ok(())
}

async fn poll(state: &AppState, asked: Poll) -> Result<News, String> {
    let client = connected(state, &asked.connection_id).await?;
    let status = status(&client).await;
    if !asked.messages {
        return Ok(News { status, version: asked.known, messages: None });
    }
    let mut found = messages(state, &asked.connection_id, &client).await?;
    found.retain(|message| asked.topics.is_empty() || asked.topics.iter().any(|filter| covers(filter, &message.topic)));
    let found = to_raw_value(&found).map_err(|error| error.to_string())?;
    let mut hasher = DefaultHasher::new();
    found.get().hash(&mut hasher);
    let version = format!("{:x}", hasher.finish());
    let messages = (version != asked.known).then_some(found);
    Ok(News { status, version, messages })
}

/// The stored messages and those that came since, the last one first. What came is stored.
async fn messages(state: &AppState, id: &str, client: &Arc<MqttClient>) -> Result<Vec<MqttMessage>, String> {
    let _history = client.lock_message_history().await;
    match state.storage.mqtt_message_history_cutoff_ms(id).await {
        Ok(oldest) => client.prune_messages_before(oldest).await,
        Err(error) => eprintln!("It is unknown how long to keep messages of MQTT: {error}"),
    }
    let live = service::get_messages(client, None, LIVE_MESSAGES).await?;
    if let Err(error) = state.storage.reconcile_mqtt_message_history(id, &live).await {
        eprintln!("The messages of MQTT were not stored: {error}");
    }
    let stored = state.storage.load_mqtt_message_history(id).await.unwrap_or_else(|error| {
        eprintln!("The stored messages of MQTT cannot be read: {error}");
        Vec::new()
    });
    Ok(merged(stored, live))
}

fn merged(stored: Vec<MqttMessage>, live: Vec<MqttMessage>) -> Vec<MqttMessage> {
    let identity = |message: &MqttMessage| {
        (
            message.topic.clone(),
            message.payload_base64.clone(),
            message.qos,
            message.retain,
            message.direction == MqttMessageDirection::Sent,
            message.received_at_ms,
        )
    };
    // The same message can have come twice, so they are counted.
    let mut known = HashMap::new();
    for message in &stored {
        *known.entry(identity(message)).or_insert(0usize) += 1;
    }
    let mut all = stored;
    for message in live {
        match known.get_mut(&identity(&message)) {
            Some(left) if *left > 0 => *left -= 1,
            _ => all.push(message),
        }
    }
    all.sort_by_key(|message| message.received_at_ms);
    all.reverse();
    all.truncate(MQTT_MESSAGE_HISTORY_MAX_MESSAGES);
    all
}

/// Whether a filter with wildcards covers a topic.
fn covers(filter: &str, topic: &str) -> bool {
    if filter == topic {
        return true;
    }
    let mut levels = topic.split('/');
    let mut parts = filter.split('/').peekable();
    while let Some(part) = parts.next() {
        if part == "#" {
            return parts.peek().is_none();
        }
        match levels.next() {
            Some(level) if part == "+" || part == level => {}
            _ => return false,
        }
    }
    levels.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(text: &str, at: u64) -> MqttMessage {
        MqttMessage {
            topic: "a/b".into(),
            payload_base64: text.into(),
            payload_text: None,
            qos: 0,
            retain: false,
            received_at_ms: at,
            direction: MqttMessageDirection::Received,
        }
    }

    #[test]
    fn filters_cover_topics_by_level() {
        for (filter, topic, covered) in [
            ("a/b", "a/b", true),
            ("a/+", "a/b", true),
            ("a/+", "a/b/c", false),
            ("a/#", "a/b/c", true),
            ("a/#", "a", true),
            ("#", "a/b", true),
            ("+/b", "a/b", true),
            ("a/b", "a", false),
            ("a/#/c", "a/b/c", false),
        ] {
            assert_eq!(covers(filter, topic), covered, "{filter} {topic}");
        }
    }

    #[test]
    fn what_is_stored_and_live_counts_once_and_twice_when_it_came_twice() {
        let all =
            merged(vec![message("x", 1), message("y", 3)], vec![message("x", 1), message("x", 1), message("z", 2)]);
        let order: Vec<_> =
            all.iter().map(|message| (message.payload_base64.as_str(), message.received_at_ms)).collect();
        assert_eq!(order, [("y", 3), ("z", 2), ("x", 1), ("x", 1)]);
    }

    #[test]
    fn asking_for_news_opens_nothing() {
        assert!(connects("mqtt.open") && connects("mqtt.publish"));
        assert!(!connects("mqtt.poll") && !connects("mq.info"));
    }
}
