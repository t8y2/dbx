import type { DatabaseType, QueryTab, TreeNode } from "@/types/database";
import { supportsDatabaseFeature } from "@/lib/database/databaseDriverManifest";
import { schemaNodeHasLoadableName } from "@/lib/database/databaseFeatureSupport";
import { connectionObjectTreeQuerySchema, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { isSqlServerLinkedNode } from "@/lib/database/sqlServerLinkedServers";
import { isXuguSyntheticTreeNode } from "@/lib/sidebar/xuguPublicSynonyms";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { hasTableStructureDatabaseContext } from "@/lib/table/tableStructureCapabilities";

export const DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY = 4;
export const LARGE_BATCH_STRUCTURE_REFRESH_THRESHOLD = 50;

export type BatchStructureRefreshScopeKind = "database" | "schema" | "tables";
export type BatchStructureRefreshItemStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

export interface BatchStructureRefreshTableTarget {
  key: string;
  connectionId: string;
  database: string;
  /** Raw schema name as reported by the sidebar/schema list (empty for flat databases). */
  schema: string;
  /** Normalized schema passed to metadata/DDL APIs (`connectionObjectTreeQuerySchema`). */
  metadataSchema: string;
  tableName: string;
  catalog?: string;
  displayName: string;
}

export interface BatchStructureRefreshItemState {
  target: BatchStructureRefreshTableTarget;
  status: BatchStructureRefreshItemStatus;
  error?: string;
}

export interface BatchStructureRefreshProgress {
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  running: number;
  pending: number;
  cancelled: number;
  percent: number;
  activeTables: string[];
}

export interface BatchStructureRefreshRunResult {
  status: "completed" | "partial_failure" | "cancelled" | "empty";
  items: BatchStructureRefreshItemState[];
  progress: BatchStructureRefreshProgress;
  succeededTargets: BatchStructureRefreshTableTarget[];
  failedTargets: BatchStructureRefreshTableTarget[];
}

export interface OpenTableViewDescriptor {
  tabId: string;
  title: string;
  kind: "structure" | "ddl";
  tableName: string;
  schema?: string;
  dirty: boolean;
}

export interface OpenTableViewSyncSummary {
  syncedStructureCount: number;
  syncedDdlCount: number;
  skippedDirtyTabs: Array<{ tabId: string; title: string; tableName: string }>;
  failedCount: number;
}

const NON_RELATIONAL_BATCH_REFRESH_TYPES: ReadonlySet<DatabaseType> = new Set(["mq", "neo4j", "nebula", "dynamodb"]);

const VIEW_TABLE_TYPES = new Set(["VIEW", "MATERIALIZED VIEW", "MATERIALIZED_VIEW", "SYSTEM VIEW"]);

export function supportsBatchForceRefreshTableStructures(dbType: DatabaseType | undefined): boolean {
  if (!dbType || NON_RELATIONAL_BATCH_REFRESH_TYPES.has(dbType)) return false;
  if (!supportsDatabaseFeature(dbType, "metadataBrowse")) return false;
  const caps = getTableMetadataCapabilities(dbType);
  return caps.columns && caps.ddl;
}

export function canBatchForceRefreshTreeNode(dbType: DatabaseType | undefined, node: Pick<TreeNode, "type" | "connectionId" | "database" | "schema" | "linkedServer" | "linkedCatalog" | "linkedSchema" | "catalog">): boolean {
  if (!supportsBatchForceRefreshTableStructures(dbType)) return false;
  if (node.type !== "database" && node.type !== "schema" && node.type !== "group-tables") return false;
  if (!node.connectionId || isSqlServerLinkedNode(node)) return false;
  if (isXuguSyntheticTreeNode(dbType, node.type, node.schema)) return false;
  if (node.type === "schema" && !schemaNodeHasLoadableName(dbType, node.schema)) return false;
  return hasTableStructureDatabaseContext(dbType, node.database, node.schema);
}

export function batchStructureRefreshScopeKind(nodeType: TreeNode["type"]): BatchStructureRefreshScopeKind {
  if (nodeType === "schema") return "schema";
  if (nodeType === "group-tables") return "tables";
  return "database";
}

export function isLargeBatchStructureRefresh(tableCount: number, threshold = LARGE_BATCH_STRUCTURE_REFRESH_THRESHOLD): boolean {
  return tableCount > threshold;
}

export function batchRefreshTableKey(schema: string, tableName: string, catalog?: string): string {
  return `${catalog ?? ""}\u0000${schema}\u0000${tableName}`;
}

export function buildBatchRefreshTableTargets(input: { connectionId: string; database: string; catalog?: string; multiSchema?: boolean; tables: ReadonlyArray<{ schema: string; metadataSchema: string; tableName: string; tableType?: string }> }): BatchStructureRefreshTableTarget[] {
  const seen = new Set<string>();
  const targets: BatchStructureRefreshTableTarget[] = [];
  for (const entry of input.tables) {
    const name = entry.tableName.trim();
    if (!name) continue;
    const normalizedType = entry.tableType?.trim().toUpperCase();
    if (normalizedType && VIEW_TABLE_TYPES.has(normalizedType)) continue;
    const key = batchRefreshTableKey(entry.metadataSchema, name, input.catalog);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      key,
      connectionId: input.connectionId,
      database: input.database,
      schema: entry.schema,
      metadataSchema: entry.metadataSchema,
      tableName: name,
      catalog: input.catalog,
      displayName: input.multiSchema && entry.schema ? `${entry.schema}.${name}` : name,
    });
  }
  return targets;
}

function encodeCacheSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Exact per-table persisted `schema_cache` prefixes across both frontend object
 * caches (`object-meta:v1`, `object-ddl:v1`) and `dbx-web` backend metadata
 * caches (`object-meta:v1:...:backend-*`), without colliding with sibling tables
 * even when `metadataSchema` is empty.
 */
export function tableTargetCachePrefixes(target: Pick<BatchStructureRefreshTableTarget, "connectionId" | "database" | "schema" | "metadataSchema" | "tableName">): string[] {
  const schemas = new Set<string>([target.metadataSchema]);
  const fallbackDdlSchema = target.schema || target.database;
  if (fallbackDdlSchema !== target.metadataSchema) schemas.add(fallbackDdlSchema);
  const conn = encodeCacheSegment(target.connectionId);
  const db = encodeCacheSegment(target.database);
  const table = encodeCacheSegment(target.tableName);
  const prefixes: string[] = [];
  for (const schema of schemas) {
    const encodedSchema = encodeCacheSegment(schema);
    prefixes.push(`object-meta:v1:${conn}:${db}:${encodedSchema}:${table}:`);
    prefixes.push(`object-ddl:v1:${conn}:${db}:${encodedSchema}:${table}:`);
  }
  return prefixes;
}

export function createInitialBatchRefreshItems(targets: readonly BatchStructureRefreshTableTarget[]): BatchStructureRefreshItemState[] {
  return targets.map((target) => ({ target, status: "pending" }));
}

export function selectRetryFailedTargets(items: readonly BatchStructureRefreshItemState[]): BatchStructureRefreshTableTarget[] {
  return items.filter((item) => item.status === "failed").map((item) => item.target);
}

export function resetFailedItemsForRetry(items: readonly BatchStructureRefreshItemState[]): BatchStructureRefreshItemState[] {
  return items.map((item) => (item.status === "failed" ? { target: item.target, status: "pending" } : { ...item }));
}

