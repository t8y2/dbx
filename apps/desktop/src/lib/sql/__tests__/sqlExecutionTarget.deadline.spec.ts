import { describe, expect, it } from "vitest";
import { executionDeadlineOverride, type SqlExecutionSnapshot } from "../sqlExecutionTarget";

function snapshot(extra: Partial<SqlExecutionSnapshot> = {}): SqlExecutionSnapshot {
  return { fullSql: "BEGIN NULL; END;", selectedSql: "", cursorPos: 0, selectionFrom: 0, selectionTo: 0, ...extra };
}

describe("executionDeadlineOverride", () => {
  it("clears the deadline only for a snapshot flagged noClientTimeout", () => {
    expect(executionDeadlineOverride(snapshot({ noClientTimeout: true }))).toBe(0);
  });

  it("keeps the configured deadline for every other run", () => {
    expect(executionDeadlineOverride(snapshot())).toBeUndefined();
    expect(executionDeadlineOverride(snapshot({ noClientTimeout: false }))).toBeUndefined();
    expect(executionDeadlineOverride("SELECT 1")).toBeUndefined();
    expect(executionDeadlineOverride(undefined)).toBeUndefined();
  });
});
