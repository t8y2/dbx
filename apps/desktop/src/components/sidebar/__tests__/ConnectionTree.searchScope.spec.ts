import { computed, effectScope, nextTick, reactive, ref, type Ref } from "vue";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useSidebarSearchIndexes } from "@/composables/useSidebarSearchIndexes";
import { sidebarNavigationSettings } from "@/lib/sidebar/sidebarNavigationPreferences";
import { useSidebarRemoteSearch } from "@/composables/useSidebarRemoteSearch";
import { connectionShouldDiscoverJdbcSchemas, connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { usesTreeSchemaMode } from "@/lib/database/databaseFeatureSupport";
import { collectSidebarGlobalSearchIndexes, sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { collectSidebarRemoteSearchResults, type SidebarRemoteSearchResult } from "@/lib/sidebar/sidebarRemoteSearch";
import { findNodePathByIdentity, qualifiedTableQueryMatchesScope, splitQualifiedTableQuery, type SidebarRegexIndexScope } from "@/lib/sidebar/sidebarSearchTree";
import { resolveSidebarSearchDatabaseScope } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import type { TableInfo, TreeNode } from "@/types/database";
import { runSidebarSearchTasks } from "../sidebarSearchTaskRunner";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";
import { flattenTree, type FlatTreeNode } from "@/composables/useFlatTree";
import { findTreeNodeById } from "@/lib/sql/newQueryContext";

test("keeps all navigation choices without adding other databases to selected-database search hits", () => {
  const picker: TreeNode = { id: "c:picker", type: "relational-scope", label: "database", connectionId: "c", relationalNavigationContainer: { connectionId: "c", kind: "database" }, relationalNavigationOptions: ["app", "other"] };
  const scoped = { ...picker, relationalNavigationOptions: ["app"] };
  const table: TreeNode = { id: "app:orders", type: "table", label: "orders", database: "app", connectionId: "c" };
  const root: TreeNode = { id: "c", type: "connection", label: "server", connectionId: "c", isExpanded: true, children: [scoped, table] };
  const bindings = {
    computed,
    flattenTree,
    findTreeNodeById,
    filteredNodes: ref([root]),
    relationalScopeTree: ref([{ ...root, children: [picker] }]),
    isTreeSearchFiltering: ref(true),
    deferredSearchQuery: ref("orders"),
    activeSearchDatabase: ref({ connectionId: "c", database: "app" }),
    shouldRenderSidebarTableSearchControls: () => false,
    settingsStore: { editorSettings: {} },
    store: { sidebarTableSearchQueries: {} },
    insertSidebarTableSearchControls: (rows: FlatTreeNode[]) => rows,
  };
  const source = compileConnectionTreeTestScript(["flatNodes"]);
  const rows = new Function(...Object.keys(bindings), source + ";return flatNodes.value;")(...Object.values(bindings)) as FlatTreeNode[];
  expect(rows.map((row) => row.node.id)).toEqual(["c", "c:picker", "app:orders"]);
  expect(rows[1]!.node.relationalNavigationOptions).toEqual(["app", "other"]);
  expect(scoped.relationalNavigationOptions).toEqual(["app"]);
});

const compiled = compileConnectionTreeTestScript([
  "globalSearchRoots",
  "globalSearchConnectionRoots",
  "globalSearchDatabaseScope",
  "globalSearchContext",
  "qualifiedGlobalSearch",
  "globalIndexSearchQuery",
  "globalTableSearchScopes",
  "remoteSearchResults",
  "isSidebarSearchLoading",
  "loadGlobalTableSearchIndexes",
  "loadGlobalRemoteSearchResults",
  "isGlobalTableIndexParent",
  "discoverGlobalSearchChildren",
]);
const cleanups: Array<() => void> = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

function fixture(display: "grouped" | "simple" = "grouped") {
  const searchQuery = ref("");
  const loadedIds = reactive(new Set(["conn"]));
  const databases = reactive<TreeNode[]>(["app", "other"].map((database) => ({ id: `conn:${database}`, label: database, type: "database", connectionId: "conn", database, isExpanded: false, children: [] })));
  const settingsStore = reactive({ editorSettings: { sidebarGlobalSearchLocal: false, sidebarObjectDisplay: display, sidebarSearchOpenedDatabasesOnly: true } });
  const queryStore = reactive({ openDatabaseKeys: new Set<string>() });
  const store = reactive({
    relationalNavigationSelections: {},
    projectRelationalNavigationTree: (nodes: readonly TreeNode[]) => nodes,
    relationalNavigationAllowsScope: () => true,
    relationalNavigationSearchChildren: (node: TreeNode) => node.children ?? [],
    activeConnectionId: "conn",
    connectedIds: new Set(["conn"]),
    treeNodes: [{ id: "conn", label: "north", type: "connection", connectionId: "conn", isExpanded: true, children: databases }] as TreeNode[],
    sidebarTableSearchIndexInvalidation: { revision: 0 },
    sidebarObjectSearchRevision: 0,
    isTreeNodeChildrenLoaded: (nodeId: string) => loadedIds.has(nodeId),
    getConfig: () => ({ db_type: "mysql" as const }),
    loadSidebarTableSearchIndexScopes: vi.fn(async () => []),
    loadConnectedConnectionRootForSidebarSearch: vi.fn(),
    loadTreeNodeChildren: vi.fn(async (node: TreeNode) => openDatabase(node)),
    ensureSidebarTableSearchIndex: vi.fn(async (): Promise<TableInfo[]> => [{ name: "late_orders", table_type: "TABLE" }]),
    searchSidebarObjects: vi.fn(async (node: TreeNode): Promise<TreeNode[]> => [{ id: `${node.id}:routine`, label: "late_routine", type: "procedure", connectionId: node.connectionId, database: node.database }]),
  });
  const onError = vi.fn();
  const bindings = {
    computed,
    searchQuery,
    deferredSearchQuery: searchQuery,
    regexMode: ref(false),
    settingsStore,
    sidebarNavigationSettings,
    queryStore,
    store,
    selectedSearchScopes: ref([]),
    activeSearchDatabase: ref(undefined),
    searchableNodeTypes: ref(undefined),
    useSidebarSearchIndexes,
    useSidebarRemoteSearch,
    collectSidebarGlobalSearchIndexes,
    runSidebarSearchTasks,
    collectSidebarRemoteSearchResults,
    findNodePathByIdentity,
    splitQualifiedTableQuery,
    qualifiedTableQueryMatchesScope,
    sidebarIndexedObjectGroupTypes,
    resolveSidebarSearchDatabaseScope,
    connectionShouldDiscoverJdbcSchemas,
    connectionUsesDatabaseObjectTreeMode,
    effectiveDatabaseTypeForConnection,
    usesTreeSchemaMode,
    toast: onError,
  };
  const scope = effectScope();
  const state = scope.run(
    () =>
      new Function(...Object.keys(bindings), `${compiled}; return { globalTableSearchScopes, remoteSearchResults, isGlobalIndexLoading, isRemoteSearchLoading, isSidebarSearchLoading };`)(...Object.values(bindings)) as {
        globalTableSearchScopes: Ref<SidebarRegexIndexScope[]>;
        remoteSearchResults: Ref<SidebarRemoteSearchResult[]>;
        isGlobalIndexLoading: Ref<boolean>;
        isRemoteSearchLoading: Ref<boolean>;
        isSidebarSearchLoading: Ref<boolean>;
      },
  )!;
  cleanups.push(() => scope.stop());

  function openDatabase(node: TreeNode) {
    node.children =
      display === "grouped"
        ? [
            { id: `${node.id}:tables`, label: "Tables", type: "group-tables", connectionId: node.connectionId, database: node.database, isExpanded: false, children: [] },
            { id: `${node.id}:procedures`, label: "Procedures", type: "group-procedures", connectionId: node.connectionId, database: node.database, isExpanded: false, children: [] },
          ]
        : [{ id: `${node.id}:first_page`, label: "first_page", type: "table", connectionId: node.connectionId, database: node.database }];
    node.isExpanded = true;
    loadedIds.add(node.id);
  }

  return { ...state, searchQuery, databases, store, settingsStore, queryStore, loadedIds, openDatabase, onError };
}

function addConnection(view: ReturnType<typeof fixture>, connectionId: string, connected = true) {
  const database = reactive<TreeNode>({ id: `${connectionId}:app`, label: "app", type: "database", connectionId, database: "app", children: [] });
  view.store.treeNodes.push({ id: `folder:${connectionId}`, label: "Folder", type: "connection-group", children: [{ id: connectionId, label: connectionId, type: "connection", connectionId, children: [database] }] });
  view.loadedIds.add(connectionId);
  if (connected) view.store.connectedIds.add(connectionId);
  return database;
}

test.each(["grouped", "simple"] as const)("aggregates same-name tables across connected roots in %s mode without an active connection", async (display) => {
  const view = fixture(display);
  view.openDatabase(view.databases[0]);
  view.openDatabase(addConnection(view, "second"));
  view.openDatabase(addConnection(view, "offline", false));
  view.store.activeConnectionId = "";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    view.searchQuery.value = "late";
    await vi.advanceTimersByTimeAsync(350);
    expect(view.globalTableSearchScopes.value.map((scope) => [scope.connectionId, scope.entries[0].name]).sort()).toEqual([
      ["conn", "late_orders"],
      ["second", "late_orders"],
    ]);
    expect(view.remoteSearchResults.value.map((scope) => scope.connectionId).sort()).toEqual(["conn", "second"]);
    view.searchQuery.value = "";
    await vi.advanceTimersByTimeAsync(350);
  }
  expect(view.store.loadTreeNodeChildren).not.toHaveBeenCalled();
  expect(view.onError).not.toHaveBeenCalled();
});

test.each(["grouped", "simple"] as const)("qualified searches load only the matching schema in %s mode", async (display) => {
  const view = fixture(display);
  view.settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly = false;
  view.databases.splice(
    0,
    view.databases.length,
    ...Array.from({ length: 101 }, (_, index): TreeNode => {
      const schema = `OWNER_${index}`;
      return { id: `conn:${schema}`, label: schema, type: "schema", connectionId: "conn", database: schema, schema, children: [] };
    }),
  );
  for (const index of [100, 50]) {
    view.store.ensureSidebarTableSearchIndex.mockClear();
    view.store.searchSidebarObjects.mockClear();
    view.searchQuery.value = `owner_${index}.orders`;
    await vi.advanceTimersByTimeAsync(350);
    expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledTimes(1);
    expect(view.store.searchSidebarObjects).toHaveBeenCalledTimes(1);
    expect(view.globalTableSearchScopes.value.map((scope) => scope.database)).toEqual([`OWNER_${index}`]);
    expect(view.store.searchSidebarObjects.mock.calls[0][0].database).toBe(`OWNER_${index}`);
  }
});

test("opening a database on an inactive connection refreshes search without resetting on selection changes", async () => {
  const view = fixture();
  view.openDatabase(view.databases[0]);
  const other = addConnection(view, "second");
  view.searchQuery.value = "late";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.globalTableSearchScopes.value.map((scope) => scope.connectionId)).toEqual(["conn"]);

  view.openDatabase(other);
  await vi.advanceTimersByTimeAsync(350);
  expect(view.globalTableSearchScopes.value.map((scope) => scope.connectionId).sort()).toEqual(["conn", "second"]);
  expect(view.remoteSearchResults.value.map((scope) => scope.connectionId).sort()).toEqual(["conn", "second"]);
  const tableCalls = view.store.ensureSidebarTableSearchIndex.mock.calls.length;
  const remoteCalls = view.store.searchSidebarObjects.mock.calls.length;
  view.store.activeConnectionId = "second";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledTimes(tableCalls);
  expect(view.store.searchSidebarObjects).toHaveBeenCalledTimes(remoteCalls);
  expect(view.store.loadTreeNodeChildren).not.toHaveBeenCalled();
});

