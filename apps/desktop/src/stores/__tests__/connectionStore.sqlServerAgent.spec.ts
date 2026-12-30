import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";
import { useConnectionStore } from "../connectionStore";

const cache = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/backend/api", () => ({
  checkConnectionHealth: async () => undefined,
  deleteSchemaCachePrefix: async () => undefined,
  getSqlServerAgentInfo: vi.fn(async () => ({ supported: true, engine_edition: 3, service_status: "running", access: "tables" })),
  listInstalledAgents: async () => [],
  listSqlServerLinkedServers: async () => [],
  listSqlServerSidebarDatabases: vi.fn(async () => [
    { name: "app", sqlserver_status: { state: 0 } },
    { name: "old", sqlserver_status: { state: 6 } },
  ]),
  loadSchemaCache: async (key: string) => cache.get(key) ?? null,
  saveSchemaCache: async (key: string, value: unknown) => void cache.set(key, JSON.parse(JSON.stringify(value))),
}));

beforeEach(() => {
  cache.clear();
  vi.clearAllMocks();
});

/** A new store stands for the app being opened again. */
async function openApp(options?: { connectedOnly?: boolean }) {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.connections = [{ id: "c", name: "c", db_type: "sqlserver", host: "h", port: 1433 } as ConnectionConfig];
  store.connectedIds.add("c");
  store.treeNodes = [{ id: "c", label: "c", type: "connection", connectionId: "c", isExpanded: false, children: [] }];
  await store.loadDatabases("c", options);
  await vi.waitFor(() => expect(api.getSqlServerAgentInfo).toHaveBeenCalled());
  await Promise.resolve();
  return store.treeNodes[0]!.children!.map((node) => node.type);
}

it("shows the Agent beside databases with a status, also when the database list comes from the cache", async () => {
  const types = await openApp();
  expect(types.filter((type) => type === "database")).toHaveLength(2);
  expect(types).toContain("sqlserver-agent");

  vi.mocked(api.getSqlServerAgentInfo).mockClear();
  expect((await openApp()).sort()).toEqual([...types].sort());
});

it("shows the Agent when the load ends with the cached database list instead of refreshing it", async () => {
  const types = await openApp();
  vi.mocked(api.getSqlServerAgentInfo).mockClear();
  vi.mocked(api.listSqlServerSidebarDatabases).mockClear();
  // Opening a connection takes this path too: connecting discards the first read of the cache.
  expect((await openApp({ connectedOnly: true })).sort()).toEqual([...types].sort());
  expect(api.listSqlServerSidebarDatabases).not.toHaveBeenCalled();
});
