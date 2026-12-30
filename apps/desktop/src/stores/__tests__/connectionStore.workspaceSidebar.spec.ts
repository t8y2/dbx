// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { useConnectionStore } from "../connectionStore";
import type { ConnectionConfig } from "@/types/database";

const { listDatabases, loadSchemaCache, listSchemaInfos } = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  loadSchemaCache: vi.fn(),
  listSchemaInfos: vi.fn(),
}));
vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  listDatabases,
  loadSchemaCache,
  listSchemaInfos,
  connectDb: async () => {
    throw new Error("unexpected connection");
  },
  listInstalledAgents: async () => [],
  checkConnectionHealth: async () => undefined,
  saveSchemaCache: async () => undefined,
  deleteSchemaCachePrefix: async () => undefined,
}));

async function cachedOpen() {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.connections = [{ id: "c", name: "c", db_type: "postgres", host: "localhost", port: 5432, username: "demo", password: "demo", save_password: true } as ConnectionConfig];
  store.treeNodes = [{ id: "c", type: "connection", connectionId: "c", label: "c", isExpanded: false }];
  store.connectedIds.add("c");
  store.stageWorkspaceSidebar([["c", ["c:db"]]]);
  let finish!: () => void;
  const later = new Promise<unknown>((resolve) => {
    finish = () => resolve([{ name: "db" }]);
  });
  listDatabases.mockReset().mockReturnValue(later);
  listSchemaInfos.mockReset().mockResolvedValue([{ name: "public", comment: null }]);
  loadSchemaCache.mockReset().mockImplementation(async (key: string) => (key.includes("databases-v4") ? [{ id: "c:old", label: "old", type: "database", connectionId: "c", database: "old", isExpanded: false }] : null));
  await store.loadDatabases("c");
  const node = store.treeNodes[0]!;
  expect(node.isExpanded).toBe(true);
  expect(store.connectedIds.has("c")).toBe(true);
  expect(node.children?.some((child) => child.id === "c:old")).toBe(true);
  const restore = store.restoreWorkspaceSidebar(node);
  return { store, node, finish, restore };
}

it("restores a cached root on first open after the background refresh adds the saved database", async () => {
  const { store, finish, restore } = await cachedOpen();
  expect(listSchemaInfos).not.toHaveBeenCalled();
  finish();
  await restore;
  expect(listDatabases).toHaveBeenCalledTimes(1);
  expect(listSchemaInfos).toHaveBeenCalledTimes(1);
  expect(store.treeNodes[0]?.children?.find((child) => child.id === "c:db")?.isExpanded).toBe(true);
});
it("does not apply a previous workspace during a delayed cached open", async () => {
  const { store, finish, restore } = await cachedOpen();
  store.stageWorkspaceSidebar([["c", ["c:other"]]]);
  finish();
  await restore;
  expect(listSchemaInfos).not.toHaveBeenCalled();
  expect(store.workspaceSidebarExpansion).toEqual([["c", ["c:other"]]]);
});

it("keeps a cached connection collapsed when the user closes it during the refresh", async () => {
  const { node, finish, restore } = await cachedOpen();
  node.isExpanded = false;
  finish();
  await restore;
  expect(node.isExpanded).toBe(false);
  expect(listSchemaInfos).not.toHaveBeenCalled();
});
