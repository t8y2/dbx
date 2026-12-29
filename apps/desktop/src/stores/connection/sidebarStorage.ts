import { computed, ref, watch, type Ref } from "vue";
import type { ConnectionConfig, DatabaseStorageInfo, ObjectStatistics, TreeNode } from "@/types/database";
import * as api from "@/lib/backend/api";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { MetadataScopeInput } from "@/lib/metadata/metadataLoadScope";
import { MetadataResultCache } from "@/lib/metadata/metadataResultCache";
import {
  applySidebarDatabaseStorage,
  applySidebarTableStorage,
  indexSidebarTableStorage,
  indexSidebarTableEstimates,
  SIDEBAR_TABLE_STORAGE_CACHE_MAX_ENTRIES,
  sidebarDatabaseNames,
  sidebarTableStorageScopeForNode,
  supportsSidebarDatabaseStorage,
  supportsSidebarTableStorage,
  type SidebarTableStorageScope,
} from "@/lib/sidebar/sidebarDatabaseStorage";

const SIDEBAR_DATABASE_STORAGE_CACHE_TTL_MS = 30_000;
const SIDEBAR_DATABASE_STORAGE_CACHE_MAX_ENTRIES = 32;

interface SidebarStorageOptions {
  settingsStore: ReturnType<typeof useSettingsStore>;
  connectedIds: Ref<Set<string>>;
  getConfig: (id: string) => ConnectionConfig | undefined;
  findConnectionNode: (id: string) => TreeNode | null;
  treeNodes: Ref<TreeNode[]>;
}

