import assert from "node:assert/strict";
import { beforeEach, expect, test, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { decodeSchemaTreeCache, encodeSchemaTreeCache, encodeTableSearchIndexManifest, type TableSearchIndexManifestEntry } from "../../apps/desktop/src/lib/metadata/schemaTreeCache.ts";
import type { ConnectionConfig, TreeNode } from "../../apps/desktop/src/types/database.ts";

const MANIFEST_CACHE_KEY = "dbx:sidebar-table-search-index-manifest-v1";

const { loadSchemaCacheMock, saveSchemaCacheMock, deleteSchemaCachePrefixMock, saveConnectionsMock, listTablesMock, listObjectsMock, cancelQueryMock, checkConnectionHealthMock, persistedCache } = vi.hoisted(() => {
  const persisted = new Map<string, unknown>();
  return {
    loadSchemaCacheMock: vi.fn(async (cacheKey: string) => persisted.get(cacheKey) ?? null),
    saveSchemaCacheMock: vi.fn(async (cacheKey: string, payload: unknown) => {
      persisted.set(cacheKey, payload);
    }),
    deleteSchemaCachePrefixMock: vi.fn(async (prefix: string) => {
      for (const cacheKey of persisted.keys()) {
        if (cacheKey === prefix || cacheKey.startsWith(prefix)) persisted.delete(cacheKey);
      }
    }),
    saveConnectionsMock: vi.fn(async () => undefined),
    listTablesMock: vi.fn(),
    listObjectsMock: vi.fn(),
    cancelQueryMock: vi.fn(async () => true),
    checkConnectionHealthMock: vi.fn(async () => undefined),
    persistedCache: persisted,
  };
});

vi.mock("../../apps/desktop/src/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../apps/desktop/src/lib/backend/api")>();
  return {
    ...actual,
    loadSchemaCache: loadSchemaCacheMock,
    saveSchemaCache: saveSchemaCacheMock,
    deleteSchemaCachePrefix: deleteSchemaCachePrefixMock,
    saveConnections: saveConnectionsMock,
    listTables: listTablesMock,
    listObjects: listObjectsMock,
    cancelQuery: cancelQueryMock,
    checkConnectionHealth: checkConnectionHealthMock,
  };
});

import * as api from "../../apps/desktop/src/lib/backend/api";
import { saveSidebarDatabaseAlias, sidebarDatabaseAliasKey } from "../../apps/desktop/src/lib/sidebar/sidebarDatabaseAlias.ts";
import { filterSidebarTree } from "../../apps/desktop/src/lib/sidebar/sidebarSearchTree.ts";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";
import { useSettingsStore } from "../../apps/desktop/src/stores/settingsStore.ts";
import type { ObjectInfo } from "../../apps/desktop/src/types/database.ts";

async function withRemoteSearchFixture(run: (store: ReturnType<typeof useConnectionStore>, group: TreeNode, controller: AbortController) => Promise<void>) {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    useSettingsStore().desktopSettings.sidebar_table_page_size = 2;
    const group: TreeNode = { id: "conn-1:app:public:__procedures", label: "Procedures", type: "group-procedures", connectionId: "conn-1", database: "app", schema: "public", children: [], isExpanded: false };
    await run(store, group, new AbortController());
  } finally {
    restoreStorage();
  }
}

test("paged database names and aliases match literal text but not pinyin initials", async () => {
  await withRemoteSearchFixture(async (store) => {
    const listDatabases = vi.spyOn(api, "listDatabases").mockResolvedValue([{ name: "archive" }, { name: "demo" }, { name: "local" }, { name: "test_本地库" }]);
    const aliasKey = sidebarDatabaseAliasKey(connectionNodeWithDatabases("local").children![0])!;
    saveSidebarDatabaseAlias(aliasKey, "本地库");
    try {
      store.treeNodes = [connectionNodeWithDatabases()];
      await store.loadTreeNodeChildren(store.treeNodes[0], { force: true });
      const databases = () => store.treeNodes[0].children!.filter((node) => node.type === "database");
      expect(databases().map((node) => node.label)).toEqual(["archive", "demo"]);
      await store.revealSidebarPagedSearchMatches("本地库", {});
      expect(filterSidebarTree(databases(), "本地库", new Set()).map((node) => node.label)).toEqual(["local", "test_本地库"]);
      expect(filterSidebarTree(databases(), "本地库", new Set(), undefined, { matchMode: "exact" })).toEqual([]);
      expect(filterSidebarTree(databases(), "bdk", new Set())).toEqual([]);
      await store.revealSidebarPagedSearchMatches("bdk", {});
      expect(databases().map((node) => node.label)).toEqual(["archive", "demo"]);
    } finally {
      saveSidebarDatabaseAlias(aliasKey, "");
      listDatabases.mockRestore();
    }
  });
});

test.each(["PROCEDURE", "FUNCTION"])("remote fallback finds an unexpanded %s without replacing live children", async (kind) => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    if (kind === "FUNCTION") {
      group.type = "group-functions";
      group.id = "conn-1:app:public:__functions";
    }
    listObjectsMock.mockResolvedValue([{ name: "late_routine", object_type: kind, schema: "public" }]);
    const result = await store.searchSidebarObjects(group, "late", controller.signal);
    expect(result.map((node) => [node.label, node.type])).toEqual([["late_routine", kind.toLowerCase()]]);
    expect(listObjectsMock.mock.calls[0].slice(0, 7)).toEqual(["conn-1", "app", "public", [kind], "late", 2, 0]);
    expect(group.children).toEqual([]);
    expect(group.isExpanded).toBe(false);
    expect(listTablesMock).not.toHaveBeenCalled();
  });
});

test.each(["PROCEDURE", "FUNCTION"])("remote fallback finds %s past the first page and revalidates cached filtered pages", async (kind) => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    if (kind === "FUNCTION") {
      group.type = "group-functions";
      group.id = "conn-1:app:public:__functions";
    }
    const rows = ["target_a", "target_b", "target_z"].map((name) => ({ name, object_type: kind, schema: "public" }));
    group.children = [{ id: "first", label: "unrelated_first_page", type: kind === "FUNCTION" ? "function" : "procedure" }];
    listObjectsMock.mockImplementation(async (_connection, _database, _schema, _types, _query, limit, offset) => rows.slice(offset, offset + limit));
    expect((await store.searchSidebarObjects(group, "target", controller.signal)).map((node) => node.label)).toEqual(rows.map((row) => row.name));
    expect(listObjectsMock.mock.calls.map((call) => call[6])).toEqual([0, 2]);
    await store.searchSidebarObjects(group, "target", controller.signal);
    expect(listObjectsMock.mock.calls.map((call) => call[6])).toEqual([0, 2, 0, 2]);
    expect(group.children[0].label).toBe("unrelated_first_page");
  });
});

