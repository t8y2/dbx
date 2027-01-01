import type { RedisCollectionPage, RedisHashItem, RedisListItem, RedisSetItem, RedisStreamEntry, RedisStreamPage, RedisValue, RedisZsetItem } from "@/lib/backend/api";
import { escapeCsvField } from "@/lib/export/csvQuoteMode";
import { isRedisBlob, redisBlobRawText } from "./redisValuePresentation";

function csvCell(input: unknown): string {
  const value = input === null || input === undefined ? "" : isRedisBlob(input) ? redisBlobRawText(input) : typeof input === "string" ? input : (JSON.stringify(input) ?? "");
  const text = /^[\t\r\n]|^\s*[=+@＝＋＠－-]/.test(value) ? "'" + value : value;
  return escapeCsvField(text, "all");
}

function csvNumber(value: string): string {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? escapeCsvField(value, "all") : csvCell(value);
}

function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(",");
}

export function buildRedisKeyCsv(entry: RedisValue): string {
  switch (entry.data.kind) {
    case "hash":
      return ["field,value", ...entry.data.items.map((item) => csvRow([item.field, item.value]))].join("\r\n");
    case "list":
      return ["index,value", ...entry.data.items.map((item) => csvRow([item.index, item.value]))].join("\r\n");
    case "set":
      return ["value", ...entry.data.items.map((item) => csvRow([item.member]))].join("\r\n");
    case "zset":
      return ["member,score", ...entry.data.items.map((item) => [csvCell(item.member), csvNumber(item.score)].join(","))].join("\r\n");
    case "stream":
      return ["id,fields", ...entry.data.entries.map((streamEntry) => csvRow([streamEntry.id, streamEntry.fields]))].join("\r\n");
    case "string":
      return ["value", csvRow([entry.data.content])].join("\r\n");
    case "json":
      return ["value", csvRow([entry.data.value])].join("\r\n");
    case "bitmap":
      return ["value", csvRow([entry.data.content])].join("\r\n");
    case "hyperloglog":
      return ["count", csvRow([entry.data.count])].join("\r\n");
    case "unknown":
      return ["type", csvRow([entry.data.redis_type])].join("\r\n");
  }
}

export const REDIS_FULL_EXPORT_MAX_ITEMS = 100_000;
const REDIS_FULL_EXPORT_PAGE_SIZE = 1000;

export type RedisExportScope = "loaded" | "full";

/** Written into JSON exports of paged kinds so a partial file can't pass for the whole value. */
export interface RedisExportSummary {
  scope: RedisExportScope;
  complete: boolean;
  exported: number;
  total?: number;
}

export interface RedisFullValueFetchers {
  collectionPage(keyType: string, cursor: number, count: number): Promise<RedisCollectionPage>;
  streamPage(cursor: string | undefined): Promise<RedisStreamPage>;
}

export interface RedisFullValueOptions {
  signal?: AbortSignal;
  onProgress?: (count: number) => void;
  maxItems?: number;
}

export class RedisExportLimitError extends Error {
  constructor(readonly maxItems: number) {
    super(`Redis value has more than ${maxItems} items`);
    this.name = "RedisExportLimitError";
  }
}

export function isRedisExportAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("Redis export cancelled", "AbortError");
}

export function redisPagedItemCount(value: RedisValue): number | undefined {
  switch (value.data.kind) {
    case "hash":
    case "list":
    case "set":
    case "zset":
      return value.data.items.length;
    case "stream":
      return value.data.entries.length;
    default:
      return undefined;
  }
}

async function fetchAllCollectionItems<T>(value: RedisValue, fetchers: RedisFullValueFetchers, identity: ((item: T) => string) | undefined, options: RedisFullValueOptions): Promise<T[]> {
  const kind = value.data.kind;
  const maxItems = options.maxItems ?? REDIS_FULL_EXPORT_MAX_ITEMS;
  const items: T[] = [];
  // HSCAN/SSCAN may return an element more than once while the hash table rehashes.
  const seen = identity ? new Set<string>() : undefined;
  let cursor = 0;
  do {
    throwIfAborted(options.signal);
    // TairHash returns hash rows but must be scanned with its own Redis type.
    const page = await fetchers.collectionPage(value.redis_type, cursor, REDIS_FULL_EXPORT_PAGE_SIZE);
    throwIfAborted(options.signal);
    if (page.kind !== kind) throw new Error(`Redis key changed from ${kind} to ${page.kind} during export`);
    for (const item of page.items as T[]) {
      if (seen && identity) {
        const id = identity(item);
        if (seen.has(id)) continue;
        seen.add(id);
      }
      items.push(item);
    }
    if (items.length > maxItems) throw new RedisExportLimitError(maxItems);
    options.onProgress?.(items.length);
    const next = page.scan_cursor ?? 0;
    // The driver may reuse an overflow cursor while it drains a nonempty buffered page.
    if (next !== 0 && next === cursor && page.items.length === 0) throw new Error("Redis collection cursor did not advance during export");
    cursor = next;
  } while (cursor > 0);
  return items;
}