export function createSidebarStorage({ settingsStore, connectedIds, getConfig, findConnectionNode, treeNodes }: SidebarStorageOptions) {
  const sidebarDatabaseStorageCache = new MetadataResultCache<DatabaseStorageInfo[]>({
    ttlMs: SIDEBAR_DATABASE_STORAGE_CACHE_TTL_MS,
    maxEntries: SIDEBAR_DATABASE_STORAGE_CACHE_MAX_ENTRIES,
  });
  const sidebarDatabaseStorageInFlight = new Map<string, Promise<DatabaseStorageInfo[]>>();
  const sidebarTableStorageRevision = ref(0);
  const sidebarTableStorageCache = new MetadataResultCache<{ sizes: Map<string, number | null>; estimates: Map<string, number | undefined> }>({
    ttlMs: SIDEBAR_DATABASE_STORAGE_CACHE_TTL_MS,
    maxEntries: SIDEBAR_TABLE_STORAGE_CACHE_MAX_ENTRIES,
  });
  const sidebarTableStorageInFlight = new Map<string, Promise<ObjectStatistics[]>>();

  function sidebarDatabaseStorageRequestKey(connectionId: string, databases: readonly string[]): string {
    return `${connectionId}\0${[...databases].sort().join("\0")}`;
  }

  function sidebarDatabaseStorageCacheScope(connectionId: string, databases: readonly string[]): MetadataScopeInput {
    return { kind: "sidebar-database-storage", connectionId, extra: { databases: [...databases].sort() } };
  }

  function sidebarTableStorageCacheScope(scope: SidebarTableStorageScope): MetadataScopeInput {
    return { kind: "sidebar-table-storage", connectionId: scope.connectionId, database: scope.database, schema: scope.schema };
  }

  function clearSidebarStorageCaches(connectionId: string, database?: string) {
    if (database === undefined) sidebarDatabaseStorageCache.invalidate({ connectionId });
    if (sidebarTableStorageCache.invalidate(database === undefined ? { connectionId } : { connectionId, database })) sidebarTableStorageRevision.value++;
    const connectionPrefix = `${connectionId}\0`;
    if (database === undefined) {
      for (const key of sidebarDatabaseStorageInFlight.keys()) {
        if (key.startsWith(connectionPrefix)) sidebarDatabaseStorageInFlight.delete(key);
      }
    }
    const tablePrefix = database === undefined ? connectionPrefix : `${connectionId}\0${database}\0`;
    for (const key of sidebarTableStorageInFlight.keys()) {
      if (key.startsWith(tablePrefix)) sidebarTableStorageInFlight.delete(key);
    }
  }

  async function loadSidebarDatabaseStorage(connectionId: string, options?: { force?: boolean }): Promise<void> {
    if ((settingsStore.editorSettings.sidebarObjectInfoMode !== "size" && settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-and-size") || !connectedIds.value.has(connectionId)) return;
    if (!supportsSidebarDatabaseStorage(getConfig(connectionId))) return;
    const connectionNode = findConnectionNode(connectionId);
    const databases = sidebarDatabaseNames(connectionNode?.children);
    if (!databases.length) return;

    const requestKey = sidebarDatabaseStorageRequestKey(connectionId, databases);
    const cacheScope = sidebarDatabaseStorageCacheScope(connectionId, databases);
    const cached = sidebarDatabaseStorageCache.get(cacheScope);
    if (!options?.force && cached) {
      applySidebarDatabaseStorage(connectionNode?.children, cached.value);
      return;
    }

    let request = sidebarDatabaseStorageInFlight.get(requestKey);
    if (!request) {
      request = api.listDatabaseStorage(connectionId, databases);
      sidebarDatabaseStorageInFlight.set(requestKey, request);
    }
    try {
      const storage = await request;
      if (sidebarDatabaseStorageInFlight.get(requestKey) !== request || !connectedIds.value.has(connectionId)) return;
      sidebarDatabaseStorageCache.set(cacheScope, storage);
      const currentNode = findConnectionNode(connectionId);
      const currentNames = sidebarDatabaseNames(currentNode?.children);
      if (sidebarDatabaseStorageRequestKey(connectionId, currentNames) === requestKey) {
        applySidebarDatabaseStorage(currentNode?.children, storage);
      }
    } catch (error) {
      console.debug("[DBX][sidebar-database-storage:unavailable]", { connectionId, error });
    } finally {
      if (sidebarDatabaseStorageInFlight.get(requestKey) === request) {
        sidebarDatabaseStorageInFlight.delete(requestKey);
      }
    }
  }

  function sidebarTableStorageRequestKey(scope: SidebarTableStorageScope): string {
    return `${scope.connectionId}\0${scope.database}\0${scope.schema}`;
  }

  function sidebarTableSizeBytes(node: TreeNode): number | null | undefined {
    if (node.sizeBytes !== undefined) return node.sizeBytes;
    const scope = sidebarTableStorageScopeForNode(node);
    if (!scope || !connectedIds.value.has(scope.connectionId)) return;
    // Search results can represent tables that have not been loaded into the live tree.
    void sidebarTableStorageRevision.value;
    return sidebarTableStorageCache.get(sidebarTableStorageCacheScope(scope), { allowStale: true })?.value.sizes.get(node.label);
  }

  function hasSidebarTableStorage(scope: SidebarTableStorageScope) {
    void sidebarTableStorageRevision.value;
    return !!sidebarTableStorageCache.get(sidebarTableStorageCacheScope(scope), { allowStale: true, touch: false });
  }

  function sidebarTableEstimatedRows(node: TreeNode): number | undefined {
    const scope = sidebarTableStorageScopeForNode(node);
    if (!scope || !connectedIds.value.has(scope.connectionId)) return;
    void sidebarTableStorageRevision.value;
    // Only viewport loads should refresh the LRU. Mounted off-screen rows and
    // horizontal measurements may read the entire tree in document order.
    return sidebarTableStorageCache.get(sidebarTableStorageCacheScope(scope), { allowStale: true, touch: false })?.value.estimates.get(node.label);
  }

  async function loadSidebarTableStorage(scope: SidebarTableStorageScope, options?: { force?: boolean }): Promise<void> {
    const mode = settingsStore.editorSettings.sidebarObjectInfoMode;
    if ((mode !== "size" && mode !== "comment-and-size" && mode !== "estimated-rows") || !connectedIds.value.has(scope.connectionId)) return;
    const config = getConfig(scope.connectionId);
    if (!supportsSidebarTableStorage(config)) return;
    const requestKey = sidebarTableStorageRequestKey(scope);
    const cacheScope = sidebarTableStorageCacheScope(scope);
    const cached = sidebarTableStorageCache.get(cacheScope);
    if (!options?.force && cached) {
      if (mode !== "estimated-rows") applySidebarTableStorage(treeNodes.value, scope, cached.value.sizes);
      return;
    }

    let request = options?.force ? undefined : sidebarTableStorageInFlight.get(requestKey);
    if (!request) {
      // Sidebar owners come from the catalog and can be case-sensitive.
      request = (config?.db_type === "oracle" || config?.db_type === "dameng") && scope.schema ? api.listObjectStatistics(scope.connectionId, scope.database, scope.schema, true) : api.listObjectStatistics(scope.connectionId, scope.database, scope.schema);
      sidebarTableStorageInFlight.set(requestKey, request);
    }
    try {
      const statistics = await request;
      if (sidebarTableStorageInFlight.get(requestKey) !== request || !connectedIds.value.has(scope.connectionId)) return;
      const sizes = indexSidebarTableStorage(scope, statistics);
      sidebarTableStorageCache.set(cacheScope, { sizes, estimates: indexSidebarTableEstimates(scope, statistics, config?.db_type) });
      sidebarTableStorageRevision.value++;
      if (settingsStore.editorSettings.sidebarObjectInfoMode !== "estimated-rows") applySidebarTableStorage(treeNodes.value, scope, sizes);
    } catch (error) {
      if (sidebarTableStorageInFlight.get(requestKey) === request && sidebarTableStorageCache.invalidate(cacheScope)) sidebarTableStorageRevision.value++;
      console.debug("[DBX][sidebar-table-storage:unavailable]", { ...scope, error });
    } finally {
      if (sidebarTableStorageInFlight.get(requestKey) === request) {
        sidebarTableStorageInFlight.delete(requestKey);
      }
    }
  }

  const sidebarDatabaseStorageScope = computed(() => {
    if (settingsStore.editorSettings.sidebarObjectInfoMode !== "size" && settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-and-size") return "";
    return [...connectedIds.value]
      .filter((connectionId) => supportsSidebarDatabaseStorage(getConfig(connectionId)))
      .map((connectionId) => sidebarDatabaseStorageRequestKey(connectionId, sidebarDatabaseNames(findConnectionNode(connectionId)?.children)))
      .sort()
      .join("\n");
  });

  watch(
    sidebarDatabaseStorageScope,
    () => {
      if (settingsStore.editorSettings.sidebarObjectInfoMode !== "size" && settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-and-size") return;
      for (const connectionId of connectedIds.value) {
        void loadSidebarDatabaseStorage(connectionId);
      }
    },
    { flush: "post" },
  );

  return {
    clearSidebarStorageCaches,
    loadSidebarDatabaseStorage,
    loadSidebarTableStorage,
    sidebarTableSizeBytes,
    hasSidebarTableStorage,
    sidebarTableEstimatedRows,
    sidebarTableStorageRevision,
  };
}
