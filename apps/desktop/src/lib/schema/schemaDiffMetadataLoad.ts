import { recordSchemaCounter } from "./schemaDiffAutoIncrement";
import { SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY } from "@/lib/connection/sqlServerLegacyCompatibility";
import type { ColumnInfo, ForeignKeyInfo, IndexInfo, ObjectSourceKind, TableInfo, TriggerInfo } from "@/types/database";
import { isSchemaDiffView } from "@/lib/schema/schemaDiffTableFilter";
import type { SchemaDiffCompareOptions } from "@/types/schemaDiff";
import type { TableSchemaDetail } from "@/lib/schema/schemaDiff";

const MYSQL_LARGE_SCHEMA_DIFF_METADATA_CONCURRENCY = 2;
const MYSQL_SMALL_SCHEMA_DIFF_METADATA_CONCURRENCY = 4;
const MYSQL_SMALL_SCHEMA_TABLE_LIMIT = 30;
const DEFAULT_SCHEMA_DIFF_METADATA_CONCURRENCY = 6;

/**
 * SQL Server metadata is served by a single serialized session per
 * (connection, database): the native pool holds one `Mutex<SqlServerClient>`
 * and the `sqlserver-legacy` profile holds one Agent session, while the
 * backend metadata gate admits `METADATA_POOL_SQLSERVER_LIMIT = 1` in-flight
 * request per (connection, database) and turns anything that still has to wait
 * after `METADATA_POOL_ACQUIRE_TIMEOUT` (5s) into
 * `DBX metadata pool is busy; please retry`
 * (crates/dbx-core/src/connection/mod.rs). Fanning out further cannot add
 * throughput because the backend serializes those same requests anyway; it
 * only builds a queue that is guaranteed to time out.
 *
 * Both drivers share the same limit, so this is a per-database-type metadata
 * capacity rather than a driver-capability check: `metadata_concurrency_limit`
 * returns `METADATA_POOL_SQLSERVER_LIMIT` whenever the config is `sqlserver`,
 * regardless of driver profile.
 */
const SQLSERVER_SCHEMA_DIFF_METADATA_CONCURRENCY = 1;

/**
 * Compares at or above this table count load SQL Server metadata through the
 * batched reader (#14405) instead of fanning out four requests per table. The
 * win is positive at any size, but small schemas finish in a round trip or two
 * anyway, and the per-table readers keep progress and partial-failure
 * granularity. The backend splits the list further into
 * `SQLSERVER_BATCH_METADATA_TABLES_PER_QUERY`-sized queries.
 */
const SQLSERVER_BATCH_METADATA_MIN_TABLES = 12;

function normalizeConcurrencyLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
}

export function schemaDiffMetadataConcurrency(dbType: string | null | undefined, tableCount?: number): number {
  const normalizedDbType = (dbType || "").toLowerCase();
  if (normalizedDbType === "mysql" || normalizedDbType === "mariadb") {
    if (typeof tableCount === "number" && tableCount <= MYSQL_SMALL_SCHEMA_TABLE_LIMIT) {
      return MYSQL_SMALL_SCHEMA_DIFF_METADATA_CONCURRENCY;
    }
    return MYSQL_LARGE_SCHEMA_DIFF_METADATA_CONCURRENCY;
  }
  if (normalizedDbType === "sqlserver") {
    return SQLSERVER_SCHEMA_DIFF_METADATA_CONCURRENCY;
  }
  return DEFAULT_SCHEMA_DIFF_METADATA_CONCURRENCY;
}

export function shouldFetchSchemaDiffDdl(isView: boolean, options: Pick<SchemaDiffCompareOptions, "tables" | "views">): boolean {
  return isView ? options.views : options.tables;
}

export function schemaDiffDefersTableDdl(dbType: string | null | undefined): boolean {
  return (dbType || "").toLowerCase() === "sqlserver";
}

/**
 * Tables whose DDL a SQL Server compare can leave out of the eager load.
 *
 * Building one table's DDL on SQL Server re-reads its columns, indexes and
 * foreign keys and adds the comment: four more serial round trips on top of the
 * four the compare already spent on that table. A base table present on both
 * sides is compared from that structured metadata alone, so its DDL only feeds
 * the preview panel, and SchemaDiffDialog loads it there on selection.
 *
 * Added and removed tables still need DDL to generate deploy SQL, and views are
 * compared by their DDL text. Explicit mappings can pair a table with a
 * differently named one, leaving a same-named table unmatched, so they disable
 * the deferral.
 */