export function summarizeBatchRefreshItems(items: readonly BatchStructureRefreshItemState[]): BatchStructureRefreshProgress {
  let succeeded = 0;
  let failed = 0;
  let running = 0;
  let pending = 0;
  let cancelled = 0;
  const activeTables: string[] = [];
  for (const item of items) {
    switch (item.status) {
      case "succeeded":
        succeeded++;
        break;
      case "failed":
        failed++;
        break;
      case "running":
        running++;
        activeTables.push(item.target.displayName);
        break;
      case "cancelled":
        cancelled++;
        break;
      default:
        pending++;
        break;
    }
  }
  const total = items.length;
  const completed = succeeded + failed;
  const settled = completed + cancelled;
  const percent = total === 0 ? 100 : Math.min(100, Math.round((settled / total) * 100));
  return { total, completed, succeeded, failed, running, pending, cancelled, percent, activeTables };
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === "AbortError";
}

function defaultFormatError(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  return String(error);
}

function cloneItems(items: readonly BatchStructureRefreshItemState[]): BatchStructureRefreshItemState[] {
  return items.map((item) => ({ ...item }));
}

export interface RunBatchForceRefreshOptions {
  items: readonly BatchStructureRefreshItemState[];
  /** Optional subset of target keys to execute (defaults to all pending items). */
  targetKeys?: ReadonlySet<string>;
  concurrency?: number;
  signal?: AbortSignal;
  refreshTable: (target: BatchStructureRefreshTableTarget, signal: AbortSignal) => Promise<void>;
  onProgress?: (snapshot: { items: BatchStructureRefreshItemState[]; progress: BatchStructureRefreshProgress }) => void;
  formatError?: (error: unknown) => string;
}

export async function runBatchForceRefresh(options: RunBatchForceRefreshOptions): Promise<BatchStructureRefreshRunResult> {
  const working = cloneItems(options.items);
  const formatError = options.formatError ?? defaultFormatError;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener("abort", forwardAbort, { once: true });
  }

  const queueIndices: number[] = [];
  for (let index = 0; index < working.length; index++) {
    const item = working[index]!;
    if (options.targetKeys) {
      if (options.targetKeys.has(item.target.key)) {
        item.status = "pending";
        item.error = undefined;
        queueIndices.push(index);
      }
    } else if (item.status === "pending") {
      queueIndices.push(index);
    }
  }

  const emitProgress = () => {
    options.onProgress?.({ items: cloneItems(working), progress: summarizeBatchRefreshItems(working) });
  };

  if (working.length === 0) {
    if (options.signal) options.signal.removeEventListener("abort", forwardAbort);
    const progress = summarizeBatchRefreshItems(working);
    return { status: "empty", items: working, progress, succeededTargets: [], failedTargets: [] };
  }

  if (queueIndices.length === 0) {
    if (options.signal) options.signal.removeEventListener("abort", forwardAbort);
    const progress = summarizeBatchRefreshItems(working);
    return {
      status: progress.failed > 0 ? "partial_failure" : progress.cancelled > 0 ? "cancelled" : "completed",
      items: working,
      progress,
      succeededTargets: [],
      failedTargets: selectRetryFailedTargets(working),
    };
  }

  const normalizedConcurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY));
  const workerCount = Math.min(normalizedConcurrency, queueIndices.length);
  const succeededInRun: BatchStructureRefreshTableTarget[] = [];
  let cursor = 0;

  const markRemainingCancelled = () => {
    let changed = false;
    for (const index of queueIndices) {
      const item = working[index]!;
      if (item.status === "pending") {
        item.status = "cancelled";
        item.error = undefined;
        changed = true;
      }
    }
    if (changed) emitProgress();
  };

  if (controller.signal.aborted) {
    markRemainingCancelled();
  } else {
    emitProgress();
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (controller.signal.aborted) {
          markRemainingCancelled();
          return;
        }
        const queuePosition = cursor++;
        if (queuePosition >= queueIndices.length) return;
        const item = working[queueIndices[queuePosition]!]!;
        if (item.status !== "pending") continue;

        item.status = "running";
        item.error = undefined;
        emitProgress();

        try {
          await options.refreshTable(item.target, controller.signal);
          if (controller.signal.aborted) {
            // The table finished refetching just as cancellation arrived; keep it as succeeded.
            item.status = "succeeded";
            succeededInRun.push(item.target);
            emitProgress();
            markRemainingCancelled();
            return;
          }
          item.status = "succeeded";
          succeededInRun.push(item.target);
          emitProgress();
        } catch (error) {
          if (isAbortLikeError(error, controller.signal)) {
            item.status = "cancelled";
            item.error = undefined;
            emitProgress();
            markRemainingCancelled();
            return;
          }
          item.status = "failed";
          item.error = formatError(error);
          emitProgress();
        }
      }
    });
    await Promise.all(workers);
    if (controller.signal.aborted) markRemainingCancelled();
  }

  if (options.signal) options.signal.removeEventListener("abort", forwardAbort);

  const progress = summarizeBatchRefreshItems(working);
  const failedTargets = selectRetryFailedTargets(working);
  const status = controller.signal.aborted ? "cancelled" : failedTargets.length > 0 ? "partial_failure" : "completed";
  return {
    status,
    items: cloneItems(working),
    progress,
    succeededTargets: succeededInRun,
    failedTargets,
  };
}

