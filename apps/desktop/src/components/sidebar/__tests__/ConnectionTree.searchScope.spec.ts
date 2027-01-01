import { computed, effectScope, nextTick, reactive, ref, type Ref } from "vue";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useSidebarSearchIndexes } from "@/composables/useSidebarSearchIndexes";
import { useSidebarRemoteSearch } from "@/composables/useSidebarRemoteSearch";
import { flattenTree } from "@/composables/useFlatTree";
import { connectionShouldDiscoverJdbcSchemas, connectionUsesTreeSchemaMode, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { collectSidebarGlobalSearchIndexes, sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { collectSidebarRemoteSearchResults, mergeSidebarRemoteSearchResults, type SidebarRemoteSearchResult } from "@/lib/sidebar/sidebarRemoteSearch";
import { createSidebarLabelMatcher } from "@/lib/sidebar/sidebarSearch";
import { collectSidebarRegexIndexScopes, type SidebarRegexIndexScopeResult } from "@/lib/sidebar/sidebarRegexSearchIndex";
import { matchesSidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { syncSidebarTreeNodeExpansion } from "@/lib/sidebar/sidebarTreeExpansion";
import { filterConnectionIndexes } from "@/lib/sidebar/sidebarIndexSearch";
import {
  filterLocallySearchedTables,
  filterSidebarSearchRootsByConnectionState,
  filterSidebarTree,
  findNodePathByIdentity,
  mergeSidebarRegexIndexScopes,
  narrowRemotelySearchedTables,
  qualifiedTableQueryMatchesScope,
  splitQualifiedTableQuery,
  type SidebarRegexIndexScope,
} from "@/lib/sidebar/sidebarSearchTree";
import { matchesSidebarSearchScope, resolveSidebarSearchDatabaseScope, restrictSidebarSearchTreeToDatabase } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import type { TableInfo, TreeNode } from "@/types/database";
import { runSidebarSearchTasks } from "../sidebarSearchTaskRunner";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";

const compiled = compileConnectionTreeTestScript([
  "searchOnlyExpandedBranches",
  "selectSidebarListOption",
  "selectedSidebarListOptions",
  "databaseSearchQuery",
  "connectionSearchNodeTypes",
  "filterGloballyIndexedTables",
  "filteredNodes",
  "globalSearchConnectionRoots",
  "globalSearchDatabaseScope",
  "globalSearchContext",
  "qualifiedGlobalSearch",
  "keepSearchNavigation",
  "globalIndexSearchQuery",
  "globalTableSearchScopes",
  "remoteSearchResults",
  "isSidebarSearchLoading",
  "loadGlobalTableSearchIndexes",
  "loadGlobalRemoteSearchResults",
  "isGlobalTableIndexParent",
  "discoverGlobalSearchChildren",
  "pendingSearchExpansions",
  "onNodeToggled",
  "collapseAllTreeNodes",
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
    activeConnectionId: "conn",
    collapseAllTreeNodes: vi.fn(() => {
      for (const node of databases) node.isExpanded = false;
    }),
    connectedIds: new Set(["conn"]),
    treeNodes: [{ id: "conn", label: "north", type: "connection", connectionId: "conn", isExpanded: true, children: databases }] as TreeNode[],
    sidebarTableSearchIndexInvalidation: { revision: 0 },
    sidebarObjectSearchRevision: 0,
    sidebarTableSearchQueries: {},
    loadSidebarTableSearchIndex: vi.fn(async () => null),
    isTreeNodeChildrenLoaded: (nodeId: string) => loadedIds.has(nodeId),
    getConfig: () => ({ db_type: "mysql" as const }),
    loadSidebarTableSearchIndexScopes: vi.fn(async (_include?: (scope: SidebarRegexIndexScopeResult["scope"]) => boolean): Promise<SidebarRegexIndexScopeResult[]> => []),
    loadConnectedConnectionRootForSidebarSearch: vi.fn(),
    loadTreeNodeChildren: vi.fn(async (node: TreeNode) => openDatabase(node)),
    ensureSidebarTableSearchIndex: vi.fn(async (_id: string): Promise<TableInfo[]> => [{ name: "late_orders", table_type: "TABLE" }]),
    searchSidebarObjects: vi.fn(async (node: TreeNode): Promise<TreeNode[]> => [{ id: `${node.id}:routine`, label: "late_routine", type: "procedure", connectionId: node.connectionId, database: node.database }]),
  });
  const onError = vi.fn();
  const bindings = {
    computed,
    ref,
    syncSidebarTreeNodeExpansion,
    matchesSidebarActionTarget,
    flatTreeIndex: ref({ expandableNodeIds: ["conn"] }),
    searchOnlySelectedDatabase: ref(false),
    searchOnlySelectedSchema: ref(false),
    defaultTablesAndViews: ref(false),
    searchMatchMode: ref("contains"),
    searchCollapsedIds: ref(new Set<string>()),
    searchExpandedIds: ref(new Set<string>()),
    showConnectedConnectionsOnly: ref(false),
    isTreeSearchFiltering: computed(() => !!searchQuery.value),
    displayedTreeNodes: computed(() => store.treeNodes),
    localTableSearchResults: ref({}),
    indexSearchConnectionIds: ref(new Set<string>()),
    connectionIndexSearchQueries: ref({}),
    filterConnectionIndexes,
    collectSidebarRegexIndexScopes,
    filterLocallySearchedTables,
    narrowRemotelySearchedTables,
    filterSidebarSearchRootsByConnectionState,
    filterSidebarTree,
    restrictSidebarSearchTreeToDatabase,
    createSidebarLabelMatcher,
    matchesSidebarSearchScope,
    mergeSidebarRegexIndexScopes,
    mergeSidebarRemoteSearchResults,
    searchQuery,
    deferredSearchQuery: searchQuery,
    regexMode: ref(false),
    settingsStore,
    queryStore,
    store,
    selectedSearchScopes: ref([]),
    activeSearchDatabase: ref<TreeNode>(),
    searchableNodeTypes: ref<Set<TreeNode["type"]>>(),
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
    connectionUsesTreeSchemaMode,
    effectiveDatabaseTypeForConnection,
    toast: onError,
  };
  const scope = effectScope();
  const state = scope.run(
    () =>
      new Function(
        ...Object.keys(bindings),
        `${compiled}; return { globalTableSearchScopes, remoteSearchResults, isGlobalIndexLoading, isRemoteSearchLoading, isSidebarSearchLoading, filteredNodes, selectSidebarListOption, selectedSidebarListOptions, databaseSearchQuery, onNodeToggled, collapseAllTreeNodes };`,
      )(...Object.values(bindings)) as {
        filteredNodes: Ref<TreeNode[]>;
        onNodeToggled: (node: TreeNode, expanded: boolean) => void;
        collapseAllTreeNodes: () => void;
        selectSidebarListOption: (value: string) => void;
        selectedSidebarListOptions: Ref<string[]>;
        databaseSearchQuery: Ref<string>;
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

  return { ...state, searchQuery, databases, store, settingsStore, queryStore, loadedIds, openDatabase, onError, regexMode: bindings.regexMode, activeSearchDatabase: bindings.activeSearchDatabase, searchableNodeTypes: bindings.searchableNodeTypes };
}

function addConnection(view: ReturnType<typeof fixture>, connectionId: string, connected = true) {
  const database = reactive<TreeNode>({ id: `${connectionId}:app`, label: "app", type: "database", connectionId, database: "app", children: [] });
  view.store.treeNodes.push({ id: `folder:${connectionId}`, label: "Folder", type: "connection-group", children: [{ id: connectionId, label: connectionId, type: "connection", connectionId, children: [database] }] });
  view.loadedIds.add(connectionId);
  if (connected) view.store.connectedIds.add(connectionId);
  return database;
}

test("expanded branches restrict global matches to visible rows and preserve the live tree when cleared", () => {
  const view = fixture();
  const database = view.databases[0]!;
  const object = (name: string, type: "table" | "view"): TreeNode => ({ id: name, label: name, type, connectionId: "conn", database: "app", schema: "dbo" });
  view.openDatabase(database);
  database.children = [
    {
      id: "dbo",
      type: "schema",
      label: "dbo",
      isExpanded: true,
      children: [
        { id: "tables", type: "group-tables", label: "Tables", isExpanded: true, children: [object("index_table", "table"), object("different", "table")] },
        { id: "views", type: "group-views", label: "Views", isExpanded: false, children: [object("index_view", "view")] },
      ],
    },
  ];
  const second = addConnection(view, "second");
  second.isExpanded = true;
  second.children = [{ ...object("index_second", "table"), connectionId: "second" }];
  const visible = () => flattenTree(view.filteredNodes.value).map(({ id }) => id);
  const original = flattenTree(view.store.treeNodes).map(({ id }) => id);
  view.searchQuery.value = "index";
  expect(visible()).toEqual(expect.arrayContaining(["index_table", "index_view", "index_second"]));
  view.selectSidebarListOption("expanded-branches");
  expect(visible()).toEqual(["conn", database.id, "dbo", "tables", "index_table"]);
  expect(view.selectedSidebarListOptions.value).toContain("expanded-branches");
  view.searchQuery.value = "app.dbo.index";
  expect(visible()).toEqual(["conn", database.id, "dbo", "tables", "index_table"]);
  view.searchQuery.value = "views";
  expect(visible()).toContain("views");
  expect(visible()).not.toContain("index_view");
  view.searchQuery.value = "";
  expect(visible()).toEqual(original);
  expect(flattenTree(view.store.treeNodes).map(({ id }) => id)).toEqual(original);
  view.searchQuery.value = "index";
  view.selectSidebarListOption("expanded-branches");
  expect(visible()).toEqual(expect.arrayContaining(["index_view", "index_second"]));
});

test("a previous collapse-all does not hide live rows reopened before an expanded-only search", () => {
  const view = fixture("simple");
  const database = view.databases[0]!;
  view.openDatabase(database);
  const visible = () => flattenTree(view.filteredNodes.value).map(({ id }) => id);
  view.searchQuery.value = "first";
  view.collapseAllTreeNodes();
  expect(visible()).toEqual(["conn"]);
  view.searchQuery.value = "";
  view.openDatabase(database);
  view.selectSidebarListOption("expanded-branches");
  view.searchQuery.value = "first";
  expect(visible()).toEqual(["conn", database.id, database.children![0]!.id]);
  view.onNodeToggled(view.filteredNodes.value[0]!.children![0]!, false);
  expect(visible()).toEqual([]);
});

test("expanded-only matches preserve the live expansion of descendants even with stale search markers", () => {
  const view = fixture("simple");
  const database = view.databases[0]!;
  view.openDatabase(database);
  const collapsed = new Set([database.id]);
  const filtered = (expandedOnly: boolean) => flattenTree(filterSidebarTree(view.store.treeNodes, "north", collapsed, undefined, { expandedOnly })).map(({ id }) => id);
  expect(filtered(true)).toContain(database.children![0]!.id);
  expect(filtered(false)).not.toContain(database.children![0]!.id);
  expect(database.isExpanded).toBe(true);
});

test("qualified searches in expanded branches match the object, not its schema or group label", () => {
  const view = fixture();
  const database = view.databases[0]!;
  view.openDatabase(database);
  const target = { database: "app", schema: "dbo", connectionId: "conn" };
  const children: TreeNode[] = ["orders", "dbo_items"].map((id) => ({ ...target, type: "table", id, label: id }));
  database.children = [{ ...target, type: "schema", id: "dbo", label: "dbo", isExpanded: true, children: [{ ...target, type: "group-tables", id: "tables", label: "Tables", isExpanded: true, children }] }];
  view.selectSidebarListOption("expanded-branches");
  view.searchQuery.value = "app.dbo.dbo";
  expect(flattenTree(view.filteredNodes.value).map(({ id }) => id)).toEqual(["conn", database.id, "dbo", "tables", "dbo_items"]);
  view.searchQuery.value = "dbo.tables";
  expect(view.filteredNodes.value).toEqual([]);
  view.searchQuery.value = "another.dbo.items";
  expect(view.filteredNodes.value).toEqual([]);
});

test("expanded-only search keeps visible partition matches and follows subsequent live expansion changes", () => {
  const view = fixture("simple");
  view.openDatabase(view.databases[0]!);
  const table = view.databases[0]!.children![0]!;
  table.isExpanded = true;
  table.children = [{ id: "partitions", type: "group-partitions", label: "Partitions", isExpanded: true, children: [{ id: "child", type: "table", label: "first_page_2026" }] }];
  view.selectSidebarListOption("expanded-branches");
  view.searchQuery.value = "first";
  const visible = () => flattenTree(view.filteredNodes.value).map(({ id }) => id);
  expect(visible()).toContain("child");
  table.children[0]!.isExpanded = false;
  expect(visible()).not.toContain("child");
  table.children[0]!.isExpanded = true;
  expect(visible()).toContain("child");
});

test("selecting a database hides unmatched navigation groups while keeping matching tables", () => {
  const view = fixture();
  const database = view.databases[0]!;
  view.openDatabase(database);
  database.children![0]!.children!.push({ id: "orders", type: "table", label: "orders", connectionId: "conn", database: database.database });
  const visible = () => flattenTree(view.filteredNodes.value).map(({ id }) => id);
  view.searchQuery.value = "orders";
  expect(visible()).toContain(`${database.id}:procedures`);

  view.activeSearchDatabase.value = database;
  expect(visible()).toEqual(["conn", database.id, `${database.id}:tables`, "orders"]);
});

test("expanded branches intersect with the selected database and type without reviving hidden object-browser rows", () => {
  const view = fixture("simple");
  const current = view.databases[0]!;
  for (const database of view.databases) view.openDatabase(database);
  current.children!.push({ id: "browser", type: "object-browser", label: "Browse", hiddenChildren: [{ id: "hidden", type: "table", label: "first_hidden" }] });
  view.selectSidebarListOption("expanded-branches");
  view.searchQuery.value = "first";
  view.activeSearchDatabase.value = current;
  view.searchableNodeTypes.value = new Set(["table"]);
  expect(flattenTree(view.filteredNodes.value).map(({ id }) => id)).toEqual(["conn", current.id, current.children![0]!.id]);
  view.searchableNodeTypes.value = new Set(["view"]);
  expect(view.filteredNodes.value).toEqual([]);
  view.searchableNodeTypes.value = undefined;
  current.isExpanded = false;
  expect(view.filteredNodes.value).toEqual([]);
});

test.each(["ordinary", "local", "regex"])("expanded-only %s search does not discover unmounted objects", async (mode) => {
  const view = fixture("simple");
  view.openDatabase(view.databases[0]!);
  view.selectSidebarListOption("expanded-branches");
  view.settingsStore.editorSettings.sidebarGlobalSearchLocal = mode === "local";
  view.regexMode.value = mode === "regex";
  view.searchQuery.value = mode === "regex" ? "^first_" : "first";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.loadSidebarTableSearchIndexScopes).not.toHaveBeenCalled();
  expect(view.store.searchSidebarObjects).not.toHaveBeenCalled();
  expect(view.store.ensureSidebarTableSearchIndex).not.toHaveBeenCalled();
  expect(view.databaseSearchQuery.value).toBe("");
  expect(flattenTree(view.filteredNodes.value).map(({ node }) => node.label)).toEqual(["north", "app", "first_page"]);
  expect(view.onError).not.toHaveBeenCalled();
});

test.each(["expand", "collapse", "collapse all", "unchanged"])("late global discovery respects a subsequent %s while searching expanded branches", async (action) => {
  const view = fixture();
  const database = view.databases[0]!;
  database.isExpanded = action.startsWith("collapse");
  view.settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly = false;
  const pending = Promise.withResolvers<void>();
  view.store.loadTreeNodeChildren.mockImplementation(async (node) => {
    await pending.promise;
    view.openDatabase(node); // The metadata loader expands a node when it finishes.
  });
  view.searchQuery.value = "Tables";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.loadTreeNodeChildren).toHaveBeenCalled();
  view.selectSidebarListOption("expanded-branches");
  await nextTick();
  if (action === "collapse all") view.collapseAllTreeNodes();
  else if (action !== "unchanged") view.onNodeToggled({ ...database }, action === "expand");
  pending.resolve();
  await vi.advanceTimersByTimeAsync(350);
  expect(database.isExpanded).toBe(action === "expand");
  expect(flattenTree(view.filteredNodes.value).some(({ node }) => node.label === "Tables")).toBe(action === "expand");
  expect(view.onError).not.toHaveBeenCalled();
});

test("a pending connection-root discovery cannot override the last toggle on a projected row", async () => {
  const view = fixture();
  const root = view.store.treeNodes[0]!;
  root.children = [];
  view.loadedIds.clear();
  view.settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly = false;
  const pending = Promise.withResolvers<void>();
  view.store.loadConnectedConnectionRootForSidebarSearch.mockImplementation(async () => {
    await pending.promise;
    root.children = view.databases;
    root.isExpanded = true;
  });
  view.searchQuery.value = "north";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.loadConnectedConnectionRootForSidebarSearch).toHaveBeenCalled();
  view.selectSidebarListOption("expanded-branches");
  await nextTick();
  for (const expanded of [false, true, false]) view.onNodeToggled({ ...root }, expanded);
  pending.resolve();
  await vi.advanceTimersByTimeAsync(350);
  expect(root.isExpanded).toBe(false);
  view.searchQuery.value = "app";
  expect(view.filteredNodes.value).toEqual([]);
  expect(view.onError).not.toHaveBeenCalled();
});

test("late index and remote results cannot reopen collapsed branches after toggling the search scope", async () => {
  const view = fixture();
  view.openDatabase(view.databases[0]!);
  const index = Promise.withResolvers<TableInfo[]>();
  const remote = Promise.withResolvers<TreeNode[]>();
  view.store.ensureSidebarTableSearchIndex.mockReturnValueOnce(index.promise);
  view.store.searchSidebarObjects.mockReturnValueOnce(remote.promise);
  view.searchQuery.value = "late";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.store.ensureSidebarTableSearchIndex).toHaveBeenCalledOnce();
  expect(view.store.searchSidebarObjects).toHaveBeenCalledOnce();
  view.selectSidebarListOption("expanded-branches");
  await nextTick();
  // Toggle back and forth inside the remote debounce window.
  view.selectSidebarListOption("expanded-branches");
  view.searchQuery.value = "late_";
  view.selectSidebarListOption("expanded-branches");
  index.resolve([{ name: "late_table", table_type: "TABLE" }]);
  remote.resolve([{ id: "late", type: "procedure", label: "late_routine" }]);
  await vi.advanceTimersByTimeAsync(350);
  expect(view.globalTableSearchScopes.value).toEqual([]);
  expect(view.remoteSearchResults.value).toEqual([]);
  expect(view.filteredNodes.value).toEqual([]);
  expect(view.isSidebarSearchLoading.value).toBe(false);
  expect(view.store.searchSidebarObjects).toHaveBeenCalledOnce();
  view.selectSidebarListOption("expanded-branches");
  await vi.advanceTimersByTimeAsync(350);
  expect(view.globalTableSearchScopes.value).toHaveLength(1);
  expect(view.remoteSearchResults.value).toHaveLength(1);
  view.selectSidebarListOption("expanded-branches");
  expect(view.filteredNodes.value).toEqual([]);
});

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

