import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { test } from "vitest";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";
import { useSettingsStore } from "../../apps/desktop/src/stores/settingsStore.ts";
import { collapseSubtreeDescendants } from "../../apps/desktop/src/lib/sidebar/sidebarTreeCollapse.ts";
import { canSidebarTreeNodeShowExpander } from "../../apps/desktop/src/lib/sidebar/sidebarTreeItemLayout.ts";
import { objectSourceTargetForTreeNode, treeNodeRowAction } from "../../apps/desktop/src/lib/sidebar/treeNodeClick.ts";
import type { ConnectionConfig, TreeNode } from "../../apps/desktop/src/types/database.ts";

function installMemoryStorage() {
  const values = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
  return () => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
}

test("re-expanding a collapsed table preserves loaded columns, indexes, and triggers and keeps their expanders usable (#17458)", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.startsWith("/api/schema/columns")) {
      return jsonResponse([
        { name: "ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true },
        { name: "NAME", data_type: "VARCHAR2(64)", is_nullable: true, column_default: null, is_primary_key: false },
      ]);
    }
    if (url.startsWith("/api/schema/indexes")) {
      return jsonResponse([{ name: "PK_TEST_TB", columns: ["ID"], is_unique: true, is_primary: true }]);
    }
    if (url.startsWith("/api/schema/foreign-keys")) {
      return jsonResponse([]);
    }
    if (url.startsWith("/api/schema/triggers")) {
      return jsonResponse([{ name: "TRG_TEST_TB", timing: "BEFORE", event: "INSERT" }]);
    }
    return new Response(`unexpected request: ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    const oracleConn: ConnectionConfig = {
      id: "conn-ora",
      name: "Oracle",
      db_type: "oracle",
      host: "127.0.0.1",
      port: 1521,
      username: "LDDATA",
      password: "",
      database: "orcl",
    };
    store.addEphemeralConnection(oracleConn);
    const tableNode: TreeNode = {
      id: "conn-ora:orcl:LDDATA:TEST_TB",
      label: "TEST_TB",
      type: "table",
      connectionId: "conn-ora",
      database: "orcl",
      schema: "LDDATA",
      isExpanded: false,
      children: [],
    };
    store.treeNodes.push({
      id: "conn-ora",
      label: "Oracle",
      type: "connection",
      connectionId: "conn-ora",
      isExpanded: true,
      children: [tableNode],
    });

    // 1. Expand table, then expand Columns, Indexes, and an empty Foreign Keys group; leave Triggers unloaded.
    await store.loadTableGroups("conn-ora", "orcl", "TEST_TB", "LDDATA", tableNode.id);
    const columnsBefore = tableNode.children!.find((child) => child.type === "group-columns")!;
    const indexesBefore = tableNode.children!.find((child) => child.type === "group-indexes")!;
    const fkeysBefore = tableNode.children!.find((child) => child.type === "group-fkeys")!;
    const triggersBefore = tableNode.children!.find((child) => child.type === "group-triggers")!;

    await store.loadColumns("conn-ora", "orcl", "TEST_TB", "LDDATA", columnsBefore.id);
    await store.loadIndexes("conn-ora", "orcl", "TEST_TB", "LDDATA", indexesBefore.id);
    await store.loadForeignKeys("conn-ora", "orcl", "TEST_TB", "LDDATA", fkeysBefore.id);

    assert.equal(columnsBefore.children?.length, 2);
    assert.equal(columnsBefore.objectCount, 2);
    assert.equal(indexesBefore.children?.length, 1);
    assert.equal(indexesBefore.objectCount, 1);
    assert.equal(fkeysBefore.children?.length, 0);
    assert.equal(fkeysBefore.objectCount, 0);
    assert.equal(canSidebarTreeNodeShowExpander(fkeysBefore, { databaseType: "oracle", childrenLoaded: store.isTreeNodeChildrenLoaded(fkeysBefore.id) }), false);
    assert.equal(store.isTreeNodeChildrenLoaded(triggersBefore.id), false);

    // 2. Collapse the table (this recursively collapses descendants: Columns, Indexes, Foreign Keys).
    tableNode.isExpanded = false;
    collapseSubtreeDescendants(tableNode);
    assert.equal(columnsBefore.isExpanded, false);
    assert.equal(indexesBefore.isExpanded, false);

    // 3. Re-expand the table (SidebarTreeRuntimeHost calls loadTableGroups again).
    await store.loadTableGroups("conn-ora", "orcl", "TEST_TB", "LDDATA", tableNode.id);
    const columnsAfter = tableNode.children!.find((child) => child.type === "group-columns")!;
    const indexesAfter = tableNode.children!.find((child) => child.type === "group-indexes")!;
    const fkeysAfter = tableNode.children!.find((child) => child.type === "group-fkeys")!;
    const triggersAfter = tableNode.children!.find((child) => child.type === "group-triggers")!;

    // Loaded non-empty groups stay collapsed until clicked, and retain their children, objectCount, and expander.
    assert.equal(columnsAfter.isExpanded, false);
    assert.equal(columnsAfter.children?.length, 2);
    assert.equal(columnsAfter.objectCount, 2);
    assert.equal(canSidebarTreeNodeShowExpander(columnsAfter, { databaseType: "oracle", childrenLoaded: store.isTreeNodeChildrenLoaded(columnsAfter.id) }), true);

    assert.equal(indexesAfter.isExpanded, false);
    assert.equal(indexesAfter.children?.length, 1);
    assert.equal(indexesAfter.objectCount, 1);
    assert.equal(canSidebarTreeNodeShowExpander(indexesAfter, { databaseType: "oracle", childrenLoaded: store.isTreeNodeChildrenLoaded(indexesAfter.id) }), true);

    // Confirmed-empty groups remain collapsed without an expander and keep objectCount 0.
    assert.equal(fkeysAfter.isExpanded, false);
    assert.equal(fkeysAfter.children?.length, 0);
    assert.equal(fkeysAfter.objectCount, 0);
    assert.equal(canSidebarTreeNodeShowExpander(fkeysAfter, { databaseType: "oracle", childrenLoaded: store.isTreeNodeChildrenLoaded(fkeysAfter.id) }), false);

    // Unloaded groups keep their expander and can still load on demand.
    assert.equal(store.isTreeNodeChildrenLoaded(triggersAfter.id), false);
    assert.equal(triggersAfter.objectCount, undefined);
    assert.equal(canSidebarTreeNodeShowExpander(triggersAfter, { databaseType: "oracle", childrenLoaded: store.isTreeNodeChildrenLoaded(triggersAfter.id) }), true);
    await store.loadTriggers("conn-ora", "orcl", "TEST_TB", "LDDATA", triggersAfter.id);
    assert.equal(triggersAfter.isExpanded, true);
    assert.equal(triggersAfter.children?.length, 1);
    assert.equal(triggersAfter.objectCount, 1);

    // 4. Re-expanding Columns again still works cleanly.
    await store.loadColumns("conn-ora", "orcl", "TEST_TB", "LDDATA", columnsAfter.id);
    assert.equal(columnsAfter.isExpanded, true);
    assert.equal(columnsAfter.children?.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("re-projecting a parent table list preserves a collapsed table's loaded detail groups and expander", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.startsWith("/api/schema/tables")) {
      return jsonResponse([{ name: "users", table_type: "BASE TABLE" }]);
    }
    if (url.startsWith("/api/schema/columns")) {
      return jsonResponse([{ name: "id", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true }]);
    }
    if (url.startsWith("/api/schema/indexes")) {
      return jsonResponse([]);
    }
    if (url.startsWith("/api/schema/cache") || url.startsWith("/api/schema/objects")) {
      return jsonResponse([]);
    }
    return jsonResponse(null);
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const settingsStore = useSettingsStore();
    settingsStore.editorSettings.sidebarObjectDisplay = "simple";
    const store = useConnectionStore();
    store.addEphemeralConnection({
      id: "conn-mysql",
      name: "MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      password: "",
      database: "app",
    });
    const dbNode: TreeNode = {
      id: "conn-mysql:app",
      label: "app",
      type: "database",
      connectionId: "conn-mysql",
      database: "app",
      isExpanded: true,
      children: [
        {
          id: "conn-mysql:app:users",
          label: "users",
          type: "table",
          connectionId: "conn-mysql",
          database: "app",
          isExpanded: false,
          children: [],
        },
      ],
    };
    store.treeNodes.push({
      id: "conn-mysql",
      label: "MySQL",
      type: "connection",
      connectionId: "conn-mysql",
      isExpanded: true,
      children: [dbNode],
    });

    const tableBefore = dbNode.children![0]!;
    await store.loadTableGroups("conn-mysql", "app", "users", undefined, tableBefore.id);
    const colsBefore = tableBefore.children!.find((child) => child.type === "group-columns")!;
    await store.loadColumns("conn-mysql", "app", "users", undefined, colsBefore.id);

    // Collapse table, then force-reload parent database's table list (e.g. background stale refresh).
    tableBefore.isExpanded = false;
    collapseSubtreeDescendants(tableBefore);
    await store.loadTables("conn-mysql", "app", undefined, { force: true });

    const tableAfter = dbNode.children!.find((child) => child.id === "conn-mysql:app:users")!;
    assert.equal(tableAfter.isExpanded, false);
    assert.ok((tableAfter.children?.length ?? 0) > 0);
    assert.equal(canSidebarTreeNodeShowExpander(tableAfter, { databaseType: "mysql", childrenLoaded: store.isTreeNodeChildrenLoaded(tableAfter.id) }), true);
    const colsAfter = tableAfter.children!.find((child) => child.type === "group-columns")!;
    assert.equal(colsAfter.children?.length, 1);
    assert.equal(colsAfter.objectCount, 1);
    assert.equal(canSidebarTreeNodeShowExpander(colsAfter, { databaseType: "mysql", childrenLoaded: store.isTreeNodeChildrenLoaded(colsAfter.id) }), true);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("re-expanding a collapsed search-detail table preserves loaded columns and empty group objectCount", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.startsWith("/api/schema/columns")) {
      return jsonResponse([{ name: "ID", data_type: "NUMBER", is_nullable: false, column_default: null, is_primary_key: true }]);
    }
    if (url.startsWith("/api/schema/indexes")) {
      return jsonResponse([]);
    }
    if (url.startsWith("/api/schema/foreign-keys")) {
      return jsonResponse([]);
    }
    return new Response(`unexpected request: ${url}`, { status: 500 });
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({
      id: "conn-search",
      name: "Oracle",
      db_type: "oracle",
      host: "127.0.0.1",
      port: 1521,
      username: "LDDATA",
      password: "",
      database: "orcl",
    });
    store.treeNodes.push({
      id: "conn-search",
      label: "Oracle",
      type: "connection",
      connectionId: "conn-search",
      isExpanded: true,
      children: [],
    });

    const searchTable: TreeNode = {
      id: "conn-search:orcl:LDDATA:SEARCH_TB",
      label: "SEARCH_TB",
      type: "table",
      connectionId: "conn-search",
      database: "orcl",
      schema: "LDDATA",
      isExpanded: false,
      children: [],
    };
    store.retainSidebarSearchDetailTable(searchTable);
    const detailTable = store.findSidebarSearchDetailNode(searchTable)!;

    await store.loadTableGroups("conn-search", "orcl", "SEARCH_TB", "LDDATA", detailTable.id);
    const colsBefore = detailTable.children!.find((child) => child.type === "group-columns")!;
    const fkeysBefore = detailTable.children!.find((child) => child.type === "group-fkeys")!;
    await store.loadColumns("conn-search", "orcl", "SEARCH_TB", "LDDATA", colsBefore.id);
    await store.loadForeignKeys("conn-search", "orcl", "SEARCH_TB", "LDDATA", fkeysBefore.id);
    assert.equal(colsBefore.children?.length, 1);
    assert.equal(fkeysBefore.objectCount, 0);

    detailTable.isExpanded = false;
    collapseSubtreeDescendants(detailTable);
    await store.loadTableGroups("conn-search", "orcl", "SEARCH_TB", "LDDATA", detailTable.id);

    const colsAfter = detailTable.children!.find((child) => child.type === "group-columns")!;
    const fkeysAfter = detailTable.children!.find((child) => child.type === "group-fkeys")!;
    assert.equal(colsAfter.children?.length, 1);
    assert.equal(colsAfter.objectCount, 1);
    assert.equal(fkeysAfter.children?.length, 0);
    assert.equal(fkeysAfter.objectCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("re-expanding a collapsed table after refreshTreeNode clears cached children and reloads fresh columns", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  let columnCallCount = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.startsWith("/api/schema/columns")) {
      columnCallCount += 1;
      return jsonResponse(
        columnCallCount === 1
          ? [{ name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true }]
          : [
              { name: "ID", data_type: "INT", is_nullable: false, column_default: null, is_primary_key: true },
              { name: "CREATED_AT", data_type: "DATETIME", is_nullable: true, column_default: null, is_primary_key: false },
            ],
      );
    }
    if (url.startsWith("/api/schema/indexes")) {
      return jsonResponse([]);
    }
    if (url.startsWith("/api/schema/cache") || url.startsWith("/api/schema/tables")) {
      return jsonResponse([]);
    }
    return jsonResponse(null);
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    const mysqlConn: ConnectionConfig = {
      id: "conn-mysql",
      name: "MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      password: "",
      database: "app",
    };
    store.addEphemeralConnection(mysqlConn);
    const tableNode: TreeNode = {
      id: "conn-mysql:app:users",
      label: "users",
      type: "table",
      connectionId: "conn-mysql",
      database: "app",
      isExpanded: false,
      children: [],
    };
    store.treeNodes.push({
      id: "conn-mysql",
      label: "MySQL",
      type: "connection",
      connectionId: "conn-mysql",
      isExpanded: true,
      children: [tableNode],
    });

    await store.loadTableGroups("conn-mysql", "app", "users", undefined, tableNode.id);
    const columnsBefore = tableNode.children!.find((child) => child.type === "group-columns")!;
    await store.loadColumns("conn-mysql", "app", "users", undefined, columnsBefore.id);
    assert.equal(columnsBefore.children?.length, 1);

    // Explicit refresh clears loaded markers and child shells, then expanding loads fresh columns.
    tableNode.isExpanded = false;
    collapseSubtreeDescendants(tableNode);
    await store.refreshTreeNode(tableNode);
    const columnsAfterRefresh = tableNode.children!.find((child) => child.type === "group-columns")!;
    assert.equal(store.isTreeNodeChildrenLoaded(columnsAfterRefresh.id), false);
    assert.equal(columnsAfterRefresh.children?.length, 0);
    assert.equal(columnsAfterRefresh.objectCount, undefined);
    assert.equal(canSidebarTreeNodeShowExpander(columnsAfterRefresh, { databaseType: "mysql", childrenLoaded: store.isTreeNodeChildrenLoaded(columnsAfterRefresh.id) }), true);

    await store.loadColumns("conn-mysql", "app", "users", undefined, columnsAfterRefresh.id);
    assert.equal(columnsAfterRefresh.children?.length, 2);
    assert.equal(columnsAfterRefresh.objectCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test.each(["dameng", "oceanbase-oracle"] as const)("%s loads partition groups lazily and retains raw object names across re-expansion", async (dbType) => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const scope = { connectionId: dbType, database: "SHOP_DEMO", schema: "SYSDBA" };
  const table: TreeNode = { ...scope, id: `${dbType}:SHOP_DEMO:SYSDBA:SHOP_ORDERS`, type: "table", label: "SHOP_ORDERS", children: [] };
  const partition = { name: "P2025", position: 1, value: "DATETIME'2026-01-01 00:00:00'", partition_type: "RANGE", partition_key: '"SALE_DATE"' };
  const hash = { name: "DMHASHPART0", position: 2, value: "", partition_type: "", partition_key: '"ID"' };
  const subpartition = { name: "P2025_EAST", position: 1, value: "'EAST'", partition_type: "LIST", partition_key: '"REGION"' };
  const requests: URL[] = [];
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (!["/api/schema/partitions", "/api/schema/subpartitions"].includes(url.pathname)) return jsonResponse(null);
    requests.push(url);
    return jsonResponse(url.pathname === "/api/schema/partitions" ? [partition, hash] : [subpartition]);
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ id: dbType, name: dbType, db_type: dbType, host: "localhost", port: 5236, username: "SYSDBA", password: "", database: scope.database });
    store.treeNodes.push({ id: dbType, label: dbType, type: "connection", connectionId: dbType, isExpanded: true, children: [table] });
    const expand = () => store.loadTableGroups(dbType, scope.database, table.label, scope.schema, table.id);
    await expand();
    const partitions = table.children!.find((child) => child.type === "group-table-partitions")!;
    const subpartitions = table.children!.find((child) => child.type === "group-table-subpartitions")!;
    assert.ok(partitions && subpartitions);
    assert.equal(requests.length, 0);
    await store.loadTreeNodeChildren(partitions);
    assert.equal(requests.length, 1);
    await store.loadTreeNodeChildren(subpartitions);
    assert.deepEqual(
      requests.map((url) => url.pathname),
      ["/api/schema/partitions", "/api/schema/subpartitions"],
    );
    for (const url of requests) {
      assert.deepEqual(Object.fromEntries(url.searchParams), { connection_id: dbType, database: scope.database, schema: scope.schema, table: table.label });
    }
    assert.equal(partitions.objectCount, 2);
    assert.equal(subpartitions.objectCount, 1);
    const rows = (group: TreeNode) => group.children!.map(({ type, objectName, label, meta }) => ({ type, objectName, label, meta }));
    assert.deepEqual(rows(partitions), [
      { type: "partition", objectName: "P2025", label: "P2025 (RANGE: DATETIME'2026-01-01 00:00:00')", meta: partition },
      { type: "partition", objectName: "DMHASHPART0", label: "DMHASHPART0", meta: hash },
    ]);
    assert.deepEqual(rows(subpartitions), [{ type: "subpartition", objectName: "P2025_EAST", label: "P2025_EAST (LIST: 'EAST')", meta: subpartition }]);
    collapseSubtreeDescendants(table);
    await expand();
    for (const group of [partitions, subpartitions]) {
      assert.deepEqual(rows(table.children!.find((child) => child.type === group.type)!), rows(group));
    }
    assert.equal(requests.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("SunDB shows sequences after upgrading a cached schema and loads their comments and source targets (#17646)", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const scope = { connectionId: "sun", database: "db", schema: "APP" };
  const schema: TreeNode = { ...scope, id: "sun:db:APP", label: "APP", type: "schema", isExpanded: false, children: [] };
  const requests: URLSearchParams[] = [];
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.searchParams.get("cache_key") === "sun:db:APP:objects-grouped-v9") {
      const children = ["tables", "views", "procedures", "functions"].map((kind) => ({ ...scope, id: schema.id + ":__" + kind, type: "group-" + kind, label: kind, children: [] }));
      return jsonResponse({ version: 3, cachedAt: new Date().toISOString(), children });
    }
    if (url.pathname === "/api/schema/objects") {
      requests.push(url.searchParams);
      return jsonResponse([{ name: "S_ORDER", object_type: "SEQUENCE", comment: "Order numbers" }]);
    }
    return jsonResponse(null);
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    useSettingsStore().editorSettings.sidebarObjectDisplay = "grouped";
    const store = useConnectionStore();
    store.addEphemeralConnection({ id: "sun", name: "SunDB", db_type: "sundb", host: "localhost", port: 22581, username: "APP", password: "", database: "db" });
    store.treeNodes.push({ id: "sun", label: "SunDB", type: "connection", connectionId: "sun", isExpanded: true, children: [schema] });
    await store.loadTables("sun", "db", "APP");
    assert.deepEqual(
      schema.children!.map((node) => node.type),
      ["group-tables", "group-views", "group-procedures", "group-functions", "group-sequences"],
    );
    const group = schema.children!.find((node) => node.type === "group-sequences")!;
    await store.loadObjectGroupChildren(group);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].get("object_types"), "SEQUENCE");
    assert.equal(requests[0].get("schema"), "APP");
    assert.equal(group.objectCount, 1);
    const child = group.children![0];
    assert.equal(child.comment, "Order numbers");
    assert.equal(treeNodeRowAction(child.type, false, "single", "sundb"), "open-source");
    assert.deepEqual(objectSourceTargetForTreeNode(child), { name: "S_ORDER", schema: "APP", objectType: "SEQUENCE", signature: undefined });
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("MariaDB loads the selected table's parent partitions only when the group is expanded", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  const partition = { name: "p_recent", position: 1, value: "202601", partition_type: "RANGE", partition_key: "period", estimated_rows: 42 };
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/schema/partitions" && url.pathname !== "/api/schema/subpartitions") return jsonResponse(null);
    requests.push(url);
    return jsonResponse([partition]);
  }) as typeof fetch;

  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    const table: TreeNode = { id: "maria:shop:orders", connectionId: "maria", database: "shop", type: "table", label: "orders", children: [] };
    store.addEphemeralConnection({ id: "maria", name: "MariaDB", db_type: "mysql", driver_profile: "mariadb", host: "localhost", port: 3306, username: "viewer", password: "", database: "shop" });
    store.treeNodes.push({ id: "maria", label: "MariaDB", type: "connection", connectionId: "maria", isExpanded: true, children: [table] });
    await store.loadTableGroups("maria", "shop", table.label, undefined, table.id);
    const group = table.children!.find((child) => child.type === "group-table-partitions");
    assert.ok(group);
    assert.ok(!table.children!.some((child) => child.type === "group-table-subpartitions"));
    assert.equal(requests.length, 0);
    await store.loadTreeNodeChildren(group);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.pathname, "/api/schema/partitions");
    assert.equal(requests[0]!.searchParams.get("database"), "shop");
    assert.equal(requests[0]!.searchParams.get("table"), "orders");
    assert.equal(group.children![0]!.objectName, partition.name);
    assert.deepEqual(group.children![0]!.meta, partition);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});

test("SQLite only requests system tables from the sidebar when enabled and isolates its tree cache", async () => {
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const scopes: boolean[] = [];
  const cacheKeys: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/schema/tables") {
      const browse = url.searchParams.get("page_table_roots") === "true";
      scopes.push(browse);
      return jsonResponse((browse ? ["orders", "sqlite_sequence"] : ["orders"]).map((name) => ({ name, table_type: "TABLE" })));
    }
    const cacheKey = url.searchParams.get("cache_key");
    if (cacheKey) cacheKeys.push(cacheKey);
    return jsonResponse(url.pathname === "/api/schema/objects" ? [] : null);
  }) as typeof fetch;
  try {
    for (const enabled of [false, true]) {
      setActivePinia(createPinia());
      useSettingsStore().editorSettings.sidebarObjectDisplay = "simple";
      const store = useConnectionStore();
      store.addEphemeralConnection({ id: "local", name: "SQLite", db_type: "sqlite", host: ":memory:", port: 0, username: "", password: "", database: "main", show_system_schemas: enabled });
      const db: TreeNode = { id: "local:main", label: "main", type: "database", connectionId: "local", database: "main", isExpanded: true, children: [] };
      store.treeNodes.push({ id: "local", label: "SQLite", type: "connection", connectionId: "local", isExpanded: true, children: [db] });
      await store.loadTables("local", "main");
      assert.equal(
        db.children?.some((child) => child.label === "sqlite_sequence"),
        enabled,
      );
    }
    assert.deepEqual(scopes, [false, true]);
    assert.ok(cacheKeys.some((key) => key.includes("sqlite-system-tables")));
    assert.ok(cacheKeys.some((key) => key.includes("objects") && !key.includes("sqlite-system-tables")));
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
});
