import { computed, ref, type Ref } from "vue";
import { expect, test } from "vitest";
import { createSidebarLabelMatcher } from "@/lib/sidebar/sidebarSearch";
import { matchesSidebarSearchScope, retainInactiveSidebarNodes, sidebarDatabaseSearchNodeTypes } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import { filterSidebarTree, mergeSidebarRegexIndexScopes, qualifiedTableQueryMatchesScope, splitQualifiedTableQuery, type SidebarRegexIndexScope } from "@/lib/sidebar/sidebarSearchTree";
import type { TreeNode } from "@/types/database";
import { compileConnectionTreeTestScript } from "./connectionTreeTestScript";

const compiled = compileConnectionTreeTestScript(["qualifiedGlobalSearch", "keepSearchNavigation", "globalIndexSearchQuery", "filterGloballyIndexedTables"]);

function connectionTree(): TreeNode {
  return {
    id: "conn",
    label: "north",
    type: "connection",
    connectionId: "conn",
    isExpanded: true,
    children: [
      {
        id: "conn:APP",
        label: "APP",
        type: "schema",
        connectionId: "conn",
        database: "APP",
        schema: "APP",
        isExpanded: true,
        children: [{ id: "conn:APP:TABLE:INVOICES", label: "INVOICES", type: "table", connectionId: "conn", database: "APP", schema: "APP" }],
      },
      {
        id: "conn:REPORTING",
        label: "REPORTING",
        type: "schema",
        connectionId: "conn",
        database: "REPORTING",
        schema: "REPORTING",
        isExpanded: true,
        children: [{ id: "conn:REPORTING:TABLE:ORDERS", label: "ORDERS", type: "table", connectionId: "conn", database: "REPORTING", schema: "REPORTING" }],
      },
    ],
  };
}

function scope(schema: string): SidebarRegexIndexScope {
  return {
    parentNodeId: `conn:${schema}`,
    connectionId: "conn",
    database: schema,
    schema,
    nodeType: "schema",
    path: [
      { id: "conn", label: "north", type: "connection", connectionId: "conn" },
      { id: `conn:${schema}`, label: schema, type: "schema", connectionId: "conn", database: schema, schema },
    ],
    entries: [{ name: "ORDERS", table_type: "TABLE", schema }],
  };
}

function labels(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap((node) => [node.label, ...labels(node.children ?? [])]);
}

function flatTree(): TreeNode {
  return {
    id: "conn",
    label: "north",
    type: "connection",
    connectionId: "conn",
    isExpanded: true,
    children: [
      {
        id: "conn:mydb",
        label: "mydb",
        type: "database",
        connectionId: "conn",
        database: "mydb",
        isExpanded: true,
        children: [{ id: "conn:mydb:TABLE:ORDERS", label: "ORDERS", type: "table", connectionId: "conn", database: "mydb" }],
      },
    ],
  };
}

function flatScope(): SidebarRegexIndexScope {
  return {
    parentNodeId: "conn:mydb",
    connectionId: "conn",
    database: "mydb",
    nodeType: "database",
    path: [
      { id: "conn", label: "north", type: "connection", connectionId: "conn" },
      { id: "conn:mydb", label: "mydb", type: "database", connectionId: "conn", database: "mydb" },
    ],
    entries: [{ name: "ORDERS", table_type: "TABLE" }],
  };
}

function fixture(query: string, scopes: SidebarRegexIndexScope[] = [scope("APP"), scope("REPORTING")]) {
  const deferredSearchQuery = ref(query);
  const searchMatchMode = ref<"fuzzy" | "contains" | "edges" | "exact">("fuzzy");
  const globalTableSearchScopes = ref<SidebarRegexIndexScope[]>(scopes);
  const searchableNodeTypes = ref<Set<string>>();
  const bindings = {
    searchableNodeTypes,
    computed,
    deferredSearchQuery,
    regexMode: ref(false),
    searchMatchMode,
    globalTableSearchScopes,
    store: { resolveSidebarSearchDetailTable: (node: TreeNode) => node },
    createSidebarLabelMatcher,
    matchesSidebarSearchScope,
    mergeSidebarRegexIndexScopes,
    splitQualifiedTableQuery,
    qualifiedTableQueryMatchesScope,
  };
  const api = new Function(...Object.keys(bindings), `${compiled}; return { qualifiedGlobalSearch, keepSearchNavigation, globalIndexSearchQuery, filterGloballyIndexedTables };`)(...Object.values(bindings)) as {
    qualifiedGlobalSearch: { value: { schema: string; name: string } | null };
    keepSearchNavigation: { value: boolean };
    globalIndexSearchQuery: { value: string };
    filterGloballyIndexedTables: (nodes: TreeNode[]) => TreeNode[];
  };
  return { ...api, deferredSearchQuery, globalTableSearchScopes, searchableNodeTypes };
}

