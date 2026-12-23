import type { RedisBlob, RedisCollectionPage, RedisKeyInfo, RedisKeyMetadata, RedisScanResult, RedisStreamPage, RedisValue } from "@/lib/backend/api";
import { buildRedisKeyCsv, buildRedisKeyJson, fetchFullRedisValue, isRedisExportAbort, REDIS_FULL_EXPORT_MAX_ITEMS, RedisExportLimitError, redisPagedItemCount } from "./redisExport";

/** Across every key of one batch export. Shares the single-key cap so both exports stay within the same memory budget. */
export const REDIS_BATCH_EXPORT_MAX_ITEMS = REDIS_FULL_EXPORT_MAX_ITEMS;
/** The archive is assembled in memory (the web build can only hand the browser a finished Blob). */
export const REDIS_BATCH_EXPORT_MAX_BYTES = 256 * 1024 * 1024;
const SCAN_PAGE_SIZE = 1000;
const SCAN_ITERATIONS_PER_CALL = 10;
const METADATA_CHUNK = 500;

export type RedisBatchExportFormat = "json" | "csv";
export type RedisBatchExportScope = "selected" | "pattern";
export type RedisBatchExportLimit = "items" | "bytes";
export type RedisBatchExportPhase = "scanning" | "reading" | "packing" | "saving";

export class RedisBatchExportLimitError extends Error {
  constructor(
    readonly limit: RedisBatchExportLimit,
    readonly max: number,
  ) {
    super(`Redis batch export exceeds ${max} ${limit}`);
    this.name = "RedisBatchExportLimitError";
  }
}

export interface RedisBatchExportApi {
  scanKeys(cursor: number, count: number, iterations: number): Promise<RedisScanResult>;
  metadata(keyRaws: string[]): Promise<RedisKeyMetadata[]>;
  getValue(keyRaw: string): Promise<RedisValue>;
  getRawValue(keyRaw: string): Promise<RedisBlob>;
  collectionPage(keyRaw: string, kind: RedisCollectionPage["kind"], cursor: number, count: number): Promise<RedisCollectionPage>;
  streamPage(keyRaw: string, cursor: string | undefined): Promise<RedisStreamPage>;
}

export interface RedisBatchExportProgress {
  phase: RedisBatchExportPhase;
  /** Keys found while scanning, or keys to read once scanning is over. */
  keysTotal: number;
  keysDone: number;
  /** Share of the key being read, 0..1, so one large key still moves the bar. */
  currentKeyFraction?: number;
  items: number;
  currentKey?: string;
}

/** Why an exported file may not match the key as it is now. */
export type RedisBatchExportChange = "deleted" | "type" | "size";

export interface RedisBatchExportEntry {
  key: string;
  key_raw: string;
  file: string;
  type: string;
  ttl: number;
  items: number;
  changed?: RedisBatchExportChange;
}

export interface RedisBatchExportSkip {
  key: string;
  key_raw: string;
  reason: "deleted" | "error";
  message?: string;
}

export interface RedisBatchExportManifest {
  tool: "DBX";
  connection: string;
  db: number;
  scope: RedisBatchExportScope;
  pattern?: string;
  type_filter?: string;
  no_expiry_only?: boolean;
  format: RedisBatchExportFormat;
  exported_at: string;
  key_count: number;
  item_count: number;
  note: string;
  keys: RedisBatchExportEntry[];
  skipped: RedisBatchExportSkip[];
}

export interface RedisBatchExportRequest {
  connection: string;
  db: number;
  scope: RedisBatchExportScope;
  format: RedisBatchExportFormat;
  /** Keys picked in the browser; ignored for the pattern scope. */
  keys?: Array<Pick<RedisKeyInfo, "key_display" | "key_raw">>;
  pattern?: string;
  typeFilter?: string;
  noExpiryOnly?: boolean;
  /** Pattern scope only: the browser's own projection (scope, type and TTL filters). */
  accept?: (key: RedisKeyInfo) => boolean;
  /** Pattern scope only: fetch TYPE/TTL for scanned keys that lack them before `accept` runs. */
  needsMetadata?: boolean;
}

export interface RedisBatchExportOptions {
  signal?: AbortSignal;
  onProgress?: (progress: RedisBatchExportProgress) => void;
  maxItems?: number;
  maxBytes?: number;
  now?: () => Date;
}

export interface RedisBatchExportResult {
  files: Record<string, Uint8Array>;
  manifest: RedisBatchExportManifest;
}

const encoder = new TextEncoder();

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Redis export cancelled", "AbortError");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingKeyError(error: unknown): boolean {
  return /does not exist/i.test(errorText(error));
}

function isMissingType(type: string | undefined): boolean {
  return !type || type.toLowerCase() === "none";
}