test.each(["complete", "disconnect"])("publishes a second connection while the first is pending and handles its late %s", async (action) => {
  const view = fixture();
  view.openDatabase(view.databases[0]);
  view.openDatabase(addConnection(view, "second"));
  let finishIndex!: (entries: TableInfo[]) => void;
  let finishRemote!: (nodes: TreeNode[]) => void;
  view.store.ensureSidebarTableSearchIndex.mockImplementationOnce(() => new Promise((resolve) => (finishIndex = resolve)));
  view.store.searchSidebarObjects.mockImplementationOnce(() => new Promise((resolve) => (finishRemote = resolve)));
  view.searchQuery.value = "late";
  await vi.advanceTimersByTimeAsync(350);

  expect(view.globalTableSearchScopes.value.map((scope) => scope.connectionId)).toEqual(["second"]);
  expect(view.remoteSearchResults.value.map((scope) => scope.connectionId)).toEqual(["second"]);
  if (action === "disconnect") {
    view.store.connectedIds.delete("conn");
    await vi.advanceTimersByTimeAsync(350);
  }
  finishIndex([{ name: "late_orders", table_type: "TABLE" }]);
  finishRemote([{ id: "conn:app:routine", label: "late_routine", type: "procedure", connectionId: "conn", database: "app" }]);
  await vi.advanceTimersByTimeAsync(0);

  const expected = action === "complete" ? ["conn", "second"] : ["second"];
  expect(view.globalTableSearchScopes.value.map((scope) => scope.connectionId).sort()).toEqual(expected);
  expect(view.remoteSearchResults.value.map((scope) => scope.connectionId).sort()).toEqual(expected);
  expect(view.onError).not.toHaveBeenCalled();
});

