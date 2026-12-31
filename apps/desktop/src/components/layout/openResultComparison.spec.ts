import { describe, expect, it, vi } from "vitest";
import { dataGridColumnLayoutScopeKey, saveDataGridColumnLayout } from "@/lib/dataGrid/dataGridColumnLayoutStorage";
import type { QueryResult, QueryTab, QueryResultRun } from "@/types/database";
import { comparisonSources, comparisonAvailability, comparisonMasks, initialComparison } from "./openResultComparison";
const result = (value: number): QueryResult => ({ columns: ["id"], rows: [[value]], affected_rows: 0, execution_time_ms: 1, has_more: false });
const tab = (id: string, values: QueryResult[]) => ({ mode: "query", id, connectionId: "new", database: "default", schema: "unrelated", title: "Query", results: values, result: values[0] }) as QueryTab;
describe("loaded result comparisons", () => {
  it("retains source targets and statement slots across tabs, preferring a different tab", () => {
    const source = { ...result(1), sourceExecutionTarget: { connectionId: "original", database: "orders" } };
    const first = tab("tab1", [{ ...result(0), server_message: true }, source, result(2)]);
    const second = tab("tab2", [result(3)]);
    const items = comparisonSources([first, second]);
    expect(items.map((i) => [i.tabId, i.item.index])).toEqual([
      ["tab1", 1],
      ["tab1", 2],
      ["tab2", 0],
    ]);
    expect(items[0]?.location).toEqual({ connectionId: "original", database: "orders" });
    expect(items[0]?.item.result).toBe(source);
    expect(initialComparison(items, "tab1", undefined, 1)).toEqual([0, 2]);
    expect(initialComparison(items, "closed", undefined, 1)).toBeUndefined();
  });
  it("allows loaded runs, ignores evicted, hidden duplicates and failed results", () => {
    const t = tab("tab", [result(0)]);
    t.activeResultRunId = "active";
    t.result!.sourceExecutionTarget = { connectionId: "old", database: "retained" };
    t.resultRuns = [
      { id: "active", result: t.result, results: t.results, connectionId: "old" },
      { id: "other", result: result(1), multiDbExecution: { kind: "multi-db", target: { connectionId: "peer", database: "remote" } } },
      { id: "disk", result: result(3), resultCacheState: "disk" },
      { id: "err", result: { ...result(4), execution_error: true } },
    ] as QueryResultRun[];
    const items = comparisonSources([t]);
    expect(items.map((s) => s.location.connectionId)).toEqual(["old", "peer"]);
    expect(initialComparison(items, "tab", "other", 0)).toEqual([1, 0]);
    expect(initialComparison(items, "tab", "disk", 0)).toBeUndefined();
    expect(comparisonAvailability(items, [t]).every(Boolean)).toBe(true);
    t.resultRuns!.pop();
    t.resultRuns!.splice(1, 1);
    expect(comparisonAvailability(items, [t]).every(Boolean)).toBe(false);
  });
  it("invalidates a closed, rerun or replaced source even when result slots are reused", () => {
    const a = tab("a", [result(1)]),
      b = tab("b", [result(2)]);
    const items = comparisonSources([a, b]);
    expect(comparisonAvailability(items, [a]).every(Boolean)).toBe(false);
    b.resultViewGeneration = "new";
    expect(comparisonAvailability(items, [a, b]).every(Boolean)).toBe(false);
    b.resultViewGeneration = undefined;
    b.results = [result(3)];
    expect(comparisonAvailability(items, [a, b]).every(Boolean)).toBe(false);
  });
  it("keeps the active pair when an unrelated result is evicted", () => {
    const tabs = ["a", "b", "c"].map((id, i) => tab(id, [result(i)]));
    const items = comparisonSources(tabs);
    tabs[2]!.resultCacheState = "disk";
    expect(comparisonAvailability(items, tabs)).toEqual([true, true, false]);
  });
  it("omits nonquery and evicted tabs and never compares one result with itself", () => {
    const t = tab("a", [result(1)]);
    const items = comparisonSources([t, { ...t, mode: "data" }, { ...t, resultEvicted: true }]);
    expect(items).toHaveLength(1);
    expect(initialComparison(items, "a", undefined, 0)).toBeUndefined();
  });
});