test("remote fallback projects consecutive cached pages once and still streams fresh pages", async () => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    const rows = ["a", "b", "c", "d", "e"].map((name) => ({ name, object_type: "PROCEDURE", schema: "public" }));
    listObjectsMock.mockImplementation(async (_connection, _database, _schema, _types, _query, limit, offset) => rows.slice(offset, offset + limit));
    await store.searchSidebarObjects(group, "target", controller.signal);
    rows.splice(3);
    const snapshots: string[][] = [];
    const pending = store.searchSidebarObjects(group, "target", controller.signal, (children) => snapshots.push(children.map((child) => child.label)));
    expect(snapshots).toEqual([["a", "b", "c", "d", "e"]]);
    expect((await pending).map((child) => child.label)).toEqual(["a", "b", "c"]);
    expect(snapshots.slice(1)).toEqual([
      ["a", "b"],
      ["a", "b", "c"],
    ]);
    expect(listObjectsMock.mock.calls.map((call) => call[6])).toEqual([0, 2, 4, 0, 2]);
  });
});

test("cancelling on the cached snapshot skips revalidation, including an empty cache hit", async () => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    listObjectsMock.mockResolvedValue([]);
    await store.searchSidebarObjects(group, "missing", controller.signal);
    const progress = vi.fn(() => controller.abort());
    expect(await store.searchSidebarObjects(group, "missing", controller.signal, progress)).toEqual([]);
    expect(progress).toHaveBeenCalledWith([]);
    expect(listObjectsMock).toHaveBeenCalledTimes(1);
  });
});

test("remote fallback publishes a cached first page before loading a missing page", async () => {
  await withRemoteSearchFixture(async (store, group) => {
    const firstPage = ["Photos", "Photos_Album"].map((name) => ({ name, object_type: "PROCEDURE", schema: "public" }));
    const seedController = new AbortController();
    listObjectsMock.mockResolvedValueOnce(firstPage);
    const seeded = store.searchSidebarObjects(group, "photos", seedController.signal, () => seedController.abort());
    await expect(seeded).resolves.toEqual([]);

    let finishMissingPage!: (objects: ObjectInfo[]) => void;
    listObjectsMock
      .mockImplementationOnce(
        () =>
          new Promise<ObjectInfo[]>((resolve) => {
            finishMissingPage = resolve;
          }),
      )
      .mockResolvedValueOnce([{ name: "Photos_Gallery", object_type: "PROCEDURE", schema: "public" }]);
    const progress: string[][] = [];
    const pending = store.searchSidebarObjects(group, "photos", new AbortController().signal, (children) => progress.push(children.map((child) => child.label)));

    expect(progress).toEqual([["Photos", "Photos_Album"]]);
    expect(listObjectsMock.mock.calls.at(-1)?.[6]).toBe(0);
    finishMissingPage(firstPage);
    expect((await pending).map((child) => child.label)).toEqual(["Photos", "Photos_Album", "Photos_Gallery"]);
    expect(progress.at(-1)).toEqual(["Photos", "Photos_Album", "Photos_Gallery"]);
  });
});

test("filtered cache is isolated by query and catalog and invalidated after an object change", async () => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    listObjectsMock.mockResolvedValue([]);
    await store.searchSidebarObjects(group, "first", controller.signal);
    await store.searchSidebarObjects(group, "second", controller.signal);
    await store.searchSidebarObjects({ ...group, catalog: "other" }, "first", controller.signal);
    expect(listObjectsMock).toHaveBeenCalledTimes(3);
    store.invalidateMetadataCache("conn-1", "app", "public", "routine");
    await store.searchSidebarObjects(group, "first", controller.signal);
    expect(listObjectsMock).toHaveBeenCalledTimes(4);
  });
});

test("aborts the backend execution, rejects late responses, and never caches cancelled pages", async () => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    let resolve!: (objects: ObjectInfo[]) => void;
    listObjectsMock.mockImplementationOnce(
      () =>
        new Promise<ObjectInfo[]>((complete) => {
          resolve = complete;
        }),
    );
    const pending = store.searchSidebarObjects(group, "old", controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    expect(cancelQueryMock).toHaveBeenCalledExactlyOnceWith(listObjectsMock.mock.calls[0][9]);
    resolve([{ name: "old_result", object_type: "PROCEDURE" }]);
    await rejected;
    listObjectsMock.mockResolvedValue([]);
    await store.searchSidebarObjects(group, "old", new AbortController().signal);
    expect(listObjectsMock).toHaveBeenCalledTimes(2);
  });
});

test("simple-display fallback excludes table/view types and retains routine identity", async () => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    const schema: TreeNode = { ...group, id: "conn-1:app:public", type: "schema" };
    listObjectsMock.mockResolvedValue([{ name: "routine", object_type: "FUNCTION", signature: "integer", schema: "public" }]);
    const result = await store.searchSidebarObjects(schema, "routine", controller.signal);
    expect(result[0]).toMatchObject({ type: "function", objectName: "routine", signature: "integer" });
    expect(listObjectsMock.mock.calls[0][3]).not.toEqual(expect.arrayContaining(["TABLE"]));
    expect(listObjectsMock.mock.calls[0][3]).not.toEqual(expect.arrayContaining(["VIEW"]));
  });
});

