import type { ColumnInfo, DatabaseType, IndexInfo, QueryTab } from "@/types/database";
import * as api from "@/lib/backend/api";
import { editableRowIdentifierColumns, physicalTablePrimaryKeys, uniqueKeyModelColumns } from "@/lib/table/tableEditing";
import {
  applyVirtualRowIdentifier,
  effectiveVirtualRowIdentifierColumns,
  pruneUnresolvableVirtualRowIdentifier,
  readVirtualRowIdentifier,
  resolveRowIdentifierColumns,
  snapshotStoredVirtualRowIdentifier,
  snapshotStoredVirtualRowIdentifierFrom,
  snapshotVirtualRowIdentifierStorage,
  virtualRowIdentifierScopeResolutionForColumns,
  type VirtualRowIdentifierStorageSnapshot,
} from "@/lib/table/virtualRowIdentifier";
import { createMetadataLoadTrace, logMetadataLoadTrace, MetadataLoadCoordinator, type MetadataLoadCacheStatus, type MetadataLoadTraceLogger } from "./metadataLoadCoordinator";
import { metadataScopeKey, metadataScopeParts, type MetadataScopeInput } from "./metadataLoadScope";
import { metadataCacheInvalidationMatcher, MetadataResultCache, type MetadataCacheInvalidation } from "./metadataResultCache";

export const TABLE_METADATA_CACHE_TTL_MS = 30_000;
const TABLE_METADATA_CACHE_MAX_ENTRIES = 120;

export interface TableMetadata {
  schema?: string;
  tableName: string;
  tableType?: string;
  catalog?: string;
  database?: string;
  databaseType?: DatabaseType;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  primaryKeys: string[];
  /** Row identifier discovered from the database; excludes user-configured virtual keys. */
  automaticRowIdentifier?: string[];
  /** PostgreSQL table access method (`pg_am.amname`), probed for keyless base tables. */
  accessMethod?: string;
  virtualPrimaryKeys?: string[];
  rowIdentityResolved?: boolean;
  cachedAt: number;
}

export interface TableMetadataRequest {
  connectionId: string;
  database: string;
  schema?: string;
  tableName: string;
  tableType?: string;
  databaseType: DatabaseType | string;
  currentSchema?: string;
  driverProfile?: string;
  catalog?: string;
  force?: boolean;
  exactIdentity?: boolean;
  traceLogger?: MetadataLoadTraceLogger;
  onColumnsReady?: (columns: ColumnInfo[]) => void;
}

export interface TableMetadataLoadResult {
  metadata: TableMetadata;
  cacheStatus: MetadataLoadCacheStatus;
  ageMs: number;
}

/**
 * Columns-only table metadata. Used by read-only/display consumers (e.g. query
 * result column comments for grouped results) that must not pay for index
 * discovery. Shares the same scope/TTL/invalidation contract as the full table
 * metadata cache, and the full loader reuses this column facet so both paths
 * never issue duplicate `getColumns` calls.
 */
export interface TableColumnsMetadata {
  schema?: string;
  tableName: string;
  tableType?: string;
  catalog?: string;
  database?: string;
  columns: ColumnInfo[];
  cachedAt: number;
}

export interface TableColumnsLoadResult {
  schema?: string;
  columns: ColumnInfo[];
  tableType?: string;
  cacheStatus: MetadataLoadCacheStatus;
  ageMs: number;
  cachedAt: number;
  /**
   * Value of the virtual-key storage entry captured by the actual `getColumns`
   * fetch this result came from. Present only for an uncached, non-invalidated
   * fetch whose column list is non-empty (`null` is a valid snapshot); shared
   * in-flight callers receive the snapshot of the request they joined. Cache
   * hits and invalidated requests omit the field so callers never clean up a
   * configuration from data that is not authoritative (R3-B1).
   */
  virtualRowIdentifierSnapshot?: string | null;
  /** Whole-store snapshot captured by the same authoritative fetch (see above). */
  virtualRowIdentifierStorageSnapshot?: VirtualRowIdentifierStorageSnapshot;
}

/** One real fetch of the columns facet, carrying the snapshot of the request that issued it. */
interface FetchedTableColumnsMetadata extends TableColumnsMetadata {
  virtualRowIdentifierSnapshot: string | null;
  virtualRowIdentifierStorageSnapshot: VirtualRowIdentifierStorageSnapshot;
}

