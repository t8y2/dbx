import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

export interface MqttPublishHistoryEntry {
  topic: string;
  qos: 0 | 1 | 2;
  retain: boolean;
}

const MAX_HISTORY = 50;
const storageKey = (connectionId: string) => `dbx-mqtt-publish-history:${connectionId}`;

export function historyEntryKey(entry: MqttPublishHistoryEntry): string {
  return JSON.stringify([entry.topic, entry.qos, entry.retain]);
}

/** 历史按连接隔离，按使用时间从旧到新排列。 */
export function loadPublishHistory(connectionId: string): MqttPublishHistoryEntry[] {
  try {
    const parsed: unknown = JSON.parse(safeLocalStorageGet(storageKey(connectionId)) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const unique = new Map<string, MqttPublishHistoryEntry>();
    for (const value of parsed) {
      if (!value || typeof value.topic !== "string" || !value.topic.trim() || /[#+]/.test(value.topic) || ![0, 1, 2].includes(value.qos) || typeof value.retain !== "boolean") continue;
      const entry = { topic: value.topic, qos: value.qos, retain: value.retain };
      const key = historyEntryKey(entry);
      unique.delete(key);
      unique.set(key, entry);
    }
    return [...unique.values()].slice(-MAX_HISTORY);
  } catch {
    return [];
  }
}

export function rememberPublish(connectionId: string, entry: MqttPublishHistoryEntry): MqttPublishHistoryEntry[] {
  const key = historyEntryKey(entry);
  const entries = [...loadPublishHistory(connectionId).filter((item) => historyEntryKey(item) !== key), entry].slice(-MAX_HISTORY);
  return safeLocalStorageSet(storageKey(connectionId), JSON.stringify(entries)) ? entries : loadPublishHistory(connectionId);
}

export function removePublishHistory(connectionId: string, entry: MqttPublishHistoryEntry): MqttPublishHistoryEntry[] {
  const entries = loadPublishHistory(connectionId).filter((item) => historyEntryKey(item) !== historyEntryKey(entry));
  return safeLocalStorageSet(storageKey(connectionId), JSON.stringify(entries)) ? entries : loadPublishHistory(connectionId);
}