test("remote fallback never reconnects an offline datasource", async () => {
  await withRemoteSearchFixture(async (store, group, controller) => {
    store.connectedIds.delete("conn-1");
    expect(await store.searchSidebarObjects(group, "routine", controller.signal)).toEqual([]);
    expect(listObjectsMock).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  loadSchemaCacheMock.mockReset();
  saveSchemaCacheMock.mockReset();
  deleteSchemaCachePrefixMock.mockReset();
  saveConnectionsMock.mockReset();
  listTablesMock.mockReset();
  listObjectsMock.mockReset();
  cancelQueryMock.mockClear();
  checkConnectionHealthMock.mockReset();
  persistedCache.clear();
  loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => persistedCache.get(cacheKey) ?? null);
  saveSchemaCacheMock.mockImplementation(async (cacheKey: string, payload: unknown) => {
    persistedCache.set(cacheKey, payload);
  });
  deleteSchemaCachePrefixMock.mockImplementation(async (prefix: string) => {
    for (const cacheKey of persistedCache.keys()) {
      if (cacheKey === prefix || cacheKey.startsWith(prefix)) persistedCache.delete(cacheKey);
    }
  });
  saveConnectionsMock.mockResolvedValue(undefined);
});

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

function conn(id: string): ConnectionConfig {
  return {
    id,
    name: id,
    db_type: "postgres",
    host: "localhost",
    port: 5432,
    username: "postgres",
    password: "",
  };
}

function connectionNodeWithDatabases(...databases: string[]): TreeNode {
  return {
    id: "conn-1",
    label: "conn-1",
    type: "connection",
    connectionId: "conn-1",
    isExpanded: true,
    children: databases.map((database) => ({ id: "conn-1:" + database, label: database, type: "database", connectionId: "conn-1", database })),
  };
}

function connectionNodeWithTableGroups(...databases: string[]): { root: TreeNode; groups: Record<string, TreeNode> } {
  const groups: Record<string, TreeNode> = {};
  const root: TreeNode = {
    id: "conn-1",
    label: "conn-1",
    type: "connection",
    connectionId: "conn-1",
    isExpanded: true,
    children: databases.map((database) => {
      const group: TreeNode = {
        id: `conn-1:${database}:public:__tables`,
        label: "tree.tables",
        type: "group-tables",
        connectionId: "conn-1",
        database,
        schema: "public",
        isExpanded: true,
        children: [],
      };
      groups[database] = group;
      return {
        id: `conn-1:${database}`,
        label: database,
        type: "database",
        connectionId: "conn-1",
        database,
        isExpanded: true,
        children: [
          {
            id: `conn-1:${database}:public`,
            label: "public",
            type: "schema",
            connectionId: "conn-1",
            database,
            schema: "public",
            isExpanded: true,
            children: [group],
          },
        ],
      } satisfies TreeNode;
    }),
  };
  return { root, groups };
}

function indexEnvelope(entries: Array<{ name: string; tableType: string; schema?: string }>, cachedAt = Date.now()) {
  return encodeSchemaTreeCache<TreeNode[]>([], cachedAt, {
    // Version 4 keeps schema-less scopes unattributed (the stamped database
    // name duplicated flat-engine tables in the search merge).
    version: 4,
    complete: true,
    indexedAt: new Date(cachedAt).toISOString(),
    entries,
  });
}

function manifestScope(cacheKey: string, parentNodeId: string, overrides: Partial<TableSearchIndexManifestEntry> = {}): TableSearchIndexManifestEntry {
  return {
    cacheKey,
    parentNodeId,
    connectionId: "conn-1",
    database: "app",
    nodeType: "group-tables",
    ...overrides,
  };
}

test("Oracle local table search skips cached owners excluded by the service schema selection", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ ...conn("conn-1"), db_type: "oracle", database: "SALES_PDB", visible_schemas: { SALES_PDB: ["SALES"] } });
    const manifest = ["SALES", "sales", "ARCHIVE"].map((owner) => manifestScope(`conn-1:${owner}:index`, `conn-1:${owner}:__tables`, { database: owner, schema: owner }));
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest(manifest));
    for (const scope of manifest) persistedCache.set(scope.cacheKey, indexEnvelope([{ name: "ORDERS", tableType: "TABLE", schema: scope.schema }]));

    const scopes = await store.loadSidebarTableSearchIndexScopes();
    assert.deepEqual(
      loadSchemaCacheMock.mock.calls.map(([key]) => key),
      [MANIFEST_CACHE_KEY, "conn-1:SALES:index"],
    );
    assert.deepEqual(
      scopes.map(({ scope, entries }) => [scope.schema, entries[0]?.name]),
      [["SALES", "ORDERS"]],
    );
    assert.equal(listTablesMock.mock.calls.length, 0);
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);

    store.getConfig("conn-1")!.visible_schemas = { SALES_PDB: [] };
    assert.deepEqual(await store.loadSidebarTableSearchIndexScopes(), []);
    store.getConfig("conn-1")!.visible_schemas = undefined;
    assert.equal((await store.loadSidebarTableSearchIndexScopes()).length, 3);
  } finally {
    restoreStorage();
  }
});