export function schemaDiffDeferredDdlTables(dbType: string | null | undefined, sourceTables: readonly TableInfo[], targetTables: readonly TableInfo[], tableMappings?: readonly unknown[]): ReadonlySet<string> {
  if (!schemaDiffDefersTableDdl(dbType) || tableMappings?.length) return new Set();
  const baseTableNames = (tables: readonly TableInfo[]) => tables.filter((table) => !isSchemaDiffView(table)).map((table) => table.name);
  const targetNames = new Set(baseTableNames(targetTables));
  return new Set(baseTableNames(sourceTables).filter((name) => targetNames.has(name)));
}

export interface SchemaDiffMetadataLoadPlan {
  columns: boolean;
  indexes: boolean;
  foreignKeys: boolean;
  triggers: boolean;
  ddl: boolean;
}

export function schemaDiffMetadataLoadPlan(isView: boolean, options: Pick<SchemaDiffCompareOptions, "tables" | "views" | "indexes" | "primaryKeys" | "uniqueKeys" | "foreignKeys" | "triggers">): SchemaDiffMetadataLoadPlan {
  if (isView) {
    return {
      columns: false,
      indexes: false,
      foreignKeys: false,
      triggers: false,
      ddl: shouldFetchSchemaDiffDdl(true, options),
    };
  }

  return {
    columns: options.tables,
    indexes: options.tables && (options.indexes || options.primaryKeys || options.uniqueKeys),
    foreignKeys: options.tables && options.foreignKeys,
    triggers: options.tables && options.triggers,
    ddl: shouldFetchSchemaDiffDdl(false, options),
  };
}

export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const workerCount = Math.min(normalizeConcurrencyLimit(limit), items.length);
  if (workerCount === 0) return [];

  const results: R[] = [];
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  async function runWorker() {
    while (!hasError) {
      const index = nextIndex++;
      if (index >= items.length) return;

      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        hasError = true;
        firstError = error;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, runWorker));
  if (hasError) throw firstError;
  return results;
}

