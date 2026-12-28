import * as tabResultCache from "@/lib/tabs/tabResultCache";
import { decodeTabResultSnapshot, encodeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import { withCurrentRunMetadata } from "@/lib/query/results/resultRun";
import { resultRunItems } from "@/lib/tabs/tabPresentation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, getActivePinia, setActivePinia } from "pinia";
import type { QueryResult } from "@/types/database";
import * as api from "@/lib/backend/api";
import { useQueryStore } from "../queryStore";
import { useSettingsStore } from "../settingsStore";
import { useConnectionStore } from "../connectionStore";

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  executeMulti: vi.fn(),
  executeQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  buildDataGridCountSql: vi.fn(),
  executeInManualTransaction: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const sql = "SELECT 1";
const countSql = "SELECT COUNT(*) FROM (SELECT 1) t";
function rows(...values: number[]): QueryResult {
  return { columns: ["n"], rows: values.map((n) => [n]), affected_rows: 0, execution_time_ms: 1 };
}
const nextPage = { preserveTotalRowCountDuringExecution: true, preserveResultDuringExecution: true, pagination: { limit: 2, offset: 2 } };

function setup() {
  const connections = useConnectionStore();
  connections.connections.push({ id: "c", name: "MySQL", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" });
  vi.spyOn(connections, "ensureConnected").mockResolvedValue(undefined);
  useSettingsStore().editorSettings.autoCalculateTotalRows = true;
  const store = useQueryStore();
  const id = store.createTab("c", "db");
  const tab = store.getExecutionTab(id)!;
  tab.autoCommit = true;
  vi.mocked(api.prepareQueryPaginationExecutionPlan).mockImplementation(async ({ sql, pagination }) => ({ sqlToExecute: sql, pageSql: sql, pageLimit: 2, pageOffset: pagination.offset, countSql, useAgentResultSession: false }));
  vi.mocked(api.executeMulti).mockImplementation(async () => [rows(1, 2)]);
  const count = deferred<QueryResult>();
  vi.mocked(api.executeQuery).mockReturnValue(count.promise);
  return { store, tab, id, count };
}

describe("row count ownership", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    disposePinia(getActivePinia()!);
    setActivePinia(undefined);
  });

  it("transfers both parallel counts to their original results when they settle out of order", async () => {
    vi.spyOn(tabResultCache, "writeTabResultSnapshot").mockResolvedValue(false);
    const { store, id, tab, count } = setup();
    const firstRows = deferred<QueryResult[]>();
    const secondCount = deferred<QueryResult>();
    vi.mocked(api.executeMulti)
      .mockReturnValueOnce(firstRows.promise)
      .mockResolvedValueOnce([rows(3, 4)]);
    vi.mocked(api.executeQuery).mockReturnValueOnce(secondCount.promise);
    const first = store.executeCurrentSql(sql, { tabId: id });
    await vi.advanceTimersByTimeAsync(0);
    await store.executeCurrentSql("SELECT 2", { tabId: id, openInNewResultTab: true });
    firstRows.resolve([rows(1, 2)]);
    await first;
    expect(api.executeQuery).toHaveBeenCalledTimes(2);
    count.resolve(rows(11));
    secondCount.resolve(rows(22));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(22);
    expect(tab.resultRuns?.map((run) => run.resultTotalRowCount)).toEqual([11, 22]);
  });

  it("shares a returned count error without publishing zero and permits a fresh retry", async () => {
    const { store, id, tab, count } = setup();
    await store.executeTabSql(id, sql);
    const manual = store.countTabResultRows(id);
    count.resolve({ ...rows(0), execution_error: true, columns: ["Error"], rows: [["count failed"]] });
    await expect(manual).rejects.toThrow("count failed");
    expect(api.executeQuery).toHaveBeenCalledOnce();
    expect(tab.resultTotalRowCountLoading).toBe(false);
    expect(tab.resultTotalRowCount).toBeUndefined();
    vi.mocked(api.executeQuery).mockResolvedValueOnce(rows(18));
    expect(await store.countTabResultRows(id)).toBe(18);
    expect(api.executeQuery).toHaveBeenCalledTimes(2);
  });

  it("shares a running count with manual requests, then recounts on demand", async () => {
    const { store, id, tab, count } = setup();
    await store.executeTabSql(id, sql);
    expect(tab.resultTotalRowCountLoading).toBe(true);
    const manual = store.countTabResultRows(id);
    const second = store.countTabResultRows(id);
    count.resolve(rows(42));
    expect(await Promise.all([manual, second])).toEqual([42, 42]);
    expect(api.executeQuery).toHaveBeenCalledOnce();
    expect(tab.resultTotalRowCount).toBe(42);
    expect(api.closeClientConnectionSession).toHaveBeenCalledOnce();
    vi.mocked(api.executeQuery).mockResolvedValueOnce(rows(43));
    expect(await store.countTabResultRows(id)).toBe(43);
    expect(api.executeQuery).toHaveBeenCalledTimes(2);
  });
  it("shares the count on the SELECT database after a leading SQL Server USE", async () => {
    const { store, id, tab, count } = setup();
    useConnectionStore().connections[0]!.db_type = "sqlserver";
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...rows(), columns: ["Message"], rows: [["Changed database context"]], server_message: true }, rows(1, 2)]);
    await store.executeTabSql(id, "USE other\n" + sql);
    expect(tab.result?.sourceExecutionTarget?.database).toBe("other");
    expect(tab.results?.[0]?.batchExecutionTarget?.database).toBe("db");
    expect(vi.mocked(api.executeQuery).mock.calls[0]?.[1]).toBe("other");
    const manual = store.countTabResultRows(id);
    count.resolve(rows(42));
    expect(await manual).toBe(42);
    expect(api.executeQuery).toHaveBeenCalledOnce();
    expect(tab.resultTotalRowCount).toBe(42);
  });
  it("reuses one count across compatible full pages", async () => {
    const { store, id, tab, count } = setup();
    await store.executeTabSql(id, sql);
    await store.executeTabSql(id, sql, nextPage);
    expect(api.executeQuery).toHaveBeenCalledOnce();
    count.resolve(rows(42));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(42);
    expect(tab.resultTotalRowCountLoading).toBe(false);
  });
  it.each(["success", "failure"])("preserves an exact last page against a late count %s", async (outcome) => {
    const { store, id, tab, count } = setup();
    await store.executeTabSql(id, sql);
    expect(tab.resultTotalRowCountLoading).toBe(true);
    vi.mocked(api.executeMulti).mockResolvedValueOnce([{ ...rows(3), page_has_more: false }]);
    await store.executeTabSql(id, sql, nextPage);
    expect(tab.resultTotalRowCount).toBe(3);
    if (outcome === "success") count.resolve(rows(100));
    else count.reject(new Error("old count"));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(3);
    expect(tab.resultTotalRowCountLoading).toBe(false);
  });
  it("does not reuse identical SQL from a different manual transaction", async () => {
    const { store, id, tab } = setup();
    tab.autoCommit = false;
    tab.txnSessionId = "first";
    const first = deferred<QueryResult[]>();
    vi.mocked(api.executeInManualTransaction).mockImplementation(async (session, statement) => (statement === countSql ? (session === "first" ? first.promise : [rows(23)]) : [rows(1, 2)]));
    await store.executeTabSql(id, sql);
    tab.txnSessionId = "second";
    await store.executeTabSql(id, sql, nextPage);
    first.resolve([rows(12)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(23);
    expect(api.executeInManualTransaction).toHaveBeenCalledWith("second", countSql, "db", undefined, 1);
    expect(api.closeClientConnectionSession).not.toHaveBeenCalled();
  });
  it("does not return a stale manual count after changing targets", async () => {
    const { store, id, tab, count } = setup();
    tab.result = rows(1, 2);
    tab.resultCountSql = countSql;
    const result = store.countTabResultRows(id);
    store.updateConnection(id, "other", "other-db");
    count.resolve(rows(80));
    expect(await result).toBeUndefined();
  });
  it("closes every old session on the original target while switching connections", async () => {
    const { store, id } = setup();
    store.updateConnection(id, "other", "other-db");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.closeClientConnectionSession).toHaveBeenCalledWith("c", "db", id + ":count");
    for (const [connection, database] of vi.mocked(api.closeClientConnectionSession).mock.calls) expect([connection, database]).toEqual(["c", "db"]);
  });
  it("keeps a pending result selected and counts the background worker in its own tab", async () => {
    const { store, id, tab, count } = setup();
    vi.spyOn(tabResultCache, "writeTabResultSnapshot").mockResolvedValue(true);
    const target = { connectionId: "c", database: "other" };
    const worker = store.createMultiDbExecutionWorker(id, target, "scope")!;
    const background = deferred<QueryResult[]>();
    const foreground = deferred<QueryResult[]>();
    vi.mocked(api.executeMulti).mockReturnValueOnce(background.promise).mockReturnValueOnce(foreground.promise);
    const batch = store.executeTabSql(worker, sql);
    await vi.advanceTimersByTimeAsync(0);
    const running = store.executeTabSql(id, "SELECT 3", { openInNewResultTab: true });
    await vi.advanceTimersByTimeAsync(0);
    const pendingId = resultRunItems(tab)[0]!.id;
    background.resolve([rows(1, 2)]);
    await batch;
    const workerRun = store.captureMultiDbExecutionWorkerResult(id, worker, sql, { kind: "multi-db", batchId: "batch", target, status: "success" });
    await store.removeMultiDbExecutionWorker(worker, "scope");
    expect(resultRunItems(tab)).toMatchObject([
      { id: pendingId, sequence: 1, active: true, pending: true },
      { id: workerRun, sequence: 2, active: false },
    ]);
    expect(tab.result).toBeUndefined();
    count.resolve(rows(51));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultRuns?.find((run) => run.id === workerRun)).toMatchObject({ resultTotalRowCount: 51, resultEvicted: true });
    expect(tab.resultTotalRowCount).toBeUndefined();
    foreground.resolve([rows(3)]);
    await running;
    expect(tab.resultRuns?.map((run) => run.id)).toEqual([pendingId, workerRun]);
    expect(tab.result?.rows).toEqual([[3]]);
  });

  it("finishes a transferred multi-database count after worker teardown", async () => {
    const { store, id, tab, count } = setup();
    const target = { connectionId: "c", database: "other" };
    const worker = store.createMultiDbExecutionWorker(id, target, "scope")!;
    await store.executeTabSql(worker, sql);
    const runId = store.captureMultiDbExecutionWorkerResult(id, worker, sql, { kind: "multi-db", batchId: "batch", target, status: "success" });
    expect(tab.resultTotalRowCountLoading).toBe(true);
    await store.removeMultiDbExecutionWorker(worker, "scope");
    count.resolve(rows(51));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(51);
    expect(tab.resultTotalRowCountLoading).toBe(false);
    expect(tab.resultRuns?.find((r) => r.id === runId)?.resultTotalRowCount).toBe(51);
  });
  it("does not close the next request's count session when an older request finishes", async () => {
    const { store, id, tab, count } = setup();
    const second = deferred<QueryResult>();
    await store.executeTabSql(id, sql);
    vi.mocked(api.executeQuery).mockReturnValueOnce(second.promise);
    await store.executeTabSql(id, sql);
    const sessions = vi.mocked(api.executeQuery).mock.calls.map((args) => args[5]?.clientSessionId);
    expect(sessions).toHaveLength(2);
    count.resolve(rows(9));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.closeClientConnectionSession).not.toHaveBeenCalledWith("c", "db", sessions[1]);
    expect(tab.resultTotalRowCountLoading).toBe(true);
    second.resolve(rows(11));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(11);
    expect(api.closeClientConnectionSession).toHaveBeenCalledTimes(2);
  });
  it("keeps a count attached across a local sort of the same page", async () => {
    const { store, id, tab, count } = setup();
    await store.executeTabSql(id, sql);
    store.sortTabResultLocally(id, "n", 0, "desc");
    count.resolve(rows(62));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCountLoading).toBe(false);
    expect(tab.resultTotalRowCount).toBe(62);
    expect(api.executeQuery).toHaveBeenCalledOnce();
  });
  it.each([true, false])("checks the automatic count setting (%s) when table count SQL is ready", async (enabled) => {
    const { store, count } = setup();
    Object.assign(useConnectionStore().getConfig("c")!, { db_type: "iris", driver_profile: "cache" });
    const id = store.createTab("c", "db", "users", "data");
    const build = deferred<string>();
    vi.mocked(api.buildDataGridCountSql).mockReturnValueOnce(build.promise);
    await store.executeTabSql(id, "SELECT * FROM users", { pagination: { limit: 2, offset: 0 } });
    expect(api.buildDataGridCountSql).toHaveBeenCalledOnce();
    expect(store.getExecutionTab(id)?.resultTotalRowCountLoading).toBe(true);
    useSettingsStore().editorSettings.autoCalculateTotalRows = enabled;
    build.resolve("SELECT COUNT(*) FROM users");
    count.resolve(rows(53));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeQuery).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(store.getExecutionTab(id)?.resultTotalRowCount).toBe(enabled ? 53 : undefined);
    expect(store.getExecutionTab(id)?.resultTotalRowCountLoading).toBe(false);
  });
  it("drops delayed data-tab count SQL when a new connection owns the tab", async () => {
    const { store } = setup();
    const id = store.createTab("c", "db", "users", "data");
    const build = deferred<string>();
    vi.mocked(api.buildDataGridCountSql).mockReturnValueOnce(build.promise);
    await store.executeTabSql(id, "SELECT * FROM users", { pagination: { limit: 2, offset: 0 } });
    expect(api.buildDataGridCountSql).toHaveBeenCalledOnce();
    store.updateConnection(id, "next", "db2");
    build.resolve("SELECT COUNT(*) FROM users");
    await vi.advanceTimersByTimeAsync(0);
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(store.getExecutionTab(id)?.resultTotalRowCountLoading).toBe(false);
  });
  it("keeps inactive run totals separate when two workers count the same SQL", async () => {
    const { store, id, tab, count } = setup();
    const capture = async (database: string) => {
      const target = { connectionId: "c", database };
      const worker = store.createMultiDbExecutionWorker(id, target, "scope")!;
      await store.executeTabSql(worker, sql);
      const run = store.captureMultiDbExecutionWorkerResult(id, worker, sql, { kind: "multi-db", batchId: "batch", target, status: "success" });
      await store.removeMultiDbExecutionWorker(worker, "scope");
      return run;
    };
    const first = await capture("first");
    const second = deferred<QueryResult>();
    vi.mocked(api.executeQuery).mockReturnValueOnce(second.promise);
    const active = await capture("second");
    count.resolve(rows(71));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.activeResultRunId).toBe(active);
    expect(tab.resultTotalRowCountLoading).toBe(true);
    expect(tab.resultTotalRowCount).toBeUndefined();
    const saved = tab.resultRuns?.find((run) => run.id === first);
    expect(saved?.resultTotalRowCount).toBe(71);
    expect(saved?.resultTotalRowCountLoading).toBe(false);
    second.resolve(rows(83));
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultTotalRowCount).toBe(83);
    expect(api.executeQuery).toHaveBeenCalledTimes(2);
  });
  it("does not revive a pending count from a disk snapshot", () => {
    const run = { id: "saved", title: "run", sequence: 1, sql, createdAt: 1, result: rows(1), resultViewGeneration: "page", resultCountSql: countSql, resultTotalRowCountLoading: true };
    const cached = decodeTabResultSnapshot(encodeTabResultSnapshot({ resultRuns: [run], cachedAt: 1 }))!.resultRuns![0]!;
    expect(cached.resultTotalRowCountLoading).toBeFalsy();
  });
  it("prefers a newer count over the same evicted page's snapshot, but not another page's count", () => {
    const run = { id: "saved", title: "run", sequence: 1, sql, createdAt: 1, result: rows(1), resultViewGeneration: "page", resultCountSql: countSql, resultTotalRowCount: 20 };
    const current = { ...run, result: undefined, resultTotalRowCountLoading: false, resultTotalRowCount: 49 };
    expect(withCurrentRunMetadata(run, current).resultTotalRowCount).toBe(49);
    expect(withCurrentRunMetadata(run, { ...current, resultViewGeneration: "another" }).resultTotalRowCount).toBe(20);
  });
  it("does not auto-count when disabled and retries after a failed manual request", async () => {
    const { store, id, tab } = setup();
    useSettingsStore().editorSettings.autoCalculateTotalRows = false;
    await store.executeTabSql(id, sql);
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(tab.resultTotalRowCountLoading).toBe(false);
    vi.mocked(api.executeQuery).mockRejectedValueOnce(new Error("count failed")).mockResolvedValueOnce(rows(18));
    await expect(store.countTabResultRows(id)).rejects.toThrow("count failed");
    expect(await store.countTabResultRows(id)).toBe(18);
    expect(api.executeQuery).toHaveBeenCalledTimes(2);
  });

  it.each(["before", "after"])("applies a count completed %s restoring the evicted tab without recounting", async (when) => {
    const { store, tab, id, count } = setup();
    const write = vi.spyOn(tabResultCache, "writeTabResultSnapshot").mockResolvedValue(true);
    await store.executeTabSql(id, sql);
    expect(tab.resultTotalRowCountLoading).toBe(true);
    tab.resultEstimatedBytes = 200 * 1024 * 1024;
    const other = store.createTab("c", "db", "other", "query", undefined, "SELECT 2", undefined, { forceNew: true });
    store.activateTab(other);
    await vi.advanceTimersByTimeAsync(0);
    expect(tab.resultEvicted).toBe(true);
    expect(tab.result).toBeUndefined();
    const snapshot = write.mock.calls.find(([key]) => key === tab.resultCacheKey)?.[1];
    expect(snapshot?.resultViewGeneration).toBe(tab.resultViewGeneration);
    vi.spyOn(tabResultCache, "readTabResultSnapshot").mockResolvedValueOnce(snapshot);
    if (when === "before") {
      count.resolve(rows(64));
      await vi.advanceTimersByTimeAsync(0);
    }
    await store.reloadEvictedTab(id);
    expect(tab.result?.rows).toEqual([[1], [2]]);
    if (when === "after") {
      expect(tab.resultTotalRowCountLoading).toBe(true);
      count.resolve(rows(64));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(tab.resultTotalRowCount).toBe(64);
    expect(tab.resultTotalRowCountLoading).toBe(false);
    expect(api.executeQuery).toHaveBeenCalledOnce();
    expect(api.executeMulti).toHaveBeenCalledOnce();
  });
});