test("a stale Oracle branch cannot backfill or rebuild an index for a hidden owner", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ ...conn("conn-1"), db_type: "oracle", visible_schemas: { "": ["SALES"] } });
    const old: TreeNode = { id: "conn-1:ARCHIVE:ARCHIVE", type: "schema", label: "ARCHIVE", connectionId: "conn-1", database: "ARCHIVE", schema: "ARCHIVE", children: [] };
    store.treeNodes = [{ id: "conn-1", label: "demo", type: "connection", connectionId: "conn-1", children: [old] }];

    assert.equal(await store.loadSidebarTableSearchIndex(old.id), null);
    assert.equal(await store.ensureSidebarTableSearchIndex(old.id, "ORDERS", undefined, { refresh: true }), null);
    assert.equal(await store.refreshSidebarTableSearchIndex(old.id), null);
    assert.equal(loadSchemaCacheMock.mock.calls.length, 0);
    assert.equal(listTablesMock.mock.calls.length, 0);
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("changing Oracle visibility during a cache read does not publish an older owner", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ ...conn("conn-1"), db_type: "oracle", database: "PDB", visible_schemas: { PDB: ["OPS"] } });
    const manifest = [manifestScope("old", "conn-1:OPS:__tables", { database: "OPS" }), manifestScope("next", "conn-1:PUBLIC:__tables", { database: "PUBLIC" })];
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest(manifest));
    persistedCache.set("old", indexEnvelope([{ name: "LEDGER", tableType: "TABLE" }]));
    loadSchemaCacheMock.mockImplementation(async (key: string) => {
      if (key === "old") store.getConfig("conn-1")!.visible_schemas = { PDB: [] };
      return persistedCache.get(key) ?? null;
    });

    assert.deepEqual(await store.loadSidebarTableSearchIndexScopes(), []);
    assert.deepEqual(
      loadSchemaCacheMock.mock.calls.map(([key]) => key),
      [MANIFEST_CACHE_KEY, "old"],
    );
    store.getConfig("conn-1")!.visible_schemas = { PDB: ["OPS", "PUBLIC"] };
    assert.equal((await store.loadSidebarTableSearchIndexScopes((scope) => scope.database === "OPS")).length, 1);
    assert.equal(saveSchemaCacheMock.mock.calls.length, 0);
    assert.equal(deleteSchemaCachePrefixMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("table indexes respect each database's schema checkboxes and legacy root filters", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ ...conn("conn-1"), db_type: "oracle", database: "PDB", visible_databases: ["HR"], visible_database_patterns: ["LOG%"] });
    store.addEphemeralConnection({ ...conn("conn-2"), visible_schemas: { app: ["public"], audit: [] } });
    const scopes = [
      ...["HR", "LOGS", "HIDDEN"].map((schema) => manifestScope(schema, schema, { database: schema, schema })),
      ...["app", "audit", "other"].flatMap((database) => ["public", "hidden"].map((schema) => manifestScope(database + schema, database + schema, { connectionId: "conn-2", database, schema }))),
    ];
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest(scopes));
    for (const scope of scopes) persistedCache.set(scope.cacheKey, indexEnvelope([{ name: "orders", tableType: "TABLE", schema: scope.schema }]));

    const result = await store.loadSidebarTableSearchIndexScopes();
    assert.deepEqual(
      result.map(({ scope }) => scope.cacheKey),
      ["HR", "LOGS", "apppublic", "otherpublic", "otherhidden"],
    );
    assert.deepEqual(
      loadSchemaCacheMock.mock.calls.map(([key]) => key),
      [MANIFEST_CACHE_KEY, "HR", "LOGS", "apppublic", "otherpublic", "otherhidden"],
    );
    store.getConfig("conn-1")!.visible_schemas = { PDB: ["HIDDEN"] };
    const oracle = await store.loadSidebarTableSearchIndexScopes((scope) => scope.connectionId === "conn-1");
    assert.deepEqual(
      oracle.map(({ scope }) => scope.cacheKey),
      ["HIDDEN"],
    );
  } finally {
    restoreStorage();
  }
});

test("an Oracle schema hidden during index building is neither saved nor published", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ ...conn("conn-1"), db_type: "oracle", database: "PDB", visible_schemas: { PDB: ["SALES"] } });
    const node: TreeNode = { id: "conn-1:SALES:SALES", type: "schema", label: "SALES", connectionId: "conn-1", database: "SALES", schema: "SALES", children: [] };
    store.treeNodes = [{ id: "conn-1", label: "demo", type: "connection", connectionId: "conn-1", children: [node] }];
    let resume!: () => void;
    const hold = new Promise<void>((resolve) => {
      resume = resolve;
    });
    listTablesMock.mockImplementation(async () => {
      await hold;
      return [{ name: "STALE_ORDERS", table_type: "TABLE" }];
    });
    const pending = store.refreshSidebarTableSearchIndex(node.id);
    await vi.waitFor(() => expect(listTablesMock).toHaveBeenCalledOnce());
    store.getConfig("conn-1")!.visible_schemas = { PDB: ["ARCHIVE"] };
    resume();
    assert.deepEqual(await pending, []);
    assert.equal(saveSchemaCacheMock.mock.calls.length, 0);
    assert.equal(persistedCache.has(MANIFEST_CACHE_KEY), false);
  } finally {
    restoreStorage();
  }
});

test("loadSidebarTableSearchIndexScopes reads only the local schema cache", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const cacheKey = "conn-1:app:__tables:index";
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest([manifestScope(cacheKey, "conn-1:app:__tables")]));
    persistedCache.set(cacheKey, indexEnvelope([{ name: "orders", tableType: "TABLE" }]));

    const scopes = await store.loadSidebarTableSearchIndexScopes();

    assert.equal(scopes.length, 1);
    assert.deepEqual(
      scopes[0]?.entries.map((entry) => [entry.name, entry.table_type]),
      [["orders", "TABLE"]],
    );
    assert.equal(listTablesMock.mock.calls.length, 0);
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);
    assert.deepEqual([...new Set(loadSchemaCacheMock.mock.calls.map(([key]) => key))].sort(), [MANIFEST_CACHE_KEY, cacheKey].sort());
  } finally {
    restoreStorage();
  }
});

test("a stale but complete local index is still readable", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const cacheKey = "conn-1:app:__tables:index";
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest([manifestScope(cacheKey, "conn-1:app:__tables")]));
    persistedCache.set(cacheKey, indexEnvelope([{ name: "orders", tableType: "TABLE" }], Date.now() - 60 * 60 * 1000));

    const scopes = await store.loadSidebarTableSearchIndexScopes();

    assert.deepEqual(
      scopes[0]?.entries.map((entry) => entry.name),
      ["orders"],
    );
    assert.equal(listTablesMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("concurrent reads of the same index cache key hit the storage once", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push(connectionNodeWithDatabases("app"));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY) return null;
      await gate;
      return indexEnvelope([{ name: "orders", tableType: "TABLE" }]);
    });

    const pending = Promise.all([store.loadSidebarTableSearchIndex("conn-1:app"), store.loadSidebarTableSearchIndex("conn-1:app")]);
    await vi.waitFor(() => {
      assert.equal(loadSchemaCacheMock.mock.calls.filter(([key]) => key !== MANIFEST_CACHE_KEY).length, 1);
    });
    release();
    const [first, second] = await pending;

    assert.deepEqual(
      first?.map((entry) => entry.name),
      ["orders"],
    );
    assert.deepEqual(
      second?.map((entry) => entry.name),
      ["orders"],
    );
    assert.equal(loadSchemaCacheMock.mock.calls.filter(([key]) => key !== MANIFEST_CACHE_KEY).length, 1);
    assert.equal(listTablesMock.mock.calls.length, 0);
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("bounds in-memory regex indexes while keeping persisted scopes reloadable", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const scopes = Array.from({ length: 33 }, (_, index) => manifestScope(`index-${index}`, `parent-${index}`, { database: `db-${index}` }));
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest(scopes));
    for (let index = 0; index < scopes.length; index += 1) {
      persistedCache.set(`index-${index}`, indexEnvelope([{ name: `table_${index}`, tableType: "TABLE" }]));
    }

    assert.equal((await store.loadSidebarTableSearchIndexScopes()).length, 33);
    loadSchemaCacheMock.mockClear();

    // Iterating again from the oldest scope reloads each persisted entry because
    // only the most recent 32 indexes are kept in memory.
    assert.equal((await store.loadSidebarTableSearchIndexScopes()).length, 33);
    assert.equal(loadSchemaCacheMock.mock.calls.length, 33);
  } finally {
    restoreStorage();
  }
});