const tableMetadataCache = new MetadataResultCache<TableMetadata>({
  ttlMs: TABLE_METADATA_CACHE_TTL_MS,
  maxEntries: TABLE_METADATA_CACHE_MAX_ENTRIES,
});

const tableMetadataCoordinator = new MetadataLoadCoordinator((event) => {
  console.debug("[DBX][metadata-load:table-coordinator]", event);
});
const tableIndexesLoads = new Map<string, { parts: ReturnType<typeof metadataScopeParts>; promise: Promise<IndexInfo[]>; expiresAt: number }>();

// Columns facet: shared by the full table-metadata loader and the display-only
// loader, so a grouped-query comment enrichment and an editable query never
// issue duplicate `getColumns` calls for the same table (and the display path
// never triggers `listIndexes`). Uses the same TTL, scope keys, in-flight
// coordinator and invalidation stamps as the full table metadata cache.
const TABLE_COLUMNS_CACHE_MAX_ENTRIES = 240;
const tableColumnsCache = new MetadataResultCache<TableColumnsMetadata>({
  ttlMs: TABLE_METADATA_CACHE_TTL_MS,
  maxEntries: TABLE_COLUMNS_CACHE_MAX_ENTRIES,
});

const tableColumnsCoordinator = new MetadataLoadCoordinator((event) => {
  console.debug("[DBX][metadata-load:columns-coordinator]", event);
});

interface InFlightTableColumnsScope {
  parts: ReturnType<typeof metadataScopeParts>;
  count: number;
}
const inFlightTableColumnsScopes = new Map<string, InFlightTableColumnsScope>();
const tableColumnsInvalidationStamps = new Map<string, number>();

function registerInFlightTableColumnsScope(scopeKey: string, scope: MetadataScopeInput): void {
  const entry = inFlightTableColumnsScopes.get(scopeKey);
  if (entry) {
    entry.count++;
  } else {
    inFlightTableColumnsScopes.set(scopeKey, { parts: metadataScopeParts(scope), count: 1 });
  }
}

function unregisterInFlightTableColumnsScope(scopeKey: string): void {
  const entry = inFlightTableColumnsScopes.get(scopeKey);
  if (!entry) return;
  entry.count--;
  if (entry.count > 0) return;
  inFlightTableColumnsScopes.delete(scopeKey);
  tableColumnsInvalidationStamps.delete(scopeKey);
}

function bumpTableColumnsInvalidationStamp(scopeKey: string): void {
  tableColumnsInvalidationStamps.set(scopeKey, (tableColumnsInvalidationStamps.get(scopeKey) ?? 0) + 1);
}

// 失效代数（按 scope key 隔离）：跨越失效边界的旧加载完成后不得写缓存——
// 结构变更后 force 拉到的新值可能被保存前启动、最后返回的在途加载回填覆盖。
// 只登记在途 scope 并只对匹配失效条件的 key 递增代数，避免失效表 A 时
// 波及无关表 B 的在途去重与缓存写入
interface InFlightTableMetadataScope {
  parts: ReturnType<typeof metadataScopeParts>;
  count: number;
}
const inFlightTableMetadataScopes = new Map<string, InFlightTableMetadataScope>();
const tableMetadataInvalidationStamps = new Map<string, number>();

function registerInFlightTableMetadataScope(scopeKey: string, scope: MetadataScopeInput): void {
  const entry = inFlightTableMetadataScopes.get(scopeKey);
  if (entry) {
    entry.count++;
  } else {
    inFlightTableMetadataScopes.set(scopeKey, { parts: metadataScopeParts(scope), count: 1 });
  }
}

function unregisterInFlightTableMetadataScope(scopeKey: string): void {
  const entry = inFlightTableMetadataScopes.get(scopeKey);
  if (!entry) return;
  entry.count--;
  if (entry.count > 0) return;
  inFlightTableMetadataScopes.delete(scopeKey);
  // 代数只在加载的 start→end 窗口内比较，且失效只 bump 在途 key；
  // 无在途加载时清掉代数，两张 Map 都随在途集合有界
  tableMetadataInvalidationStamps.delete(scopeKey);
}

function bumpTableMetadataInvalidationStamp(scopeKey: string): void {
  tableMetadataInvalidationStamps.set(scopeKey, (tableMetadataInvalidationStamps.get(scopeKey) ?? 0) + 1);
}

