import type { KafkaHeaderEntry, KafkaScanResult, KafkaScannedMessage, PeekedMessage } from "@/types/mq";

export const KAFKA_LAST_PRESETS = [100, 500, 1000, 5000, 10000] as const;
export const DEFAULT_KAFKA_MAX_RESULTS = 10_000;
export const HARD_MAX_KAFKA_RESULTS = 100_000;

export function formatKafkaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${Math.round(value)} B` : `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

function normalizeHeaderEntries(headers?: Record<string, string>, entries?: KafkaHeaderEntry[]): Array<[string, string]> {
  if (entries && entries.length > 0) {
    return entries.map((e) => [e.key, e.value]);
  }
  return Object.entries(headers ?? {});
}

function clipHeaderVal(value: string, maxLen = 0): string {
  if (value === "") return '""';
  if (maxLen > 0 && value.length > maxLen) return `${value.slice(0, maxLen)}…`;
  return value;
}

export function formatHeadersPreview(headers?: Record<string, string>, entries?: KafkaHeaderEntry[]): string {
  const list = normalizeHeaderEntries(headers, entries);
  if (!list.length) return "—";
  const head = list
    .slice(0, 2)
    .map(([k, v]) => `${k}=${clipHeaderVal(v, 24)}`)
    .join(", ");
  return list.length > 2 ? `${head} +${list.length - 2}` : head;
}

export function formatHeadersTooltip(headers?: Record<string, string>, entries?: KafkaHeaderEntry[]): string {
  const list = normalizeHeaderEntries(headers, entries);
  if (!list.length) return "";
  return list.map(([k, v]) => `${k}=${clipHeaderVal(v)}`).join("\n");
}

export function scannedMessageToPeeked(message: KafkaScannedMessage, index: number): PeekedMessage {
  const properties: Record<string, string> = {
    partition: String(message.partition),
    size: String(message.size),
  };
  if (message.valueTruncated) {
    properties.valueTruncated = "true";
  }
  if (message.keyIsBinary) {
    properties.keyIsBinary = "true";
  }
  return {
    position: index + 1,
    messageId: String(message.offset),
    key: message.key,
    publishTime: String(message.timestamp),
    properties,
    headers: message.headers ?? {},
    payloadBase64: message.payloadBase64,
    payloadText: message.payloadText,
  };
}

export function explainKafkaScanWarnings(result: KafkaScanResult, t: (key: string, params?: Record<string, unknown>) => string): string[] {
  return (result.warnings ?? []).map((code) => {
    switch (code) {
      case "scan>1000":
        return t("mqMessages.kafkaWarnScanLarge");
      case "result-cap":
        return t("mqMessages.kafkaWarnResultCap", {
          raw: (result.matchedRaw ?? result.matched).toLocaleString(),
          returned: result.matched.toLocaleString(),
        });
      case "key-partition":
        return result.keyPartition == null
          ? t("mqMessages.kafkaWarnKeyPartitionGeneric")
          : t("mqMessages.kafkaWarnKeyPartition", {
              partition: result.keyPartition,
              total: result.keyPartitionCount ?? "?",
              skipped: Math.max(0, (result.keyPartitionCount ?? 1) - 1),
            });
      case "timeout":
        return t("mqMessages.kafkaWarnTimeout");
      case "cancelled":
        return t("mqMessages.kafkaWarnCancelled");
      case "cache-compacted-topic":
        return t("mqMessages.kafkaWarnCacheCompacted");
      case "cache-unsupported-topic-id":
        return t("mqMessages.kafkaWarnCacheNoTopicId");
      case "cache-policy-unknown":
        return t("mqMessages.kafkaWarnCachePolicyUnknown");
      case "cache-degraded":
        return t("mqMessages.kafkaWarnCacheDegraded");
      case "cache-trimmed":
        return t("mqMessages.kafkaWarnCacheTrimmed");
      default:
        return code;
    }
  });
}
