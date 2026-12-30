import { describe, expect, it } from "vitest";
import { parseExplainResult, supportsExplainPlan } from "@/lib/diagram/explainPlan";
import type { QueryResult } from "@/types/database";

function plan(...rows: string[]): QueryResult {
  return { columns: ["plan"], rows: rows.map((row) => [row]), affected_rows: 0, execution_time_ms: 1 };
}

describe("Spark editor EXPLAIN", () => {
  it("preserves the plan text across embedded newlines and multiple rows", () => {
    expect(supportsExplainPlan("spark")).toBe(true);
    const result = parseExplainResult("spark", plan("== Physical Plan ==\r\n*(1) Project", "   +- Scan", ""));
    expect(result.databaseType).toBe("spark");
    expect(result.raw).toBe("== Physical Plan ==\n*(1) Project\n   +- Scan\n");
    expect(result.nodes.map((node) => node.title)).toEqual(["== Physical Plan ==", "*(1) Project", "+- Scan"]);
  });

  it("keeps empty plans empty and surfaces query errors", () => {
    expect(parseExplainResult("spark", plan()).nodes).toEqual([]);
    expect(() => parseExplainResult("spark", { ...plan("analysis failed"), execution_error: true })).toThrow("analysis failed");
  });
});