test("a qualified query keeps only the named schema", () => {
  const view = fixture("app.orders");
  expect(view.qualifiedGlobalSearch.value).toEqual({ schema: "app", name: "orders" });
  expect(view.keepSearchNavigation.value).toBe(false);
  expect(view.globalIndexSearchQuery.value).toBe("orders");

  const result = view.filterGloballyIndexedTables([connectionTree()]);
  const resultLabels = labels(result);
  expect(resultLabels).toContain("ORDERS");
  expect(resultLabels).not.toContain("INVOICES");
  expect(resultLabels).toContain("APP");
  expect(resultLabels).not.toContain("REPORTING");
});

test("a qualified query with a mismatched schema yields nothing", () => {
  const view = fixture("warehouse.orders");
  const result = view.filterGloballyIndexedTables([connectionTree()]);
  expect(labels(result)).not.toContain("ORDERS");
});

test("an unqualified query still searches every schema", () => {
  const view = fixture("orders");
  expect(view.qualifiedGlobalSearch.value).toBeNull();
  expect(view.globalIndexSearchQuery.value).toBe("orders");

  const result = view.filterGloballyIndexedTables([connectionTree()]);
  const resultLabels = labels(result);
  expect(resultLabels).toContain("ORDERS");
  expect(resultLabels).toContain("INVOICES");
});

test("a flat engine resolves database.table through the database node", () => {
  const view = fixture("mydb.orders", [flatScope()]);
  const result = view.filterGloballyIndexedTables([flatTree()]);
  expect(labels(result)).toContain("ORDERS");
});

test("navigation retention only applies to unscoped global searches", () => {
  const view = fixture("orders");
  expect(view.keepSearchNavigation.value).toBe(true);
  view.searchableNodeTypes.value = new Set(["table"]);
  expect(view.keepSearchNavigation.value).toBe(false);
});

test.each(["orders", "mydb.orders"])("keeps inactive rows separate from search hits for %s", (query) => {
  const root = flatTree();
  const active = root.children![0];
  const cold: TreeNode = { id: "conn:cold", type: "database", label: "cold", database: "cold", connectionId: "conn", children: [] };
  root.children!.unshift(cold);
  const offline: TreeNode = { id: "offline", type: "connection", label: "offline", connectionId: "offline", children: [] };
  const folder: TreeNode = { id: "folder", type: "connection-group", label: "folder", isExpanded: false, children: [offline] };
  const roots = [folder, root];
  const matches = query.includes(".") ? fixture(query, [flatScope()]).filterGloballyIndexedTables(roots) : filterSidebarTree(roots, query, new Set());
  const bindings = {
    computed,
    ref,
    retainInactiveSidebarNodes,
    sidebarDatabaseSearchNodeTypes,
    displayedTreeNodes: ref(roots),
    filteredNodes: ref(matches),
    store: { connectedIds: new Set(["conn"]), isTreeNodeChildrenLoaded: (id: string) => id === active.id },
    queryStore: { openDatabaseKeys: new Set<string>(), tabs: [] },
    deferredSearchQuery: ref(query),
    showConnectedConnectionsOnly: ref(false),
    activeSearchDatabase: ref<TreeNode>(),
    isTreeSearchFiltering: ref(true),
    searchCollapsedIds: ref(new Set()),
    searchExpandedIds: ref(new Set()),
    selectedSearchScopes: ref<string[]>([]),
    defaultTablesAndViews: ref(false),
    regexMode: ref(false),
  };
  const script = compileConnectionTreeTestScript(["keepInactiveVisible", "onSearchToggle", "selectSidebarListOption", "navigationNodes", "hasSearchScopeFilter", "searchableNodeTypes", "SEARCH_SCOPE_TO_NODE_TYPES", "resetSearchExpandedIdsForQueryChange"]);
  const view = new Function(...Object.keys(bindings), `${script}; return { navigationNodes, selectSidebarListOption, onSearchToggle, resetSearchExpandedIdsForQueryChange };`)(...Object.values(bindings)) as {
    navigationNodes: Ref<TreeNode[]>;
    resetSearchExpandedIdsForQueryChange: (query: string, previous: string) => void;
    onSearchToggle: (node: TreeNode) => void;
    selectSidebarListOption: (value: string) => void;
  };
  expect(labels(view.navigationNodes.value)).toEqual(labels(matches));
  view.selectSidebarListOption("keep-inactive");
  expect(labels(view.navigationNodes.value)).toEqual(expect.arrayContaining(["ORDERS", "cold", "offline"]));
  bindings.showConnectedConnectionsOnly.value = true;
  expect(labels(view.navigationNodes.value)).not.toContain("offline");
  expect(labels(view.navigationNodes.value)).toContain("cold");
  bindings.activeSearchDatabase.value = active;
  expect(labels(view.navigationNodes.value)).toEqual(labels(matches));

  bindings.activeSearchDatabase.value = undefined;
  bindings.showConnectedConnectionsOnly.value = false;
  bindings.filteredNodes.value = [];
  for (const scopes of [["table"], ["schema", "view"], ["table", "view"]]) {
    bindings.selectedSearchScopes.value = scopes;
    expect(view.navigationNodes.value).toEqual([]);
  }
  bindings.selectedSearchScopes.value = ["connection", "view"];
  expect(labels(view.navigationNodes.value)).toEqual(["folder", "offline"]);
  bindings.selectedSearchScopes.value = ["database", "table"];
  expect(labels(view.navigationNodes.value)).toEqual(["north", "cold"]);
  bindings.selectedSearchScopes.value = ["database", "connection"];
  expect(labels(view.navigationNodes.value)).toEqual(["folder", "offline", "north", "cold"]);
  bindings.selectedSearchScopes.value = [];
  bindings.displayedTreeNodes.value = [folder, { ...root, isExpanded: false }];
  for (const index of [0, 1]) {
    expect(view.navigationNodes.value[index].isExpanded).toBe(false);
    view.onSearchToggle(view.navigationNodes.value[index]);
    expect(view.navigationNodes.value[index].isExpanded).toBe(true);
    view.onSearchToggle(view.navigationNodes.value[index]);
    expect(view.navigationNodes.value[index].isExpanded).toBe(false);
    expect(bindings.displayedTreeNodes.value[index].isExpanded).toBe(false);
  }
  bindings.selectedSearchScopes.value = ["database"];
  view.resetSearchExpandedIdsForQueryChange("", query);
  expect(bindings.searchCollapsedIds.value.has(root.id)).toBe(true);
  bindings.selectedSearchScopes.value = [];
  view.resetSearchExpandedIdsForQueryChange("", query);
  bindings.displayedTreeNodes.value = [root];
  expect(view.navigationNodes.value[0].isExpanded).toBe(true);
  view.selectSidebarListOption("keep-inactive");
  expect(view.navigationNodes.value).toEqual([]);
});