test("resolves the index parent by composite identity when ids collide", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push({
      id: "conn-1",
      label: "conn-1",
      type: "connection",
      connectionId: "conn-1",
      isExpanded: true,
      children: [
        { id: "conn-1:a:b", label: "a:b", type: "database", connectionId: "conn-1", database: "a:b", children: [] },
        {
          id: "conn-1:a",
          label: "a",
          type: "database",
          connectionId: "conn-1",
          database: "a",
          children: [{ id: "conn-1:a:b", label: "b", type: "schema", connectionId: "conn-1", database: "a", schema: "b", children: [] }],
        },
      ],
    });
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY) return null;
      return indexEnvelope([{ name: "only_schema_table", tableType: "TABLE" }]);
    });

    const entries = await store.loadSidebarTableSearchIndex("conn-1:a:b", { connectionId: "conn-1", database: "a", schema: "b", nodeType: "schema" });

    assert.deepEqual(
      entries?.map((entry) => entry.name),
      ["only_schema_table"],
    );
    // The registered manifest path must point into the database a -> schema b
    // branch, not at the same-id database "a:b" node.
    const scopes = await store.loadSidebarTableSearchIndexScopes();
    assert.equal(scopes.length, 1);
    assert.deepEqual(
      scopes[0]?.scope.path?.map((node) => node.id),
      ["conn-1", "conn-1:a", "conn-1:a:b"],
    );
    assert.deepEqual(
      scopes[0]?.scope.path?.map((node) => node.type),
      ["connection", "database", "schema"],
    );
  } finally {
    restoreStorage();
  }
});

test("a composite identity with no matching node reads nothing", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push({
      id: "conn-1",
      label: "conn-1",
      type: "connection",
      connectionId: "conn-1",
      isExpanded: true,
      children: [{ id: "conn-1:a:b", label: "a:b", type: "database", connectionId: "conn-1", database: "a:b", children: [] }],
    });

    const entries = await store.loadSidebarTableSearchIndex("conn-1:a:b", { connectionId: "conn-1", database: "a", schema: "b", nodeType: "schema" });

    assert.equal(entries, null);
    assert.equal(loadSchemaCacheMock.mock.calls.length, 0);
    assert.equal(listTablesMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("catalog-scoped indexes remain distinct when database names match", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const hiveDatabase: TreeNode = { id: "conn-1:doris-catalog:hive:sales", label: "sales", type: "database", connectionId: "conn-1", catalog: "hive", database: "sales", children: [] };
    const icebergDatabase: TreeNode = { id: "conn-1:doris-catalog:iceberg:sales", label: "sales", type: "database", connectionId: "conn-1", catalog: "iceberg", database: "sales", children: [] };
    store.treeNodes.push({
      id: "conn-1",
      label: "conn-1",
      type: "connection",
      connectionId: "conn-1",
      children: [
        { id: "conn-1:doris-catalog:hive", label: "hive", type: "doris-catalog", connectionId: "conn-1", catalog: "hive", children: [hiveDatabase] },
        { id: "conn-1:doris-catalog:iceberg", label: "iceberg", type: "doris-catalog", connectionId: "conn-1", catalog: "iceberg", children: [icebergDatabase] },
      ],
    });
    let indexReadCount = 0;
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY) return null;
      indexReadCount += 1;
      return indexEnvelope([{ name: indexReadCount === 1 ? "hive_orders" : "iceberg_orders", tableType: "TABLE" }]);
    });

    const hiveEntries = await store.loadSidebarTableSearchIndex(hiveDatabase.id, { connectionId: "conn-1", database: "sales", catalog: "hive", nodeType: "database" });
    const icebergEntries = await store.loadSidebarTableSearchIndex(icebergDatabase.id, { connectionId: "conn-1", database: "sales", catalog: "iceberg", nodeType: "database" });
    const scopes = await store.loadSidebarTableSearchIndexScopes();

    assert.deepEqual(
      hiveEntries?.map((entry) => entry.name),
      ["hive_orders"],
    );
    assert.deepEqual(
      icebergEntries?.map((entry) => entry.name),
      ["iceberg_orders"],
    );
    assert.equal(indexReadCount, 2);
    assert.deepEqual(scopes.map(({ scope }) => scope.catalog).sort(), ["hive", "iceberg"]);
    assert.equal(new Set(scopes.map(({ scope }) => scope.cacheKey)).size, 2);
  } finally {
    restoreStorage();
  }
});

test("registering a catalog-scoped index replaces its legacy manifest entry", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const database: TreeNode = { id: "conn-1:doris-catalog:hive:sales", label: "sales", type: "database", connectionId: "conn-1", catalog: "hive", database: "sales", children: [] };
    store.treeNodes.push({
      id: "conn-1",
      label: "conn-1",
      type: "connection",
      connectionId: "conn-1",
      children: [{ id: "conn-1:doris-catalog:hive", label: "hive", type: "doris-catalog", connectionId: "conn-1", catalog: "hive", children: [database] }],
    });
    const legacyCacheKey = "conn-1:sales:objects-grouped-v8:table-search-index-v1";
    persistedCache.set(
      MANIFEST_CACHE_KEY,
      encodeTableSearchIndexManifest([
        manifestScope(legacyCacheKey, database.id, {
          database: "sales",
          catalog: "hive",
          nodeType: "database",
        }),
      ]),
    );
    persistedCache.set(legacyCacheKey, indexEnvelope([{ name: "stale_orders", tableType: "TABLE" }]));
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY || cacheKey === legacyCacheKey) return persistedCache.get(cacheKey) ?? null;
      return indexEnvelope([{ name: "fresh_orders", tableType: "TABLE" }]);
    });

    const entries = await store.loadSidebarTableSearchIndex(database.id, { connectionId: "conn-1", database: "sales", catalog: "hive", nodeType: "database" });
    const scopes = await store.loadSidebarTableSearchIndexScopes();

    assert.deepEqual(
      entries?.map((entry) => entry.name),
      ["fresh_orders"],
    );
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0]?.scope.catalog, "hive");
    assert.notEqual(scopes[0]?.scope.cacheKey, legacyCacheKey);
    assert.deepEqual(
      scopes[0]?.entries.map((entry) => entry.name),
      ["fresh_orders"],
    );
  } finally {
    restoreStorage();
  }
});

