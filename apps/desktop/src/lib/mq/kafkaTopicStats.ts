import type { KafkaDeleteRecords } from "@/types/mq";

export interface KafkaPartitionStatsRow {
  partition: number;
  beginOffset: number;
  endOffset: number;
  messageCount: number;
  leader: number;
  replicas: number[];
  isr: number[];
}

export function extractKafkaPartitionRows(raw: unknown): KafkaPartitionStatsRow[] {
  return arrayObjects(objectRecord(raw).partitionStats)
    .map((body) => ({
      partition: numberField(body.partition) ?? 0,
      beginOffset: numberField(body.beginOffset) ?? 0,
      endOffset: numberField(body.endOffset) ?? 0,
      messageCount: numberField(body.messageCount) ?? 0,
      leader: numberField(body.leader) ?? -1,
      replicas: numberArrayField(body.replicas),
      isr: numberArrayField(body.isr),
    }))
    .sort((left, right) => left.partition - right.partition);
}

export function isKafkaStatsPayload(raw: unknown): boolean {
  const root = objectRecord(raw);
  return Array.isArray(root.partitionStats) || (numberField(root.partitions) !== undefined && numberField(root.replicationFactor) !== undefined && numberField(root.totalMessages) !== undefined);
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arrayObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item)) : [];
}

function numberField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function numberArrayField(value: unknown): number[] {
  return Array.isArray(value) ? value.map(numberField).filter((item): item is number => item !== undefined) : [];
}

// Destructive operations must never inherit display fallbacks (e.g. a missing
// partition becoming 0) or round a broker's 64-bit offset through JS Number.
export function exactKafkaOffset(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n) return value;
  return undefined;
}

export function kafkaDeletePreview(topic: string, raw: unknown): KafkaDeleteRecords | undefined {
  const { name, topicId, connectionGeneration, partitions, partitionStats } = objectRecord(raw);
  if (typeof connectionGeneration !== "string" || !connectionGeneration) return;
  if (name !== topic || typeof topicId !== "string" || !topicId.trim() || !Array.isArray(partitionStats) || partitionStats.length !== partitions || partitions === 0) return;
  const seen = new Set<number>();
  const ranges: KafkaDeleteRecords["ranges"] = [];
  for (const item of partitionStats) {
    const row = objectRecord(item);
    const partition = row.partition;
    const beginOffset = exactKafkaOffset(row.beginOffset);
    const beforeOffset = exactKafkaOffset(row.endOffset);
    if (typeof partition !== "number" || !Number.isInteger(partition) || partition < 0 || partition >= partitions || seen.has(partition)) return;
    if (beginOffset === undefined || beforeOffset === undefined || BigInt(beginOffset) > BigInt(beforeOffset)) return;
    seen.add(partition);
    if (beginOffset !== beforeOffset) ranges.push({ partition, beginOffset, beforeOffset });
  }
  return { topic, topicId, connectionGeneration, partitionCount: partitions, ranges: ranges.sort((a, b) => a.partition - b.partition) };
}