test("the opt-in table and view default survives reopening without hiding nodes before typing or overriding explicit types", () => {
  const source = compileConnectionTreeTestScript(["defaultObjectsKey", "defaultTablesAndViews", "selectedSearchScopes", "hasSearchScopeFilter", "searchableNodeTypes", "SEARCH_SCOPE_TO_NODE_TYPES", "selectSidebarListOption", "toggleSearchScope", "clearSearchScopeFilter"]);
  let preference: string | null = null;
  let writeEnabled = true;
  const query = ref("orders");
  const bind = () => {
    const args = {
      computed,
      ref,
      sidebarDatabaseSearchNodeTypes,
      searchQuery: query,
      safeLocalStorageGet: () => preference,
      safeLocalStorageSet: (_key: string, value: string) => {
        if (writeEnabled) preference = value;
        return writeEnabled;
      },
      t: (key: string) => key,
      toast: () => {},
    };
    return new Function(...Object.keys(args), source + ";return {searchableNodeTypes,selectSidebarListOption};")(...Object.values(args)) as { searchableNodeTypes: Ref<Set<string> | undefined>; selectSidebarListOption: (value: string) => void };
  };
  const first = bind();
  expect(first.searchableNodeTypes.value).toBeUndefined();
  first.selectSidebarListOption("default-objects");
  const reopened = bind();
  expect(reopened.searchableNodeTypes.value?.has("table")).toBe(true);
  expect(reopened.searchableNodeTypes.value?.has("view")).toBe(true);
  expect(reopened.searchableNodeTypes.value?.has("procedure")).toBe(false);
  reopened.selectSidebarListOption("scope:connection");
  expect(reopened.searchableNodeTypes.value).toEqual(new Set(["connection"]));
  reopened.selectSidebarListOption("clear-scopes");
  query.value = "";
  expect(reopened.searchableNodeTypes.value).toBeUndefined();
  query.value = "orders";
  writeEnabled = false;
  reopened.selectSidebarListOption("default-objects");
  expect(reopened.searchableNodeTypes.value?.has("view")).toBe(true);
  writeEnabled = true;
  reopened.selectSidebarListOption("default-objects");
  expect(bind().searchableNodeTypes.value).toBeUndefined();
});