test("keeps another connection's table and routine results when one connection fails", async () => {
  const view = fixture();
  view.openDatabase(view.databases[0]);
  view.openDatabase(addConnection(view, "second"));
  view.store.loadSidebarTableSearchIndexScopes.mockRejectedValueOnce(new Error("cache unavailable"));
  view.store.searchSidebarObjects.mockRejectedValueOnce(new Error("metadata unavailable"));
  view.searchQuery.value = "late";
  await vi.advanceTimersByTimeAsync(350);

  expect(view.globalTableSearchScopes.value.map((scope) => scope.connectionId)).toEqual(["second"]);
  expect(view.remoteSearchResults.value.map((scope) => scope.connectionId)).toEqual(["second"]);
  expect(view.onError).toHaveBeenCalledTimes(2);
});

test.each(["grouped", "simple"] as const)("indexes a database opened during %s search without clearing the query", async (display) => {
  const view = fixture(display);
  view.searchQuery.value = "north";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.ensureSidebarTableSearchIndex).not.toHaveBeenCalled();
  expect(view.store.loadTreeNodeChildren).not.toHaveBeenCalled();

  view.openDatabase(view.databases[0]);
  await vi.advanceTimersByTimeAsync(350);
  view.searchQuery.value = "late_orders";
  await vi.advanceTimersByTimeAsync(350);

  expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledOnce();
  expect(view.globalTableSearchScopes.value.flatMap((scope) => scope.entries.map((entry) => entry.name))).toEqual(["late_orders"]);
  expect(view.remoteSearchResults.value.every((scope) => scope.database === "app")).toBe(true);
  expect(view.remoteSearchResults.value).not.toEqual([]);
  expect(view.store.loadTreeNodeChildren).not.toHaveBeenCalled();
  expect(view.loadedIds.has(view.databases[1].id)).toBe(false);
  expect(view.onError).not.toHaveBeenCalled();

  // Browsing within the opened database must not restart a complete index build.
  view.databases[0].isExpanded = false;
  view.databases[0].isExpanded = true;
  view.databases[0].children?.push({ id: "metadata", label: "metadata", type: "table" });
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledOnce();
});

