// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { effectScope, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQuickOpen } from "@/composables/useQuickOpen";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  loadSchemaCache: async () => null,
  buildDatabaseStructureSearchSql: async () => "",
  executeQuery: async () => ({ columns: [], rows: [] }),
}));

function setup(count: number) {
  const scope = effectScope();
  setActivePinia(createPinia());
  const store = useConnectionStore();
  for (let index = 1; index <= count; index++) {
    const id = "c" + index;
    store.connections.push({ id, name: "server " + index, db_type: "mysql", host: "localhost", port: 3306, username: "", password: "", database: "db" + index });
    store.connectedIds.add(id);
  }
  const tables = vi.spyOn(store, "listCompletionTables").mockImplementation(async (id) => (id === "c9" ? [{ name: "refund", type: "table" as const }] : []));
  const search = scope.run(() => useQuickOpen())!;
  onTestFinished(() => {
    scope.stop();
    search.setScopeConnectionIds([]);
    vi.restoreAllMocks();
  });
  return { search, tables, store };
}

it("finds a ninth connection only on request without searching earlier databases twice", async () => {
  const { search, tables } = setup(9);
  search.setQuery("refund");
  await vi.waitFor(() => expect(search.remoteSearching.value).toBe(false));
  expect(tables).toHaveBeenCalledTimes(8);
  expect(search.remainingRemoteScopes.value).toBe(1);
  await search.searchNextRemoteBatch();
  expect(tables).toHaveBeenCalledTimes(9);
  expect(tables.mock.calls[8]).toMatchObject(["c9", "db9", "refund", 25, undefined, true, undefined, undefined, { activateConnection: false, allowConnection: false }]);
  expect(search.matchingItems.value).toEqual([expect.objectContaining({ label: "refund", connectionId: "c9", database: "db9" })]);
  expect(search.remainingRemoteScopes.value).toBe(0);
});

it("retains earlier hits, ignores repeat clicks and never reconnects a disconnected target", async () => {
  const { search, tables, store } = setup(17);
  tables.mockImplementation(async (id) => [{ name: "refund_" + id, type: "table" as const }]);
  search.setQuery("refund");
  await vi.waitFor(() => expect(search.remoteSearching.value).toBe(false));
  store.connectedIds.delete("c10");
  await Promise.all([search.searchNextRemoteBatch(), search.searchNextRemoteBatch()]);
  expect(search.remainingRemoteScopes.value).toBe(1);
  expect(tables).toHaveBeenCalledTimes(15);
  expect(search.matchingItems.value.map((item) => item.connectionId)).toEqual(expect.arrayContaining(["c1", "c9", "c16"]));
  expect(tables.mock.calls.map(([id]) => id)).not.toContain("c10");
  search.setQuery("another");
  expect(search.remainingRemoteScopes.value).toBe(0);
  search.cancelSearch();
  await search.searchNextRemoteBatch();
  expect(tables).toHaveBeenCalledTimes(15);
});

it("discards a pending batch when the connection scope changes", async () => {
  const { search, tables } = setup(9);
  search.setQuery("refund");
  await vi.waitFor(() => expect(search.remoteSearching.value).toBe(false));
  search.setScopeConnectionIds(["c2"]);
  await nextTick();
  await search.searchNextRemoteBatch();
  await vi.waitFor(() => expect(search.remoteSearching.value).toBe(false));
  expect(tables.mock.calls.map(([id]) => id)).toEqual(["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c2"]);
  expect(search.remainingRemoteScopes.value).toBe(0);
});

it("does not publish a late match from an earlier query after cancellation", async () => {
  const { search, tables } = setup(9);
  search.setQuery("refund");
  await vi.waitFor(() => expect(search.remoteSearching.value).toBe(false));
  let resolve!: () => void;
  const pending = new Promise<void>((done) => {
    resolve = done;
  });
  tables.mockImplementationOnce(async () => {
    await pending;
    return [{ name: "refund", type: "table" as const }];
  });
  const loading = search.searchNextRemoteBatch();
  await vi.waitFor(() => expect(tables).toHaveBeenCalledTimes(9));
  search.cancelSearch();
  resolve();
  await loading;
  expect(search.remainingRemoteScopes.value).toBe(0);
  expect(search.matchingItems.value.some((item) => item.label === "refund")).toBe(false);
});

it("continues with the ninth matching PostgreSQL schema, excluding unrelated namespaces", async () => {
  const { search, store, tables } = setup(1);
  store.connections[0]!.db_type = "postgres";
  const schemas = vi.spyOn(store, "listCompletionSchemas").mockResolvedValue(["public", ...Array.from({ length: 9 }, (_, index) => "tenant_" + index)]);
  tables.mockImplementation(async (_id, _db, _query, _limit, schema) => (schema === "tenant_8" ? [{ name: "refund", schema, type: "table" as const }] : []));
  search.setQuery("schema:tenant refund");
  await vi.waitFor(() => expect(search.remoteSearching.value).toBe(false));
  expect(tables).toHaveBeenCalledTimes(8);
  expect(search.remainingRemoteScopes.value).toBe(1);
  await search.searchNextRemoteBatch();
  expect(schemas).toHaveBeenCalledOnce();
  expect(tables.mock.calls.map((args) => args[4])).toEqual(Array.from({ length: 9 }, (_, index) => "tenant_" + index));
  expect(search.matchingItems.value).toEqual([expect.objectContaining({ label: "refund", schema: "tenant_8" })]);
});
