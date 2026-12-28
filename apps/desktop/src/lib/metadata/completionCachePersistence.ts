import type { MongoCompletionField, MongoCompletionIndex } from "@/lib/mongo/mongoCompletion";
import type { SqlCompletionColumn, SqlCompletionTable } from "@/lib/sql/sqlCompletion";

/**
 * Persistent completion metadata cache.
 *
 * The SQL editor asks for tables and columns while the user types. On a
 * high-latency production connection every cold lookup costs a full metadata
 * round trip, so the same table/column list is fetched again after a restart or
 * after the in-memory LRU evicted it. This cache stores only names, types and
 * comments (never row data) in the existing `schema_cache` store, with the same
 * 24 hour freshness window the backend applies to that store.
 */
export const COMPLETION_CACHE_VERSION = 1 as const;
export const COMPLETION_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const COMPLETION_TABLE_PREFETCH_LIMIT = 500;
export const COMPLETION_TABLE_PERSIST_MAX = 500;
export const COMPLETION_COLUMNS_PERSIST_MAX = 5_000;
export const COMPLETION_MONGO_COLLECTIONS_PERSIST_MAX = 500;
export const COMPLETION_MONGO_FIELDS_PERSIST_MAX = 2_000;
export const COMPLETION_MONGO_INDEXES_PERSIST_MAX = 500;

const COMPLETION_CACHE_PREFIX = "dbx:completion-v1:";
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface PersistedCompletionTables {
  version: typeof COMPLETION_CACHE_VERSION;
  capturedAt: number;
  connectionFingerprint: string;
  complete: boolean;
  tables: SqlCompletionTable[];
}

export interface PersistedCompletionColumns {
  version: typeof COMPLETION_CACHE_VERSION;
  capturedAt: number;
  connectionFingerprint: string;
  table: string;
  schema?: string;
  catalog?: string;
  columns: SqlCompletionColumn[];
}

export interface PersistedMongoCompletionCollections {
  version: typeof COMPLETION_CACHE_VERSION;
  capturedAt: number;
  connectionFingerprint: string;
  collections: string[];
}

export interface PersistedMongoCompletionFields {
  version: typeof COMPLETION_CACHE_VERSION;
  capturedAt: number;
  connectionFingerprint: string;
  collection: string;
  fields: MongoCompletionField[];
}

export interface PersistedMongoCompletionIndexes {
  version: typeof COMPLETION_CACHE_VERSION;
  capturedAt: number;
  connectionFingerprint: string;
  collection: string;
  indexes: MongoCompletionIndex[];
}

function encodePart(value: string | null | undefined): string {
  return encodeURIComponent(value ?? "");
}

export function completionCachePrefixForConnection(connectionId: string): string {
  return `${COMPLETION_CACHE_PREFIX}${encodePart(connectionId)}:`;
}

export function completionCachePrefixForDatabase(connectionId: string, database: string): string {
  return `${completionCachePrefixForConnection(connectionId)}${encodePart(database)}:`;
}

export function completionTablesCacheKey(connectionId: string, database: string, schema?: string, catalog?: string): string {
  return `${completionCachePrefixForDatabase(connectionId, database)}tables:${encodePart(catalog)}:${encodePart(schema)}`;
}

export function completionColumnsCacheKey(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): string {
  // The store key only distinguishes quoted identifiers when at least one side
  // is quoted. Mirror that so an unquoted lookup reuses the unquoted cache.
  const quoted = context?.tableQuoted || context?.schemaQuoted ? `q${context?.tableQuoted ? 1 : 0}${context?.schemaQuoted ? 1 : 0}` : "q00";
  return `${completionCachePrefixForDatabase(connectionId, database)}columns:${encodePart(catalog)}:${encodePart(schema)}:${encodePart(table)}:${quoted}`;
}

export function completionColumnsCacheKeyPrefix(connectionId: string, database: string, table: string, schema?: string, catalog?: string): string {
  return `${completionCachePrefixForDatabase(connectionId, database)}columns:${encodePart(catalog)}:${encodePart(schema)}:${encodePart(table)}:`;
}

export function mongoCompletionCollectionsCacheKey(connectionId: string, database: string): string {
  return `${completionCachePrefixForDatabase(connectionId, database)}mongo-collections`;
}

export function mongoCompletionFieldsCacheKey(connectionId: string, database: string, collection: string): string {
  return `${completionCachePrefixForDatabase(connectionId, database)}mongo-fields:${encodePart(collection)}`;
}

