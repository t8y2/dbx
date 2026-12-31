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
