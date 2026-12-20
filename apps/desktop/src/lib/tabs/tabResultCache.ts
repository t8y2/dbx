import type { QueryResult, QueryTab } from "@/types/database";
import { decode, encode } from "@msgpack/msgpack";
import { toRaw } from "vue";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { apiUrl } from "@/lib/common/webPath";

const DB_NAME = "dbx-tab-runtime-cache";
const DB_VERSION = 2;
const RESULT_STORE = "resultSnapshots";
const RESULT_METADATA_STORE = "resultSnapshotMetadata";
const DEFAULT_PERSISTENT_CACHE_BYTES = 512 * 1024 * 1024;
const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PAYLOAD_MAGIC = "DBX_TAB_RESULT_CACHE";
const PAYLOAD_VERSION = 1;
// Private cache entries can refer back to an earlier result in the same
// snapshot. Exported archives keep their original, self-contained v1 layout.
const SHARED_RESULTS_VERSION = 2;
const PAYLOAD_CODEC = "msgpack-columnar";
type CellValue = QueryResult["rows"][number][number];

export interface TabResultSnapshot {
  result?: QueryResult;
  results?: QueryResult[];
  activeResultIndex?: number;
  resultEditorFingerprint?: string;
  /**
   * Source ordering retained while a local grid sort is active. It must travel
   * with the snapshot so clearing the sort after a cache/archive restore can
   * still return to the original result order.
   */
  resultLocalSortOriginalRows?: QueryResult["rows"];
  resultLocalSortOriginalLargeValueCells?: QueryResult["large_value_cells"];
  resultLocalSortOriginalRawKeyCells?: QueryResult["raw_key_cells"];
  resultLocalSortOriginalMongoDocuments?: QueryResult["mongo_documents"];
  resultLocalSortOriginalMongoCopyDocuments?: QueryResult["mongo_copy_documents"];
  resultRuns?: QueryTab["resultRuns"];
  activeResultRunId?: string;
  /**
   * Logical-result identity for the tab-switch view snapshot cache. Required at
   * the tab level because a data tab has no result run to carry it; query tabs
   * additionally carry it per run through `resultRuns`.
   */
  resultViewGeneration?: string;
  queryAnalysis?: QueryTab["queryAnalysis"];
  querySourceColumns?: QueryTab["querySourceColumns"];
  queryWriteTargets?: QueryTab["queryWriteTargets"];
  resultColumnComments?: QueryTab["resultColumnComments"];
  resultColumnTypeLabels?: QueryTab["resultColumnTypeLabels"];
  queryDisplaySourceColumns?: QueryTab["queryDisplaySourceColumns"];
  queryEditabilityReason?: QueryTab["queryEditabilityReason"];
  mongoEditTarget?: QueryTab["mongoEditTarget"];
  tableMeta?: QueryTab["tableMeta"];
  resultPageSql?: string;
  resultPageLimit?: number;
  resultPageOffset?: number;
  resultExecutedPageLimit?: number;
  resultExecutedPageOffset?: number;
  resultCountSql?: string;
  resultTotalRowCount?: number;
  cachedAt: number;
}

interface ColumnarQueryResult {
  columns: string[];
  neo4j_node_cells?: QueryResult["neo4j_node_cells"];
  spatial_columns?: QueryResult["spatial_columns"];
  spatial_values?: QueryResult["spatial_values"];
  large_value_cells?: QueryResult["large_value_cells"];
  raw_key_cells?: QueryResult["raw_key_cells"];
  execution_error?: true;
  statement_index?: number;
  column_types?: string[];
  local_column_filters?: QueryResult["local_column_filters"];
  columnValues: CellValue[][];
  rowCount: number;
  mongo_documents?: unknown[];
  mongo_copy_documents?: unknown[];
  redis_console_output?: string;
  affected_rows: number;
  execution_time_ms: number;
  server_execute_time_us?: number;
  client_request_wait_ms?: number;
  query_timings_ms?: QueryResult["query_timings_ms"];
  client_prepare_ms?: number;
  client_result_ms?: number;
  timing_page_count?: number;
  truncated?: boolean;
  has_more?: boolean;
  page_has_more?: boolean;
  sqlPage?: QueryResult["sqlPage"];
  executedStatement?: string;
  sourceLabel?: string;
  sourceLabelKind?: QueryResult["sourceLabelKind"];
  sourceQualifier?: string;
  sourceName?: string;
  sourceStatement?: string;
  sourceFrom?: number;
  sourceTo?: number;
}

