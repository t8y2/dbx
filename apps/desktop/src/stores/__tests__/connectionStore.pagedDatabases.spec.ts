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

function proxySqlConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return { id: "proxysql", name: "ProxySQL", db_type: "mysql", host: "127.0.0.1", port: 6033, username: "root", password: "", database: "", ...overrides } as ConnectionConfig;
}

const databaseName = (index: number) => `tenant_${String(index).padStart(3, "0")}`;

async function setupStore(databaseCount: number, overrides: Partial<ConnectionConfig> = {}) {
  const listDatabases = vi.fn().mockResolvedValue(Array.from({ length: databaseCount }, (_, index) => ({ name: databaseName(index) })));
  const saveSchemaCache = vi.fn().mockResolvedValue(undefined);
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    listDatabases,
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSchemaCache,
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
  }));

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const { useSettingsStore } = await import("@/stores/settingsStore");
  const settings = useSettingsStore();
  settings.desktopSettings = { ...settings.desktopSettings, sidebar_table_page_size: PAGE_SIZE };
  const store = useConnectionStore();
  const connection = proxySqlConnection(overrides);
  store.connections = [connection];
  store.connectedIds.add(connection.id);
  store.sidebarLayout = { groups: [], order: [{ type: "connection", id: connection.id }] };
  store.treeNodes = [{ id: connection.id, label: connection.name, type: "connection", connectionId: connection.id, isExpanded: false, children: [] }];
  return { store, connection, listDatabases, saveSchemaCache };
}

const databaseNames = (node: TreeNode | undefined) => (node?.children ?? []).filter((child) => child.type === "database").map((child) => child.database);
const loadMoreOf = (node: TreeNode | undefined) => node?.children?.find((child) => child.type === "load-more");

