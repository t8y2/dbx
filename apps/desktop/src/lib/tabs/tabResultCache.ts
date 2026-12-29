import { decodeSnapshot, prepareTabResultSnapshot, unpackSnapshot } from "@/lib/query/results/resultCodec";
import { resultStats, type TabResultSnapshot } from "@/lib/query/results/resultSnapshot";
export { buildTabResultSnapshot, type TabResultSnapshot } from "@/lib/query/results/resultSnapshot";
export { encodeTabResultSnapshot } from "@/lib/query/results/resultCodec";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { apiUrl } from "@/lib/common/webPath";

const DB_NAME = "dbx-tab-runtime-cache";
const DB_VERSION = 2;
const RESULT_STORE = "resultSnapshots";
const RESULT_METADATA_STORE = "resultSnapshotMetadata";
const DEFAULT_PERSISTENT_CACHE_BYTES = 512 * 1024 * 1024;
const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export type ResultCacheBackendName = "indexed-db" | "runtime";

export interface ResultCacheMetadata {
  key: string;
  rowCount: number;
  columnCount: number;
  byteSize: number;
  createdAt: number;
  lastAccessedAt: number;
  ownerId?: string;
}

export interface ResultCachePruneOptions {
  liveKeys: string[];
  maxBytes: number;
  orphanGraceMs: number;
  maxAgeMs?: number;
}

export interface ResultCachePruneResult {
  deletedEntries: number;
  deletedBytes: number;
  orphanDeletions: number;
  remainingEntries: number;
  remainingBytes: number;
}

export interface ResultCacheBackend {
  name: ResultCacheBackendName;
  available: () => boolean;
  read: (key: string) => Promise<Uint8Array | undefined>;
  write: (key: string, bytes: Uint8Array, stats: { rowCount: number; columnCount: number }, ownerId?: string) => Promise<boolean>;
  delete: (key: string) => Promise<void>;
  listMetadata: () => Promise<ResultCacheMetadata[]>;
  prune: (options: ResultCachePruneOptions) => Promise<ResultCachePruneResult>;
  deleteOwner: (ownerId: string) => Promise<void>;
}

const resultCacheDiagnostics = {
  cacheBytes: 0,
  evictions: 0,
  deserializationCount: 0,
  deserializationDurationMs: 0,
  serializationCount: 0,
  serializationDurationMs: 0,
  serializedBytes: 0,
  orphanDeletions: 0,
  corruptSnapshots: 0,
  cacheReads: 0,
  cacheHits: 0,
  longestCodecPhaseMs: 0,
};

export function getResultCacheDiagnostics() {
  return { ...resultCacheDiagnostics };
}

function indexedDb(): IDBFactory | undefined {
  return typeof globalThis.indexedDB === "undefined" ? undefined : globalThis.indexedDB;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

let dbPromise: Promise<IDBDatabase | null> | undefined;
// A version check alone cannot prevent an already dispatched write from
// finishing after a newer write/delete. Order each key independently, including
// reads that may promote a legacy entry back to the primary backend.
const cacheTails = new Map<string, Promise<void>>();
// Decoded rows are mutable. Only overlapping restores for the same tab
// can share them, and only until another operation enters this key's queue.
const pendingReads = new Map<string, { owner: object; result: Promise<TabResultSnapshot | undefined> }>();
const pendingWrites = new Map<string, symbol>();

async function withCacheKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
  pendingReads.delete(key);
  const previous = cacheTails.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => {},
    () => {},
  );
  cacheTails.set(key, tail);
  try {
    return await result;
  } finally {
    if (cacheTails.get(key) === tail) {
      cacheTails.delete(key);
      pendingReads.delete(key);
    }
  }
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const idb = indexedDb();
  if (!idb) return Promise.resolve(null);

  dbPromise = new Promise((resolve) => {
    const request = idb.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RESULT_STORE)) db.createObjectStore(RESULT_STORE);
      if (!db.objectStoreNames.contains(RESULT_METADATA_STORE)) db.createObjectStore(RESULT_METADATA_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      console.warn("[DBX][tab-result-cache:open:error]", request.error);
      resolve(null);
    };
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