test("concurrent scope registrations keep every manifest entry", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push(connectionNodeWithDatabases("db1", "db2"));
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY) return null;
      return indexEnvelope([{ name: "orders", tableType: "TABLE" }]);
    });

    await Promise.all([store.loadSidebarTableSearchIndex("conn-1:db1"), store.loadSidebarTableSearchIndex("conn-1:db2")]);
    const scopes = await store.loadSidebarTableSearchIndexScopes();

    assert.deepEqual(scopes.map(({ scope }) => scope.parentNodeId).sort(), ["conn-1:db1", "conn-1:db2"]);
    const manifestSaves = saveSchemaCacheMock.mock.calls.filter(([key]) => key === MANIFEST_CACHE_KEY);
    const lastPayload = manifestSaves.at(-1)?.[1] as { scopes: Array<{ parentNodeId: string }> };
    assert.equal(lastPayload?.scopes.length, 2);
    assert.equal(listTablesMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("an index without a complete table index never registers a manifest scope", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push(connectionNodeWithDatabases("app"));
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY) return null;
      return encodeSchemaTreeCache<TreeNode[]>([], Date.now());
    });

    const entries = await store.loadSidebarTableSearchIndex("conn-1:app");

    assert.equal(entries, null);
    assert.equal(saveSchemaCacheMock.mock.calls.filter(([key]) => key === MANIFEST_CACHE_KEY).length, 0);
    assert.equal(listTablesMock.mock.calls.length, 0);
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("refreshSidebarTableSearchIndex is the only path that paginates listTables", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push(connectionNodeWithDatabases("app"));
    const all = Array.from({ length: 501 }, (_, index) => ({ name: "t" + index, table_type: "TABLE" }));
    listTablesMock.mockImplementation(async (_connectionId: string, _database: string, _schema: string, _filter: unknown, limit: number, offset: number) => all.slice(offset, offset + limit));

    const entries = await store.refreshSidebarTableSearchIndex("conn-1:app");

    assert.equal(entries.length, 501);
    const calls = listTablesMock.mock.calls as Array<[string, string, string, unknown, number, number]>;
    const pageSize = calls[0]?.[4];
    assert.ok(typeof pageSize === "number" && pageSize > 0);
    assert.deepEqual(
      calls.map((call) => call[5]),
      Array.from({ length: calls.length }, (_, index) => index * pageSize),
    );
    assert.equal(calls.length, Math.ceil(501 / pageSize));
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);

    const scopes = await store.loadSidebarTableSearchIndexScopes();
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0]?.entries.length, 501);
  } finally {
    restoreStorage();
  }
});

test("global and per-database searches share one build, then reuse memory and persisted indexes", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.connectedIds.add("conn-1");
    const { root, groups } = connectionNodeWithTableGroups("app");
    store.treeNodes.push(root);
    // Indexed rows carry the schema that owns them, so a `schema.table` query can be
    // answered from the persisted index without falling back to `parent_schema`.
    const rows = Array.from({ length: 501 }, (_, index) => ({ name: `table_${index}`, table_type: "TABLE", schema: "public" }));
    listTablesMock.mockImplementation(async (_connectionId: string, _database: string, _schema: string, _filter: unknown, limit: number, offset: number) => rows.slice(offset, offset + limit));
    const global = store.ensureSidebarTableSearchIndex(groups.app.id, "t", undefined, { connectedOnly: true });
    const local = store.ensureSidebarTableSearchIndex(groups.app.id, "table");
    expect(await global).toEqual(rows);
    expect(await local).toEqual(rows);
    const buildRequests = listTablesMock.mock.calls.length;
    const cacheReads = loadSchemaCacheMock.mock.calls.length;
    expect(buildRequests).toBe(Math.ceil(rows.length / listTablesMock.mock.calls[0][4]));
    for (const query of ["ta", "table_500", "missing", "table"]) {
      expect(await store.ensureSidebarTableSearchIndex(groups.app.id, query)).toEqual(rows);
    }
    expect(listTablesMock).toHaveBeenCalledTimes(buildRequests);
    expect(loadSchemaCacheMock).toHaveBeenCalledTimes(cacheReads);
    expect(groups.app.children).toEqual([]);

    setActivePinia(createPinia());
    const restarted = useConnectionStore();
    restarted.addEphemeralConnection(conn("conn-1"));
    restarted.treeNodes.push(connectionNodeWithTableGroups("app").root);
    expect(await restarted.ensureSidebarTableSearchIndex(groups.app.id, "table_500", undefined, { connectedOnly: true })).toEqual(rows);
    expect(listTablesMock).toHaveBeenCalledTimes(buildRequests);
  } finally {
    restoreStorage();
  }
});

test("global search never builds an index for a disconnected datasource", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.connectedIds.delete("conn-1");
    const { root, groups } = connectionNodeWithTableGroups("app");
    store.treeNodes.push(root);
    expect(await store.ensureSidebarTableSearchIndex(groups.app.id, "table", undefined, { connectedOnly: true })).toBeNull();
    expect(listTablesMock).not.toHaveBeenCalled();
    expect(checkConnectionHealthMock).not.toHaveBeenCalled();
  } finally {
    restoreStorage();
  }
});

test("keeps a completed index in memory when persistence is unavailable", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app");
    store.treeNodes.push(root);
    const rows = [{ name: "orders", table_type: "TABLE", schema: "public" }];
    listTablesMock.mockResolvedValue(rows);
    saveSchemaCacheMock.mockRejectedValue(new Error("disk full"));
    expect(await store.ensureSidebarTableSearchIndex(groups.app.id, "ord")).toEqual(rows);
    expect(await store.ensureSidebarTableSearchIndex(groups.app.id, "orders")).toEqual(rows);
    expect(listTablesMock).toHaveBeenCalledTimes(1);
  } finally {
    restoreStorage();
  }
});

