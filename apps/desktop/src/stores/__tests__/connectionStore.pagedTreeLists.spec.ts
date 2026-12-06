import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

const PAGE_SIZE = 10;
const tenant = (index: number) => `tenant_${String(index).padStart(3, "0")}`;
const names = (count: number) => Array.from({ length: count }, (_, index) => tenant(index));

async function setupStore(connection: ConnectionConfig, api: Record<string, unknown>) {
  const saveSchemaCache = vi.fn().mockResolvedValue(undefined);
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSchemaCache,
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    ...api,
  }));

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const { useSettingsStore } = await import("@/stores/settingsStore");
  const settings = useSettingsStore();
  settings.desktopSettings = { ...settings.desktopSettings, sidebar_table_page_size: PAGE_SIZE };
  const store = useConnectionStore();
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  store.sidebarLayout = { groups: [], order: [{ type: "connection", id: connection.id }] };
  store.treeNodes = [{ id: connection.id, label: connection.name, type: "connection", connectionId: connection.id, isExpanded: true, children: [] }];
  return { store, saveSchemaCache };
}

const childLabels = (node: TreeNode | undefined, type: TreeNode["type"]) => (node?.children ?? []).filter((child) => child.type === type).map((child) => child.label);
const loadMoreOf = (node: TreeNode | undefined) => node?.children?.find((child) => child.type === "load-more");
const find = (nodes: TreeNode[], id: string): TreeNode | undefined => {
  for (const node of nodes) {
    if (node.id === id) return node;
    const nested = node.children && find(node.children, id);
    if (nested) return nested;
  }
  return undefined;
};

describe("connectionStore paged schema lists", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  function postgresConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
    return { id: "pg", name: "PG", db_type: "postgres", host: "127.0.0.1", port: 5432, username: "postgres", password: "", database: "app", ...overrides } as ConnectionConfig;
  }

  async function setupPostgres(schemaCount: number, overrides: Partial<ConnectionConfig> = {}) {
    const listSchemaInfos = vi.fn().mockResolvedValue(names(schemaCount).map((name) => ({ name })));
    const context = await setupStore(postgresConnection(overrides), { listSchemaInfos, listSchemas: vi.fn().mockResolvedValue(names(schemaCount)) });
    context.store.treeNodes[0].children = [{ id: "pg:app", label: "app", type: "database", connectionId: "pg", database: "app", isExpanded: true, children: [] }];
    return { ...context, listSchemaInfos, databaseNode: () => find(context.store.treeNodes, "pg:app") };
  }

  it("mounts one page of a schema-per-tenant database and keeps its other children", async () => {
    const { store, databaseNode, listSchemaInfos, saveSchemaCache } = await setupPostgres(25);

    await store.loadSchemas("pg", "app");

    expect(childLabels(databaseNode(), "schema")).toEqual(names(PAGE_SIZE));
    expect(loadMoreOf(databaseNode())?.loadMore).toMatchObject({ parentId: "pg:app", offset: PAGE_SIZE, pagedList: true });
    // PostgreSQL management nodes stay after the paged schemas.
    const extensionIndex = databaseNode()!.children!.findIndex((child) => child.type !== "schema" && child.type !== "load-more");
    expect(extensionIndex).toBeGreaterThan(PAGE_SIZE);
    expect(JSON.stringify(saveSchemaCache.mock.calls.at(-1))).not.toContain(tenant(PAGE_SIZE));

    await store.loadMoreObjectGroupChildren(loadMoreOf(databaseNode())!);
    await store.loadMoreObjectGroupChildren(loadMoreOf(databaseNode())!);

    expect(childLabels(databaseNode(), "schema")).toEqual(names(25));
    expect(loadMoreOf(databaseNode())).toBeUndefined();
    expect(databaseNode()!.children!.at(-1)?.type).not.toBe("schema");
    expect(listSchemaInfos).toHaveBeenCalledTimes(1);
  });

  it("keeps the default schema, search hits and located schemas in view", async () => {
    const { store, databaseNode } = await setupPostgres(25, { default_schema: tenant(21) });
    // Mounted past the page: the sidebar then orders the default schema first.
    const pastPage = () =>
      childLabels(databaseNode(), "schema")
        .filter((label) => !names(PAGE_SIZE).includes(label))
        .sort();
    await store.loadSchemas("pg", "app");
    expect(pastPage()).toEqual([tenant(21)]);

    await store.revealSidebarPagedSearchMatches("tenant_02", { matchMode: "contains" });
    expect(pastPage()).toEqual([tenant(20), tenant(21), tenant(22), tenant(23), tenant(24)]);

    await store.revealSidebarPagedSearchMatches("", { matchMode: "contains" });
    await store.revealPagedSchema("pg", "app", tenant(15));
    expect(pastPage()).toEqual([tenant(15), tenant(21)]);
  });

  it("loads the full list before paging a schema page restored from the tree cache", async () => {
    const { store, databaseNode, listSchemaInfos } = await setupPostgres(25);
    const page: TreeNode[] = names(PAGE_SIZE).map((name) => ({ id: `pg:app:${name}`, label: name, type: "schema", connectionId: "pg", database: "app", schema: name, children: [] }));
    databaseNode()!.children = [...page, { id: `pg:app:__load_more:${PAGE_SIZE}`, label: "tree.loadMore", type: "load-more", connectionId: "pg", loadMore: { parentId: "pg:app", offset: PAGE_SIZE, pageSize: PAGE_SIZE, pagedList: true } }];

    await store.loadMoreObjectGroupChildren(loadMoreOf(databaseNode())!);

    expect(listSchemaInfos).toHaveBeenCalledTimes(1);
    expect(childLabels(databaseNode(), "schema")).toEqual(names(20));
  });

  it("keeps a small schema list unpaged", async () => {
    const { store, databaseNode } = await setupPostgres(PAGE_SIZE);
    await store.loadSchemas("pg", "app");
    expect(childLabels(databaseNode(), "schema")).toHaveLength(PAGE_SIZE);
    expect(loadMoreOf(databaseNode())).toBeUndefined();
  });
});