type QueryResultRunSnapshot = NonNullable<QueryTab["resultRuns"]>[number];

type CachedResult = ColumnarQueryResult | number;

interface ColumnarQueryResultRun extends Omit<QueryResultRunSnapshot, "result" | "results"> {
  result?: CachedResult;
  results?: CachedResult[];
}

interface TabResultSnapshotPayload extends Omit<TabResultSnapshot, "result" | "results" | "resultRuns"> {
  result?: CachedResult;
  results?: CachedResult[];
  resultRuns?: ColumnarQueryResultRun[];
}

interface TabResultCacheEnvelope {
  magic: typeof PAYLOAD_MAGIC;
  version: typeof PAYLOAD_VERSION | typeof SHARED_RESULTS_VERSION;
  codec: typeof PAYLOAD_CODEC;
  cachedAt: number;
  rowCount: number;
  columnCount: number;
  payload: TabResultSnapshotPayload;
}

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
const pendingWrites = new Map<string, symbol>();

async function withCacheKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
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
    if (cacheTails.get(key) === tail) cacheTails.delete(key);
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

function clonePlain<T>(value: T): T {
  const raw = toRaw(value);
  if (typeof structuredClone === "function") return structuredClone(raw);
  try {
    return JSON.parse(JSON.stringify(raw)) as T;
  } catch {
    return raw;
  }
}

function cloneLocalColumnFilters(filters: QueryResult["local_column_filters"]): QueryResult["local_column_filters"] {
  return filters ? Object.fromEntries(Object.entries(filters).map(([columnIndex, values]) => [columnIndex, [...values]])) : undefined;
}

function stripSessionIds(result: QueryResult | undefined): QueryResult | undefined {
  if (!result) return undefined;
  return {
    columns: [...result.columns],
    neo4j_node_cells: result.neo4j_node_cells ? clonePlain(result.neo4j_node_cells) : undefined,
    execution_error: result.execution_error,
    statement_index: result.statement_index,
    column_types: result.column_types ? [...result.column_types] : undefined,
    local_column_filters: cloneLocalColumnFilters(result.local_column_filters),
    spatial_columns: result.spatial_columns?.map((entry) => ({ column_index: entry.column_index, srid: entry.srid })),
    spatial_values: result.spatial_values?.map((row) => [...row]),
    large_value_cells: result.large_value_cells?.map((cell) => ({ ...cell })),
    raw_key_cells: result.raw_key_cells?.map((cell) => ({ ...cell })),
    rows: result.rows.map((row) => [...row]),
    mongo_documents: result.mongo_documents ? clonePlain(result.mongo_documents) : undefined,
    mongo_copy_documents: result.mongo_copy_documents ? clonePlain(result.mongo_copy_documents) : undefined,
    redis_console_output: result.redis_console_output,
    affected_rows: result.affected_rows,
    execution_time_ms: result.execution_time_ms,
    server_execute_time_us: result.server_execute_time_us,
    client_request_wait_ms: result.client_request_wait_ms,
    query_timings_ms: result.query_timings_ms ? { ...result.query_timings_ms } : undefined,
    client_prepare_ms: result.client_prepare_ms,
    client_result_ms: result.client_result_ms,
    timing_page_count: result.timing_page_count,
    truncated: result.truncated,
    session_id: undefined,
    has_more: result.has_more,
    page_has_more: result.page_has_more,
    sqlPage: result.sqlPage ? { ...result.sqlPage } : undefined,
    executedStatement: result.executedStatement,
    sourceLabel: result.sourceLabel,
    sourceLabelKind: result.sourceLabelKind,
    sourceQualifier: result.sourceQualifier,
    sourceName: result.sourceName,
    sourceStatement: result.sourceStatement,
    sourceFrom: result.sourceFrom,
    sourceTo: result.sourceTo,
  };
}