test.each(["group-views", "group-materialized-views"] as const)("indexes and invalidates %s independently from tables", async (nodeType) => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app");
    const views: TreeNode = { ...groups.app, id: `${groups.app.id}:views`, type: nodeType };
    root.children![0].children!.push(views);
    store.treeNodes.push(root);
    listTablesMock.mockResolvedValue([{ name: "orders_view", table_type: nodeType === "group-views" ? "VIEW" : "MATERIALIZED_VIEW" }]);
    const indexed = await store.ensureSidebarTableSearchIndex(views.id, "orders");
    expect(indexed?.[0].name).toBe("orders_view");
    expect(listTablesMock.mock.calls[0][6]).toEqual([nodeType === "group-views" ? "VIEW" : "MATERIALIZED_VIEW"]);
    await store.refreshTreeNode(views);
    expect(await store.loadSidebarTableSearchIndex(views.id)).toBeNull();
  } finally {
    restoreStorage();
  }
});

test("refresh invalidates a first build before it has registered a persisted scope", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app");
    store.treeNodes.push(root);
    let finishOld!: (rows: Array<{ name: string; table_type: string }>) => void;
    const fresh = [{ name: "renamed_orders", table_type: "TABLE", schema: "public" }];
    listTablesMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockResolvedValue(fresh);
    const oldBuild = store.ensureSidebarTableSearchIndex(groups.app.id, "ord");
    await vi.waitFor(() => expect(listTablesMock).toHaveBeenCalledTimes(1));
    await store.refreshTreeNode(groups.app);
    const replacement = await store.ensureSidebarTableSearchIndex(groups.app.id, "renamed");
    finishOld([{ name: "old_orders", table_type: "TABLE" }]);
    expect(await oldBuild).toEqual([]);
    expect(replacement).toEqual(fresh);
    expect(await store.loadSidebarTableSearchIndex(groups.app.id)).toEqual(fresh);
  } finally {
    restoreStorage();
  }
});

test("build deduplication distinguishes identical node ids in different catalogs", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app");
    const first = { ...groups.app, catalog: "hive" };
    const second = { ...groups.app, catalog: "iceberg" };
    root.children = [first, second];
    store.treeNodes.push(root);
    listTablesMock.mockImplementation(async (...args: unknown[]) => [{ name: `${args[7]}_orders`, table_type: "TABLE" }]);
    const results = await Promise.all([first, second].map((node) => store.ensureSidebarTableSearchIndex(node.id, "orders", { connectionId: "conn-1", database: "app", schema: "public", catalog: node.catalog, nodeType: node.type })));
    expect(results.map((entries) => entries?.[0].name)).toEqual(["hive_orders", "iceberg_orders"]);
    expect(listTablesMock).toHaveBeenCalledTimes(2);
    await store.refreshTreeNode(first);
    const identity = { connectionId: "conn-1", database: "app", schema: "public", nodeType: first.type };
    expect(await store.loadSidebarTableSearchIndex(first.id, { ...identity, catalog: first.catalog })).toBeNull();
    expect(await store.loadSidebarTableSearchIndex(second.id, { ...identity, catalog: second.catalog })).toEqual(results[1]);
  } finally {
    restoreStorage();
  }
});

test("updating a connection invalidates its in-memory index and manifest scopes", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    store.treeNodes.push(connectionNodeWithDatabases("app"));
    let indexName = "old_orders";
    loadSchemaCacheMock.mockImplementation(async (cacheKey: string) => {
      if (cacheKey === MANIFEST_CACHE_KEY) return persistedCache.get(cacheKey) ?? null;
      return indexEnvelope([{ name: indexName, tableType: "TABLE" }]);
    });

    const initialEntries = await store.loadSidebarTableSearchIndex("conn-1:app");
    assert.deepEqual(
      initialEntries?.map((entry) => entry.name),
      ["old_orders"],
    );

    await store.updateConnection({ ...conn("conn-1"), host: "replacement.example.com" });

    assert.deepEqual(await store.loadSidebarTableSearchIndexScopes(), []);
    const manifestSavesAfterUpdate = saveSchemaCacheMock.mock.calls.filter(([key]) => key === MANIFEST_CACHE_KEY);
    const clearedManifest = manifestSavesAfterUpdate.at(-1)?.[1] as { scopes: unknown[] };
    assert.deepEqual(clearedManifest?.scopes, []);
    store.treeNodes = [connectionNodeWithDatabases("app")];
    indexName = "new_orders";
    const refreshedEntries = await store.loadSidebarTableSearchIndex("conn-1:app");
    assert.deepEqual(
      refreshedEntries?.map((entry) => entry.name),
      ["new_orders"],
    );
    const manifestSaves = saveSchemaCacheMock.mock.calls.filter(([key]) => key === MANIFEST_CACHE_KEY);
    const lastPayload = manifestSaves.at(-1)?.[1] as { scopes: unknown[] };
    assert.equal(lastPayload?.scopes.length, 1);
    assert.equal(listTablesMock.mock.calls.length, 0);
    assert.equal(checkConnectionHealthMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});

test("refreshing a table group invalidates only its local index across rename and delete", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app", "audit");
    store.treeNodes.push(root);
    const tables = new Map<string, Array<{ name: string; table_type: string }>>([
      ["app", [{ name: "old_orders", table_type: "TABLE" }]],
      ["audit", [{ name: "audit_log", table_type: "TABLE" }]],
    ]);
    listTablesMock.mockImplementation(async (_connectionId: string, database: string, _schema: string, _filter: unknown, limit = 500, offset = 0) => (tables.get(database) ?? []).slice(offset, offset + limit));

    await store.refreshSidebarTableSearchIndex(groups.app!.id);
    await store.refreshSidebarTableSearchIndex(groups.audit!.id);
    store.setSidebarTableSearchQuery(groups.app!.id, "orders");

    tables.set("app", [{ name: "renamed_orders", table_type: "TABLE" }]);
    await store.refreshTreeNode(groups.app!);

    assert.deepEqual(
      groups.app!.children?.map((node) => node.label),
      ["renamed_orders"],
    );
    assert.equal(await store.loadSidebarTableSearchIndex(groups.app!.id), null);
    assert.deepEqual(
      (await store.loadSidebarTableSearchIndex(groups.audit!.id))?.map((entry) => entry.name),
      ["audit_log"],
    );
    assert.deepEqual(
      store.sidebarTableSearchIndexInvalidation.scopes.map((scope) => scope.parentNodeId),
      [groups.app!.id],
    );

    assert.deepEqual(
      (await store.refreshSidebarTableSearchIndex(groups.app!.id)).map((entry) => entry.name),
      ["renamed_orders"],
    );
    tables.set("app", []);
    await store.refreshTreeNode(groups.app!);
    assert.deepEqual(await store.refreshSidebarTableSearchIndex(groups.app!.id), []);
    assert.equal(
      (await store.loadSidebarTableSearchIndex(groups.app!.id))?.some((entry) => entry.name === "renamed_orders"),
      false,
    );
    assert.deepEqual(
      (await store.loadSidebarTableSearchIndex(groups.audit!.id))?.map((entry) => entry.name),
      ["audit_log"],
    );
  } finally {
    restoreStorage();
  }
});