async function writeIndexedDbCache(key: string, bytes: Uint8Array, stats: { rowCount: number; columnCount: number }, ownerId?: string): Promise<boolean> {
  const db = await openCacheDb();
  if (!db) return false;
  const previous = (await requestToPromise(db.transaction(RESULT_METADATA_STORE, "readonly").objectStore(RESULT_METADATA_STORE).get(key))) as ResultCacheMetadata | undefined;
  const transaction = db.transaction([RESULT_STORE, RESULT_METADATA_STORE], "readwrite");
  const metadataStore = transaction.objectStore(RESULT_METADATA_STORE);
  const now = Date.now();
  await Promise.all([
    requestToPromise(transaction.objectStore(RESULT_STORE).put(bytes, key)),
    requestToPromise(
      metadataStore.put(
        {
          key,
          rowCount: stats.rowCount,
          columnCount: stats.columnCount,
          byteSize: bytes.byteLength,
          createdAt: previous?.createdAt ?? now,
          lastAccessedAt: now,
          ownerId,
        } satisfies ResultCacheMetadata,
        key,
      ),
    ),
  ]);
  return true;
}

async function readIndexedDbCache(key: string): Promise<Uint8Array | undefined> {
  const db = await openCacheDb();
  if (!db) return undefined;
  const value = await requestToPromise(db.transaction(RESULT_STORE, "readonly").objectStore(RESULT_STORE).get(key));
  if (isBinaryPayload(value)) {
    const previous = (await requestToPromise(db.transaction(RESULT_METADATA_STORE, "readonly").objectStore(RESULT_METADATA_STORE).get(key))) as ResultCacheMetadata | undefined;
    const store = db.transaction(RESULT_METADATA_STORE, "readwrite").objectStore(RESULT_METADATA_STORE);
    const now = Date.now();
    await requestToPromise(store.put(previous ? { ...previous, lastAccessedAt: now } : { key, rowCount: 0, columnCount: 0, byteSize: value.byteLength, createdAt: now, lastAccessedAt: now }, key));
  }
  return isBinaryPayload(value) ? new Uint8Array(value) : undefined;
}

async function deleteIndexedDbCache(key: string): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  const transaction = db.transaction([RESULT_STORE, RESULT_METADATA_STORE], "readwrite");
  await Promise.all([requestToPromise(transaction.objectStore(RESULT_STORE).delete(key)), requestToPromise(transaction.objectStore(RESULT_METADATA_STORE).delete(key))]);
}

async function listIndexedDbCacheMetadata(): Promise<ResultCacheMetadata[]> {
  const db = await openCacheDb();
  if (!db) return [];
  const transaction = db.transaction([RESULT_STORE, RESULT_METADATA_STORE], "readonly");
  const metadataRequest = transaction.objectStore(RESULT_METADATA_STORE).getAll();
  const keysRequest = transaction.objectStore(RESULT_STORE).getAllKeys();
  const [metadata, keys] = await Promise.all([requestToPromise(metadataRequest) as Promise<ResultCacheMetadata[]>, requestToPromise(keysRequest)]);
  const byKey = new Map(metadata.map((entry) => [entry.key, entry]));
  const missingKeys = keys.map(String).filter((key) => !byKey.has(key));
  const migratedMetadata: ResultCacheMetadata[] = [];
  for (const key of missingKeys) {
    const value = await requestToPromise(db.transaction(RESULT_STORE, "readonly").objectStore(RESULT_STORE).get(key));
    const now = Date.now();
    const entry: ResultCacheMetadata = {
      key,
      rowCount: 0,
      columnCount: 0,
      byteSize: isBinaryPayload(value) ? value.byteLength : 0,
      createdAt: now,
      lastAccessedAt: now,
    };
    byKey.set(key, entry);
    migratedMetadata.push(entry);
  }
  if (migratedMetadata.length) {
    const migration = db.transaction(RESULT_METADATA_STORE, "readwrite").objectStore(RESULT_METADATA_STORE);
    await Promise.all(migratedMetadata.map((entry) => requestToPromise(migration.put(entry, entry.key))));
  }
  return [...byKey.values()];
}