function stripResultRunSessionIds(resultRuns: QueryTab["resultRuns"], copy: (result: QueryResult) => QueryResult): QueryTab["resultRuns"] {
  return resultRuns?.map((run) => ({
    ...run,
    result: run.result && copy(run.result),
    results: run.results?.map(copy),
    resultLocalSortOriginalRows: run.resultLocalSortOriginalRows?.map((row) => [...row]),
    resultLocalSortOriginalLargeValueCells: run.resultLocalSortOriginalLargeValueCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalRawKeyCells: run.resultLocalSortOriginalRawKeyCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalMongoDocuments: run.resultLocalSortOriginalMongoDocuments ? clonePlain(run.resultLocalSortOriginalMongoDocuments) : undefined,
    resultLocalSortOriginalMongoCopyDocuments: run.resultLocalSortOriginalMongoCopyDocuments ? clonePlain(run.resultLocalSortOriginalMongoCopyDocuments) : undefined,
    resultSessionId: undefined,
  }));
}

function toColumnarResult(result: QueryResult | undefined): ColumnarQueryResult | undefined {
  if (!result) return undefined;
  const rowCount = result.rows.length;
  const columnValues = result.columns.map(() => {
    const values: CellValue[] = [];
    values.length = rowCount;
    return values;
  });
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row = result.rows[rowIndex];
    for (let columnIndex = 0; columnIndex < columnValues.length; columnIndex++) {
      columnValues[columnIndex][rowIndex] = row?.[columnIndex] ?? null;
    }
  }
  const metadata = removeUndefinedFields({
    columns: [...result.columns],
    neo4j_node_cells: result.neo4j_node_cells ? clonePlain(result.neo4j_node_cells) : undefined,
    execution_error: result.execution_error,
    statement_index: result.statement_index,
    column_types: result.column_types ? [...result.column_types] : undefined,
    local_column_filters: cloneLocalColumnFilters(result.local_column_filters),
    spatial_columns: result.spatial_columns?.map((entry) => ({ column_index: entry.column_index, srid: entry.srid })),
    spatial_values: result.spatial_values?.map((row) => [...row]),
    large_value_cells: result.large_value_cells?.map((cell) => ({ ...cell })),
    raw_key_cells: result.raw_key_cells?.map((cell) => ({ ...cell })),
    rowCount,
    mongo_documents: result.mongo_documents ? clonePlain(result.mongo_documents) : undefined,
    mongo_copy_documents: result.mongo_copy_documents ? clonePlain(result.mongo_copy_documents) : undefined,
    redis_console_output: result.redis_console_output,
    affected_rows: result.affected_rows,
    execution_time_ms: result.execution_time_ms,
    server_execute_time_us: result.server_execute_time_us,
    client_request_wait_ms: result.client_request_wait_ms,
    query_timings_ms: result.query_timings_ms ? { ...result.query_timings_ms } : undefined,
    client_prepare_ms: result.client_prepare_ms,
    client_result_ms: result.client_result_ms,
    timing_page_count: result.timing_page_count,
    truncated: result.truncated,
    has_more: result.has_more,
    page_has_more: result.page_has_more,
    sqlPage: result.sqlPage ? { ...result.sqlPage } : undefined,
    executedStatement: result.executedStatement,
    sourceLabel: result.sourceLabel,
    sourceLabelKind: result.sourceLabelKind,
    sourceQualifier: result.sourceQualifier,
    sourceName: result.sourceName,
    sourceStatement: result.sourceStatement,
    sourceFrom: result.sourceFrom,
    sourceTo: result.sourceTo,
  });
  return { ...metadata, columnValues };
}

