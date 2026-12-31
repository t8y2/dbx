// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia";
import { effectScope, nextTick, type EffectScope } from "vue";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { setQuickOpenScopeIds } from "@/lib/quickOpen/quickOpenScope";
import { useQuickOpen } from "../useQuickOpen";

let scope: EffectScope;
const fragment = "UPDATE sales SET note = '已发货' WHERE tag LIKE '%_[]'";
const result = {
  columns: ["object_name", "snippet", "object_type", "object_schema"],
  rows: [
    ["ship", fragment, "PROCEDURE", "east"],
    ["ship", fragment, "PROCEDURE", "west"],
    ["restricted", null, "PROCEDURE", "dbo"],
  ],
  affected_rows: 0,
  execution_time_ms: 1,
};

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  setQuickOpenScopeIds([]);
  disposePinia(getActivePinia()!);
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

async function setup() {
  const store = useConnectionStore();
  store.connections = [{ id: "mssql", name: "Warehouse", db_type: "sqlserver", database: "archive", host: "localhost", port: 1433, username: "", password: "" }];
  store.connectedIds.add("mssql");
  store.treeNodes = ["shop", "archive"].map((database) => ({ type: "database", id: database, connectionId: "mssql", database, label: database }));
  const execute = vi.spyOn(api, "executeQuery").mockResolvedValue(result);
  const list = vi.spyOn(store, "listCompletionTables").mockResolvedValue([]);
  const search = scope.run(() => useQuickOpen())!;
  search.setScopeConnectionIds(["mssql"]);
  await nextTick();
  return { search, store, execute, list };
}

it("only searches the selected native database and keeps unreadable source and snippets out of history", async () => {
  const { search, execute, list } = await setup();
  expect(search.canSearchProcedureSource.value).toBe(false);
  search.databaseScopeId.value = search.databaseScopes.value[0]!.id;
  await nextTick();
  expect(search.canSearchProcedureSource.value).toBe(true);
  search.procedureSourceMode.value = true;
  search.setQuery(fragment);
  await vi.advanceTimersByTimeAsync(400);

  expect(list).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  const [connection, database, sql] = execute.mock.calls[0]!;
  expect([connection, database]).toEqual(["mssql", "shop"]);
  expect(sql).toContain("o.type IN ('P')");
  expect(sql).toContain("CHARINDEX(N'UPDATE sales SET note = ''已发货'' WHERE tag LIKE ''%_[]''', m.definition)");
  const hits = search.displayedFilteredItems.value;
  expect(hits.map(({ schema, objectName, description }) => [schema, objectName, description])).toEqual([
    ["east", "ship", fragment],
    ["west", "ship", fragment],
  ]);
  search.recordRecentItem(hits[0]!);
  expect(localStorage.getItem("dbx.quick-open.recent-items")).not.toContain("已发货");
});

it.each(["disconnect", "switch", "legacy", "close"])("ignores late replies on %s and never sends fragments as table names", async (change) => {
  const { search, execute, list, store } = await setup();
  const cancel = vi.spyOn(api, "cancelQuery").mockResolvedValue(true);
  let finish!: (value: typeof result) => void;
  execute.mockReturnValueOnce(new Promise<typeof result>((resolve) => (finish = resolve)));
  search.databaseScopeId.value = search.databaseScopes.value[0]!.id;
  await nextTick();
  search.procedureSourceMode.value = true;
  search.setQuery(fragment);
  await vi.advanceTimersByTimeAsync(400);
  expect(execute).toHaveBeenCalledOnce();
  if (change === "disconnect") store.connectedIds.clear();
  if (change === "legacy") store.connections[0]!.driver_profile = "sqlserver-legacy";
  if (change === "switch") search.databaseScopeId.value = search.databaseScopes.value[1]!.id;
  if (change === "close") search.cancelSearch();
  finish(result);
  await vi.advanceTimersByTimeAsync(400);
  expect(cancel).toHaveBeenCalledWith(execute.mock.calls[0]![4]);
  expect(search.procedureSourceMode.value).toBe(false);
  expect(search.searchQuery.value).toBe("");
  expect(search.displayedFilteredItems.value.some((item) => item.description === fragment)).toBe(false);
  expect(list).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledOnce();
});

it("shows execution errors and clears previous matches before the next reply", async () => {
  const { search, execute } = await setup();
  search.databaseScopeId.value = search.databaseScopes.value[0]!.id;
  await nextTick();
  search.procedureSourceMode.value = true;
  search.setQuery(fragment);
  await vi.advanceTimersByTimeAsync(400);
  expect(search.displayedFilteredItems.value).toHaveLength(2);
  execute.mockResolvedValueOnce({ ...result, rows: [["permission denied"]], execution_error: true });
  search.setQuery("UPDATE other");
  expect(search.displayedFilteredItems.value).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(400);
  expect(search.procedureSourceError.value).toContain("permission denied");
  search.setQuery("other");
  expect(search.procedureSourceError.value).toBeNull();
});
