import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "../connectionStore";

const api = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  listSqlServerSidebarDatabases: vi.fn(),
  getSqlServerServerObjectSupport: vi.fn(),
  listSqlServerServerTriggers: vi.fn(),
  listSqlServerLinkedServers: vi.fn(),
  listSqlServerLinkedServerCatalogs: vi.fn(),
  loadSchemaCache: vi.fn(),
  saveSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
}));
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), ...api }));

const cache = new Map<string, unknown>();
const FOLDER = "c:__server_objects";
const LINKED = "c:__linked_servers";
const TRIGGERS = "c:__server_triggers";
const triggers = [
  { name: "block_ddl", enabled: true, events: ["DDL_SERVER_LEVEL_EVENTS"], is_clr: false },
  { name: "logon_audit", enabled: false, events: ["LOGON"], is_clr: false },
];

function find(nodes: readonly TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    const found = node.id === id ? node : find(node.children ?? [], id);
    if (found) return found;
  }
}

function setup(overrides: Partial<ConnectionConfig> = {}, display: "grouped" | "simple" = "grouped") {
  setActivePinia(createPinia());
  useSettingsStore().editorSettings.sidebarObjectDisplay = display;
  const store = useConnectionStore();
  store.addEphemeralConnection({ id: "c", name: "SQL", db_type: "sqlserver", host: "localhost", port: 1433, username: "", password: "", ...overrides });
  store.treeNodes.push({ id: "c", label: "SQL", type: "connection", connectionId: "c", isExpanded: false, children: [] });
  const node = (id: string) => find(store.treeNodes, id)!;
  const rootTypes = () => node("c").children!.map((child) => child.type);
  return { store, node, rootTypes };
}

beforeEach(() => {
  cache.clear();
  vi.clearAllMocks();
  api.listDatabases.mockResolvedValue([{ name: "app" }]);
  api.listSqlServerSidebarDatabases.mockResolvedValue([{ name: "app" }]);
  api.getSqlServerServerObjectSupport.mockResolvedValue({ linked_servers: true, server_triggers: true });
  api.listSqlServerServerTriggers.mockResolvedValue({ triggers, can_view_definitions: true });
  api.listSqlServerLinkedServers.mockResolvedValue([{ name: "SRV" }]);
  api.listSqlServerLinkedServerCatalogs.mockResolvedValue([{ name: "Sales" }]);
  api.loadSchemaCache.mockImplementation(async (key: string) => cache.get(key) ?? null);
  api.saveSchemaCache.mockImplementation(async (key: string, value: unknown) => void cache.set(key, JSON.parse(JSON.stringify(value))));
  api.deleteSchemaCachePrefix.mockImplementation(async (prefix: string) => {
    for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
  });
});