describe("side-by-side display guards", () => {
  it("checks aliases against each result's physical mask scope, never a sibling statement's metadata", () => {
    const first = tab("a", [result(1), result(2)]);
    first.queryDisplaySourceColumns = [{ sourceKey: "q", tableName: "people", sourceColumn: "private_id", schema: "public", database: "orders" }];
    first.result!.sourceExecutionTarget = { connectionId: "original", database: "orders", schema: "public" };
    first.results![1]!.sourceExecutionTarget = first.result!.sourceExecutionTarget;
    const sources = comparisonSources([first]);
    expect(sources[0]!.metadata?.queryDisplaySourceColumns).toBe(first.queryDisplaySourceColumns);
    expect(sources[1]!.metadata).toBeUndefined();
    const masks = comparisonMasks({
      columnFormatters: {
        "original::orders::public::people::private_id": { kind: "mask", prefix: 1, suffix: 1 },
        "new::orders::public::people::id": { kind: "number", useGrouping: true },
      },
      customColumnFormatters: {},
    });
    expect(masks.size).toBe(1);
    expect(comparisonAvailability(sources, [first], masks)).toEqual([false, false]);
    expect(comparisonAvailability(sources, [first], new Set(["original::orders::public::people::other"]))).toEqual([true, false]);
    expect(comparisonAvailability(sources, [first], new Set(["new::orders::public::people::private_id"]))).toEqual([true, true]);
    first.result!.sourceExecutionTarget.database = "changed";
    expect(comparisonAvailability(sources, [first])).toEqual([false, false]);
  });

  it("uses an inactive run's own source and invalidates an evicted or rerun comparison", () => {
    const a = tab("a", [result(1)]);
    a.activeResultRunId = "current";
    const historical: QueryResultRun = {
      id: "old",
      title: "Run 1",
      sequence: 1,
      createdAt: 1,
      connectionId: "old-connection",
      result: { ...result(2), sourceExecutionTarget: { connectionId: "old-connection", database: "db" } },
      sql: "select id from users",
      querySourceColumns: ["id"],
      tableMeta: { tableName: "users", columns: [], primaryKeys: [] },
    };
    a.resultRuns = [historical];
    const items = comparisonSources([a]);
    expect(items[1]?.sql).toBe(historical.sql);
    expect(comparisonAvailability(items, [a], new Set(), new Set(["new"]))).toEqual([true, false]);
    expect(initialComparison(items, a.id, "old", 0)).toEqual([1, 0]);
    expect(initialComparison(items, a.id, "old", 2, true)).toEqual([1, 0]);
    expect(initialComparison(items, a.id, "old", 2)).toBeUndefined();
    expect(initialComparison(items, a.id, "missing", 2, true)).toBeUndefined();
    expect(comparisonAvailability(items, [a], new Set(["old-connection::db::::users::id"]))).toEqual([true, false]);
    historical.resultCacheState = "disk";
    expect(comparisonAvailability(items, [a])).toEqual([true, false]);
    historical.resultCacheState = "memory";
    a.isExecuting = true;
    expect(comparisonAvailability(items, [a])).toEqual([false, false]);
  });

  it("invalidates a result whose editor switched connections without a retained execution target", () => {
    const a = tab("a", [result(1)]);
    a.activeResultRunId = "current";
    a.resultRuns = [{ id: "current", connectionId: a.connectionId, title: "Run", sequence: 1, sql: "select id", createdAt: 1, result: a.result }];
    const items = comparisonSources([a]);
    expect(items).toHaveLength(1);
    a.connectionId = "other";
    expect(comparisonAvailability(items, [a])).toEqual([false]);
    expect(comparisonSources([a])).toHaveLength(0);
    a.result!.sourceExecutionTarget = { connectionId: "new", database: "default" };
    expect(comparisonSources([a])[0]!.location).toEqual({ connectionId: "new", database: "default" });
  });

  it("never assigns a retained result with no connection identity to the active editor", () => {
    const a = tab("a", [result(1)]);
    a.resultRuns = [{ id: "unattributed", title: "Earlier", sequence: 1, sql: "select id", createdAt: 1, result: result(2) }];
    expect(comparisonSources([a])).toHaveLength(1);
  });

  it("checks saved hidden columns and stale alias mappings when a connection uses masks", () => {
    const a = tab("a", [result(1)]);
    a.querySourceColumns = ["id"];
    a.tableMeta = { tableName: "orders", columns: [], primaryKeys: [] };
    const items = comparisonSources([a]);
    const masks = new Set(["new::default::unrelated::orders::phone"]);
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) });
    try {
      expect(comparisonAvailability(items, [a], masks)).toEqual([true]);
      const key = dataGridColumnLayoutScopeKey({ ...items[0]!.location, columns: ["id"], sourceColumns: ["id"], context: "results", tableName: "orders" });
      saveDataGridColumnLayout(key, { orderKeys: [], hiddenKeys: ["id\u00000"] });
      expect(comparisonAvailability(items, [a], masks)).toEqual([false]);
      data.clear();
      a.querySourceColumns = ["new_mapping"];
      expect(comparisonAvailability(items, [a], masks)).toEqual([false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("excludes ambiguous statements and non-grid results without changing their source tabs", () => {
    const a = tab("a", [{ ...result(1), sourceStatementAmbiguous: true }, { ...result(2), mongo_documents: [] }, result(3)]);
    const items = comparisonSources([a]);
    expect(items.map((item) => item.item.index)).toEqual([2]);
    expect(a.results).toHaveLength(3);
  });
});