export function tableMetadataScope(request: Pick<TableMetadataRequest, "connectionId" | "database" | "schema" | "tableName" | "tableType" | "driverProfile" | "databaseType" | "catalog" | "currentSchema" | "exactIdentity">): MetadataScopeInput {
  return {
    kind: "table-metadata",
    connectionId: request.connectionId,
    database: request.database,
    schema: request.schema || request.currentSchema || "",
    tableName: request.tableName,
    tableType: request.tableType,
    driverProfile: request.driverProfile || request.databaseType,
    extra: request.catalog || request.currentSchema || request.exactIdentity ? { catalog: request.catalog, currentSchema: request.currentSchema, ...(request.exactIdentity ? { exactIdentity: true } : {}) } : undefined,
  };
}

function withVirtualRowIdentifier(metadata: TableMetadata, request: Pick<TableMetadataRequest, "connectionId" | "database" | "schema" | "tableName" | "catalog" | "databaseType" | "driverProfile">): TableMetadata {
  const automaticRowIdentifier = metadata.automaticRowIdentifier ?? metadata.primaryKeys;
  // Failed index discovery with no column-declared key cannot prove the table
  // is keyless: an automatic unique index may exist, so configuring a virtual
  // key must not promote it to the complete row identifier.
  if (metadata.rowIdentityResolved === false && automaticRowIdentifier.length === 0) return metadata;
  // The raw request scope of a query-result/joined-target load deliberately
  // omits the schema (PostgreSQL/KWDB search_path, SQL Server login default), so
  // the stored key must be looked up through the canonical scope that the
  // table-data tab saved under, resolved from the response's column metadata.
  const connection = { db_type: (metadata.databaseType ?? request.databaseType) as DatabaseType, driver_profile: request.driverProfile };
  // Legacy empty-schema entries stay pending until the user confirms them in
  // the grid (see inspectVirtualRowIdentifier); only a confirmed canonical
  // entry applies, never an unresolved schema-aware empty key.
  const scopeResolution = virtualRowIdentifierScopeResolutionForColumns(connection, request, metadata.columns);
  const storedVirtualPrimaryKeys = scopeResolution.confirmed ? readVirtualRowIdentifier(scopeResolution.scope, metadata.columns) : [];
  const virtualPrimaryKeys = effectiveVirtualRowIdentifierColumns(automaticRowIdentifier, storedVirtualPrimaryKeys, metadata.databaseType, metadata.tableType);
  if (virtualPrimaryKeys.length === 0) return metadata;
  const primaryKeys = applyVirtualRowIdentifier(automaticRowIdentifier, virtualPrimaryKeys, metadata.columns, metadata.databaseType, metadata.tableType);
  return {
    ...metadata,
    automaticRowIdentifier,
    primaryKeys,
    virtualPrimaryKeys,
    rowIdentityResolved: metadata.rowIdentityResolved || (automaticRowIdentifier.length === 0 && primaryKeys.length > 0),
  };
}

export function tableMetadataHasUnresolvedRowIdentity(metadata: Pick<TableMetadata, "rowIdentityResolved" | "automaticRowIdentifier" | "primaryKeys">): boolean {
  return metadata.rowIdentityResolved === false && (metadata.automaticRowIdentifier ?? metadata.primaryKeys).length === 0;
}

export function getCachedTableMetadata(request: Pick<TableMetadataRequest, "connectionId" | "database" | "schema" | "tableName" | "tableType" | "driverProfile" | "databaseType" | "catalog" | "currentSchema" | "exactIdentity">): TableMetadataLoadResult | undefined {
  const hit = tableMetadataCache.get(tableMetadataScope(request));
  if (!hit) return undefined;
  return { metadata: withVirtualRowIdentifier(hit.value, request), cacheStatus: hit.stale ? "stale" : "hit", ageMs: hit.ageMs };
}

export function updateCachedTableMetadataType(request: Pick<TableMetadataRequest, "connectionId" | "database" | "schema" | "tableName" | "tableType" | "driverProfile" | "databaseType" | "catalog" | "currentSchema" | "exactIdentity">, tableType: string): boolean {
  const scope = tableMetadataScope(request);
  const hit = tableMetadataCache.get(scope);
  if (!hit) return false;
  tableMetadataCache.set(scope, { ...hit.value, tableType }, { cachedAt: hit.cachedAt });
  return true;
}

