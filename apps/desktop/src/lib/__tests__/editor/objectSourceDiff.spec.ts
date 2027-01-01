import { describe, expect, it } from "vitest";
import type { ConnectionConfig, QueryTab } from "@/types/database";
import { captureObjectSourceSavePreview, computeObjectSourceLineDiff, OBJECT_SOURCE_DIFF_MAX_CHARS, shouldConfirmObjectSourceSave } from "@/lib/editor/objectSourceDiff";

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

describe("object source save preview", () => {
  it("rejects a changed target, source or baseline even if the tab is reused", () => {
    const connection = { id: "c", name: "DB", db_type: "postgres", host: "first" } as ConnectionConfig;
    const tab = { connectionId: "c", database: "db", objectSource: { schema: "app", name: "f", objectType: "FUNCTION" }, sql: "new", originalSql: "old" } as QueryTab;
    const current = captureObjectSourceSavePreview(tab, connection);
    expect(current(connection)).toBe(true);
    expect(current(undefined)).toBe(false);
    expect(current({ ...connection, host: "second" })).toBe(false);
    tab.sql = "another";
    expect(current(connection)).toBe(false);
    tab.sql = "new";
    tab.originalSql = "reloaded";
    expect(current(connection)).toBe(false);
    tab.originalSql = "old";
    tab.connectionId = "other";
    expect(current(connection)).toBe(false);
    tab.connectionId = "c";
    tab.objectSource!.name = "renamed";
    expect(current(connection)).toBe(false);
    tab.objectSource = { ...tab.objectSource!, name: "f" };
    expect(current(connection)).toBe(false);
  });
});