function fromColumnarResult(result: ColumnarQueryResult | undefined): QueryResult | undefined {
  if (!result) return undefined;
  const rows = Array.from({ length: result.rowCount }, (_, rowIndex) => result.columnValues.map((values) => values[rowIndex] ?? null));
  return {
    columns: [...result.columns],
    neo4j_node_cells: result.neo4j_node_cells ? clonePlain(result.neo4j_node_cells) : undefined,
    execution_error: result.execution_error,
    statement_index: result.statement_index,
    column_types: result.column_types ? [...result.column_types] : undefined,
    local_column_filters: cloneLocalColumnFilters(result.local_column_filters),
    spatial_columns: result.spatial_columns?.map((entry) => ({ column_index: entry.column_index, srid: entry.srid })),
    spatial_values: result.spatial_values?.map((row) => [...row]),
    large_value_cells: result.large_value_cells?.map((cell) => ({ ...cell })),
    raw_key_cells: result.raw_key_cells?.map((cell) => ({ ...cell })),
    rows,
    mongo_documents: result.mongo_documents ? clonePlain(result.mongo_documents) : undefined,
    mongo_copy_documents: result.mongo_copy_documents ? clonePlain(result.mongo_copy_documents) : undefined,
    redis_console_output: result.redis_console_output,
    affected_rows: result.affected_rows,
    execution_time_ms: result.execution_time_ms,
    server_execute_time_us: result.server_execute_time_us,
    client_request_wait_ms: result.client_request_wait_ms,
    query_timings_ms: result.query_timings_ms ? { ...result.query_timings_ms } : undefined,
    client_prepare_ms: result.client_prepare_ms,
    client_result_ms: result.client_result_ms,
    timing_page_count: result.timing_page_count,
    truncated: result.truncated,
    session_id: undefined,
    has_more: result.has_more,
    page_has_more: result.page_has_more,
    sqlPage: result.sqlPage ? { ...result.sqlPage } : undefined,
    executedStatement: result.executedStatement,
    sourceLabel: result.sourceLabel,
    sourceLabelKind: result.sourceLabelKind,
    sourceQualifier: result.sourceQualifier,
    sourceName: result.sourceName,
    sourceStatement: result.sourceStatement,
    sourceFrom: result.sourceFrom,
    sourceTo: result.sourceTo,
  };
}

function snapshotToPayload(snapshot: TabResultSnapshot, shared: boolean): TabResultSnapshotPayload {
  const seen = new Map<QueryResult, number>();
  function store(result: QueryResult): CachedResult {
    if (shared) {
      const raw = toRaw(result);
      const id = seen.get(raw);
      if (id !== undefined) return id;
      seen.set(raw, seen.size);
    }
    return toColumnarResult(result)!;
  }
  const { result, results, resultRuns, ...metadata } = snapshot;
  return {
    ...removeUndefinedFields(metadata),
    result: result && store(result),
    results: results?.map(store),
    resultRuns: resultRuns?.map(({ result, results, ...run }) => ({
      ...removeUndefinedFields(run),
      result: result && store(result),
      results: results?.map(store),
    })),
  };
}

function payloadToSnapshot(payload: TabResultSnapshotPayload, shared: boolean): TabResultSnapshot {
  // Visit in the same order as snapshotToPayload. Only fully decoded entries
  // may be referenced, so malformed forward or cyclic references are rejected.
  const decoded: QueryResult[] = [];
  function restore(result: CachedResult): QueryResult {
    if (typeof result === "number") {
      if (!shared || !Number.isInteger(result) || result < 0 || result >= decoded.length) throw new Error("Invalid result cache reference");
      return decoded[result]!;
    }
    const value = fromColumnarResult(result)!;
    if (shared) decoded.push(value);
    return value;
  }
  return {
    ...payload,
    result: payload.result == null ? undefined : restore(payload.result),
    results: payload.results?.map(restore),
    resultRuns: payload.resultRuns?.map((run) => ({
      ...run,
      result: run.result == null ? undefined : restore(run.result),
      results: run.results?.map(restore),
    })),
  };
}