export function getCachedTableColumns(request: Pick<TableMetadataRequest, "connectionId" | "database" | "schema" | "tableName" | "tableType" | "driverProfile" | "databaseType" | "catalog" | "currentSchema" | "exactIdentity">): TableColumnsLoadResult | undefined {
  const hit = tableColumnsCache.get(tableMetadataScope(request));
  if (!hit) return undefined;
  return { columns: hit.value.columns, tableType: hit.value.tableType, cacheStatus: hit.stale ? "stale" : "hit", ageMs: hit.ageMs, cachedAt: hit.cachedAt };
}

/**
 * Load only the column metadata for a table, with the same TTL cache, in-flight
 * deduplication and invalidation contract as full table metadata.
 *
 * Reuse rules (guaranteed by this implementation and asserted in the request
 * counts regression tests):
 *
 * - Case A: if a fresh full table-metadata entry already exists for the table,
 *   its columns are returned directly — a display enrichment never re-fetches
 *   columns (or indexes).
 * - If a fresh columns-only entry exists, it is returned with no remote call.
 * - Absent a cache hit, a single remote `api.getColumns` is issued (no
 *   `listIndexes`), deduplicated for concurrent callers via the shared columns
 *   coordinator.
 */
export async function loadTableColumns(request: TableMetadataRequest): Promise<TableColumnsLoadResult> {
  const scope = tableMetadataScope(request);
  const trace = createMetadataLoadTrace(scope);
  if (!request.force) {
    // Case A: reuse a fresh full table-metadata cache entry so a display
    // enrichment that follows a full metadata load issues zero remote calls.
    const full = tableMetadataCache.get(scope);
    if (full) {
      logMetadataLoadTrace(request.traceLogger, trace, "cache-hit", {
        cacheStatus: full.stale ? "stale" : "hit",
        resultCount: full.value.columns.length,
        stale: full.stale,
      });
      return { columns: full.value.columns, tableType: full.value.tableType, cacheStatus: full.stale ? "stale" : "hit", ageMs: full.ageMs, cachedAt: full.cachedAt };
    }
    const cached = tableColumnsCache.get(scope);
    if (cached) {
      logMetadataLoadTrace(request.traceLogger, trace, "cache-hit", {
        cacheStatus: cached.stale ? "stale" : "hit",
        resultCount: cached.value.columns.length,
        stale: cached.stale,
      });
      return { columns: cached.value.columns, tableType: cached.value.tableType, cacheStatus: cached.stale ? "stale" : "hit", ageMs: cached.ageMs, cachedAt: cached.cachedAt };
    }
  }

  logMetadataLoadTrace(request.traceLogger, trace, "cache-miss", { cacheStatus: request.force ? "refresh" : "miss", force: request.force === true });
  const scopeKey = metadataScopeKey(scope);
  const invalidationStampAtStart = tableColumnsInvalidationStamps.get(scopeKey) ?? 0;
  // Capture the stored virtual key synchronously with the call that may issue
  // the fetch. A caller that dedupes onto an already in-flight request never
  // runs the loader below, so it inherits the joined request's snapshot instead
  // of comparing the fetched columns with a key saved later (R3-B1).
  const virtualRowIdentifierSnapshotAtStart = snapshotStoredVirtualRowIdentifier(request);
  const virtualRowIdentifierStorageSnapshotAtStart = snapshotVirtualRowIdentifierStorage();
  registerInFlightTableColumnsScope(scopeKey, scope);
  let metadata: TableColumnsMetadata;
  let virtualRowIdentifierSnapshot: string | null | undefined;
  let virtualRowIdentifierStorageSnapshot: VirtualRowIdentifierStorageSnapshot | undefined;
  try {
    const fetched = await tableColumnsCoordinator.run<FetchedTableColumnsMetadata>(
      scope,
      async () => {
        // Display-only loader: columns only, never index discovery.
        const columns = request.exactIdentity
          ? await api.getColumns(request.connectionId, request.database, request.schema ?? "", request.tableName, request.catalog, undefined, undefined, true)
          : request.currentSchema
            ? await api.getColumns(request.connectionId, request.database, request.schema ?? "", request.tableName, request.catalog, undefined, request.currentSchema)
            : await api.getColumns(request.connectionId, request.database, request.schema ?? "", request.tableName, request.catalog);
        const resolvedTarget = columns.find((column) => column.resolved_table);
        const resolvedSchema = (request.databaseType === "vastbase" || request.databaseType === "kingbase") && !request.schema ? columns.find((column) => column.resolved_schema)?.resolved_schema : request.schema;
        return {
          schema: resolvedSchema || undefined,
          tableName: request.tableName,
          tableType: resolvedTarget ? resolvedTarget.resolved_object_type?.trim() || "UNKNOWN" : request.tableType,
          catalog: request.catalog,
          database: request.database,
          columns,
          cachedAt: Date.now(),
          virtualRowIdentifierSnapshot: virtualRowIdentifierSnapshotAtStart,
          virtualRowIdentifierStorageSnapshot: virtualRowIdentifierStorageSnapshotAtStart,
        };
      },
      { force: request.force, kind: scope.kind },
    );

    const { virtualRowIdentifierSnapshot: snapshot, virtualRowIdentifierStorageSnapshot: storageSnapshot, ...cacheable } = fetched;
    metadata = cacheable;
    // A request that crossed an invalidation boundary may return stale columns;
    // such a result is neither written to the cache nor authoritative for
    // virtual-key cleanup. An empty column list likewise proves nothing.
    if (invalidationStampAtStart === (tableColumnsInvalidationStamps.get(scopeKey) ?? 0)) {
      tableColumnsCache.set(scope, cacheable);
      if (cacheable.columns.length > 0) {
        virtualRowIdentifierSnapshot = snapshot;
        virtualRowIdentifierStorageSnapshot = storageSnapshot;
      }
    }
  } finally {
    unregisterInFlightTableColumnsScope(scopeKey);
  }
  logMetadataLoadTrace(request.traceLogger, trace, "done", {
    cacheStatus: request.force ? "refresh" : "miss",
    resultCount: metadata.columns.length,
    force: request.force === true,
  });
  return {
    schema: metadata.schema,
    columns: metadata.columns,
    tableType: metadata.tableType,
    cacheStatus: request.force ? "refresh" : "miss",
    ageMs: 0,
    cachedAt: metadata.cachedAt,
    ...(virtualRowIdentifierSnapshot !== undefined ? { virtualRowIdentifierSnapshot } : {}),
    ...(virtualRowIdentifierStorageSnapshot !== undefined ? { virtualRowIdentifierStorageSnapshot } : {}),
  };
}

