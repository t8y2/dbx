import { invoke } from "@tauri-apps/api/core";
import type { MqttMessage } from "@/types/mqtt";

export async function mqttGetBrokerInfo(connectionId: string) {
  return invoke("mqtt_get_broker_info", { connectionId });
}

export async function mqttSubscribe(connectionId: string, topic: string, qos?: string | null, noLocal?: boolean) {
  return invoke("mqtt_subscribe", { connectionId, topic, qos: qos ?? null, noLocal: noLocal ?? false });
}

export async function mqttSaveTopicConfig(connectionId: string, topic: string, qos: string, noLocal: boolean, enabled = false, alias = "") {
  return invoke("mqtt_save_topic_config", { connectionId, config: { topic, qos, noLocal, enabled, alias: alias.trim() } });
}

export async function mqttDeleteTopicConfig(connectionId: string, topic: string) {
  return invoke("mqtt_delete_topic_config", { connectionId, topic });
}

export async function mqttUnsubscribe(connectionId: string, topic: string) {
  return invoke("mqtt_unsubscribe", { connectionId, topic });
}

export async function mqttPublish(connectionId: string, request: { topic: string; payloadBase64: string; payloadText?: string | null; qos: string; retain: boolean }) {
  return invoke("mqtt_publish", { connectionId, request });
}

export async function mqttListTopics(connectionId: string) {
  return invoke("mqtt_list_topics", { connectionId });
}

export async function mqttListSavedTopicConfigs(connectionId: string) {
  return invoke("mqtt_list_saved_topic_configs", { connectionId });
}

export async function mqttListSubscriptionStatuses(connectionId: string) {
  return invoke("mqtt_list_subscription_statuses", { connectionId });
}

export async function mqttGetTopicTree(connectionId: string) {
  return invoke("mqtt_get_topic_tree", { connectionId });
}

export async function mqttGetMessages(connectionId: string, topicFilter?: string | string[] | null, limit?: number | null) {
  return invoke("mqtt_get_messages", { connectionId, topicFilter: topicFilter ?? null, limit: limit ?? null });
}

export async function mqttMessageRetentionMinutes(connectionId: string, minutes?: number) {
  return invoke<number>("mqtt_message_retention_minutes", { connectionId, minutes: minutes ?? null });
}

export async function mqttClearMessages(connectionId: string) {
  return invoke("mqtt_clear_messages", { connectionId });
}

export async function mqttDeleteMessage(connectionId: string, message: MqttMessage) {
  return invoke("mqtt_delete_message", { connectionId, message });
}
