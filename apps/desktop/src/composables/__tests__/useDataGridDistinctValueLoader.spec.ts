// @vitest-environment happy-dom
import { createApp, ref } from "vue";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";
import { useDataGridDistinctValueLoader, type DataGridDistinctValueLoader } from "../useDataGridDistinctValueLoader";

vi.mock("@/lib/backend/api", () => ({ buildDataGridColumnDistinctValuesSql: vi.fn(), executeQuery: vi.fn(), cancelQuery: vi.fn() }));
const build = vi.mocked(api.buildDataGridColumnDistinctValuesSql);
const execute = vi.mocked(api.executeQuery);
const request = { columnIndex: 0, columnName: "v" };
const result = (rows: QueryResult["rows"], truncated = false) => ({ rows, truncated }) as QueryResult;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.cancelQuery).mockResolvedValue(true);
  build.mockImplementation(async (options) => (options.countOnly ? "count" : "list"));
});

function mountLoader(databaseType: DatabaseType = "sqlite", databaseInfo?: ConnectionConfig["database_info"]) {
  let loader!: DataGridDistinctValueLoader;
  const where = ref("active = 1");
  const app = createApp({
    setup() {
      loader = useDataGridDistinctValueLoader({
        scopeIdentity: "items",
        getConnectionId: () => "test",
        getExecutionDatabase: () => "main",
        getSchema: () => undefined,
        getDatabaseType: () => databaseType,
        getConnectionConfig: () => ({ query_timeout_inherit: true, database_info: databaseInfo }),
        getIdentifierQuote: () => undefined,
        getGlobalQueryTimeoutSecs: () => 30,
        waitForTableMeta: async () => ({ tableName: "items", columns: [] }),
        getWhereInput: () => where.value,
        formatValue: String,
      });
      return () => null;
    },
  });
  app.mount(document.createElement("div"));
  onTestFinished(() => app.unmount());
  return { loader, where };
}

it.each([999, 1000, 1001])("reports %i groups including NULL and caches the result", async (total) => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec("CREATE TABLE items (v TEXT, active INTEGER); INSERT INTO items VALUES (NULL,1),(NULL,1),('item1',1),('other',0)");
  const insert = db.prepare("INSERT INTO items VALUES (?,1)");
  for (let i = 1; i < total; i++) insert.run(`item${i}`);
  // Feed real grouped rows at the API boundary. The SQL builder is exercised separately in Rust.
  const rows = db.prepare("SELECT v, count(*) AS n FROM items WHERE active = 1 GROUP BY v ORDER BY n DESC, v LIMIT 1000").all();
  execute.mockResolvedValueOnce(result(rows.map(({ v, n }) => [v, n]))).mockResolvedValueOnce(result([[String(total)]]));
  const { loader } = mountLoader();
  await loader.load(request);
  expect(loader.options.value).toHaveLength(Math.min(1000, total));
  expect(loader.options.value[0]).toMatchObject({ value: null, count: 2 });
  expect(loader.limited.value).toBe(total > 1000);
  expect(loader.total.value).toBe(total);
  loader.reset();
  expect(loader.total.value).toBeNull();
  await loader.load(request);
  expect(loader.total.value).toBe(total);
  expect(loader.limited.value).toBe(total > 1000);
  expect(execute).toHaveBeenCalledTimes(total < 1000 ? 1 : 2);
});

it("uses the same search and WHERE for both queries, invalidating cached totals on filter changes", async () => {
  const { loader, where } = mountLoader();
  const search = { ...request, searchValue: "  a_b  " };
  execute
    .mockResolvedValueOnce(result([["a_b", 2]], true))
    .mockResolvedValueOnce(result([[12]]))
    .mockResolvedValueOnce(result([]));
  await loader.load(search);
  expect(build.mock.calls[0][0]).toMatchObject({ whereInput: "active = 1", searchValue: "a_b", excludeNulls: false });
  expect(build.mock.calls[1][0]).toEqual({ ...build.mock.calls[0][0], countOnly: true });
  expect(execute.mock.calls[1][5]).toMatchObject({ maxRows: 1, timeoutSecs: 30 });
  expect(loader.total.value).toBe(12);
  expect(loader.limited.value).toBe(true);
  where.value = "active = 0";
  await loader.load(search);
  expect(loader.total.value).toBe(0);
  expect(loader.limited.value).toBe(false);
  expect(execute).toHaveBeenCalledTimes(3);
});