async function fetchAllStreamEntries(fetchers: RedisFullValueFetchers, options: RedisFullValueOptions): Promise<RedisStreamEntry[]> {
  const maxItems = options.maxItems ?? REDIS_FULL_EXPORT_MAX_ITEMS;
  const entries: RedisStreamEntry[] = [];
  let cursor: string | undefined;
  do {
    throwIfAborted(options.signal);
    const page = await fetchers.streamPage(cursor);
    throwIfAborted(options.signal);
    entries.push(...page.entries);
    if (entries.length > maxItems) throw new RedisExportLimitError(maxItems);
    options.onProgress?.(entries.length);
    if (page.next_cursor && page.next_cursor === cursor) throw new Error("Redis stream cursor did not advance during export");
    cursor = page.next_cursor;
  } while (cursor);
  return entries;
}

/** Re-reads a paged key from its first page to the end, independent of what the viewer has loaded or filtered. */
export async function fetchFullRedisValue(value: RedisValue, fetchers: RedisFullValueFetchers, options: RedisFullValueOptions = {}): Promise<RedisValue> {
  const data = value.data;
  switch (data.kind) {
    case "hash":
      return { ...value, data: { ...data, items: await fetchAllCollectionItems<RedisHashItem>(value, fetchers, (item) => item.field.raw_base64, options), scan_cursor: undefined } };
    case "set":
      return { ...value, data: { ...data, items: await fetchAllCollectionItems<RedisSetItem>(value, fetchers, (item) => item.member.raw_base64, options), scan_cursor: undefined } };
    case "list":
      return { ...value, data: { ...data, items: await fetchAllCollectionItems<RedisListItem>(value, fetchers, undefined, options), scan_cursor: undefined } };
    case "zset":
      return { ...value, data: { ...data, items: await fetchAllCollectionItems<RedisZsetItem>(value, fetchers, undefined, options), scan_cursor: undefined } };
    case "stream":
      return { ...value, data: { ...data, entries: await fetchAllStreamEntries(fetchers, options), next_cursor: undefined } };
    default:
      return value;
  }
}

export function buildRedisKeyJson(value: RedisValue, summary?: RedisExportSummary): string {
  return JSON.stringify(summary ? { ...value, export: summary } : value, null, 2);
}

export function redisExportFileNameSuffix(summary?: RedisExportSummary): string {
  if (!summary || summary.complete) return "";
  return summary.total != null ? `-loaded-${summary.exported}-of-${summary.total}` : `-loaded-${summary.exported}`;
}

/** One record per key. Keep nested field/member ordering and escape non-text values. */
export function redisExportRecord(entry: RedisValue, format: "csv" | "json"): string {
  const data = entry.data;
  let value: unknown;
  switch (data.kind) {
    case "string":
    case "bitmap":
      if (data.truncated) throw new Error("Redis value exceeds the export limit");
      value = data.content;
      break;
    case "json":
      value = data.value;
      break;
    case "stream":
      value = data.entries;
      break;
    case "hyperloglog":
      if (data.count == null) throw new Error("Redis cardinality unavailable");
      value = data.count;
      break;
    case "unknown":
      throw new Error("Unsupported Redis type: " + entry.redis_type);
    default:
      value = data.items;
  }
  const text = (_: string, item: unknown) => (isRedisBlob(item) ? redisBlobRawText(item) : item);
  if (format === "json") {
    return JSON.stringify({ key: entry.key_display, type: entry.redis_type, ttl: entry.ttl, value }, text);
  }
  return [csvCell(entry.key_display), csvCell(entry.redis_type), csvNumber(String(entry.ttl)), csvCell(Array.isArray(value) ? JSON.stringify(value, text) : value)].join(",");
}