function resultStats(snapshot: TabResultSnapshot): { rowCount: number; columnCount: number } {
  const activeRun = snapshot.resultRuns?.find((run) => run.id === snapshot.activeResultRunId) ?? snapshot.resultRuns?.[0];
  const result = snapshot.result ?? snapshot.results?.[snapshot.activeResultIndex ?? 0] ?? snapshot.results?.[0] ?? activeRun?.result ?? activeRun?.results?.[activeRun.activeResultIndex ?? 0] ?? activeRun?.results?.[0];
  return {
    rowCount: result?.rows.length ?? 0,
    columnCount: result?.columns.length ?? 0,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function removeUndefinedFields<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => removeUndefinedFields(item)) as T;
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .map(([key, entryValue]) => [key, removeUndefinedFields(entryValue)]),
  ) as T;
}

function isBinaryPayload(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array || value instanceof ArrayBuffer;
}

export function encodeTabResultSnapshot(snapshot: TabResultSnapshot, options?: { shareResults: boolean }): Uint8Array {
  const shared = options?.shareResults === true;
  const stats = resultStats(snapshot);
  const envelope: TabResultCacheEnvelope = {
    magic: PAYLOAD_MAGIC,
    version: shared ? SHARED_RESULTS_VERSION : PAYLOAD_VERSION,
    codec: PAYLOAD_CODEC,
    cachedAt: snapshot.cachedAt,
    rowCount: stats.rowCount,
    columnCount: stats.columnCount,
    payload: snapshotToPayload(snapshot, shared),
  };
  return encode(envelope, { ignoreUndefined: true });
}

export function decodeTabResultSnapshot(bytes: Uint8Array | ArrayBuffer): TabResultSnapshot | undefined {
  let decoded: unknown;
  try {
    decoded = decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  } catch {
    resultCacheDiagnostics.corruptSnapshots += 1;
    return undefined;
  }
  if (!isRecord(decoded)) return undefined;
  if (decoded.magic !== PAYLOAD_MAGIC || (decoded.version !== PAYLOAD_VERSION && decoded.version !== SHARED_RESULTS_VERSION) || decoded.codec !== PAYLOAD_CODEC) {
    return undefined;
  }
  if (!isRecord(decoded.payload)) return undefined;
  try {
    return payloadToSnapshot(decoded.payload as unknown as TabResultSnapshotPayload, decoded.version === SHARED_RESULTS_VERSION);
  } catch {
    resultCacheDiagnostics.corruptSnapshots += 1;
    return undefined;
  }
}

export function tabResultCacheKey(tabId: string): string {
  return `tab:${tabId}:result`;
}

