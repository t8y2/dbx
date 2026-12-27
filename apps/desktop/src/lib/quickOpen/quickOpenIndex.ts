import { decodeQuickOpenMetadataStatusCache } from "@/lib/quickOpen/quickOpenMetadataCache";

const QUICK_OPEN_METADATA_INDEX_UNSUPPORTED_TYPES = new Set([
  "redis",
  "mongodb",
  "dynamodb",
  "elasticsearch",
  "easysearch",
  "meilisearch",
  "solr",
  "couchdb",
  "hbase",
  "qdrant",
  "weaviate",
  "chromadb",
  "milvus",
  "victoriametrics",
  "etcd",
  "zookeeper",
  "mq",
  "mqtt",
  "nacos",
  "consul",
  "salesforce",
  "influxdb",
  "influxdb3",
  "neo4j",
  "nebula",
  "plugin",
]);

export function isQuickOpenMetadataIndexSupported(dbType: string): boolean {
  return !QUICK_OPEN_METADATA_INDEX_UNSUPPORTED_TYPES.has(dbType);
}

export type QuickOpenIndexState = "not-built" | "ready" | "building" | "partial" | "failed";

export interface QuickOpenIndexProgress {
  scannedTables: number;
  totalTables: number;
  collectedItems: number;
  currentScope?: string;
}

export interface QuickOpenIndexStatus {
  connectionId: string;
  state: QuickOpenIndexState;
  itemCount: number;
  capturedAt?: string;
  error?: string;
  truncated?: boolean;
  maxItems?: number;
  progress?: QuickOpenIndexProgress;
}

export function quickOpenIndexStatus(connectionId: string, payload: unknown, nowMs = Date.now(), expectedFingerprint?: string): QuickOpenIndexStatus {
  const cache = decodeQuickOpenMetadataStatusCache(payload, nowMs);
  // Older and passively collected snapshots are usable for search without a recorded build.
  if (!cache?.state || cache.connectionId !== connectionId) return { connectionId, state: "not-built", itemCount: 0 };
  if (expectedFingerprint !== undefined && cache.connectionFingerprint !== expectedFingerprint) return { connectionId, state: "not-built", itemCount: 0 };
  return {
    connectionId,
    state: cache.state,
    itemCount: cache.itemCount,
    capturedAt: cache.capturedAt,
    ...(cache.error ? { error: cache.error } : {}),
    ...(cache.truncated ? { truncated: true } : {}),
    ...(typeof cache.maxItems === "number" ? { maxItems: cache.maxItems } : {}),
  };
}
