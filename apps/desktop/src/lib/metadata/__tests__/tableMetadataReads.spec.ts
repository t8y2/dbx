import { beforeEach, expect, it, vi } from "vitest";
import { metadataLoadBudgetMs } from "../metadataLoadBudget";
import { invalidatePendingTableReads, tableReads } from "../tableMetadataReads";
import { invalidateTableMetadataCache, loadTableColumns, loadTableIndexes, clearTableMetadataCache } from "../tableMetadataCache";
import { cancelObjectMetadataLoadsForConnection, loadObjectMetadataFacet } from "../objectMetadataCache";

const calls = vi.hoisted(() => ({ getColumns: vi.fn(), listIndexes: vi.fn(), listForeignKeys: vi.fn() }));
vi.mock("@/lib/backend/api", () => calls);
const target = { connectionId: "c", database: "db", schema: "A", tableName: "t", databaseType: "postgres" };
const args = ["c", "db", "A", "t"] as const;
function pending() {
  let resolve!: (value: { name: string }[]) => void;
  const promise = new Promise<{ name: string }[]>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
beforeEach(() => {
  vi.resetAllMocks();
  clearTableMetadataCache();
  invalidatePendingTableReads({});
  calls.getColumns.mockResolvedValue([{ name: "id" }]);
  calls.listIndexes.mockResolvedValue([]);
  calls.listForeignKeys.mockResolvedValue([]);
});
it("shares an overlapping full column read with the table cache without sharing mutable data", async () => {
  const request = pending();
  calls.getColumns.mockReturnValueOnce(request.promise);
  const grid = loadTableColumns(target);
  const sidebar = tableReads.getColumns(...args);
  await Promise.resolve();
  request.resolve([{ name: "id" }]);
  const [a, b] = await Promise.all([grid, sidebar]);
  expect(calls.getColumns).toHaveBeenCalledTimes(1);
  b[0].name = "changed";
  expect(a.columns[0].name).toBe("id");
  await tableReads.getColumns(...args);
  expect(calls.getColumns).toHaveBeenCalledTimes(2);
});
it("shares only the pending index read between table opening and header indicators", async () => {
  const request = pending();
  calls.listIndexes.mockReturnValueOnce(request.promise);
  const opening = loadTableIndexes(target);
  const header = tableReads.listIndexes(...args);
  expect(calls.listIndexes).toHaveBeenCalledOnce();
  request.resolve([{ name: "t_pkey" }]);
  const [indexes, indicators] = await Promise.all([opening, header]);
  indicators[0].name = "changed";
  expect(indexes[0].name).toBe("t_pkey");
  await tableReads.listIndexes(...args);
  expect(calls.listIndexes).toHaveBeenCalledTimes(2);
});
it("keeps spelling, catalog, current schema, exact reads and sessions separate", async () => {
  await Promise.all([
    tableReads.getColumns(...args),
    tableReads.getColumns(...args),
    tableReads.getColumns("c", "db", "a", "t"),
    tableReads.getColumns(...args, "tenant"),
    tableReads.getColumns(...args, undefined, "s"),
    tableReads.getColumns(...args, undefined, undefined, "HR"),
    tableReads.getColumns(...args, undefined, undefined, undefined, true),
    tableReads.listIndexes(...args),
    tableReads.listIndexes(...args),
    tableReads.listForeignKeys(...args),
  ]);
  expect(calls.getColumns).toHaveBeenCalledTimes(6);
  expect(calls.listIndexes).toHaveBeenCalledTimes(1);
  expect(calls.listForeignKeys).toHaveBeenCalledTimes(1);
});
it("never persists or shares session-specific columns", async () => {
  const loader = vi.fn().mockResolvedValueOnce(["first"]).mockResolvedValueOnce(["second"]);
  const scoped = { ...target, clientSessionId: "session" };
  expect((await loadObjectMetadataFacet(scoped, "columns", loader)).value).toEqual(["first"]);
  expect((await loadObjectMetadataFacet(scoped, "columns", loader)).value).toEqual(["second"]);
});
it("old completion cannot detach a replacement after DDL and disconnect", async () => {
  const old = pending(),
    fresh = pending();
  calls.getColumns.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const initial = tableReads.getColumns(...args);
  invalidateTableMetadataCache({ connectionId: "c", database: "db", schema: "A", tableName: "t" });
  const replacement = tableReads.getColumns(...args);
  old.resolve([{ name: "old" }]);
  await initial;
  const follower = tableReads.getColumns(...args);
  expect(calls.getColumns).toHaveBeenCalledTimes(2);
  cancelObjectMetadataLoadsForConnection("c");
  await tableReads.getColumns(...args);
  expect(calls.getColumns).toHaveBeenCalledTimes(3);
  fresh.resolve([{ name: "new" }]);
  expect(await follower).toEqual(await replacement);
});
it("failed reads are retryable", async () => {
  calls.getColumns.mockRejectedValueOnce(new Error("denied"));
  await expect(tableReads.getColumns(...args)).rejects.toThrow("denied");
  expect(await tableReads.getColumns(...args)).toEqual([{ name: "id" }]);
});

it("allows retry after a stalled transport without rejecting its original consumer", async () => {
  vi.useFakeTimers();
  try {
    const old = pending();
    calls.getColumns.mockReturnValueOnce(old.promise);
    const initial = tableReads.getColumns(...args);
    await vi.advanceTimersByTimeAsync(metadataLoadBudgetMs());
    const retry = tableReads.getColumns(...args);
    expect(calls.getColumns).toHaveBeenCalledTimes(2);
    expect(await retry).toEqual([{ name: "id" }]);
    old.resolve([{ name: "old" }]);
    expect(await initial).toEqual([{ name: "old" }]);
  } finally {
    vi.useRealTimers();
  }
});

it("isolates a follower even if the first consumer immediately mutates the response", async () => {
  const initial = tableReads.getColumns(...args).then((cols) => {
    cols[0].name = "mutated";
  });
  const follower = tableReads.getColumns(...args);
  await initial;
  expect((await follower)[0].name).toBe("id");
});
