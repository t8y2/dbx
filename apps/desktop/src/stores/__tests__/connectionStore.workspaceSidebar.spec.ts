// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { useConnectionStore } from "../connectionStore";
import type { ConnectionConfig } from "@/types/database";

const { completionAssistantSearch, listDatabases, loadSchemaCache, listSchemaInfos } = vi.hoisted(() => ({
  completionAssistantSearch: vi.fn(),
  listDatabases: vi.fn(),
  loadSchemaCache: vi.fn(),
  listSchemaInfos: vi.fn(),
}));
vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  completionAssistantSearch,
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

it("keeps failed paths for retry and consumes them only after success", async () => {
  const { store, node, finish, restore } = await cachedOpen();
  listSchemaInfos.mockRejectedValueOnce(new Error("permission denied"));
  finish();
  await restore;
  expect(store.workspaceSidebarExpansion).toEqual([["c", ["c:db"]]]);
  await store.restoreWorkspaceSidebar(node);
  expect(listSchemaInfos).toHaveBeenCalledTimes(2);
  const db = node.children!.find((child) => child.id === "c:db")!;
  expect(db.isExpanded).toBe(true);
  db.isExpanded = false;
  expect(store.workspaceSidebarExpansion).toEqual([]);
});
it("discards a child lookup that finishes after workspace replacement", async () => {
  const { store, node, finish, restore } = await cachedOpen();
  const later = Promise.withResolvers<unknown>();
  listSchemaInfos.mockReturnValueOnce(later.promise);
  finish();
  await vi.waitFor(() => expect(listSchemaInfos).toHaveBeenCalledOnce());
  const db = node.children!.find((child) => child.id === "c:db")!;
  store.stageWorkspaceSidebar([["c", ["c:other"]]]);
  later.resolve([{ name: "public", comment: null }]);
  await restore;
  expect(store.workspaceSidebarExpansion).toEqual([["c", ["c:other"]]]);
  expect(db.isExpanded).not.toBe(true);
  expect(db.isLoading).not.toBe(true);
});
it("expands local descendants without issuing another metadata query", async () => {
  const { store, node, finish, restore } = await cachedOpen();
  store.stageWorkspaceSidebar([["c", ["scripts", "folder"]]]);
  finish();
  await restore;
  node.children = [{ id: "scripts", type: "saved-sql-root", connectionId: "c", label: "scripts", children: [{ id: "folder", type: "saved-sql-folder", label: "folder" }] }];
  await store.restoreWorkspaceSidebar(node);
  expect(node.children[0]!.isExpanded).toBe(true);
  expect(node.children[0]!.children![0]!.isExpanded).toBe(true);
  expect(listSchemaInfos).not.toHaveBeenCalled();
});

it.each(["oracle", "xugu"] as const)("loads %s package members on restore and expands local member groups without a second query", async (type) => {
  setActivePinia(createPinia());
  const store = useConnectionStore();
  store.connections = [{ id: "c", name: "c", db_type: type, host: "localhost", port: 1234, username: "demo", password: "", read_only: false }];
  store.connectedIds.add("c");
  store.treeNodes = [{ id: "c", type: "connection", connectionId: "c", label: "c", isExpanded: true, children: [{ id: "pkg", type: "package", label: "PKG", connectionId: "c", database: "db", schema: "APP", children: [] }] }];
  completionAssistantSearch.mockReset().mockResolvedValue({
    candidates: [
      { kind: "function", name: "READ" },
      { kind: "procedure", name: "WRITE" },
    ],
  });
  store.stageWorkspaceSidebar([["c", ["pkg", "pkg:members:procedures", "pkg:members:functions"]]]);
  const node = store.treeNodes[0]!;
  await store.restoreWorkspaceSidebar(node);
  expect(completionAssistantSearch).toHaveBeenCalledOnce();
  const pkg = node.children![0]!;
  expect(pkg.isExpanded).toBe(true);
  if (type === "xugu") {
    expect(pkg.children).toHaveLength(2);
    expect(pkg.children!.every((child) => child.isExpanded && child.children?.length === 1)).toBe(true);
  } else expect(pkg.children?.map((child) => child.label)).toEqual(["READ", "WRITE"]);
});