export function selectResultCachePruneKeys(metadata: ResultCacheMetadata[], options: ResultCachePruneOptions, now = Date.now()): { keys: string[]; result: ResultCachePruneResult } {
  const live = new Set(options.liveKeys);
  const ordered = [...metadata].sort((left, right) => left.lastAccessedAt - right.lastAccessedAt || left.key.localeCompare(right.key));
  const deleted = new Set<string>();
  let remainingBytes = ordered.reduce((total, entry) => total + entry.byteSize, 0);
  let orphanDeletions = 0;
  for (const entry of ordered) {
    if (live.has(entry.key)) continue;
    const orphanExpired = now - entry.createdAt >= Math.max(0, options.orphanGraceMs);
    const ageExpired = options.maxAgeMs !== undefined && now - entry.lastAccessedAt >= Math.max(0, options.maxAgeMs);
    if (!orphanExpired && !ageExpired) continue;
    deleted.add(entry.key);
    remainingBytes -= entry.byteSize;
    if (orphanExpired) orphanDeletions += 1;
  }
  for (const entry of ordered) {
    if (remainingBytes <= Math.max(0, options.maxBytes)) break;
    if (live.has(entry.key) || deleted.has(entry.key)) continue;
    deleted.add(entry.key);
    remainingBytes -= entry.byteSize;
  }
  const deletedBytes = ordered.filter((entry) => deleted.has(entry.key)).reduce((total, entry) => total + entry.byteSize, 0);
  return {
    keys: [...deleted],
    result: {
      deletedEntries: deleted.size,
      deletedBytes,
      orphanDeletions,
      remainingEntries: ordered.length - deleted.size,
      remainingBytes,
    },
  };
}

async function pruneIndexedDbCache(options: ResultCachePruneOptions): Promise<ResultCachePruneResult> {
  const selection = selectResultCachePruneKeys(await listIndexedDbCacheMetadata(), options);
  await Promise.all(selection.keys.map(deleteIndexedDbCache));
  return selection.result;
}

async function deleteIndexedDbCacheOwner(ownerId: string): Promise<void> {
  const metadata = await listIndexedDbCacheMetadata();
  await Promise.all(metadata.filter((entry) => entry.ownerId === ownerId).map((entry) => deleteIndexedDbCache(entry.key)));
}