it.each([
  ["mysql", { productVersion: "8.0.36-ShardingSphere-Proxy 5.5.3" }],
  ["goldendb", { serverComment: "MyCat Server" }],
] as const)("avoids shard-local group sums on %s proxies", async (type, info) => {
  const { loader } = mountLoader(type, info);
  // Shards {a,b} and {a,c} have three distinct values, but a summed count of four.
  execute
    .mockResolvedValueOnce(
      result([
        ["a", 2],
        ["b", 1],
      ]),
    )
    .mockResolvedValueOnce(result([[4]]));
  await loader.load({ ...request, limit: 2 });
  expect(loader.total.value).toBeNull();
  expect(loader.options.value).toHaveLength(2);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("still counts full lists on ordinary MySQL", async () => {
  const { loader } = mountLoader("mysql", { productVersion: "8.0.36" });
  execute.mockResolvedValueOnce(result([["a", 2]])).mockResolvedValueOnce(result([[3]]));
  await loader.load({ ...request, limit: 1 });
  expect(loader.total.value).toBe(3);
});

it("cancels each pending list on replacement or reset without losing the newer execution id", async () => {
  const { loader } = mountLoader();
  const first = Promise.withResolvers<QueryResult>();
  const second = Promise.withResolvers<QueryResult>();
  execute.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const old = loader.load(request);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  const current = loader.load({ ...request, searchValue: "new" });
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  first.resolve(result([["old", 1]]));
  await old;
  loader.reset();
  second.resolve(result([["new", 1]]));
  await current;
  const ids = execute.mock.calls.map((call) => call[4]);
  expect(ids).toEqual([expect.any(String), expect.any(String)]);
  expect(ids[0]).not.toBe(ids[1]);
  expect(vi.mocked(api.cancelQuery).mock.calls).toEqual(ids.map((id) => [id]));
  expect(loader.options.value).toEqual([]);
});

it("keeps the list usable while counting and discards a late result after a newer search", async () => {
  const { loader } = mountLoader();
  const pending = Promise.withResolvers<QueryResult>();
  execute
    .mockResolvedValueOnce(result([["old", 2]]))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(result([["new", 1]]));
  const first = loader.load({ ...request, limit: 1 });
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(loader.loading.value).toBe(false);
  expect(loader.options.value[0].value).toBe("old");
  expect(loader.total.value).toBeNull();
  await loader.load({ ...request, searchValue: "new" });
  expect(api.cancelQuery).toHaveBeenCalledWith(execute.mock.calls[1][4]);
  pending.resolve(result([[42]]));
  await first;
  expect(loader.total.value).toBe(1);
  expect(loader.limited.value).toBe(false);
  expect(loader.options.value[0].value).toBe("new");
});

it("does not cache a failed count or misreport an inconsistent count as exact", async () => {
  const { loader } = mountLoader();
  const full = { ...request, limit: 1 };
  const rows = result([["only", 10]]);
  execute
    .mockResolvedValueOnce(rows)
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(result([[0]]));
  for (let i = 0; i < 2; i++) {
    await loader.load(full);
    expect(loader.options.value[0].count).toBe(10);
    expect(loader.total.value).toBeNull();
    expect(loader.error.value).toBe("");
  }
  expect(execute).toHaveBeenCalledTimes(4);
});

it("does not treat a value from a backend ignoring countOnly as a count", async () => {
  const { loader } = mountLoader();
  build.mockResolvedValue("legacy list");
  execute.mockResolvedValue(result([[123]]));
  await loader.load({ ...request, limit: 1, includeCounts: false });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(loader.total.value).toBeNull();
});