async function fetchMetadata(api: RedisBatchExportApi, keyRaws: string[], signal?: AbortSignal): Promise<Map<string, RedisKeyMetadata>> {
  const byKey = new Map<string, RedisKeyMetadata>();
  for (let start = 0; start < keyRaws.length; start += METADATA_CHUNK) {
    throwIfAborted(signal);
    for (const entry of await api.metadata(keyRaws.slice(start, start + METADATA_CHUNK))) byKey.set(entry.key_raw, entry);
  }
  return byKey;
}

/**
 * Walks SCAN to the end with the browser's pattern and keeps the keys its
 * filters accept. SCAN may return a key more than once, so keys are deduped.
 */
export async function scanRedisKeysForExport(api: RedisBatchExportApi, request: Pick<RedisBatchExportRequest, "accept" | "needsMetadata">, options: RedisBatchExportOptions = {}): Promise<RedisKeyInfo[]> {
  const maxKeys = options.maxItems ?? REDIS_BATCH_EXPORT_MAX_ITEMS;
  const found = new Map<string, RedisKeyInfo>();
  let cursor = 0;
  do {
    throwIfAborted(options.signal);
    const page = await api.scanKeys(cursor, SCAN_PAGE_SIZE, SCAN_ITERATIONS_PER_CALL);
    throwIfAborted(options.signal);
    if (page.cancelled) throw new DOMException("Redis export cancelled", "AbortError");
    let keys = page.keys.filter((key) => !found.has(key.key_raw));
    if (request.needsMetadata) {
      const missing = keys.filter((key) => key.key_type === undefined || key.ttl === undefined).map((key) => key.key_raw);
      if (missing.length) {
        const metadata = await fetchMetadata(api, missing, options.signal);
        keys = keys.map((key) => {
          const entry = metadata.get(key.key_raw);
          return entry ? { ...key, key_type: entry.key_type ?? key.key_type, ttl: entry.ttl } : key;
        });
      }
    }
    for (const key of keys) {
      if (isMissingType(key.key_type) && request.needsMetadata) continue;
      if (request.accept && !request.accept(key)) continue;
      found.set(key.key_raw, key);
    }
    // Each key holds at least one item, so more keys than items can never fit.
    if (found.size > maxKeys) throw new RedisBatchExportLimitError("items", maxKeys);
    options.onProgress?.({ phase: "scanning", keysTotal: found.size, keysDone: 0, items: 0 });
    if (page.cursor !== 0 && page.cursor === cursor) throw new Error("Redis SCAN cursor did not advance during export");
    cursor = page.cursor;
  } while (cursor !== 0);
  return [...found.values()];
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** One archive entry per key. Names are made safe for every OS and unique even on case-insensitive file systems. */
export function redisBatchExportFileName(keyDisplay: string, extension: string, used: Set<string>): string {
  // eslint-disable-next-line no-control-regex -- control characters are invalid in file names
  let base = keyDisplay.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_").slice(0, 120);
  base = base.replace(/[. ]+$/, "") || "key";
  if (WINDOWS_RESERVED_NAME.test(base)) base = `_${base}`;
  let name = `keys/${base}.${extension}`;
  for (let suffix = 2; used.has(name.toLowerCase()); suffix++) name = `keys/${base}~${suffix}.${extension}`;
  used.add(name.toLowerCase());
  return name;
}

function itemCount(value: RedisValue): number {
  return redisPagedItemCount(value) ?? 1;
}

function expectedItemCount(value: RedisValue): number | undefined {
  const data = value.data;
  return data.kind === "hash" || data.kind === "list" || data.kind === "set" || data.kind === "zset" || data.kind === "stream" ? data.total : undefined;
}

function blobByteLength(blob: RedisBlob): number {
  const encoded = blob.raw_base64;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return Math.floor((encoded.length * 3) / 4) - padding;
}

/** Large strings and bitmaps arrive as a bounded preview; the export needs every byte. */
async function withFullContent(value: RedisValue, api: RedisBatchExportApi, bytesLeft: number, maxBytes: number): Promise<RedisValue> {
  const data = value.data;
  if ((data.kind !== "string" && data.kind !== "bitmap") || !data.truncated) return value;
  // Without a known size (kvrocks bitmaps, a denied STRLEN) the check has to wait for the bytes.
  if (data.total_bytes !== undefined && data.total_bytes > bytesLeft) throw new RedisBatchExportLimitError("bytes", maxBytes);
  const content = await api.getRawValue(value.key_raw);
  if (blobByteLength(content) > bytesLeft) throw new RedisBatchExportLimitError("bytes", maxBytes);
  return { ...value, data: { ...data, content, truncated: false } };
}

/**
 * Reads every requested key in full, one key at a time, and returns one file
 * per key plus a manifest. Redis has no snapshot across keys, so the result is
 * best effort: keys that vanish are skipped and keys that change while they are
 * read are flagged in the manifest instead of failing the whole export.
 */
export async function collectRedisBatchExport(api: RedisBatchExportApi, request: RedisBatchExportRequest, options: RedisBatchExportOptions = {}): Promise<RedisBatchExportResult> {
  const maxItems = options.maxItems ?? REDIS_BATCH_EXPORT_MAX_ITEMS;
  const maxBytes = options.maxBytes ?? REDIS_BATCH_EXPORT_MAX_BYTES;
  const keys = request.scope === "pattern" ? await scanRedisKeysForExport(api, request, { ...options, maxItems }) : [...new Map((request.keys ?? []).map((key) => [key.key_raw, key])).values()];
  const files: Record<string, Uint8Array> = {};
  const entries: RedisBatchExportEntry[] = [];
  const skipped: RedisBatchExportSkip[] = [];
  const usedNames = new Set<string>();
  const exportedTypes = new Map<string, string>();
  let items = 0;
  let bytes = 0;
  const report = (keysDone: number, currentKey?: string, extraItems = 0, currentKeyFraction = 0) => options.onProgress?.({ phase: "reading", keysTotal: keys.length, keysDone, items: items + extraItems, currentKey, currentKeyFraction });

  for (const [index, key] of keys.entries()) {
    throwIfAborted(options.signal);
    report(index, key.key_display);
    let value: RedisValue;
    try {
      const preview = await api.getValue(key.key_raw);
      throwIfAborted(options.signal);
      // A key that expired or was deleted after it was listed reads back as TYPE "none", not as an error.
      if (isMissingType(preview.redis_type)) {
        skipped.push({ key: key.key_display, key_raw: key.key_raw, reason: "deleted" });
        continue;
      }
      const previewTotal = expectedItemCount(preview);
      value = await withFullContent(preview, api, maxBytes - bytes, maxBytes);
      value = await fetchFullRedisValue(
        value,
        {
          collectionPage: (kind, cursor, count) => api.collectionPage(key.key_raw, kind, cursor, count),
          streamPage: (cursor) => api.streamPage(key.key_raw, cursor),
        },
        { signal: options.signal, maxItems: maxItems - items, onProgress: (count) => report(index, key.key_display, count, previewTotal ? Math.min(1, count / previewTotal) : 0) },
      );
    } catch (error) {
      if (isRedisExportAbort(error) || error instanceof RedisBatchExportLimitError) throw error;
      if (error instanceof RedisExportLimitError) throw new RedisBatchExportLimitError("items", maxItems);
      if (isMissingKeyError(error)) skipped.push({ key: key.key_display, key_raw: key.key_raw, reason: "deleted" });
      else skipped.push({ key: key.key_display, key_raw: key.key_raw, reason: "error", message: errorText(error) });
      continue;
    }

    const count = itemCount(value);
    items += count;
    if (items > maxItems) throw new RedisBatchExportLimitError("items", maxItems);
    const content = encoder.encode(request.format === "csv" ? buildRedisKeyCsv(value) : buildRedisKeyJson(value));
    bytes += content.byteLength;
    if (bytes > maxBytes) throw new RedisBatchExportLimitError("bytes", maxBytes);
    const file = redisBatchExportFileName(key.key_display, request.format, usedNames);
    files[file] = content;
    const expected = expectedItemCount(value);
    entries.push({ key: key.key_display, key_raw: key.key_raw, file, type: value.redis_type, ttl: value.ttl, items: count, ...(expected !== undefined && expected !== count ? { changed: "size" as const } : {}) });
    exportedTypes.set(key.key_raw, value.redis_type);
    report(index + 1);
  }

  // A key that was deleted or retyped after it was read no longer matches its file.
  if (entries.length) {
    const metadata = await fetchMetadata(
      api,
      entries.map((entry) => entry.key_raw),
      options.signal,
    );
    for (const entry of entries) {
      const now = metadata.get(entry.key_raw);
      if (!now) continue;
      if (isMissingType(now.key_type)) entry.changed = "deleted";
      else if (now.key_type!.toLowerCase() !== exportedTypes.get(entry.key_raw)?.toLowerCase()) entry.changed = "type";
    }
  }

  const manifest: RedisBatchExportManifest = {
    tool: "DBX",
    connection: request.connection,
    db: request.db,
    scope: request.scope,
    ...(request.scope === "pattern" ? { pattern: request.pattern ?? "*", type_filter: request.typeFilter ?? "all", no_expiry_only: Boolean(request.noExpiryOnly) } : {}),
    format: request.format,
    exported_at: (options.now?.() ?? new Date()).toISOString(),
    key_count: entries.length,
    item_count: items,
    note: "Keys are read one after another, so this is not a point-in-time snapshot. Keys marked `changed` were modified, deleted or retyped while the export ran.",
    keys: entries,
    skipped,
  };
  files["manifest.json"] = encoder.encode(JSON.stringify(manifest, null, 2));
  return { files, manifest };
}

export async function zipRedisBatchExport(files: Record<string, Uint8Array>): Promise<Uint8Array> {
  const { zip } = await import("fflate");
  return new Promise((resolve, reject) => {
    zip(files, (error, data) => (error ? reject(error) : resolve(data)));
  });
}

export function redisBatchExportChangedCount(manifest: RedisBatchExportManifest): number {
  return manifest.keys.filter((entry) => entry.changed).length;
}