function bytesToBase64(bytes: Uint8Array): string {
  if ("toBase64" in bytes && typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    // Accept the typed array directly instead of spreading its iterator into
    // a temporary argument list for every chunk of a large Web cache entry.
    binary += Reflect.apply(String.fromCharCode, null, bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function canUseRemoteRuntimeCache(): boolean {
  return typeof btoa !== "undefined" && typeof atob !== "undefined" && (isTauriRuntime() || typeof fetch !== "undefined");
}

async function writeRemoteRuntimeCache(key: string, bytes: Uint8Array, stats: { rowCount: number; columnCount: number }, ownerId?: string): Promise<boolean> {
  if (!canUseRemoteRuntimeCache()) return false;
  try {
    if (isTauriRuntime()) {
      const { invoke } = await import("@tauri-apps/api/core");
      const metadata = new TextEncoder().encode(JSON.stringify({ key, ...stats, ownerId }));
      await invoke("save_tab_runtime_cache_bytes", bytes, { headers: { "x-dbx-cache": bytesToBase64(metadata) } });
      return true;
    }
    const response = await fetch(apiUrl("/api/tab-runtime-cache"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key,
        payloadBase64: bytesToBase64(bytes),
        rowCount: stats.rowCount,
        columnCount: stats.columnCount,
        ownerId,
      }),
    });
    return response.ok;
  } catch (error) {
    console.warn("[DBX][tab-result-cache:remote-write:error]", { key, error });
    return false;
  }
}

function normalizeRuntimeMetadata(entry: Record<string, unknown>): ResultCacheMetadata {
  return {
    key: String(entry.key ?? ""),
    rowCount: Number(entry.rowCount ?? 0),
    columnCount: Number(entry.columnCount ?? 0),
    byteSize: Number(entry.byteSize ?? 0),
    createdAt: Number(entry.createdAt ?? 0),
    lastAccessedAt: Number(entry.lastAccessedAt ?? 0),
    ownerId: typeof entry.ownerId === "string" ? entry.ownerId : undefined,
  };
}

async function listRemoteRuntimeCacheMetadata(): Promise<ResultCacheMetadata[]> {
  if (!canUseRemoteRuntimeCache()) return [];
  if (isTauriRuntime()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const entries = await invoke<Record<string, unknown>[]>("list_tab_runtime_cache_metadata");
    return entries.map(normalizeRuntimeMetadata);
  }
  const response = await fetch(apiUrl("/api/tab-runtime-cache/metadata"));
  if (!response.ok) return [];
  return ((await response.json()) as Record<string, unknown>[]).map(normalizeRuntimeMetadata);
}

async function pruneRemoteRuntimeCache(options: ResultCachePruneOptions): Promise<ResultCachePruneResult> {
  if (isTauriRuntime()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<ResultCachePruneResult>("prune_tab_runtime_cache", { request: options });
  }
  const response = await fetch(apiUrl("/api/tab-runtime-cache/prune"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
  if (!response.ok) throw new Error(`Runtime cache prune failed: ${response.status}`);
  return response.json() as Promise<ResultCachePruneResult>;
}

async function deleteRemoteRuntimeCacheOwner(ownerId: string): Promise<void> {
  try {
    if (isTauriRuntime()) {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("delete_tab_runtime_cache_owner", { ownerId });
      return;
    }
    await fetch(apiUrl(`/api/tab-runtime-cache/owner?owner_id=${encodeURIComponent(ownerId)}`), { method: "DELETE" });
  } catch {
    // Cache deletion is best-effort; the entry expires server-side anyway.
  }
}

async function readRemoteRuntimeCache(key: string): Promise<Uint8Array | undefined> {
  if (!canUseRemoteRuntimeCache()) return undefined;
  try {
    if (isTauriRuntime()) {
      const { invoke } = await import("@tauri-apps/api/core");
      const payload = await invoke<ArrayBuffer | number[]>("load_tab_runtime_cache_bytes", { key });
      const bytes = new Uint8Array(payload);
      return bytes.byteLength ? bytes : undefined;
    }
    const response = await fetch(apiUrl(`/api/tab-runtime-cache?key=${encodeURIComponent(key)}`));
    if (!response.ok) return undefined;
    const entry = (await response.json()) as { payloadBase64?: string } | null;
    return entry?.payloadBase64 ? base64ToBytes(entry.payloadBase64) : undefined;
  } catch (error) {
    console.warn("[DBX][tab-result-cache:remote-read:error]", { key, error });
    return undefined;
  }
}

async function deleteRemoteRuntimeCache(key: string): Promise<void> {
  if (!canUseRemoteRuntimeCache()) return;
  try {
    if (isTauriRuntime()) {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("delete_tab_runtime_cache", { key });
      return;
    }
    await fetch(apiUrl(`/api/tab-runtime-cache?key=${encodeURIComponent(key)}`), { method: "DELETE" });
  } catch {
    // Best-effort delete (the entry expires server-side). Deliberately silent: logging
    // here after a vitest run finishes races worker teardown and has failed CI runs
    // ("Closing rpc while onUserConsoleLog was pending").
  }
}

const indexedDbBackend: ResultCacheBackend = {
  name: "indexed-db",
  available: () => indexedDb() !== undefined,
  read: readIndexedDbCache,
  write: writeIndexedDbCache,
  delete: deleteIndexedDbCache,
  listMetadata: listIndexedDbCacheMetadata,
  prune: pruneIndexedDbCache,
  deleteOwner: deleteIndexedDbCacheOwner,
};

const runtimeBackend: ResultCacheBackend = {
  name: "runtime",
  available: canUseRemoteRuntimeCache,
  read: readRemoteRuntimeCache,
  write: writeRemoteRuntimeCache,
  delete: deleteRemoteRuntimeCache,
  listMetadata: listRemoteRuntimeCacheMetadata,
  prune: pruneRemoteRuntimeCache,
  deleteOwner: deleteRemoteRuntimeCacheOwner,
};

export interface ResultCacheRuntimeConfig {
  primary: ResultCacheBackendName;
  fallbackEnabled: boolean;
}

export function resultCacheRuntimeConfig(tauriRuntime = isTauriRuntime(), environment = import.meta.env): ResultCacheRuntimeConfig {
  const configured = environment.VITE_DBX_RESULT_CACHE_BACKEND;
  const primary = tauriRuntime || configured === "http" || configured === "runtime" ? "runtime" : "indexed-db";
  return { primary, fallbackEnabled: environment.VITE_DBX_RESULT_CACHE_FALLBACK !== "false" };
}

export function resultCacheBackendOrder(tauriRuntime = isTauriRuntime(), config = resultCacheRuntimeConfig(tauriRuntime)): ResultCacheBackendName[] {
  return config.primary === "runtime" ? ["runtime", "indexed-db"] : ["indexed-db", "runtime"];
}

function availableResultCacheBackends(includeLegacyFallback = true): ResultCacheBackend[] {
  const byName: Record<ResultCacheBackendName, ResultCacheBackend> = {
    "indexed-db": indexedDbBackend,
    runtime: runtimeBackend,
  };
  const config = resultCacheRuntimeConfig();
  const order = resultCacheBackendOrder(isTauriRuntime(), config);
  const selected = includeLegacyFallback || config.fallbackEnabled ? order : order.slice(0, 1);
  return selected.map((name) => byName[name]).filter((backend) => backend.available());
}

export async function writeResultCacheBackends(backends: ResultCacheBackend[], key: string, bytes: Uint8Array, stats: { rowCount: number; columnCount: number }, isCurrent: () => boolean = () => true, ownerId?: string): Promise<boolean> {
  for (const backend of backends) {
    if (!isCurrent()) return false;
    try {
      if (await backend.write(key, bytes, stats, ownerId)) return true;
    } catch (error) {
      console.warn("[DBX][tab-result-cache:write:error]", { key, backend: backend.name, error });
    }
  }
  return false;
}

export async function readResultCacheBackends(backends: ResultCacheBackend[], key: string): Promise<{ bytes: Uint8Array; backend: ResultCacheBackend } | undefined> {
  for (const backend of backends) {
    try {
      const bytes = await backend.read(key);
      if (bytes) return { bytes, backend };
    } catch (error) {
      console.warn("[DBX][tab-result-cache:read:error]", { key, backend: backend.name, error });
    }
  }
  return undefined;
}

export async function promoteFallbackResultCacheRead(backends: ResultCacheBackend[], key: string, cached: { bytes: Uint8Array; backend: ResultCacheBackend }, stats: { rowCount: number; columnCount: number }, ownerId?: string): Promise<boolean> {
  const primary = backends[0];
  if (!primary || cached.backend === primary) return false;
  return primary.write(key, cached.bytes, stats, ownerId);
}

function isBinaryPayload(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array || value instanceof ArrayBuffer;
}

export function decodeTabResultSnapshot(bytes: Uint8Array | ArrayBuffer): TabResultSnapshot | undefined {
  return decodeSnapshot(bytes, recordCorruptSnapshot);
}

function recordCorruptSnapshot() {
  resultCacheDiagnostics.corruptSnapshots += 1;
}

// Count CPU phases separately so that scheduling delays don't inflate codec time.
function timeCodecPhase<T>(counter: "serializationDurationMs" | "deserializationDurationMs", run: () => T): T {
  const start = performance.now();
  const value = run();
  const duration = performance.now() - start;
  resultCacheDiagnostics[counter] += duration;
  resultCacheDiagnostics.longestCodecPhaseMs = Math.max(resultCacheDiagnostics.longestCodecPhaseMs, duration);
  return value;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function tabResultCacheKey(tabId: string): string {
  return `tab:${tabId}:result`;
}

function afterActiveResultPaint(): Promise<void> {
  if (typeof window === "undefined" || typeof requestAnimationFrame === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    // rAF callbacks and their microtasks precede paint. Resume in a new task.
    // Background WebViews may throttle animation frames indefinitely.
    const fallback = setTimeout(resolve, 100);
    requestAnimationFrame(() => {
      clearTimeout(fallback);
      setTimeout(resolve, 0);
    });
  });
}

export async function writeTabResultSnapshot(key: string, snapshot: TabResultSnapshot | undefined, ownerId?: string): Promise<boolean> {
  if (!snapshot) return false;
  const token = Symbol();
  pendingWrites.set(key, token);
  const current = () => pendingWrites.get(key) === token;
  try {
    return await withCacheKey(key, async () => {
      if (!current()) return false;
      await afterActiveResultPaint();
      if (!current()) return false;
      const stats = resultStats(snapshot);
      const serialize = timeCodecPhase("serializationDurationMs", () => prepareTabResultSnapshot(snapshot, { shareResults: true }));
      if (stats.rowCount * stats.columnCount >= 250_000 && typeof window !== "undefined") {
        await nextTask();
        if (!current()) return false;
      }
      const encoded = timeCodecPhase("serializationDurationMs", serialize);
      resultCacheDiagnostics.serializationCount += 1;
      resultCacheDiagnostics.serializedBytes += encoded.byteLength;
      const saved = await writeResultCacheBackends(availableResultCacheBackends(false), key, encoded, stats, current, ownerId);
      return saved && current();
    });
  } catch (error) {
    console.warn("[DBX][tab-result-cache:encode:error]", { key, error });
    return false;
  } finally {
    if (current()) pendingWrites.delete(key);
  }
}

export async function readTabResultSnapshot(key: string, owner?: object): Promise<TabResultSnapshot | undefined> {
  const pending = pendingReads.get(key);
  if (owner && pending?.owner === owner) return pending.result;
  const result = withCacheKey(key, async () => {
    const backends = availableResultCacheBackends(true);
    resultCacheDiagnostics.cacheReads += 1;
    const cached = await readResultCacheBackends(backends, key);
    if (!cached) return undefined;
    const restore = timeCodecPhase("deserializationDurationMs", () => unpackSnapshot(cached.bytes, recordCorruptSnapshot));
    resultCacheDiagnostics.deserializationCount += 1;
    if (!restore) return undefined;
    if (cached.bytes.byteLength >= 1024 * 1024 && typeof window !== "undefined") await nextTask();
    const snapshot = timeCodecPhase("deserializationDurationMs", restore);
    if (!snapshot) return undefined;
    resultCacheDiagnostics.cacheHits += 1;
    if (cached.backend !== backends[0]) {
      // Failed promotion must not make a readable backup unavailable.
      await promoteFallbackResultCacheRead(backends, key, cached, resultStats(snapshot)).catch(() => false);
    }
    return snapshot;
  });
  if (owner) pendingReads.set(key, { owner, result });
  return result;
}

export async function deleteTabResultSnapshot(key: string): Promise<void> {
  pendingWrites.delete(key);
  await withCacheKey(key, async () => {
    const outcomes = await Promise.allSettled(availableResultCacheBackends().map((backend) => backend.delete(key)));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") console.warn("[DBX][tab-result-cache:delete:error]", { key, error: outcome.reason });
    }
  });
}

export async function pruneTabResultSnapshots(liveKeys: Iterable<string>, options: Partial<Omit<ResultCachePruneOptions, "liveKeys">> = {}): Promise<ResultCachePruneResult | undefined> {
  const primary = availableResultCacheBackends(false)[0];
  if (!primary) return undefined;
  pendingReads.clear();
  const result = await primary.prune({
    liveKeys: [...new Set(liveKeys)],
    maxBytes: options.maxBytes ?? DEFAULT_PERSISTENT_CACHE_BYTES,
    orphanGraceMs: options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS,
    maxAgeMs: options.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
  });
  resultCacheDiagnostics.cacheBytes = result.remainingBytes;
  resultCacheDiagnostics.evictions += result.deletedEntries;
  resultCacheDiagnostics.orphanDeletions += result.orphanDeletions;
  return result;
}

export async function deleteTabResultSnapshotsForOwner(ownerId: string): Promise<void> {
  pendingReads.clear();
  await Promise.all(availableResultCacheBackends(true).map((backend) => backend.deleteOwner(ownerId)));
}