describe("connectionStore paged database lists", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("mounts one page of a huge database list and pages the rest in without refetching", async () => {
    const { store, connection, listDatabases, saveSchemaCache } = await setupStore(25);

    await store.loadDatabases(connection.id, { connectedOnly: true });

    expect(databaseNames(store.treeNodes[0])).toEqual(Array.from({ length: PAGE_SIZE }, (_, index) => databaseName(index)));
    expect(loadMoreOf(store.treeNodes[0])?.loadMore).toMatchObject({ parentId: connection.id, offset: PAGE_SIZE, pageSize: PAGE_SIZE });
    // The persisted tree cache holds the page, never the whole server list.
    const persisted = JSON.stringify(saveSchemaCache.mock.calls.at(-1));
    expect(persisted).toContain(databaseName(PAGE_SIZE - 1));
    expect(persisted).not.toContain(databaseName(PAGE_SIZE));

    await store.loadMoreObjectGroupChildren(loadMoreOf(store.treeNodes[0])!);
    await store.loadMoreObjectGroupChildren(loadMoreOf(store.treeNodes[0])!);

    expect(databaseNames(store.treeNodes[0])).toHaveLength(25);
    expect(loadMoreOf(store.treeNodes[0])).toBeUndefined();
    expect(listDatabases).toHaveBeenCalledTimes(1);
    // Paging is per session: the next start still restores only the first page.
    expect(JSON.stringify(saveSchemaCache.mock.calls.at(-1))).not.toContain(databaseName(PAGE_SIZE));
  });

  it("mounts hidden databases matching the sidebar search and keeps opened ones after it clears", async () => {
    const { store, connection } = await setupStore(25);
    await store.loadDatabases(connection.id, { connectedOnly: true });

    await store.revealSidebarDatabaseSearchMatches("tenant_02", { matchMode: "contains" });
    expect(databaseNames(store.treeNodes[0])).toEqual([...Array.from({ length: PAGE_SIZE }, (_, index) => databaseName(index)), "tenant_020", "tenant_021", "tenant_022", "tenant_023", "tenant_024"]);

    store.treeNodes[0].children!.find((child) => child.database === "tenant_023")!.isExpanded = true;
    await store.revealSidebarDatabaseSearchMatches("", { matchMode: "contains" });

    expect(databaseNames(store.treeNodes[0]).slice(PAGE_SIZE)).toEqual(["tenant_023"]);
    expect(loadMoreOf(store.treeNodes[0])).toBeDefined();
  });

  it("loads the full list when searching a page restored from the tree cache", async () => {
    const { store, connection, listDatabases } = await setupStore(25);
    // Restart: the sidebar shows the persisted page, the full list was never fetched.
    const page: TreeNode[] = Array.from({ length: PAGE_SIZE }, (_, index) => ({ id: `${connection.id}:${databaseName(index)}`, label: databaseName(index), type: "database", connectionId: connection.id, database: databaseName(index), children: [] }));
    store.treeNodes[0].children = [...page, { id: `${connection.id}:__load_more:${PAGE_SIZE}`, label: "tree.loadMore", type: "load-more", connectionId: connection.id, loadMore: { parentId: connection.id, offset: PAGE_SIZE, pageSize: PAGE_SIZE } }];

    await store.revealSidebarDatabaseSearchMatches("tenant_024", { matchMode: "contains" });

    expect(listDatabases).toHaveBeenCalledTimes(1);
    expect(databaseNames(store.treeNodes[0]).at(-1)).toBe("tenant_024");
    expect(databaseNames(store.treeNodes[0])).toHaveLength(PAGE_SIZE + 1);
  });

  it("keeps a list that fits in one page unpaged", async () => {
    const { store, connection } = await setupStore(PAGE_SIZE);

    await store.loadDatabases(connection.id, { connectedOnly: true });

    expect(databaseNames(store.treeNodes[0])).toHaveLength(PAGE_SIZE);
    expect(loadMoreOf(store.treeNodes[0])).toBeUndefined();
  });

  it("keeps a pinned database mounted after the search clears and after a refresh", async () => {
    const { store, connection } = await setupStore(25);
    await store.loadDatabases(connection.id, { connectedOnly: true });
    await store.revealSidebarDatabaseSearchMatches("tenant_022", { matchMode: "contains" });
    store.toggleTreeNodePin(store.treeNodes[0].children!.find((child) => child.database === "tenant_022")!);

    await store.revealSidebarDatabaseSearchMatches("", { matchMode: "contains" });
    expect(databaseNames(store.treeNodes[0])).toContain("tenant_022");

    await store.loadDatabases(connection.id, { force: true, connectedOnly: true });
    expect(databaseNames(store.treeNodes[0])).toContain("tenant_022");
  });

  it("mounts the connection's default database when it sorts past the page", async () => {
    const { store, connection } = await setupStore(25, { database: "tenant_021" });

    await store.loadDatabases(connection.id, { connectedOnly: true });

    // Pinned-default ordering lifts it to the top of the list.
    expect(databaseNames(store.treeNodes[0])).toHaveLength(PAGE_SIZE + 1);
    expect(databaseNames(store.treeNodes[0])[0]).toBe("tenant_021");
  });

  it("reveals a database past the page by name for locate in sidebar", async () => {
    const { store, connection, listDatabases } = await setupStore(25);
    await store.loadDatabases(connection.id, { connectedOnly: true });

    await store.revealPagedDatabase(connection.id, "tenant_023");

    expect(databaseNames(store.treeNodes[0]).slice(PAGE_SIZE)).toEqual(["tenant_023"]);
    expect(listDatabases).toHaveBeenCalledTimes(1);
  });

  it("keeps databases created since the previous list in view after a refresh", async () => {
    const { store, connection, listDatabases } = await setupStore(25);
    await store.loadDatabases(connection.id, { connectedOnly: true });
    listDatabases.mockResolvedValue([...Array.from({ length: 25 }, (_, index) => ({ name: databaseName(index) })), { name: "tenant_zzz" }]);

    await store.loadDatabases(connection.id, { force: true, connectedOnly: true });

    expect(databaseNames(store.treeNodes[0]).slice(PAGE_SIZE)).toEqual(["tenant_zzz"]);
  });

  it("keeps a database created from the sidebar in view even on the first load", async () => {
    const { store, connection } = await setupStore(25);

    await store.ensureVisibleDatabase(connection.id, "tenant_024");
    await store.loadDatabases(connection.id, { force: true, connectedOnly: true });

    expect(databaseNames(store.treeNodes[0]).slice(PAGE_SIZE)).toEqual(["tenant_024"]);
  });
});
