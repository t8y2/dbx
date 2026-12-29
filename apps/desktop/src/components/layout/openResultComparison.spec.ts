import { describe, expect, it } from "vitest";
import type { QueryResult, QueryTab, QueryResultRun } from "@/types/database";
import { comparisonSources, comparisonAvailability, initialComparison } from "./openResultComparison";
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
