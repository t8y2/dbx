import { ref, reactive, type Ref } from "vue";
import { pagesTablePartitionsWithRootPage } from "@/lib/database/databaseFeatureSupport";
import type { ConnectionConfig, ObjectInfo, TableInfo, TreeNode, SchemaInfo } from "@/types/database";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { createMetadataLoadTrace, logMetadataLoadTrace, MetadataLoadCoordinator, type MetadataLoadTraceLogger } from "@/lib/metadata/metadataLoadCoordinator";
import { metadataScopeKey, metadataScopeParts, type MetadataScopeInput } from "@/lib/metadata/metadataLoadScope";
import { metadataCacheInvalidationMatcher, MetadataResultCache, type MetadataCacheInvalidation } from "@/lib/metadata/metadataResultCache";
import { invalidateTableMetadataCache } from "@/lib/metadata/tableMetadataCache";
import { invalidateObjectDdlCache } from "@/lib/metadata/objectDdlCache";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import type { LoadTreeOptions } from "./treeLoads";

const METADATA_LIST_PAGE_CACHE_TTL_MS = 30_000;
const METADATA_LIST_PAGE_CACHE_MAX_ENTRIES = 160;

type MetadataListPageResult = TableInfo[] | ObjectInfo[] | SchemaInfo[];

export function metadataDriverProfile(config?: ConnectionConfig): string | undefined {
  return config?.driver_profile || config?.db_type;
}

interface MetadataCacheOptions {
  clearOracleSchemaReads?: (connectionId: string) => void;
  invalidateNavigationDirectories?: (match: MetadataCacheInvalidation) => void;
  connectionErrorRevision: (id?: string | null) => number;
  getConfig: (id: string) => ConnectionConfig | undefined;
  connectionStateRevision: (id: string) => number;
  clearConnectionErrorIfUnchanged: (id: string | null | undefined, revision: number) => void;
  connections: Ref<ConnectionConfig[]>;
}