function normalizedTabSchema(connection: JdbcDialectConnection | undefined, database: string, schema: string | undefined, exactIdentity: boolean): string {
  if (exactIdentity) return schema ?? "";
  return connectionObjectTreeQuerySchema(connection, database, schema);
}

function identifierMatches(left: string, right: string, exact: boolean): boolean {
  return exact ? left === right : left.toLowerCase() === right.toLowerCase();
}

export function tabMatchesBatchRefreshTarget(
  tab: Pick<QueryTab, "mode" | "connectionId" | "database" | "schema" | "catalog" | "structureTableName" | "structureExactIdentity" | "ddlViewer">,
  target: Pick<BatchStructureRefreshTableTarget, "connectionId" | "database" | "schema" | "metadataSchema" | "tableName" | "catalog">,
  connection: JdbcDialectConnection | undefined,
): "structure" | "ddl" | null {
  if (tab.connectionId !== target.connectionId || tab.database !== target.database) return null;
  if ((tab.catalog || "") !== (target.catalog || "")) return null;

  if (tab.mode === "structure" && tab.structureTableName) {
    const exact = tab.structureExactIdentity === true;
    if (!identifierMatches(tab.structureTableName, target.tableName, exact)) return null;
    const tabSchema = normalizedTabSchema(connection, tab.database, tab.schema, exact);
    if (!identifierMatches(tabSchema, target.metadataSchema, exact)) return null;
    return "structure";
  }

  if (tab.ddlViewer && tab.ddlViewer.tableName) {
    const objectType = (tab.ddlViewer.objectType ?? "TABLE").toUpperCase();
    if (objectType !== "TABLE") return null;
    if (!identifierMatches(tab.ddlViewer.tableName, target.tableName, false)) return null;
    const tabSchema = normalizedTabSchema(connection, tab.database, tab.ddlViewer.schema ?? tab.schema, false);
    const ddlFallbackSchema = tab.ddlViewer.schema || tab.database;
    if (!identifierMatches(tabSchema, target.metadataSchema, false) && !identifierMatches(ddlFallbackSchema, target.metadataSchema, false) && !identifierMatches(ddlFallbackSchema, target.schema || target.database, false)) {
      return null;
    }
    return "ddl";
  }

  return null;
}

export function matchOpenTableViewKind(
  tab: Pick<QueryTab, "mode" | "connectionId" | "database" | "schema" | "catalog" | "structureTableName" | "structureExactIdentity" | "ddlViewer">,
  targets: readonly Pick<BatchStructureRefreshTableTarget, "connectionId" | "database" | "schema" | "metadataSchema" | "tableName" | "catalog">[],
  connection: JdbcDialectConnection | undefined,
): "structure" | "ddl" | null {
  for (const target of targets) {
    const kind = tabMatchesBatchRefreshTarget(tab, target, connection);
    if (kind) return kind;
  }
  return null;
}