test("discards an in-flight index when the database is closed during search", async () => {
  const view = fixture();
  let finish!: (entries: TableInfo[]) => void;
  view.store.ensureSidebarTableSearchIndex.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  view.searchQuery.value = "north";
  await vi.advanceTimersByTimeAsync(350);
  view.openDatabase(view.databases[0]);
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledOnce();

  view.loadedIds.delete(view.databases[0].id);
  await vi.advanceTimersByTimeAsync(350);
  finish([{ name: "stale_orders", table_type: "TABLE" }]);
  await nextTick();
  await nextTick();

  expect(view.globalTableSearchScopes.value).toEqual([]);
  expect(view.remoteSearchResults.value).toEqual([]);
  expect(view.onError).not.toHaveBeenCalled();
});

test("includes databases referenced by new editor tabs without opening other databases", async () => {
  const view = fixture();
  view.searchQuery.value = "north";
  await vi.advanceTimersByTimeAsync(350);
  view.queryStore.openDatabaseKeys.add("conn\x00other");
  await vi.advanceTimersByTimeAsync(700);

  expect(view.globalTableSearchScopes.value.map((scope) => scope.database)).toEqual(["other"]);
  expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledOnce();
  expect(view.loadedIds.has(view.databases[0].id)).toBe(false);
  expect(view.onError).not.toHaveBeenCalled();
});