export function buildTabResultSnapshot(tab: QueryTab): TabResultSnapshot | undefined {
  if (!tab.result && !tab.results && !tab.resultRuns?.length) return undefined;
  const copies = new Map<QueryResult, QueryResult>();
  function copy(result: QueryResult): QueryResult {
    const raw = toRaw(result);
    const existing = copies.get(raw);
    if (existing) return existing;
    const value = stripSessionIds(raw)!;
    copies.set(raw, value);
    return value;
  }
  return {
    result: tab.result && copy(tab.result),
    results: tab.results?.map(copy),
    activeResultIndex: tab.activeResultIndex,
    resultEditorFingerprint: tab.resultEditorFingerprint,
    resultLocalSortOriginalRows: tab.resultLocalSortOriginalRows?.map((row) => [...row]),
    resultLocalSortOriginalLargeValueCells: tab.resultLocalSortOriginalLargeValueCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalRawKeyCells: tab.resultLocalSortOriginalRawKeyCells?.map((cell) => ({ ...cell })),
    resultLocalSortOriginalMongoDocuments: tab.resultLocalSortOriginalMongoDocuments ? clonePlain(tab.resultLocalSortOriginalMongoDocuments) : undefined,
    resultLocalSortOriginalMongoCopyDocuments: tab.resultLocalSortOriginalMongoCopyDocuments ? clonePlain(tab.resultLocalSortOriginalMongoCopyDocuments) : undefined,
    resultRuns: stripResultRunSessionIds(tab.resultRuns, copy),
    activeResultRunId: tab.activeResultRunId,
    resultViewGeneration: tab.resultViewGeneration,
    queryAnalysis: tab.queryAnalysis ? clonePlain(tab.queryAnalysis) : undefined,
    querySourceColumns: tab.querySourceColumns ? [...tab.querySourceColumns] : undefined,
    queryWriteTargets: tab.queryWriteTargets?.map((target) => ({ ...target, sourceColumns: [...target.sourceColumns] })),
    resultColumnComments: tab.resultColumnComments ? clonePlain(tab.resultColumnComments) : undefined,
    resultColumnTypeLabels: tab.resultColumnTypeLabels ? clonePlain(tab.resultColumnTypeLabels) : undefined,
    queryDisplaySourceColumns: tab.queryDisplaySourceColumns ? [...tab.queryDisplaySourceColumns] : undefined,
    queryEditabilityReason: tab.queryEditabilityReason,
    mongoEditTarget: tab.mongoEditTarget ? clonePlain(tab.mongoEditTarget) : undefined,
    tableMeta: tab.tableMeta ? clonePlain(tab.tableMeta) : undefined,
    resultPageSql: tab.resultPageSql,
    resultPageLimit: tab.resultPageLimit,
    resultPageOffset: tab.resultPageOffset,
    resultExecutedPageLimit: tab.resultExecutedPageLimit,
    resultExecutedPageOffset: tab.resultExecutedPageOffset,
    resultCountSql: tab.resultCountSql,
    resultTotalRowCount: tab.resultTotalRowCount,
    cachedAt: Date.now(),
  };
}

function afterActiveResultPaint(): Promise<void> {
  if (typeof window === "undefined" || typeof requestAnimationFrame === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    requestAnimationFrame(finish);
    // Background WebViews and test DOMs may throttle animation frames indefinitely.
    setTimeout(finish, 100);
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
      const startedAt = performance.now();
      const encoded = encodeTabResultSnapshot(snapshot, { shareResults: true });
      resultCacheDiagnostics.serializationCount += 1;
      resultCacheDiagnostics.serializationDurationMs += performance.now() - startedAt;
      resultCacheDiagnostics.serializedBytes += encoded.byteLength;
      const saved = await writeResultCacheBackends(availableResultCacheBackends(false), key, encoded, resultStats(snapshot), current, ownerId);
      return saved && current();
    });
  } catch (error) {
    console.warn("[DBX][tab-result-cache:encode:error]", { key, error });
    return false;
  } finally {
    if (current()) pendingWrites.delete(key);
  }
}

export async function readTabResultSnapshot(key: string): Promise<TabResultSnapshot | undefined> {
  return withCacheKey(key, async () => {
    const backends = availableResultCacheBackends(true);
    const cached = await readResultCacheBackends(backends, key);
    if (!cached) return undefined;
    const startedAt = performance.now();
    const snapshot = decodeTabResultSnapshot(cached.bytes);
    resultCacheDiagnostics.deserializationCount += 1;
    resultCacheDiagnostics.deserializationDurationMs += performance.now() - startedAt;
    if (!snapshot) return undefined;
    if (cached.backend !== backends[0]) {
      // Failed promotion must not make a readable backup unavailable.
      await promoteFallbackResultCacheRead(backends, key, cached, resultStats(snapshot)).catch(() => false);
    }
    return snapshot;
  });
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
  await Promise.all(availableResultCacheBackends(true).map((backend) => backend.deleteOwner(ownerId)));
}