describe("connectionStore paged collection and index lists", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("pages MongoDB collections after the GridFS entry and reveals one by name", async () => {
    const connection = { id: "mongo", name: "Mongo", db_type: "mongodb", host: "127.0.0.1", port: 27017, username: "", password: "", database: "" } as ConnectionConfig;
    const mongoListCollections = vi.fn().mockResolvedValue(names(25).map((name) => ({ name, kind: "collection" })));
    const { store } = await setupStore(connection, { mongoListCollections });
    store.treeNodes[0].children = [{ id: "mongo:app", label: "app", type: "mongo-db", connectionId: "mongo", database: "app", isExpanded: true, children: [] }];
    const databaseNode = () => find(store.treeNodes, "mongo:app");

    await store.loadMongoCollections("mongo", "app");
    expect(databaseNode()!.children![0].type).toBe("mongo-gridfs");
    expect(childLabels(databaseNode(), "mongo-collection")).toEqual(names(PAGE_SIZE));

    await store.revealPagedMongoCollection("mongo", "app", tenant(23));
    expect(childLabels(databaseNode(), "mongo-collection").slice(PAGE_SIZE)).toEqual([tenant(23)]);
    expect(databaseNode()!.children![0].type).toBe("mongo-gridfs");
  });

  it("pages Elasticsearch indices under the connection", async () => {
    const connection = { id: "es", name: "ES", db_type: "elasticsearch", host: "127.0.0.1", port: 9200, username: "", password: "", database: "" } as ConnectionConfig;
    const documentListCollections = vi.fn().mockResolvedValue(names(25).map((name) => ({ name, aliases: [] })));
    const { store } = await setupStore(connection, { documentListCollections });

    await store.loadElasticsearchIndices("es");
    expect(childLabels(store.treeNodes[0], "elasticsearch-index")).toEqual(names(PAGE_SIZE));

    await store.loadMoreObjectGroupChildren(loadMoreOf(store.treeNodes[0])!);
    expect(childLabels(store.treeNodes[0], "elasticsearch-index")).toEqual(names(20));
    expect(documentListCollections).toHaveBeenCalledTimes(1);
  });
});
