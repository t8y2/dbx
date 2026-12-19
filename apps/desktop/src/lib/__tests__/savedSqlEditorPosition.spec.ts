import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetSavedSqlEditorPositionsForTests, createSavedSqlEditorFoldSnapshot, createSavedSqlEditorPosition, forgetSavedSqlEditorPosition, restoreSavedSqlEditorPosition, saveSavedSqlEditorPosition } from "../app/savedSqlEditorPosition";

vi.mock("@/lib/backend/api", () => ({
  loadSavedSqlEditorPositions: vi.fn().mockResolvedValue(null),
  saveSavedSqlEditorPositions: vi.fn().mockResolvedValue(undefined),
}));

const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  __resetSavedSqlEditorPositionsForTests();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});

describe("savedSqlEditorPosition", () => {
  it("round-trips backward ranges around an empty main caret across CRLF and LF", async () => {
    const sql = "SELECT 1;\r\nSELECT 2;\r\nSELECT 3;";
    const main = { anchor: 13, head: 13 };
    const selection = { ...main, ranges: [{ anchor: 0, head: 9 }, main, { anchor: 29, head: 20 }], mainIndex: 1 };
    const position = createSavedSqlEditorPosition({ savedSqlId: "multi", sql, selection });
    await saveSavedSqlEditorPosition(position);
    expect(restoreSavedSqlEditorPosition("multi", sql).selection).toEqual(selection);
    expect(restoreSavedSqlEditorPosition("multi", sql.replaceAll("\r\n", "\n")).selection).toEqual(selection);
  });

  it("keeps Find navigation separate from a manual selection of the same text", async () => {
    const sql = "SELECT 1;";
    const selection = { anchor: 7, head: 8, automaticSearch: true };
    await saveSavedSqlEditorPosition(createSavedSqlEditorPosition({ savedSqlId: "find", sql, selection }));
    expect(restoreSavedSqlEditorPosition("find", sql).selection).toEqual(selection);
    const legacy = createSavedSqlEditorPosition({ savedSqlId: "legacy", sql, selection: { anchor: 8, head: 7 } });
    __resetSavedSqlEditorPositionsForTests([legacy]);
    expect(restoreSavedSqlEditorPosition("legacy", "-- hi\n" + sql).selection).toEqual({ anchor: 14, head: 13 });
  });

  it("does not select stale secondary SQL after a same-length edit outside the main anchor", async () => {
    const sql = "SELECT 1;" + " ".repeat(200) + "SELECT 2;";
    const main = { anchor: 2, head: 2 };
    const selection = { ...main, ranges: [main, { anchor: sql.length - 9, head: sql.length }], mainIndex: 0 };
    await saveSavedSqlEditorPosition(createSavedSqlEditorPosition({ savedSqlId: "changed", sql, selection }));
    expect(restoreSavedSqlEditorPosition("changed", sql.replace("2", "3")).selection).toEqual(main);
  });

  it("keeps fold offsets when line endings change and drops them when the SQL changes", () => {
    const sql = "SELECT\n  1;";
    const folds = createSavedSqlEditorFoldSnapshot(sql, [{ from: 6, to: 10 }]);
    const crlf = sql.replace("\n", "\r\n");
    saveSavedSqlEditorPosition(createSavedSqlEditorPosition({ savedSqlId: "line-endings", sql: crlf, folds }));

    expect(restoreSavedSqlEditorPosition("line-endings", crlf).folds).toEqual(folds);
    expect(restoreSavedSqlEditorPosition("line-endings", sql).folds).toEqual(folds);
    expect(restoreSavedSqlEditorPosition("line-endings", "SELECT\n  2;").folds).toBeUndefined();
  });

  it("restores the saved cursor and viewport when the file is unchanged", () => {
    const sql = "select 1;\n\nselect 2;\n";
    const head = sql.indexOf("select 2");

    saveSavedSqlEditorPosition(
      createSavedSqlEditorPosition({
        savedSqlId: "file-a",
        sql,
        selection: { anchor: head, head },
        viewport: { scrollTop: 320, scrollLeft: 12 },
        now: 1,
      }),
    );

    expect(restoreSavedSqlEditorPosition("file-a", sql)).toEqual({
      selection: { anchor: head, head },
      viewport: { scrollTop: 320, scrollLeft: 12 },
    });
  });

  it("relocates the cursor by nearby SQL text when content is inserted before it", () => {
    const sql = "select 1;\n\nselect 2;\n";
    const head = sql.indexOf("select 2");
    const nextSql = "-- inserted header\n" + sql;

    saveSavedSqlEditorPosition(
      createSavedSqlEditorPosition({
        savedSqlId: "file-b",
        sql,
        selection: { anchor: head, head },
        viewport: { scrollTop: 320, scrollLeft: 12 },
        now: 1,
      }),
    );

    expect(restoreSavedSqlEditorPosition("file-b", nextSql)).toEqual({
      selection: { anchor: nextSql.indexOf("select 2"), head: nextSql.indexOf("select 2") },
      viewport: undefined,
    });
  });

  it("falls back to a safe offset when the previous context no longer exists", () => {
    const sql = "select 1;\n\nselect 2;\n";
    const head = sql.indexOf("select 2");

    saveSavedSqlEditorPosition(
      createSavedSqlEditorPosition({
        savedSqlId: "file-c",
        sql,
        selection: { anchor: head, head },
        now: 1,
      }),
    );

    const restored = restoreSavedSqlEditorPosition("file-c", "select 1;");

    expect(restored.selection).toEqual({ anchor: "select 1;".length, head: "select 1;".length });
    expect(restored.viewport).toBeUndefined();
  });

  it("forgets a deleted saved SQL file position", () => {
    saveSavedSqlEditorPosition(
      createSavedSqlEditorPosition({
        savedSqlId: "file-d",
        sql: "select 1;",
        selection: { anchor: 3, head: 3 },
        now: 1,
      }),
    );

    forgetSavedSqlEditorPosition("file-d");

    expect(restoreSavedSqlEditorPosition("file-d", "select 1;")).toEqual({});
  });

  it("keeps only the most recent saved SQL file positions", () => {
    for (let index = 0; index < 205; index += 1) {
      saveSavedSqlEditorPosition(
        createSavedSqlEditorPosition({
          savedSqlId: `file-${index}`,
          sql: "select 1;",
          selection: { anchor: 0, head: 0 },
          now: index,
        }),
      );
    }

    expect(restoreSavedSqlEditorPosition("file-0", "select 1;")).toEqual({});
    expect(restoreSavedSqlEditorPosition("file-204", "select 1;").selection).toEqual({ anchor: 0, head: 0 });
  });
});