test.each(["grouped", "simple"] as const)("tracks opened linked-server catalogs without scanning unopened linked servers in %s mode (#15665)", async (display) => {
  const view = fixture(display);
  view.store.getConfig = () => ({ db_type: "sqlserver" as const }) as unknown as { db_type: "mysql" };

  const localSchema: TreeNode = reactive({
    id: "conn:master:dbo",
    label: "dbo",
    type: "schema",
    connectionId: "conn",
    database: "master",
    schema: "dbo",
    children:
      display === "grouped"
        ? [
            { id: "conn:master:dbo:__tables", label: "Tables", type: "group-tables", connectionId: "conn", database: "master", schema: "dbo", children: [] },
            { id: "conn:master:dbo:__procedures", label: "Procedures", type: "group-procedures", connectionId: "conn", database: "master", schema: "dbo", children: [] },
          ]
        : [],
  });
  const localMaster: TreeNode = reactive({ id: "conn:master", label: "master", type: "database", connectionId: "conn", database: "master", children: [localSchema] });
  const linkedSchemaA: TreeNode = reactive({
    id: "conn:master:__dbx_sqlserver_linked__:SRV1|RemoteA|dbo",
    label: "dbo",
    type: "linked-server-schema",
    connectionId: "conn",
    database: "master",
    schema: "__dbx_sqlserver_linked__:SRV1|RemoteA|dbo",
    linkedServer: "SRV1",
    linkedCatalog: "RemoteA",
    linkedSchema: "dbo",
    children:
      display === "grouped"
        ? [
            {
              id: "conn:master:__dbx_sqlserver_linked__:SRV1|RemoteA|dbo:__tables",
              label: "Tables",
              type: "group-tables",
              connectionId: "conn",
              database: "master",
              schema: "__dbx_sqlserver_linked__:SRV1|RemoteA|dbo",
              children: [],
            },
            {
              id: "conn:master:__dbx_sqlserver_linked__:SRV1|RemoteA|dbo:__procedures",
              label: "Procedures",
              type: "group-procedures",
              connectionId: "conn",
              database: "master",
              schema: "__dbx_sqlserver_linked__:SRV1|RemoteA|dbo",
              children: [],
            },
          ]
        : [],
  });
  const remoteCatalogA: TreeNode = reactive({
    id: "conn:__linked_servers:SRV1:RemoteA",
    label: "RemoteA",
    type: "linked-server-catalog",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV1",
    linkedCatalog: "RemoteA",
    children: [],
  });
  const remoteCatalogB: TreeNode = reactive({
    id: "conn:__linked_servers:SRV1:RemoteB",
    label: "RemoteB",
    type: "linked-server-catalog",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV1",
    linkedCatalog: "RemoteB",
    children: [],
  });
  const linkedServer1: TreeNode = reactive({
    id: "conn:__linked_servers:SRV1",
    label: "SRV1",
    type: "linked-server",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV1",
    children: [remoteCatalogA, remoteCatalogB],
  });
  const linkedServer2: TreeNode = reactive({
    id: "conn:__linked_servers:SRV2",
    label: "SRV2",
    type: "linked-server",
    connectionId: "conn",
    database: "master",
    linkedServer: "SRV2",
    children: [],
  });
  const linkedRoot: TreeNode = reactive({
    id: "conn:__linked_servers",
    label: "tree.linkedServers",
    type: "linked-server-root",
    connectionId: "conn",
    database: "master",
    children: [linkedServer1, linkedServer2],
  });

  view.databases.splice(0, view.databases.length, localMaster, linkedRoot);
  view.loadedIds.add(localMaster.id);
  view.loadedIds.add(localSchema.id);
  view.loadedIds.add(linkedRoot.id);
  view.loadedIds.add(linkedServer1.id);
  view.queryStore.openDatabaseKeys.add("conn\x00master");
  view.store.loadTreeNodeChildren.mockImplementation(() => new Promise(() => {}));

  view.searchQuery.value = "late";
  await vi.advanceTimersByTimeAsync(600);
  await nextTick();

  // Unopened linked-server catalogs and unexpanded linked servers must never be
  // discovered even though a local "master" tab is open, and loading must stop.
  expect(view.store.loadTreeNodeChildren).not.toHaveBeenCalled();
  expect(view.globalTableSearchScopes.value.map((scope) => scope.schema)).toEqual(["dbo"]);
  expect(view.remoteSearchResults.value.map((result) => result.schema)).toEqual(["dbo"]);
  expect(view.isSidebarSearchLoading.value).toBe(false);

  // Opening RemoteA dynamically brings ONLY RemoteA into scope.
  remoteCatalogA.children = [linkedSchemaA];
  view.loadedIds.add(remoteCatalogA.id);
  view.loadedIds.add(linkedSchemaA.id);
  await vi.advanceTimersByTimeAsync(600);
  await nextTick();

  expect(view.store.loadTreeNodeChildren).not.toHaveBeenCalled();
  expect(view.globalTableSearchScopes.value.map((scope) => scope.schema).sort()).toEqual(["__dbx_sqlserver_linked__:SRV1|RemoteA|dbo", "dbo"]);
  expect(view.remoteSearchResults.value.map((result) => result.schema).sort()).toEqual(["__dbx_sqlserver_linked__:SRV1|RemoteA|dbo", "dbo"]);
  expect(view.isSidebarSearchLoading.value).toBe(false);

  // Closing RemoteA removes it from scope even if its stale children remain.
  view.loadedIds.delete(remoteCatalogA.id);
  await vi.advanceTimersByTimeAsync(600);
  await nextTick();

  expect(view.globalTableSearchScopes.value.map((scope) => scope.schema)).toEqual(["dbo"]);
  expect(view.remoteSearchResults.value.map((result) => result.schema)).toEqual(["dbo"]);
  expect(view.isSidebarSearchLoading.value).toBe(false);
  expect(view.onError).not.toHaveBeenCalled();
});
