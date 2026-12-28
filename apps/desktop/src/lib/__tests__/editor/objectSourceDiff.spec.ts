import { describe, expect, it } from "vitest";
import { computeObjectSourceLineDiff, OBJECT_SOURCE_DIFF_MAX_CHARS, shouldConfirmObjectSourceSave } from "@/lib/editor/objectSourceDiff";

describe("computeObjectSourceLineDiff", () => {
  it("returns empty markers when baseline is undefined or unchanged", () => {
    expect(computeObjectSourceLineDiff(undefined, "SELECT 1").hasChanges).toBe(false);
    expect(computeObjectSourceLineDiff("SELECT 1\r\n", "SELECT 1\n").hasChanges).toBe(false);
  });

  it("marks added, modified, and deleted anchor lines accurately", () => {
    const before = ["CREATE OR REPLACE PROCEDURE demo AS", "BEGIN", "  DBMS_OUTPUT.PUT_LINE('old');", "  NULL;", "END;"].join("\n");
    const after = ["CREATE OR REPLACE PROCEDURE demo AS", "  v_flag NUMBER := 1;", "BEGIN", "  DBMS_OUTPUT.PUT_LINE('new');", "END;"].join("\n");

    const result = computeObjectSourceLineDiff(before, after);
    expect(result.skipped).toBe(false);
    expect(result.hasChanges).toBe(true);
    expect(result.summary).toEqual({ added: 1, modified: 1, deleted: 1 });
    expect(result.markers.get(2)).toEqual({ kind: "added" });
    expect(result.markers.get(4)).toEqual({ kind: "modified", hasDeletedBelow: true });
  });

  it("anchors pure deletions onto the adjacent line", () => {
    const before = "line1\nline2\nline3\n";
    const after = "line1\nline3\n";
    const result = computeObjectSourceLineDiff(before, after);
    expect(result.summary).toEqual({ added: 0, modified: 0, deleted: 1 });
    expect(result.markers.get(2)).toEqual({ hasDeletedAbove: true });
  });

  it("skips line diff for oversized source files while preserving hasChanges", () => {
    const big = "x\n".repeat(OBJECT_SOURCE_DIFF_MAX_CHARS / 2);
    const result = computeObjectSourceLineDiff(big, `${big}y\n`);
    expect(result.skipped).toBe(true);
    expect(result.hasChanges).toBe(true);
    expect(result.markers.size).toBe(0);
    expect(result.summary).toEqual({ added: 0, modified: 0, deleted: 0 });
  });
});

describe("shouldConfirmObjectSourceSave", () => {
  it("prompts only for modified persisted object sources", () => {
    expect(shouldConfirmObjectSourceSave({ objectSource: { draft: false }, sql: "CREATE VIEW v AS SELECT 2", originalSql: "CREATE VIEW v AS SELECT 1" })).toBe(true);
    expect(shouldConfirmObjectSourceSave({ objectSource: { draft: true }, sql: "CREATE VIEW v AS SELECT 2", originalSql: "" })).toBe(false);
    expect(shouldConfirmObjectSourceSave({ objectSource: { draft: false }, sql: "CREATE VIEW v AS SELECT 1\n", originalSql: "CREATE VIEW v AS SELECT 1\r\n" })).toBe(false);
    expect(shouldConfirmObjectSourceSave({ objectSource: undefined, sql: "SELECT 1", originalSql: "SELECT 2" })).toBe(false);
  });
});