export function mongoCompletionIndexesCacheKey(connectionId: string, database: string, collection: string): string {
  return `${completionCachePrefixForDatabase(connectionId, database)}mongo-indexes:${encodePart(collection)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isFresh(capturedAt: unknown, nowMs: number, maxAgeMs: number): capturedAt is number {
  return typeof capturedAt === "number" && Number.isFinite(capturedAt) && capturedAt <= nowMs + MAX_FUTURE_CLOCK_SKEW_MS && nowMs - capturedAt <= maxAgeMs;
}

function decodeString(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : null;
}

function decodeTable(value: unknown): SqlCompletionTable | null {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name) return null;
  const table: SqlCompletionTable = { name: value.name };
  for (const key of ["catalog", "database", "schema", "tableType", "detail", "applyName", "oraclePopupDetail"] as const) {
    const decoded = decodeString(value[key]);
    if (decoded === null) return null;
    if (decoded !== undefined) table[key] = decoded;
  }
  if (value.type !== undefined) {
    if (typeof value.type !== "string") return null;
    table.type = value.type as NonNullable<SqlCompletionTable["type"]>;
  }
  if (value.boost !== undefined) {
    if (typeof value.boost !== "number" || !Number.isFinite(value.boost)) return null;
    table.boost = value.boost;
  }
  const comment = decodeString(value.comment);
  if (comment === null) return null;
  if (comment !== undefined) table.comment = comment;
  if (value.target !== undefined) {
    if (!isRecord(value.target) || typeof value.target.name !== "string" || !value.target.name) return null;
    const target: NonNullable<SqlCompletionTable["target"]> = { name: value.target.name };
    for (const key of ["schema"] as const) {
      const decoded = decodeString(value.target[key]);
      if (decoded === null) return null;
      if (decoded !== undefined) target[key] = decoded;
    }
    if (value.target.type !== undefined) {
      if (typeof value.target.type !== "string") return null;
      target.type = value.target.type as NonNullable<NonNullable<SqlCompletionTable["target"]>["type"]>;
    }
    table.target = target;
  }
  return table;
}

function decodeColumn(value: unknown): SqlCompletionColumn | null {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name || typeof value.table !== "string" || !value.table) return null;
  const column: SqlCompletionColumn = { name: value.name, table: value.table };
  for (const key of ["sourceAlias", "sourceQualifierSql", "schema", "dataType", "displayDataType"] as const) {
    const decoded = decodeString(value[key]);
    if (decoded === null) return null;
    if (decoded !== undefined) column[key] = decoded;
  }
  if (value.isNullable !== undefined) {
    if (typeof value.isNullable !== "boolean") return null;
    column.isNullable = value.isNullable;
  }
  if (value.isPrimaryKey !== undefined) {
    if (typeof value.isPrimaryKey !== "boolean") return null;
    column.isPrimaryKey = value.isPrimaryKey;
  }
  const comment = decodeString(value.comment);
  if (comment === null) return null;
  if (comment !== undefined) column.comment = comment;
  return column;
}

function decodeMongoField(value: unknown): MongoCompletionField | null {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name) return null;
  const field: MongoCompletionField = { name: value.name };
  const type = decodeString(value.type);
  if (type === null) return null;
  if (type !== undefined) field.type = type;
  return field;
}

function decodeMongoIndex(value: unknown): MongoCompletionIndex | null {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name) return null;
  const index: MongoCompletionIndex = { name: value.name };
  const keyPattern = decodeString(value.keyPattern);
  if (keyPattern === null) return null;
  if (keyPattern !== undefined) index.keyPattern = keyPattern;
  return index;
}

function decodeArray<T>(value: unknown, decode: (item: unknown) => T | null, max: number): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const result: T[] = [];
  for (const item of value) {
    const decoded = decode(item);
    if (decoded === null) return null;
    result.push(decoded);
  }
  return result;
}

export function encodeCompletionTablesCache(connectionFingerprint: string, tables: readonly SqlCompletionTable[], complete: boolean, nowMs = Date.now()): PersistedCompletionTables {
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: nowMs,
    connectionFingerprint,
    complete,
    tables: tables.slice(0, COMPLETION_TABLE_PERSIST_MAX),
  };
}

export function decodeCompletionTablesCache(payload: unknown, nowMs = Date.now(), maxAgeMs = COMPLETION_CACHE_MAX_AGE_MS): PersistedCompletionTables | null {
  if (!isRecord(payload) || payload.version !== COMPLETION_CACHE_VERSION || typeof payload.connectionFingerprint !== "string" || !isFresh(payload.capturedAt, nowMs, maxAgeMs)) return null;
  const tables = decodeArray(payload.tables, decodeTable, COMPLETION_TABLE_PERSIST_MAX);
  if (!tables) return null;
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: payload.capturedAt,
    connectionFingerprint: payload.connectionFingerprint,
    complete: payload.complete === true,
    tables,
  };
}

export function encodeCompletionColumnsCache(connectionFingerprint: string, table: string, schema: string | undefined, catalog: string | undefined, columns: readonly SqlCompletionColumn[], nowMs = Date.now()): PersistedCompletionColumns {
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: nowMs,
    connectionFingerprint,
    table,
    ...(schema === undefined ? {} : { schema }),
    ...(catalog === undefined ? {} : { catalog }),
    columns: columns.slice(0, COMPLETION_COLUMNS_PERSIST_MAX),
  };
}

export function decodeCompletionColumnsCache(payload: unknown, nowMs = Date.now(), maxAgeMs = COMPLETION_CACHE_MAX_AGE_MS): PersistedCompletionColumns | null {
  if (!isRecord(payload) || payload.version !== COMPLETION_CACHE_VERSION || typeof payload.connectionFingerprint !== "string" || typeof payload.table !== "string" || !payload.table || !isFresh(payload.capturedAt, nowMs, maxAgeMs)) return null;
  const columns = decodeArray(payload.columns, decodeColumn, COMPLETION_COLUMNS_PERSIST_MAX);
  if (!columns) return null;
  const schema = decodeString(payload.schema);
  const catalog = decodeString(payload.catalog);
  if (schema === null || catalog === null) return null;
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: payload.capturedAt,
    connectionFingerprint: payload.connectionFingerprint,
    table: payload.table,
    ...(schema === undefined ? {} : { schema }),
    ...(catalog === undefined ? {} : { catalog }),
    columns,
  };
}

export function encodeMongoCompletionCollectionsCache(connectionFingerprint: string, collections: readonly string[], nowMs = Date.now()): PersistedMongoCompletionCollections {
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: nowMs,
    connectionFingerprint,
    collections: collections.filter((collection) => typeof collection === "string" && collection.length > 0).slice(0, COMPLETION_MONGO_COLLECTIONS_PERSIST_MAX),
  };
}

export function decodeMongoCompletionCollectionsCache(payload: unknown, nowMs = Date.now(), maxAgeMs = COMPLETION_CACHE_MAX_AGE_MS): PersistedMongoCompletionCollections | null {
  if (!isRecord(payload) || payload.version !== COMPLETION_CACHE_VERSION || typeof payload.connectionFingerprint !== "string" || !isFresh(payload.capturedAt, nowMs, maxAgeMs)) return null;
  const collections = decodeArray(payload.collections, (item) => (typeof item === "string" && item.length > 0 ? item : null), COMPLETION_MONGO_COLLECTIONS_PERSIST_MAX);
  if (!collections) return null;
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: payload.capturedAt,
    connectionFingerprint: payload.connectionFingerprint,
    collections,
  };
}

export function encodeMongoCompletionFieldsCache(connectionFingerprint: string, collection: string, fields: readonly MongoCompletionField[], nowMs = Date.now()): PersistedMongoCompletionFields {
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: nowMs,
    connectionFingerprint,
    collection,
    fields: fields.slice(0, COMPLETION_MONGO_FIELDS_PERSIST_MAX),
  };
}

export function decodeMongoCompletionFieldsCache(payload: unknown, nowMs = Date.now(), maxAgeMs = COMPLETION_CACHE_MAX_AGE_MS): PersistedMongoCompletionFields | null {
  if (!isRecord(payload) || payload.version !== COMPLETION_CACHE_VERSION || typeof payload.connectionFingerprint !== "string" || typeof payload.collection !== "string" || !payload.collection || !isFresh(payload.capturedAt, nowMs, maxAgeMs)) return null;
  const fields = decodeArray(payload.fields, decodeMongoField, COMPLETION_MONGO_FIELDS_PERSIST_MAX);
  if (!fields) return null;
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: payload.capturedAt,
    connectionFingerprint: payload.connectionFingerprint,
    collection: payload.collection,
    fields,
  };
}

export function encodeMongoCompletionIndexesCache(connectionFingerprint: string, collection: string, indexes: readonly MongoCompletionIndex[], nowMs = Date.now()): PersistedMongoCompletionIndexes {
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: nowMs,
    connectionFingerprint,
    collection,
    indexes: indexes.slice(0, COMPLETION_MONGO_INDEXES_PERSIST_MAX),
  };
}

export function decodeMongoCompletionIndexesCache(payload: unknown, nowMs = Date.now(), maxAgeMs = COMPLETION_CACHE_MAX_AGE_MS): PersistedMongoCompletionIndexes | null {
  if (!isRecord(payload) || payload.version !== COMPLETION_CACHE_VERSION || typeof payload.connectionFingerprint !== "string" || typeof payload.collection !== "string" || !payload.collection || !isFresh(payload.capturedAt, nowMs, maxAgeMs)) return null;
  const indexes = decodeArray(payload.indexes, decodeMongoIndex, COMPLETION_MONGO_INDEXES_PERSIST_MAX);
  if (!indexes) return null;
  return {
    version: COMPLETION_CACHE_VERSION,
    capturedAt: payload.capturedAt,
    connectionFingerprint: payload.connectionFingerprint,
    collection: payload.collection,
    indexes,
  };
}