describe("SQL Server server objects in the connection tree", () => {
  it("puts linked servers and triggers below one folder", async () => {
    const { store, node, rootTypes } = setup();
    await store.loadDatabases("c");
    expect(rootTypes()).toEqual(["database", "sqlserver-server-objects"]);
    expect(node(FOLDER).children!.map((child) => child.id)).toEqual([LINKED, TRIGGERS]);
    expect(node(LINKED).children!.map((child) => child.label)).toEqual(["SRV"]);
    expect(api.listSqlServerServerTriggers).not.toHaveBeenCalled();
  });

  it.each([
    ["simple mode", {}, "simple"],
    ["the legacy driver", { driver_profile: "sqlserver-legacy" }, "grouped"],
  ] as const)("keeps linked servers directly below the connection in %s", async (_name, config, display) => {
    const { store, rootTypes } = setup(config, display);
    await store.loadDatabases("c");
    expect(rootTypes()).toEqual(["database", "linked-server-root"]);
    expect(api.getSqlServerServerObjectSupport).not.toHaveBeenCalled();
  });

  it("shows nothing on a server without server objects, also when restored from cache", async () => {
    api.getSqlServerServerObjectSupport.mockResolvedValue({ linked_servers: false, server_triggers: false });
    const first = setup();
    await first.store.loadDatabases("c");
    expect(first.rootTypes()).toEqual(["database"]);
    expect(api.listSqlServerLinkedServers).not.toHaveBeenCalled();

    const second = setup();
    await second.store.loadDatabases("c");
    expect(api.getSqlServerServerObjectSupport).toHaveBeenCalledTimes(1);
    expect(second.rootTypes()).toEqual(["database"]);
  });

  it("keeps the folder without preloading and lists linked servers only once they are opened", async () => {
    const { store, node, rootTypes } = setup();
    useSettingsStore().editorSettings.sidebarPreloadSqlServerLinkedServers = false;
    await store.loadDatabases("c");
    expect(rootTypes()).toEqual(["database", "sqlserver-server-objects"]);
    await store.loadTreeNodeChildren(node(FOLDER));
    expect(node(FOLDER).children!.map((child) => child.id)).toEqual([LINKED, TRIGGERS]);
    expect(node(LINKED).children).toEqual([]);
    expect(api.listSqlServerLinkedServers).not.toHaveBeenCalled();

    await store.loadTreeNodeChildren(node(LINKED));
    expect(api.listSqlServerLinkedServers).toHaveBeenCalledExactlyOnceWith("c");
    expect(node(LINKED).children!.map((child) => child.label)).toEqual(["SRV"]);
  });

  it("does not replay a snapshot of the other layout", async () => {
    const simple = setup({}, "simple");
    await simple.store.loadDatabases("c");
    const grouped = setup();
    await grouped.store.loadDatabases("c");
    expect(grouped.rootTypes()).toEqual(["database", "sqlserver-server-objects"]);
    const again = setup();
    await again.store.loadDatabases("c");
    expect(api.getSqlServerServerObjectSupport).toHaveBeenCalledTimes(1);
    expect(again.node(FOLDER).children!.map((child) => child.id)).toEqual([LINKED, TRIGGERS]);
  });

  it.each([
    ["grouped", ["database", "database", "sqlserver-server-objects"]],
    ["simple", ["database", "database", "linked-server-root"]],
  ] as const)("restores database status and its own layout from the %s snapshot", async (display, types) => {
    api.listSqlServerSidebarDatabases.mockResolvedValue([
      { name: "app", sqlserver_status: { state: 0, user_access: 0, is_read_only: false } },
      { name: "off", sqlserver_status: { state: 6, user_access: 0, is_read_only: false } },
    ]);
    await setup({}, display === "simple" ? "grouped" : "simple").store.loadDatabases("c");
    await setup({}, display).store.loadDatabases("c");
    // The background refresh never answers, so the rows can only come from the snapshot.
    api.listSqlServerSidebarDatabases.mockReturnValue(new Promise(() => {}));
    const { store, node, rootTypes } = setup({}, display);
    await store.loadDatabases("c");
    expect(rootTypes()).toEqual(types);
    expect(node("c").children!.find((child) => child.label === "off")?.sqlServerStatus?.state).toBe(6);
  });

  it("keeps the folder when the database status cannot be read", async () => {
    api.listSqlServerSidebarDatabases.mockRejectedValue(new Error("denied"));
    const { store, rootTypes } = setup();
    await store.loadDatabases("c");
    expect(api.listDatabases).toHaveBeenCalledTimes(1);
    expect(rootTypes()).toEqual(["database", "sqlserver-server-objects"]);
  });

  it("keeps the folder when the support check fails", async () => {
    api.getSqlServerServerObjectSupport.mockRejectedValue(new Error("timeout"));
    const { store, rootTypes } = setup();
    await store.loadDatabases("c");
    expect(rootTypes()).toContain("sqlserver-server-objects");
  });

  it("lists triggers with state and events", async () => {
    const { store, node } = setup();
    await store.loadDatabases("c");
    await store.loadTreeNodeChildren(node(TRIGGERS));
    expect(node(TRIGGERS)).toMatchObject({ isExpanded: true, objectCount: 2, serverTriggersLimited: false });
    expect(node(TRIGGERS).children!.map((child) => [child.label, child.meta])).toEqual(triggers.map((trigger) => [trigger.name, trigger]));
  });

  it("reports an empty list that the login may not be allowed to see", async () => {
    api.listSqlServerServerTriggers.mockResolvedValue({ triggers: [], can_view_definitions: false });
    const { store, node } = setup();
    await store.loadDatabases("c");
    await expect(store.loadSqlServerServerTriggers(node(TRIGGERS))).resolves.toEqual({ triggers: [], can_view_definitions: false });
    expect(node(TRIGGERS).serverTriggersLimited).toBe(true);
  });

  it.each(["c", FOLDER])("keeps linked servers and triggers expanded when %s is refreshed", async (refreshed) => {
    const { store, node } = setup();
    await store.loadDatabases("c");
    await store.loadTreeNodeChildren(node(FOLDER));
    await store.loadTreeNodeChildren(node(LINKED));
    await store.loadTreeNodeChildren(node(`${LINKED}:SRV`));
    await store.loadTreeNodeChildren(node(TRIGGERS));
    expect(node(`${LINKED}:SRV`).children!.map((child) => child.label)).toEqual(["Sales"]);

    await store.refreshTreeNode(node(refreshed));
    for (const id of [FOLDER, LINKED, `${LINKED}:SRV`, TRIGGERS]) expect(node(id).isExpanded, id).toBe(true);
    expect(node(`${LINKED}:SRV`).children!.map((child) => child.label)).toEqual(["Sales"]);
    expect(node(TRIGGERS).children).toHaveLength(2);
    expect(api.listSqlServerServerTriggers).toHaveBeenCalledTimes(2);
  });

  it("keeps loaded linked servers when the connection list is merged again", async () => {
    const { store, node } = setup();
    await store.loadDatabases("c");
    await store.loadTreeNodeChildren(node(FOLDER));
    await store.loadTreeNodeChildren(node(LINKED));
    await store.loadTreeNodeChildren(node(`${LINKED}:SRV`));
    await store.loadDatabases("c", { force: true });
    expect(node(FOLDER).isExpanded).toBe(true);
    expect(node(LINKED).isExpanded).toBe(true);
    expect(node(`${LINKED}:SRV`).children!.map((child) => child.label)).toEqual(["Sales"]);
  });
});