export function tableMetadataToDataTabMeta(metadata: TableMetadata, overrides?: { schema?: string }): NonNullable<QueryTab["tableMeta"]> {
  return {
    schema: overrides ? overrides.schema : metadata.schema,
    tableName: metadata.tableName,
    tableType: metadata.tableType,
    catalog: metadata.catalog,
    database: metadata.database,
    columns: metadata.columns,
    primaryKeys: metadata.primaryKeys,
    ...(metadata.automaticRowIdentifier ? { automaticRowIdentifier: metadata.automaticRowIdentifier } : {}),
    ...(metadata.accessMethod ? { accessMethod: metadata.accessMethod } : {}),
    ...(metadata.virtualPrimaryKeys?.length ? { virtualPrimaryKeys: metadata.virtualPrimaryKeys } : {}),
    physicalPrimaryKeys: physicalTablePrimaryKeys(metadata.columns, metadata.indexes, metadata.databaseType),
  };
}

export async function loadTableIndexes(request: TableMetadataRequest): Promise<IndexInfo[]> {
  const scope = tableMetadataScope(request);
  const scopeKey = metadataScopeKey(scope);
  const cached = tableIndexesLoads.get(scopeKey);
  if (!request.force && cached && cached.expiresAt > Date.now()) return cached.promise;
  if (cached) tableIndexesLoads.delete(scopeKey);
  while (tableIndexesLoads.size >= TABLE_METADATA_CACHE_MAX_ENTRIES) {
    const oldestKey = tableIndexesLoads.keys().next().value;
    if (!oldestKey) break;
    tableIndexesLoads.delete(oldestKey);
  }
  const promise = request.exactIdentity
    ? api.listIndexes(request.connectionId, request.database, request.schema ?? "", request.tableName, request.catalog, true)
    : api.listIndexes(request.connectionId, request.database, request.schema || request.currentSchema || "", request.tableName, request.catalog);
  const entry = { parts: metadataScopeParts(scope), promise, expiresAt: Date.now() + TABLE_METADATA_CACHE_TTL_MS };
  tableIndexesLoads.set(scopeKey, entry);
  void promise.catch(() => {
    if (tableIndexesLoads.get(scopeKey) === entry) tableIndexesLoads.delete(scopeKey);
  });
  return promise;
}