export function createConcurrencyLimiter(limit: number, onIdle?: () => void) {
  const maxActive = normalizeConcurrencyLimit(limit);
  let active = 0;
  const queue: Array<() => void> = [];

  async function acquire() {
    if (active < maxActive) {
      active += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      queue.push(() => {
        active += 1;
        resolve();
      });
    });
  }

  function release() {
    active = Math.max(0, active - 1);
    const next = queue.shift();
    if (next) {
      next();
      return;
    }
    if (active === 0) onIdle?.();
  }

  return async function runLimited<T>(task: () => Promise<T>): Promise<T> {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/**
 * Schema compare metadata lanes are keyed exactly like the backend metadata
 * gate -- `(connection id, database)` -- so the fan-out limit belongs to the
 * resource instead of to one compare session. Two compares can hammer the same
 * resource at once (closing a compare dialog keeps the compare running in the
 * background) and adding their fan-out together would occupy the backend gate
 * and fail whoever loses the race with `DBX metadata pool is busy; please
 * retry`. Waiting here instead keeps the queue off the backend gate, where
 * `METADATA_POOL_ACQUIRE_TIMEOUT` (5s) would turn it into that error.
 *
 * A lane is held by every `loadSchemaDetails` call running on it: each call
 * registers itself as a holder before its first await and releases that hold
 * in a `finally`, and the lane leaves the map only once the last holder has
 * gone and every request it accepted has settled. The limiter's idle callback
 * cannot own this lifecycle: at SQL Server's concurrency of 1 the lane goes
 * idle at every table boundary, which used to evict it mid-compare so the next
 * compare built a second lane and the two 1-wide fan-outs together overran the
 * capacity-1 gate. The request count matters for the same reason on the way
 * out: a failed compare stops awaiting requests it already queued, and those
 * orphans must keep the lane alive so a retry still shares it instead of
 * racing it on the gate. An empty table list never runs a request at all, so
 * only the holder count can free its lane.
 */
interface SchemaDiffMetadataLane {
  key: string;
  run: ReturnType<typeof createConcurrencyLimiter>;
  holders: number;
  requests: number;
}

const schemaDiffMetadataLanes = new Map<string, SchemaDiffMetadataLane>();

function schemaDiffMetadataLaneKey(connectionId: string, database: string): string {
  return `${connectionId}\u0000${database}`;
}

function evictSchemaDiffMetadataLaneIfUnused(lane: SchemaDiffMetadataLane) {
  if (lane.holders <= 0 && lane.requests <= 0 && schemaDiffMetadataLanes.get(lane.key) === lane) {
    schemaDiffMetadataLanes.delete(lane.key);
  }
}

function acquireSchemaDiffMetadataLane(connectionId: string, database: string, limit: number): SchemaDiffMetadataLane {
  const key = schemaDiffMetadataLaneKey(connectionId, database);
  const existing = schemaDiffMetadataLanes.get(key);
  if (existing) {
    existing.holders += 1;
    return existing;
  }

  const lane: SchemaDiffMetadataLane = { key, run: createConcurrencyLimiter(limit), holders: 1, requests: 0 };
  schemaDiffMetadataLanes.set(key, lane);
  return lane;
}

function releaseSchemaDiffMetadataLane(lane: SchemaDiffMetadataLane) {
  lane.holders -= 1;
  evictSchemaDiffMetadataLaneIfUnused(lane);
}

export function schemaDiffMetadataLaneCountForTests(): number {
  return schemaDiffMetadataLanes.size;
}

export interface SchemaDiffMetadataApi {
  getMysqlTableAutoIncrement?(connectionId: string, database: string, table: string): Promise<string | null>;
  getTableDdl(connectionId: string, database: string, schema: string, table: string, objectType?: ObjectSourceKind): Promise<string>;
  getColumns(connectionId: string, database: string, schema: string, table: string): Promise<ColumnInfo[]>;
  listIndexes(connectionId: string, database: string, schema: string, table: string): Promise<IndexInfo[]>;
  listForeignKeys(connectionId: string, database: string, schema: string, table: string): Promise<ForeignKeyInfo[]>;
  listTriggers(connectionId: string, database: string, schema: string, table: string): Promise<TriggerInfo[]>;
  /**
   * Optional schema-wide batch (#14405): one request per compare side replaces
   * the four-per-table fan-out. Both transports implement it; test stubs
   * without it keep the per-table readers, and a failed batch falls back to
   * them too.
   */
  loadSchemaDiffMetadata?(connectionId: string, database: string, schema: string, tables: readonly string[]): Promise<SchemaDiffTableMetadataBatch>;
}

export interface SchemaDiffTableMetadataBatch {
  columns: Record<string, ColumnInfo[]>;
  indexes: Record<string, IndexInfo[]>;
  foreignKeys: Record<string, ForeignKeyInfo[]>;
  triggers: Record<string, TriggerInfo[]>;
}

export interface SchemaDiffMetadataProgress {
  current: number;
  total: number;
  objectName: string;
}

export interface SchemaDetailLoadContext {
  connectionId: string;
  database: string;
  schema: string;
  dbType: string;
  driverProfile?: string;
  options: SchemaDiffCompareOptions;
  /** Tables to load without DDL; see `schemaDiffDeferredDdlTables`. */
  deferredDdlTables?: ReadonlySet<string>;
  counters?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (progress: SchemaDiffMetadataProgress) => void;
}

function isViewOrMaterializedView(tableType: string): ObjectSourceKind | undefined {
  switch (tableType.toUpperCase().replace(/\s+/g, "_")) {
    case "VIEW":
      return "VIEW";
    case "MATERIALIZED_VIEW":
      return "MATERIALIZED_VIEW";
    default:
      return undefined;
  }
}

export async function loadSchemaDetails(tables: TableInfo[], context: SchemaDetailLoadContext, api: SchemaDiffMetadataApi): Promise<TableSchemaDetail[]> {
  context.signal?.throwIfAborted();
  const concurrency = schemaDiffMetadataConcurrency(context.dbType, tables.length);
  // Hold the lane from before the first await so a compare starting while this
  // one is between tables shares this lane instead of building a second one.
  const lane = acquireSchemaDiffMetadataLane(context.connectionId, context.database, concurrency);
  const pending = new Set<Promise<unknown>>();
  const runMetadataQuery = <T>(task: () => Promise<T>): Promise<T> => {
    lane.requests += 1;
    const request = lane
      .run(() => {
        // A queued request must recheck after acquiring the shared lane.
        context.signal?.throwIfAborted();
        return task();
      })
      .finally(() => {
        lane.requests -= 1;
        pending.delete(request);
        evictSchemaDiffMetadataLaneIfUnused(lane);
      });
    pending.add(request);
    return request;
  };
  let completed = 0;

  try {
    const loadBatch = api.loadSchemaDiffMetadata?.bind(api);
    // Views are compared by DDL alone. Count only objects that need catalog rows.
    const batchTables =
      loadBatch && context.options.refreshMetadata && context.options.tables && context.dbType?.toLowerCase() === "sqlserver" && context.driverProfile?.trim().toLowerCase() !== SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY
        ? tables.filter((table) => !isSchemaDiffView(table)).map((table) => table.name)
        : [];
    const batch =
      loadBatch && batchTables.length >= SQLSERVER_BATCH_METADATA_MIN_TABLES
        ? await runMetadataQuery(() => loadBatch(context.connectionId, context.database, context.schema, batchTables)).catch((error: unknown) => {
            // A failed catalog batch can still be read through the per-table API.
            if (context.signal?.aborted) throw error;
            return undefined;
          })
        : undefined;
    if (batch) {
      const ddlByTable = await mapWithConcurrency(tables, concurrency, async (table) => {
        context.signal?.throwIfAborted();
        const loadPlan = schemaDiffMetadataLoadPlan(isSchemaDiffView(table), context.options);
        // The batch never carries DDL: deferred tables load it in the
        // preview panel (#14408), and the remaining added/removed tables and
        // views are usually a handful of requests.
        const ddl = loadPlan.ddl && !context.deferredDdlTables?.has(table.name) ? await runMetadataQuery(() => api.getTableDdl(context.connectionId, context.database, context.schema, table.name, isViewOrMaterializedView(table.table_type))) : "";
        context.signal?.throwIfAborted();
        context.onProgress?.({ current: ++completed, total: tables.length, objectName: table.name });
        return ddl;
      });
      return tables.map((table, index) => {
        const loadPlan = schemaDiffMetadataLoadPlan(isSchemaDiffView(table), context.options);
        return {
          name: table.name,
          columns: loadPlan.columns ? (batch.columns[table.name] ?? []) : [],
          indexes: loadPlan.indexes ? (batch.indexes[table.name] ?? []) : [],
          foreignKeys: loadPlan.foreignKeys ? (batch.foreignKeys[table.name] ?? []) : [],
          triggers: loadPlan.triggers ? (batch.triggers[table.name] ?? []) : [],
          ddl: ddlByTable[index],
        };
      });
    }
    return await mapWithConcurrency(tables, concurrency, async (table) => {
      context.signal?.throwIfAborted();
      const objectType = isViewOrMaterializedView(table.table_type);
      const loadPlan = schemaDiffMetadataLoadPlan(isSchemaDiffView(table), context.options);
      const ddlPromise = loadPlan.ddl && !context.deferredDdlTables?.has(table.name) ? runMetadataQuery(() => api.getTableDdl(context.connectionId, context.database, context.schema, table.name, objectType)) : Promise.resolve("");
      // Reuse the dedicated SHOW TABLE STATUS command. It disables the MySQL 8
      // statistics cache on the same connection and resolves the database name
      // using the server's identifier rules, including lower_case_table_names.
      const counters = context.counters;
      const [columns, indexes, foreignKeys, triggers, ddl, counter] = await Promise.all([
        loadPlan.columns ? runMetadataQuery(() => api.getColumns(context.connectionId, context.database, context.schema, table.name)) : Promise.resolve([]),
        loadPlan.indexes ? runMetadataQuery(() => api.listIndexes(context.connectionId, context.database, context.schema, table.name)) : Promise.resolve([]),
        loadPlan.foreignKeys ? runMetadataQuery(() => api.listForeignKeys(context.connectionId, context.database, context.schema, table.name)) : Promise.resolve([]),
        loadPlan.triggers ? runMetadataQuery(() => api.listTriggers(context.connectionId, context.database, context.schema, table.name)) : Promise.resolve([]),
        ddlPromise,
        counters && loadPlan.columns
          ? runMetadataQuery(() => {
              if (!api.getMysqlTableAutoIncrement) throw new Error("AUTO_INCREMENT metadata unavailable");
              return api.getMysqlTableAutoIncrement(context.connectionId, context.database, table.name);
            })
          : Promise.resolve(null),
      ]);
      if (counters) recordSchemaCounter(counters, table.name, counter);

      const detail = { name: table.name, columns, indexes, foreignKeys, triggers, ddl };
      context.signal?.throwIfAborted();
      context.onProgress?.({ current: ++completed, total: tables.length, objectName: table.name });
      return detail;
    });
  } finally {
    // Cancellable compares must drain siblings before disconnect can close pools.
    if (context.signal) await Promise.allSettled(pending);
    releaseSchemaDiffMetadataLane(lane);
  }
}
