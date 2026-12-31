// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { effectScope, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQuickOpen } from "@/composables/useQuickOpen";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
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
  await nextTick();
});