function tableMetadataFromFacets(request: TableMetadataRequest, columnsResult: TableColumnsLoadResult, indexes: IndexInfo[], rowIdentityResolved: boolean): TableMetadata {
  let columns = columnsResult.columns;
  const resolveReportedSchema = (request.databaseType === "vastbase" || request.databaseType === "kingbase") && !request.schema;
  const resolvedSchema = resolveReportedSchema ? columns.find((column) => column.resolved_schema)?.resolved_schema : request.schema;
  let primaryKeys = editableRowIdentifierColumns(request.databaseType as DatabaseType, columns, indexes, columnsResult.tableType);
  // UNIQUE KEY models use is_unique here; rewriting is_primary_key would also
  // change CREATE/DDL, transfer, data generation and cached column consumers.
  const keyColumns = uniqueKeyModelColumns(request.databaseType as DatabaseType, indexes);
  if (keyColumns.size > 0) {
    if (primaryKeys.length === 0) primaryKeys = columns.filter((column) => keyColumns.has(column.name.toLowerCase())).map((column) => column.name);
    columns = columns.map((column) => (keyColumns.has(column.name.toLowerCase()) && !column.is_unique ? { ...column, is_unique: true } : column));
  }
  return {
    schema: resolvedSchema || undefined,
    tableName: request.tableName,
    tableType: columnsResult.tableType,
    catalog: request.catalog,
    database: request.database,
    databaseType: request.databaseType as DatabaseType,
    columns,
    indexes,
    primaryKeys,
    automaticRowIdentifier: primaryKeys,
    rowIdentityResolved: rowIdentityResolved && columns.length > 0,
    cachedAt: columnsResult.cachedAt,
  };
}

function quoteMetadataSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Access-method probe for keyless PostgreSQL base tables. The tuple locator
 * decision needs `pg_class.relam -> pg_am.amname`: system columns exist in
 * `pg_attribute` even on column-store tables that reject them at execution
 * (PolarDB CSI `polar_duckdb`, #15865), so only the access method tells.
 */
export function postgresAccessMethodProbeSql(schema: string | undefined, tableName: string): string {
  const schemaPredicate = schema ? `n.nspname = ${quoteMetadataSqlLiteral(schema)}` : "n.nspname = current_schema()";
  return `SELECT COALESCE(am.amname, '') FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam WHERE ${schemaPredicate} AND c.relname = ${quoteMetadataSqlLiteral(tableName)} AND c.relkind IN ('r', 'p', 'f')`;
}

export function postgresAccessMethodFromResult(result: { rows: readonly (readonly unknown[])[]; execution_error?: boolean } | undefined | null): string | undefined {
  if (!result || result.execution_error) return undefined;
  const value = result.rows[0]?.[0];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function withPostgresAccessMethod(request: TableMetadataRequest, metadata: TableMetadata, read?: <T>(request: () => Promise<T>) => Promise<T>): Promise<TableMetadata> {
  // Only keyless base tables ever receive the locator, so keyed tables and
  // other engines skip the probe round trip entirely.
  if (request.databaseType !== "postgres" || metadata.primaryKeys.length > 0 || metadata.columns.length === 0) return metadata;
  const tableType = metadata.tableType?.trim().toUpperCase();
  if (tableType !== "TABLE" && tableType !== "BASE TABLE") return metadata;
  try {
    const sql = postgresAccessMethodProbeSql(metadata.schema || request.schema || request.currentSchema, metadata.tableName);
    const run = () => api.executeQuery(request.connectionId, request.database, sql, metadata.schema || request.schema, undefined, { maxRows: 1, pageSize: 1 });
    const accessMethod = postgresAccessMethodFromResult(read ? await read(run) : await run());
    return accessMethod ? { ...metadata, accessMethod } : metadata;
  } catch {
    // A failed probe keeps the previous behavior: inject the locator and let
    // the retry fallback handle engines that reject it.
    return metadata;
  }
}

export async function loadTableMetadataForExport(request: TableMetadataRequest, read: <T>(request: () => Promise<T>) => Promise<T>, capturedVirtualPrimaryKeys: readonly string[] = []): Promise<TableMetadata> {
  const columnsResult = await read(() => loadTableColumns({ ...request, force: true }));
  const resolvedTarget = columnsResult.columns.find((column) => column.resolved_table);
  const indexRequest = { ...request, force: true, schema: resolvedTarget?.resolved_schema ?? (columnsResult.schema || request.schema || request.currentSchema), tableName: resolvedTarget?.resolved_table ?? request.tableName };
  const indexes = columnsResult.columns.length ? await read(() => loadTableIndexes(indexRequest)) : [];
  const metadata = await withPostgresAccessMethod(request, tableMetadataFromFacets(request, columnsResult, indexes, true), read);
  const automaticRowIdentifier = metadata.automaticRowIdentifier ?? metadata.primaryKeys;
  const resolvedVirtualPrimaryKeys = resolveRowIdentifierColumns(capturedVirtualPrimaryKeys, metadata.columns) ?? [];
  const virtualPrimaryKeys = effectiveVirtualRowIdentifierColumns(automaticRowIdentifier, resolvedVirtualPrimaryKeys, metadata.databaseType ?? (request.databaseType as DatabaseType), metadata.tableType);
  if (virtualPrimaryKeys.length === 0) return metadata;
  const primaryKeys = applyVirtualRowIdentifier(automaticRowIdentifier, virtualPrimaryKeys, metadata.columns, metadata.databaseType ?? (request.databaseType as DatabaseType), metadata.tableType);
  return {
    ...metadata,
    automaticRowIdentifier,
    primaryKeys,
    virtualPrimaryKeys,
    rowIdentityResolved: metadata.rowIdentityResolved || (automaticRowIdentifier.length === 0 && primaryKeys.length > 0),
  };
}

export async function loadTableMetadata(request: TableMetadataRequest): Promise<TableMetadataLoadResult> {
  const scope = tableMetadataScope(request);
  const trace = createMetadataLoadTrace(scope);
  if (!request.force) {
    const cached = tableMetadataCache.get(scope);
    if (cached) {
      logMetadataLoadTrace(request.traceLogger, trace, "cache-hit", {
        cacheStatus: cached.stale ? "stale" : "hit",
        resultCount: cached.value.columns.length,
        stale: cached.stale,
      });
      return { metadata: withVirtualRowIdentifier(cached.value, request), cacheStatus: cached.stale ? "stale" : "hit", ageMs: cached.ageMs };
    }
  }

  logMetadataLoadTrace(request.traceLogger, trace, "cache-miss", { cacheStatus: request.force ? "refresh" : "miss", force: request.force === true });
  const scopeKey = metadataScopeKey(scope);
  const invalidationStampAtStart = tableMetadataInvalidationStamps.get(scopeKey) ?? 0;
  registerInFlightTableMetadataScope(scopeKey, scope);
  let metadata: TableMetadata;
  try {
    // Start the columns facet synchronously (before the first await) so its
    // in-flight registration is visible to any synchronous invalidation that
    // follows — otherwise a follower could dedupe against a stale column load
    // that invalidation was too early to clear. Concurrent display-only column
    // requests dedupe against this same coordinator entry.
    const columnsPromise = loadTableColumns(request).then((result) => {
      request.onColumnsReady?.(result.columns);
      return result;
    });
    metadata = await tableMetadataCoordinator.run(
      scope,
      async () => {
        // Synonyms can resolve to a different owner and object name. Wait for
        // their columns, while known base tables retain concurrent discovery.
        const resolveReportedSchema = (request.databaseType === "vastbase" || request.databaseType === "kingbase") && !request.schema;
        const resolveSynonymTarget = (request.databaseType === "oracle" || request.databaseType === "oceanbase-oracle" || request.driverProfile === "oracle" || request.driverProfile === "oceanbase-oracle") && request.tableType?.trim().toUpperCase() !== "TABLE";
        let rowIdentityResolved = true;
        const indexFailure = (): IndexInfo[] => {
          rowIdentityResolved = false;
          return [];
        };
        const indexesPromise = resolveReportedSchema || resolveSynonymTarget ? undefined : loadTableIndexes(request).catch(() => undefined);
        const columnsResult = await columnsPromise;
        const columns = columnsResult.columns;
        const resolvedTarget = columns.find((column) => column.resolved_table);
        const resolvedSchema = resolveReportedSchema ? columns.find((column) => column.resolved_schema)?.resolved_schema : request.schema;
        const indexRequest = { ...request, schema: resolvedTarget?.resolved_schema ?? (resolvedSchema || request.currentSchema), tableName: resolvedTarget?.resolved_table ?? request.tableName };
        const loadedIndexes = columns.length > 0 ? await ((!resolvedTarget && indexesPromise) || loadTableIndexes(indexRequest).catch(() => undefined)) : [];
        const indexes = loadedIndexes ?? indexFailure();
        const metadata = await withPostgresAccessMethod(request, tableMetadataFromFacets(request, columnsResult, indexes, rowIdentityResolved));
        // Only fresh, non-invalidated columns are authoritative enough to clean
        // up a stored virtual key whose column no longer exists; cached columns
        // may simply predate a column another tab just added and configured.
        // The snapshot travels with the fetch it belongs to, so a caller that
        // joined an in-flight request cannot prune with a newer snapshot, and a
        // request invalidated while indexes/access-method discovery was still
        // running returns pre-invalidation columns that must not prune (R4-B1).
        if (columnsResult.virtualRowIdentifierStorageSnapshot !== undefined && invalidationStampAtStart === (tableMetadataInvalidationStamps.get(scopeKey) ?? 0)) {
          const scopeResolution = virtualRowIdentifierScopeResolutionForColumns({ db_type: (metadata.databaseType ?? request.databaseType) as DatabaseType, driver_profile: request.driverProfile }, request, metadata.columns);
          // Prune only a confirmed canonical scope: an unresolved namespace and
          // the legacy empty schema share the same ambiguous storage key.
          if (scopeResolution.confirmed) {
            const expectedSnapshot = snapshotStoredVirtualRowIdentifierFrom(columnsResult.virtualRowIdentifierStorageSnapshot, scopeResolution.scope);
            pruneUnresolvableVirtualRowIdentifier(scopeResolution.scope, metadata.columns, expectedSnapshot);
          }
        }
        return metadata;
      },
      { force: request.force, kind: scope.kind },
    );

    // 必须在 unregister 前比较：最后一个在途加载注销时会顺带清掉代数记录
    if (metadata.rowIdentityResolved && invalidationStampAtStart === (tableMetadataInvalidationStamps.get(scopeKey) ?? 0)) {
      tableMetadataCache.set(scope, metadata, { cachedAt: metadata.cachedAt });
    }
  } finally {
    unregisterInFlightTableMetadataScope(scopeKey);
  }
  logMetadataLoadTrace(request.traceLogger, trace, "done", {
    cacheStatus: request.force ? "refresh" : "miss",
    resultCount: metadata.columns.length,
    force: request.force === true,
  });
  return { metadata: withVirtualRowIdentifier(metadata, request), cacheStatus: request.force ? "refresh" : "miss", ageMs: 0 };
}

export function invalidateTableMetadataCache(match: MetadataCacheInvalidation): number {
  // 只处理匹配失效条件的在途 scope，不波及其他表/连接的在途去重与缓存写入：
  // 1) bump 该 scope 的失效代数——跨边界的旧加载完成后不得写缓存；
  // 2) 甩掉该 scope 的在途登记——否则失效后启动的 non-force 调用会加入
  //    失效前的旧加载，且其失效代数取自失效之后，完成时把旧结果写回缓存
  const matches = metadataCacheInvalidationMatcher(match);
  for (const [scopeKey, entry] of inFlightTableMetadataScopes) {
    if (!matches(entry.parts)) continue;
    bumpTableMetadataInvalidationStamp(scopeKey);
    tableMetadataCoordinator.clear(scopeKey);
  }
  // Same invalidation contract for the columns facet: stale in-flight column
  // results must not write back across the invalidation boundary either.
  for (const [scopeKey, entry] of inFlightTableColumnsScopes) {
    if (!matches(entry.parts)) continue;
    bumpTableColumnsInvalidationStamp(scopeKey);
    tableColumnsCoordinator.clear(scopeKey);
  }
  for (const [scopeKey, entry] of tableIndexesLoads) {
    if (matches(entry.parts)) tableIndexesLoads.delete(scopeKey);
  }
  const removedFull = tableMetadataCache.invalidate(match);
  // Columns facet is invalidated as a side effect but, to preserve the existing
  // public return contract (count of table-metadata entries invalidated), it is
  // not added to the returned total.
  tableColumnsCache.invalidate(match);
  return removedFull;
}

export function clearTableMetadataCache(): void {
  for (const scopeKey of inFlightTableMetadataScopes.keys()) {
    bumpTableMetadataInvalidationStamp(scopeKey);
  }
  for (const scopeKey of inFlightTableColumnsScopes.keys()) {
    bumpTableColumnsInvalidationStamp(scopeKey);
  }
  tableMetadataCoordinator.clear();
  tableColumnsCoordinator.clear();
  tableIndexesLoads.clear();
  tableMetadataCache.clear();
  tableColumnsCache.clear();
}