test("a table refresh prevents an older in-flight index build from restoring stale names", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app");
    store.treeNodes.push(root);
    store.setSidebarTableSearchQuery(groups.app!.id, "orders");
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let callCount = 0;
    listTablesMock.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        await staleGate;
        return [{ name: "stale_orders", table_type: "TABLE" }];
      }
      return [{ name: "fresh_orders", table_type: "TABLE" }];
    });

    const staleBuild = store.refreshSidebarTableSearchIndex(groups.app!.id);
    await vi.waitFor(() => assert.equal(callCount, 1));
    await store.refreshTreeNode(groups.app!);
    releaseStale();

    assert.deepEqual(await staleBuild, []);
    assert.deepEqual(
      groups.app!.children?.map((node) => node.label),
      ["fresh_orders"],
    );
    assert.equal(await store.loadSidebarTableSearchIndex(groups.app!.id), null);
    const invalidatedCacheKey = deleteSchemaCachePrefixMock.mock.calls.at(-1)?.[0];
    assert.ok(typeof invalidatedCacheKey === "string");
    assert.equal(persistedCache.has(invalidatedCacheKey), false);
  } finally {
    restoreStorage();
  }
});

test("stale index persistence cannot delete a replacement built after refresh", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection(conn("conn-1"));
    const { root, groups } = connectionNodeWithTableGroups("app");
    store.treeNodes.push(root);
    store.setSidebarTableSearchQuery(groups.app!.id, "orders");

    let listCallCount = 0;
    listTablesMock.mockImplementation(async () => {
      listCallCount += 1;
      return [{ name: listCallCount === 1 ? "stale_orders" : "fresh_orders", table_type: "TABLE" }];
    });

    let releaseStaleSave!: () => void;
    let markStaleSaveStarted!: () => void;
    const staleSaveStarted = new Promise<void>((resolve) => {
      markStaleSaveStarted = resolve;
    });
    const staleSaveGate = new Promise<void>((resolve) => {
      releaseStaleSave = resolve;
    });
    let indexSaveCount = 0;
    let indexCacheKey = "";
    saveSchemaCacheMock.mockImplementation(async (cacheKey: string, payload: unknown) => {
      if (cacheKey !== MANIFEST_CACHE_KEY) {
        indexCacheKey = cacheKey;
        indexSaveCount += 1;
        if (indexSaveCount === 1) {
          markStaleSaveStarted();
          await staleSaveGate;
        }
      }
      persistedCache.set(cacheKey, payload);
    });

    const staleBuild = store.refreshSidebarTableSearchIndex(groups.app!.id);
    await staleSaveStarted;
    const treeRefresh = store.refreshTreeNode(groups.app!);
    await vi.waitFor(() => assert.ok(listCallCount >= 2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const freshBuild = store.refreshSidebarTableSearchIndex(groups.app!.id);

    releaseStaleSave();
    assert.deepEqual(await staleBuild, []);
    await treeRefresh;
    assert.deepEqual(
      (await freshBuild).map((entry) => entry.name),
      ["fresh_orders"],
    );

    assert.ok(indexCacheKey);
    const persisted = decodeSchemaTreeCache<TreeNode[]>(persistedCache.get(indexCacheKey));
    assert.deepEqual(
      persisted?.tableSearchIndex?.entries.map((entry) => entry.name),
      ["fresh_orders"],
    );
  } finally {
    restoreStorage();
  }
});

test("a database-wide SQL Server index serves only entries from selected schemas", async () => {
  const restoreStorage = installMemoryStorage();
  try {
    setActivePinia(createPinia());
    const store = useConnectionStore();
    store.addEphemeralConnection({ ...conn("conn-1"), db_type: "sqlserver", visible_schemas: { app: ["dbo"] } });
    const scope = manifestScope("mixed", "conn-1:app", { nodeType: "database" });
    persistedCache.set(MANIFEST_CACHE_KEY, encodeTableSearchIndexManifest([scope]));
    persistedCache.set(
      "mixed",
      indexEnvelope([
        { name: "orders", tableType: "TABLE", schema: "dbo" },
        { name: "orders", tableType: "TABLE", schema: "archive" },
        { name: "unattributed", tableType: "TABLE" },
      ]),
    );

    store.getConfig("conn-1")!.visible_schemas = { app: [] };
    assert.deepEqual(await store.loadSidebarTableSearchIndexScopes(), []);
    assert.equal(loadSchemaCacheMock.mock.calls.length, 1);
    store.getConfig("conn-1")!.visible_schemas = { app: ["dbo"] };
    const selected = await store.loadSidebarTableSearchIndexScopes();
    assert.deepEqual(
      selected[0]?.entries.map((row) => row.schema),
      ["dbo"],
    );
    store.getConfig("conn-1")!.visible_schemas = { app: ["archive"] };
    const restored = await store.loadSidebarTableSearchIndexScopes();
    assert.deepEqual(
      restored[0]?.entries.map((row) => row.schema),
      ["archive"],
    );
    store.getConfig("conn-1")!.visible_schemas = undefined;
    const unfiltered = await store.loadSidebarTableSearchIndexScopes();
    assert.equal(unfiltered[0]?.entries.length, 3);
    assert.equal(loadSchemaCacheMock.mock.calls.length, 2);
    assert.equal(saveSchemaCacheMock.mock.calls.length, 0);
  } finally {
    restoreStorage();
  }
});
