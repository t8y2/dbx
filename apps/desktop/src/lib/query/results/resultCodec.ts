import { decode, encode } from "@msgpack/msgpack";
import { toRaw } from "vue";
import type { QueryResult, QueryResultRun } from "@/types/database";
import { resultStats, snapshotMetadata, type SnapshotMetadata, type TabResultSnapshot } from "./resultSnapshot";

const PAYLOAD_MAGIC = "DBX_TAB_RESULT_CACHE";
const PAYLOAD_VERSION = 1;
// Private cache entries can refer back to an earlier result in the same
// snapshot. Exported archives keep their original, self-contained v1 layout.
const SHARED_RESULTS_VERSION = 2;
const PAYLOAD_CODEC = "msgpack-columnar";
type CellValue = QueryResult["rows"][number][number];

interface ColumnarQueryResult extends SnapshotMetadata {
  columnValues: CellValue[][];
  rowCount: number;
}

type CachedResult = ColumnarQueryResult | number;

interface ColumnarQueryResultRun extends Omit<QueryResultRun, "result" | "results"> {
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
  const metadata = removeUndefinedFields(snapshotMetadata(result));
  return { ...metadata, rowCount, columnValues };
}

function fromColumnarResult(result: ColumnarQueryResult | undefined): QueryResult | undefined {
  if (!result) return undefined;
  if (result.local_sort !== undefined) {
    const { order, column, columnIndex, direction } = result.local_sort;
    if (typeof column !== "string" || !Number.isInteger(columnIndex) || columnIndex < 0 || columnIndex >= result.columns.length || (direction !== "asc" && direction !== "desc")) throw new Error("Invalid local sort");
    if (!Array.isArray(order) || order.length !== result.rowCount) throw new Error("Invalid local row order");
    const seen = new Uint8Array(order.length);
    for (const index of order) {
      if (!Number.isInteger(index) || index < 0 || index >= order.length || seen[index]) throw new Error("Invalid local row order");
      seen[index] = 1;
    }
  }
  const rows = Array.from({ length: result.rowCount }, (_, rowIndex) => result.columnValues.map((values) => values[rowIndex] ?? null));
  return { ...snapshotMetadata(result), rows, session_id: undefined };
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
      ...removeUndefinedFields({ ...run, resultSessionId: undefined, resultClientSessionId: undefined, resultTotalRowCountLoading: undefined }),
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
      resultSessionId: undefined,
      resultClientSessionId: undefined,
      resultTotalRowCountLoading: undefined,
      result: run.result == null ? undefined : restore(run.result),
      results: run.results?.map(restore),
    })),
  };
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

export function decodeSnapshot(bytes: Uint8Array | ArrayBuffer, onCorrupt: () => void): TabResultSnapshot | undefined {
  let decoded: unknown;
  try {
    decoded = decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  } catch {
    onCorrupt();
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
    onCorrupt();
    return undefined;
  }
}
