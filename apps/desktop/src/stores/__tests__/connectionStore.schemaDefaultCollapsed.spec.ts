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

describe("connectionStore PostgreSQL schema default collapsed state", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  async function setup(cachedPayload: unknown = null) {
    const listSchemaInfos = vi.fn().mockResolvedValue([{ name: "public" }, { name: "analytics" }, { name: "billing" }]);
    const listTables = vi.fn().mockResolvedValue([]);
    const loadSchemaCache = vi.fn().mockResolvedValue(cachedPayload);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      listSchemaInfos,
      listTables,
      loadSchemaCache,
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = { id: "pg", name: "PG", db_type: "postgres", host: "127.0.0.1", port: 5432, username: "postgres", password: "", database: "app" } as ConnectionConfig;
    store.connections = [connection];
    store.connectedIds.add("pg");
    store.sidebarLayout = { groups: [], order: [{ type: "connection", id: "pg" }] };
    const dbNode: TreeNode = { id: "pg:app", label: "app", type: "database", connectionId: "pg", database: "app", isExpanded: false, children: [] };
    store.treeNodes = [{ id: "pg", label: "PG", type: "connection", connectionId: "pg", isExpanded: true, children: [dbNode] }];
    return { store, dbNode, listSchemaInfos, listTables, loadSchemaCache, connection };
  }

  it("keeps all PostgreSQL schemas collapsed and unloaded when expanding a database", async () => {
    const { store, dbNode, listSchemaInfos, listTables } = await setup();

    await store.loadSchemas("pg", "app");

    expect(listSchemaInfos).toHaveBeenCalledTimes(1);
    expect(listTables).not.toHaveBeenCalled();
    expect(dbNode.isExpanded).toBe(true);
    const schemas = (dbNode.children ?? []).filter((child) => child.type === "schema");
    expect(schemas.map((node) => node.label)).toEqual(["analytics", "billing", "public"]);
    expect(schemas.every((node) => node.isExpanded === false)).toBe(true);
    expect(schemas.every((node) => (node.children?.length ?? 0) === 0)).toBe(true);
  });

  it("refreshes schema visibility before trusting a legacy cache", async () => {
    const { store, loadSchemaCache, listSchemaInfos } = await setup({ version: 3, cachedAt: new Date().toISOString(), children: [] });

    await store.loadSchemas("pg", "app");

    expect(loadSchemaCache).not.toHaveBeenCalled();
    expect(listSchemaInfos).toHaveBeenCalledTimes(1);
    expect(store.connections[0]?.schema_visibility?.databases).toHaveProperty("app");
  });

  it("strips persisted schema expansion flags when restoring from tree cache", async () => {
    const { store, dbNode, listSchemaInfos, listTables, connection } = await setup({
      version: 3,
      cachedAt: new Date().toISOString(),
      children: [
        { id: "pg:app:public", label: "public", type: "schema", connectionId: "pg", database: "app", schema: "public", isExpanded: true, children: [] },
        { id: "pg:app:analytics", label: "analytics", type: "schema", connectionId: "pg", database: "app", schema: "analytics", isExpanded: true, children: [] },
      ],
    });

    connection.schema_visibility = { migrate_legacy: true, databases: { app: {} } };
    await store.loadSchemas("pg", "app");

    expect(listSchemaInfos).not.toHaveBeenCalled();
    expect(listTables).not.toHaveBeenCalled();
    expect(dbNode.isExpanded).toBe(true);
    const schemas = (dbNode.children ?? []).filter((child) => child.type === "schema");
    expect(schemas.map((node) => node.label)).toEqual(["analytics", "public"]);
    expect(schemas.every((node) => node.isExpanded === false)).toBe(true);
  });
});