export function createMetadataCache({ clearOracleSchemaReads, invalidateNavigationDirectories, connectionErrorRevision, getConfig, connectionStateRevision, clearConnectionErrorIfUnchanged, connections }: MetadataCacheOptions) {
  const metadataLoadCoordinator = new MetadataLoadCoordinator((event) => {
    console.debug("[DBX][metadata-load:coordinator]", event);
  });
  const metadataListPageCache = new MetadataResultCache<MetadataListPageResult>({
    ttlMs: METADATA_LIST_PAGE_CACHE_TTL_MS,
    maxEntries: METADATA_LIST_PAGE_CACHE_MAX_ENTRIES,
  });
  // Only the latest load of a page can publish it. Invalidating a page revokes
  // this right even if there is no completed entry to evict yet.
  const pendingPages = new Map<string, ReturnType<typeof metadataScopeParts>>();
  const sidebarObjectSearchRevision = ref(0);
  /** Set while setChildren discards shells; invalidations then defer to one revision bump. */
  let sidebarObjectSearchRevisionBatchDepth = 0;
  let sidebarObjectSearchRevisionBumpPending = false;
  const metadataTraceLogger: MetadataLoadTraceLogger = (event) => {
    console.debug("[DBX][metadata-load:trace]", event);
  };
  const tableListSourceRevisions = new Map<string, number>();
  // TDengine and native PostgreSQL reuse persisted snapshots without a background
  // refresh. Keep invalidation/write ordering explicit; these maps hold no trees.
  const reusableTreeCacheRevisions = new Map<string, number>();

  // Loading/stale ownership stays on TreeNodeLoadRegistry (per-node generation), not the
  // coordinator: many specialty loaders bypass runTreeMetadataLoad, and coordinator would
  // otherwise need TreeNode/connected awareness. Keep coordinator for scope dedupe only.
  // connectionStateRevision remains for disconnect/error cleanup; reconnect also invalidates
  // tree loads via bump → treeNodeLoads.invalidateConnection.
  function runTreeMetadataLoad<T>(scope: MetadataScopeInput, task: () => Promise<T>, options?: LoadTreeOptions): Promise<T> {
    return metadataLoadCoordinator.run(scope, task, { force: options?.force, kind: scope.kind });
  }

  async function loadCachedMetadataListPage<T extends MetadataListPageResult>(scope: MetadataScopeInput, load: () => Promise<T>, options?: { force?: boolean; isCurrent?: () => boolean }): Promise<T> {
    const trace = createMetadataLoadTrace(scope);
    if (!options?.force) {
      const cached = metadataListPageCache.get(scope);
      if (cached) {
        logMetadataLoadTrace(metadataTraceLogger, trace, "cache-hit", {
          cacheStatus: cached.stale ? "stale" : "hit",
          resultCount: cached.value.length,
          stale: cached.stale,
        });
        return cached.value as T;
      }
    }

    logMetadataLoadTrace(metadataTraceLogger, trace, "cache-miss", { cacheStatus: options?.force ? "refresh" : "miss", force: options?.force === true });
    const errorRevision = connectionErrorRevision(scope.connectionId);
    const guarded = scope.extra?.exactIdentity === true || scope.kind === "relational-directory-page" || scope.kind === "database-schema-infos";
    const exactConfig = guarded && scope.connectionId ? getConfig(scope.connectionId) : undefined;
    const exactFingerprint = exactConfig ? connectionConfigFingerprint(exactConfig) : undefined;
    const key = metadataScopeKey(scope);
    const owner = metadataScopeParts(scope);
    pendingPages.set(key, owner);
    try {
      const result = await load();
      if (pendingPages.get(key) !== owner) return result;
      if (guarded && scope.connectionId) {
        const currentConfig = getConfig(scope.connectionId);
        if (
          scope.extra?.connectionRevision !== connectionStateRevision(scope.connectionId) ||
          scope.extra?.metadataGeneration !== metadataGenerationFor(scope.connectionId, scope.database ?? undefined) ||
          !currentConfig ||
          exactFingerprint !== connectionConfigFingerprint(currentConfig) ||
          options?.isCurrent?.() === false
        )
          return result;
      }
      clearConnectionErrorIfUnchanged(scope.connectionId, errorRevision);
      metadataListPageCache.set(scope, result);
      logMetadataLoadTrace(metadataTraceLogger, trace, "done", {
        cacheStatus: options?.force ? "refresh" : "miss",
        resultCount: result.length,
        force: options?.force === true,
      });
      return result;
    } finally {
      if (pendingPages.get(key) === owner) pendingPages.delete(key);
    }
  }

  function clearConnectionRootMetadataLoad(connectionId: string) {
    metadataLoadCoordinator.clear({
      kind: "connection-databases",
      connectionId,
      driverProfile: metadataDriverProfile(getConfig(connectionId)),
    });
  }

  function tableListSourceRevision(connectionId: string): number {
    return tableListSourceRevisions.get(connectionId) ?? 0;
  }

  function bumpTableListSourceRevision(connectionId: string): void {
    tableListSourceRevisions.set(connectionId, tableListSourceRevision(connectionId) + 1);
  }

  // 连接元数据代次（connection generation）：disconnect / 关闭数据库 / 后端死池
  // 重连等生命周期边界会递增代次。数据标签页记录其 tableMeta 写入时的代次
  // （QueryTab.tableMetaGeneration），代次失配视同冷缓存——即使位于 30s TTL
  // 窗口内也必须重新拉取结构，且失效前启动的 in-flight 元数据请求不得把旧
  // 结果写回 tab（issue #6623 / PR #6640 review blocker 1）。
  // 语义：连接级代次影响该连接全部数据库；数据库级代次只影响单个数据库。
  // 查询代次时取两者较新者，disconnect 只 bump 连接级、closeDatabaseConnection
  // 只 bump 数据库级，因此作用域天然隔离。
  let metadataGenerationCounter = 0;
  const metadataGenerationByConnection = reactive(new Map<string, number>());
  const metadataGenerationByDatabase = reactive(new Map<string, number>());

  function metadataGenerationFor(connectionId: string, database?: string): number {
    const connectionGeneration = metadataGenerationByConnection.get(connectionId) ?? 0;
    if (database == null) return connectionGeneration;
    return Math.max(connectionGeneration, metadataGenerationByDatabase.get(`${connectionId}\x00${database}`) ?? 0);
  }

  function bumpMetadataGeneration(connectionId: string, database?: string) {
    metadataGenerationCounter += 1;
    if (database == null) {
      metadataGenerationByConnection.set(connectionId, metadataGenerationCounter);
    } else {
      metadataGenerationByDatabase.set(`${connectionId}\x00${database}`, metadataGenerationCounter);
    }
  }

  /**
   * 连接/数据库生命周期失效：shared metadata cache + 单调代次必须同步完成，
   * 这样紧随其后的 toolbar reload 立刻看到 generation mismatch，不会把旧
   * tableMeta 当成 warm。data-tab freshness 清戳经动态 import，避免与
   * queryStore 循环依赖；generation 已变时 freshness 稍晚清除也安全。
   */
  function invalidateConnectionMetadataLifetime(connectionId: string, database?: string) {
    clearOracleSchemaReads?.(connectionId);
    invalidateMetadataCaches({ connectionId, database });
    bumpMetadataGeneration(connectionId, database);
    // 该 import 是「稍后清理 freshness」的尽力而为路径：断开连接后数据标签页的
    // tableMeta 不再算 warm cache，晚一点清也安全。因此这里必须吞掉失败，避免
    // chunk 加载失败（或测试环境已销毁）变成未处理的拒绝。
    void import("@/stores/queryStore")
      .then(({ useQueryStore }) => {
        useQueryStore().staleConnectionDataTabMetadata(connectionId, database);
      })
      .catch(() => undefined);
  }

  function batchSidebarInvalidation(update: () => void) {
    sidebarObjectSearchRevisionBatchDepth++;
    try {
      update();
    } finally {
      sidebarObjectSearchRevisionBatchDepth--;
      if (!sidebarObjectSearchRevisionBatchDepth && sidebarObjectSearchRevisionBumpPending) {
        sidebarObjectSearchRevisionBumpPending = false;
        sidebarObjectSearchRevision.value++;
      }
    }
  }

  function cachedMetadataPage(scope: MetadataScopeInput, allowStale = true) {
    return metadataListPageCache.get(scope, { allowStale });
  }

  function invalidateMetadataPage(match: MetadataCacheInvalidation) {
    if (pendingPages.size) {
      const matches = metadataCacheInvalidationMatcher(match);
      for (const [key, owner] of pendingPages) if (matches(owner)) pendingPages.delete(key);
    }
    return metadataListPageCache.invalidate(match);
  }

  function pendingTreeMetadataLoad(scope: MetadataScopeInput) {
    return metadataLoadCoordinator.inFlightPromise<void>(scope);
  }

  function forgetReusableTreeRevision(connectionId: string) {
    reusableTreeCacheRevisions.delete(connectionId);
  }

  function invalidateMetadataCaches(match: MetadataCacheInvalidation): number {
    invalidateNavigationDirectories?.(match);
    const { tableName: _tableName, ...searchMatch } = match;
    const invalidatedSearchPages = invalidateMetadataPage({ ...searchMatch, kind: "sidebar-object-search-page" });
    if (sidebarObjectSearchRevisionBatchDepth > 0) sidebarObjectSearchRevisionBumpPending = true;
    else sidebarObjectSearchRevision.value += 1;
    for (const config of connections.value) {
      if ((config.db_type === "tdengine" || isNativePostgresTreeConfig(config)) && (!match.connectionId || match.connectionId === config.id)) {
        if (isNativePostgresTreeConfig(config)) bumpTableListSourceRevision(config.id);
        reusableTreeCacheRevisions.set(config.id, (reusableTreeCacheRevisions.get(config.id) ?? 0) + 1);
      }
    }
    return invalidatedSearchPages + invalidateMetadataPage(match) + invalidateTableMetadataCache(match) + invalidateObjectBrowserRowsCache(match);
  }

  function invalidateMetadataCachesByTreePrefix(prefix: string) {
    const [connectionId, database, schema, tableName] = prefix.split(":").map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    if (!connectionId) return;
    invalidateMetadataCaches({
      connectionId,
      database: database || undefined,
      schema: schema || undefined,
      tableName: tableName && !tableName.startsWith("__") ? tableName : undefined,
    });
  }

  function invalidateMetadataCachesForNode(node: TreeNode, options?: { skipObjectCacheInvalidation?: boolean }) {
    if (!node.connectionId) return;
    const isObjectLeaf =
      node.type === "procedure" ||
      node.type === "function" ||
      node.type === "sequence" ||
      node.type === "synonym" ||
      node.type === "event" ||
      node.type === "job" ||
      node.type === "package" ||
      node.type === "package-body" ||
      node.type === "type" ||
      node.type === "type-body" ||
      node.type === "trigger";
    const tableName = isObjectLeaf ? node.objectName || node.label : node.tableName || (node.type === "table" || node.type === "view" || node.type === "materialized_view" || node.type === "mongo-collection" || node.type === "dynamodb-table" ? node.label : undefined);
    const match = {
      connectionId: node.connectionId,
      database: node.database || undefined,
      schema: node.schema || undefined,
      tableName,
    };
    invalidateMetadataCaches(match);
    // Connection-node refresh already awaited a strict object-cache invalidation;
    // skip the fire-and-forget duplicate so no late async deletion trails it.
    if (!options?.skipObjectCacheInvalidation) void invalidateObjectDdlCache(match);
  }

  function invalidateMetadataCache(connectionId: string, database?: string, schema?: string, tableName?: string) {
    const match = { connectionId, database, schema, tableName };
    invalidateMetadataCaches(match);
    void invalidateObjectDdlCache(match);
  }

  function isNativePostgresTreeConfig(config: ConnectionConfig | undefined): boolean {
    return pagesTablePartitionsWithRootPage(config) && !config?.connection_string?.trim().toLowerCase().startsWith("jdbc:");
  }

  function reusableTreeCacheRevision(node: TreeNode): number {
    return node.connectionId ? (reusableTreeCacheRevisions.get(node.connectionId) ?? 0) : 0;
  }

  return {
    clearConnectionRootMetadataLoad,
    invalidateConnectionMetadataLifetime,
    sidebarObjectSearchRevision,
    isNativePostgresTreeConfig,
    metadataGenerationFor,
    tableListSourceRevision,
    loadCachedMetadataListPage,
    metadataTraceLogger,
    reusableTreeCacheRevision,
    invalidateMetadataCachesByTreePrefix,
    invalidateMetadataCaches,
    bumpTableListSourceRevision,
    runTreeMetadataLoad,
    invalidateMetadataCachesForNode,
    invalidateMetadataCache,
    batchSidebarInvalidation,
    forgetReusableTreeRevision,
    cachedMetadataPage,
    invalidateMetadataPage,
    pendingTreeMetadataLoad,
  };
}