test("qualified searches drop navigation-only branches and clearing restores the original tree", () => {
  const view = fixture("simple");
  const db = view.databases[0]!;
  view.openDatabase(db);
  const visible = () => flattenTree(view.filteredNodes.value).map(({ id }) => id);
  const original = visible();
  view.searchQuery.value = "absent";
  expect(visible()).toContain(db.id);
  view.searchQuery.value = "missing.absent";
  expect(visible()).toEqual([]);
  view.searchQuery.value = "";
  expect(visible()).toEqual(original);
});

test.each(["ordinary", "local", "regex"])("only reads the selected schema in %s search, even with a warm sibling index", async (mode) => {
  const view = fixture();
  const database = view.databases[0]!;
  database.children = ["sales", "archive"].map((schema) => {
    const scope = { connectionId: "conn", database: "app", schema };
    return {
      ...scope,
      id: schema,
      type: "schema",
      label: schema,
      isExpanded: true,
      children: [
        { ...scope, id: schema + ":tables", type: "group-tables", label: "Tables", children: [] },
        { ...scope, id: schema + ":procs", type: "group-procedures", label: "Procedures", children: [] },
      ],
    };
  });
  const scopes = database.children.map(({ schema }) => ({ scope: { connectionId: "conn", database: "app", schema, nodeType: "group-tables", parentNodeId: schema + ":tables" }, entries: [{ name: "late_orders", table_type: "TABLE" }] }));
  view.store.loadSidebarTableSearchIndexScopes.mockImplementation(async (include) => scopes.filter((s) => !include || include(s.scope)));
  view.activeSearchDatabase.value = database.children[0];
  view.settingsStore.editorSettings.sidebarGlobalSearchLocal = mode === "local";
  view.regexMode.value = mode === "regex";
  view.searchQuery.value = mode === "regex" ? "^late" : "late";
  await vi.advanceTimersByTimeAsync(350);
  expect(view.globalTableSearchScopes.value.map((s) => s.schema)).toEqual(["sales"]);
  if (mode === "ordinary") {
    expect(view.store.ensureSidebarTableSearchIndex.mock.calls.map(([id]) => id)).toEqual(["sales:tables"]);
    expect(view.store.searchSidebarObjects.mock.calls.map(([node]) => node.schema)).toEqual(["sales"]);
  } else {
    expect(view.store.ensureSidebarTableSearchIndex).not.toHaveBeenCalled();
    expect(view.store.searchSidebarObjects).not.toHaveBeenCalled();
  }
  view.activeSearchDatabase.value = database.children[1];
  await vi.advanceTimersByTimeAsync(350);
  expect(view.globalTableSearchScopes.value.map((s) => s.schema)).toEqual(["archive"]);
  expect(view.onError).not.toHaveBeenCalled();
});
