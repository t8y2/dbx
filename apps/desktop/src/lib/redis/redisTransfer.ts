import * as api from "@/lib/backend/api";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { chunkRedisKeyRaws } from "./redisKeyBatch";
import { quoteRedisKeyRaw } from "./redisCommandPreview";
import { fetchFullRedisValue, redisExportRecord } from "./redisExport";
import { REDIS_VALUE_PREVIEW_LIMIT_KIB_MAX } from "./redisValuePreviewLimit";

export type TransferMode = "copy" | "move" | "export" | "restore";
export type TransferFormat = "backup" | "json" | "csv";
export interface BackupEntry {
  key_raw: string;
  payload: string;
  ttl_ms: number;
}

export const TRANSFER_FILE_LIMIT = 64 * 1024 * 1024;
const backupFormat = "dbx-redis-v1";
const encoder = new TextEncoder();

function canonicalBase64(value: unknown): value is string {
  return typeof value === "string" && btoa(atob(value)) === value;
}

// Validate the entire manifest before the first write. Redis verifies each
// DUMP checksum and RDB version when RESTORE processes that key.
export function parseRedisBackup(text: string): BackupEntry[] {
  const file = JSON.parse(text);
  const seen = new Set<string>();
  if (file?.format !== backupFormat || !Array.isArray(file.entries) || !file.entries.length) throw new Error("Invalid Redis backup");
  return file.entries.map((item: BackupEntry) => {
    if (!item || !canonicalBase64(item.key_raw) || seen.has(item.key_raw) || !canonicalBase64(item.payload) || item.payload.length < 16 || !Number.isSafeInteger(item.ttl_ms) || (item.ttl_ms !== -1 && item.ttl_ms <= 0)) {
      throw new Error("Invalid Redis backup entry");
    }
    seen.add(item.key_raw);
    return { key_raw: item.key_raw, payload: item.payload, ttl_ms: item.ttl_ms };
  });
}

interface TransferOptions {
  connectionId: string;
  db: number;
  signal: AbortSignal;
  progress: (count: number) => void;
}
type TransferRequest = TransferOptions & ({ mode: "copy" | "move"; keys: string[]; target: number; replace: boolean } | { mode: "restore"; entries: BackupEntry[]; replace: boolean } | { mode: "export"; keys: string[]; format: TransferFormat });

export interface TransferSummary {
  applied: number;
  skipped: number;
  failed: number;
  details: string[];
  cancelled: boolean;
  error?: string;
}

async function readRecord({ connectionId, db, signal }: TransferOptions, key: string, format: TransferFormat): Promise<string | undefined> {
  if (format === "backup") {
    const [entry] = await api.redisTransferKeys(connectionId, db, [key], { kind: "dump" });
    if (entry.status === "skipped") return;
    if (entry.status !== "dumped") throw new Error(entry.status === "failed" ? entry.message : "Invalid DUMP response");
    if (!Number.isSafeInteger(entry.ttl_ms)) throw new Error("Redis TTL exceeds safe integer range");
    return JSON.stringify({ key_raw: key, payload: entry.payload, ttl_ms: entry.ttl_ms });
  }
  const value = await api.redisGetValue(connectionId, db, key, REDIS_VALUE_PREVIEW_LIMIT_KIB_MAX * 1024);
  if (value.ttl === -2 || value.redis_type === "none") return;
  let budget = TRANSFER_FILE_LIMIT;
  function bounded<T>(page: T): T {
    budget -= encoder.encode(JSON.stringify(page)).length;
    if (budget < 0) throw new Error("Redis key exceeds 64 MiB");
    return page;
  }
  const full = await fetchFullRedisValue(
    value,
    {
      collectionPage: async (kind, cursor, count) => bounded(await api.redisLoadMore(connectionId, db, key, kind, cursor, count)),
      streamPage: async (cursor) => bounded(await api.redisGetStreamEntries(connectionId, db, key, cursor)),
    },
    { signal },
  );
  return redisExportRecord(full, format);
}

async function exportKeys(request: Extract<TransferRequest, { mode: "export" }>, summary: TransferSummary) {
  const { db, keys, format, signal, progress } = request;
  const prefix = format === "csv" ? "key,type,ttl_seconds,value\r\n" : format === "backup" ? '{"format":"' + backupFormat + '","entries":[' : "[";
  const suffix = format === "csv" ? "" : format === "backup" ? "]}" : "]";
  const separator = format === "csv" ? "\r\n" : ",\n";
  let remaining = TRANSFER_FILE_LIMIT - prefix.length - suffix.length;
  const records: string[] = [];
  for (const key of keys) {
    if (signal.aborted) return;
    const record = await readRecord(request, key, format);
    if (signal.aborted) return;
    if (record == null) summary.skipped++;
    else {
      remaining -= encoder.encode(record).length + (records.length ? separator.length : 0);
      if (remaining < 0) throw new Error("Redis export exceeds 64 MiB");
      records.push(record);
    }
    progress(records.length + summary.skipped);
  }
  if (!records.length) return;
  const extension = format === "backup" ? "dbxredis" : format;
  const saved = await saveTextFile(prefix + records.join(separator) + suffix, "redis-db" + db + "-" + Date.now() + "." + extension, format === "backup" ? "DBX Redis" : format.toUpperCase(), extension, { operation: "redis-key-export" });
  if (saved) summary.applied = records.length;
  else summary.cancelled = true;
}

export async function runRedisTransfer(request: TransferRequest): Promise<TransferSummary> {
  const { connectionId, db, signal, progress } = request;
  const summary: TransferSummary = { applied: 0, skipped: 0, failed: 0, details: [], cancelled: false };
  async function submit(batch: string[], action: api.RedisTransfer) {
    const results = await api.redisTransferKeys(connectionId, db, batch, action);
    if (results.length !== batch.length) throw new Error("Incomplete Redis transfer response");
    results.forEach((result, index) => {
      if (result.status === "dumped") throw new Error("Unexpected Redis transfer response");
      summary[result.status]++;
      if (result.status === "failed" && summary.details.length < 10) summary.details.push(quoteRedisKeyRaw(batch[index]) + " · " + result.message);
    });
    progress(summary.applied + summary.skipped + summary.failed);
  }
  try {
    if (request.mode === "export") {
      await exportKeys(request, summary);
    } else if (request.mode === "restore") {
      for (const entry of request.entries) {
        if (signal.aborted) break;
        await submit([entry.key_raw], { kind: "restore", payload: entry.payload, ttl_ms: entry.ttl_ms, replace: request.replace });
      }
    } else {
      const { mode, target, replace } = request;
      for (const batch of chunkRedisKeyRaws(request.keys, 64)) {
        if (signal.aborted) break;
        await submit(batch, mode === "move" ? { kind: mode, target } : { kind: mode, target, replace });
      }
    }
  } catch (error) {
    if (!signal.aborted) summary.error = error instanceof Error ? error.message : String(error);
  }
  summary.cancelled ||= signal.aborted;
  return summary;
}
