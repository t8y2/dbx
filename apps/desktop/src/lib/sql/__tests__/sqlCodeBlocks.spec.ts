import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { executableCodeBlockRangeStartingAt, executableStatementRangeCacheForDoc, mapStatementGutterStartIndex, statementGutterCodeBlockAt, statementGutterStartIndexForCache } from "@/lib/sql/executableStatementRangeCache";
import { buildUnwrapCodeBlockEdit, buildWrapCodeBlockEdit, executableCodeBlockRange, findEnclosingCodeBlock, isCodeBlockExecutable, nextDefaultCodeBlockName, parseSqlCodeBlocks, parseSqlCodeBlocksInDoc } from "@/lib/sql/sqlCodeBlocks";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";

function applyEdit(docText: string, edit: ReturnType<typeof buildWrapCodeBlockEdit>) {
  const state = EditorState.create({ doc: docText });
  const next = state.update({ changes: edit.changes, selection: edit.selection }).state;
  return {
    text: next.doc.toString(),
    selected: next.sliceDoc(next.selection.main.from, next.selection.main.to),
    selection: { anchor: next.selection.main.anchor, head: next.selection.main.head },
  };
}

describe("sqlCodeBlocks", () => {
  it("parses -- region / -- endregion and -- #region / -- #endregion case-insensitively", () => {
    const sql = ["-- region 1. 定义查询参数", "SET @keyword = '123';", "SET @keyword = TRIM(@keyword);", "-- endregion", "", "  -- #REGION 2. Init Vars  ", "  SET @a = NULL;", "  -- #ENDREGION trailing note"].join("\n");

    const blocks = parseSqlCodeBlocks(sql, "mysql");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      name: "1. 定义查询参数",
      startLine: 1,
      endLine: 4,
      depth: 0,
    });
    expect(sql.slice(blocks[0]!.bodyFrom, blocks[0]!.bodyTo)).toBe("SET @keyword = '123';\nSET @keyword = TRIM(@keyword);");

    expect(blocks[1]).toMatchObject({
      name: "2. Init Vars",
      startLine: 6,
      endLine: 8,
      depth: 0,
    });
    expect(sql.slice(blocks[1]!.bodyFrom, blocks[1]!.bodyTo)).toBe("  SET @a = NULL;");
  });

  it("handles CRLF line endings and parses Text without calling doc.toString()", () => {
    const crlf = "-- region CRLF Block\r\nSELECT 1;\r\nSELECT 2;\r\n-- endregion";
    const crlfBlocks = parseSqlCodeBlocks(crlf, "mysql");
    expect(crlfBlocks).toHaveLength(1);
    expect(crlf.slice(crlfBlocks[0]!.bodyFrom, crlfBlocks[0]!.bodyTo)).toBe("SELECT 1;\r\nSELECT 2;");

    const doc = Text.of(["-- region Doc Block", "SELECT 1;", "-- endregion"]);
    const toStringSpy = vi.spyOn(doc, "toString");
    const docBlocks = parseSqlCodeBlocksInDoc(doc, "mysql");
    expect(toStringSpy).not.toHaveBeenCalled();
    expect(docBlocks).toHaveLength(1);
    expect(docBlocks[0]!.name).toBe("Doc Block");
    expect(doc.sliceString(docBlocks[0]!.bodyFrom, docBlocks[0]!.bodyTo)).toBe("SELECT 1;");
  });

  it("supports // region for MongoDB shell and ignores non-keyword words like -- regional", () => {
    const mongo = ["// region Queries", "db.users.find({})", "// endregion"].join("\n");
    const mongoBlocks = parseSqlCodeBlocks(mongo, "mongodb");
    expect(mongoBlocks).toHaveLength(1);
    expect(mongoBlocks[0]!.name).toBe("Queries");

    const sql = ["-- regional stats", "SELECT 1;", "-- endregional", "SELECT 2; -- region inline", "-- endregion"].join("\n");
    expect(parseSqlCodeBlocks(sql, "mysql")).toEqual([]);
  });

  it("ignores region directives inside strings, dollar-quotes, and block comments", () => {
    const sql = [
      "SELECT '",
      "-- region fake single",
      "SELECT 1;",
      "-- endregion",
      "';",
      "/*",
      "-- region fake block comment",
      "SELECT 2;",
      "-- endregion",
      "*/",
      "SELECT $$",
      "-- region fake dollar",
      "SELECT 3;",
      "-- endregion",
      "$$;",
      "-- normal comment with apostrophe's shouldn't break lexer",
      "-- region Real Block",
      "SELECT 4;",
      "-- endregion",
    ].join("\n");

    const blocks = parseSqlCodeBlocks(sql, "postgres");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.name).toBe("Real Block");
    expect(sql.slice(blocks[0]!.bodyFrom, blocks[0]!.bodyTo)).toBe("SELECT 4;");
  });

  it("ignores nested SQL Server block comments and supports nested code blocks", () => {
    const sql = ["/* outer /* inner", "-- region fake nested comment", "*/ still comment", "-- endregion", "*/", "-- region Outer", "SELECT 1;", "-- region Inner", "SELECT 2;", "-- endregion", "SELECT 3;", "-- endregion"].join("\n");

    const blocks = parseSqlCodeBlocks(sql, "sqlserver");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ name: "Outer", depth: 0 });
    expect(blocks[1]).toMatchObject({ name: "Inner", depth: 1 });

    expect(findEnclosingCodeBlock(blocks, sql.indexOf("SELECT 2"))?.name).toBe("Inner");
    expect(findEnclosingCodeBlock(blocks, sql.indexOf("SELECT 1"))?.name).toBe("Outer");
    expect(findEnclosingCodeBlock(blocks, sql.indexOf("-- region Inner"))?.name).toBe("Inner");
    expect(findEnclosingCodeBlock(blocks, sql.indexOf("/* outer"))).toBeNull();
  });

  it("determines executability accurately for empty, comment-only, mid-statement, and valid blocks", () => {
    const sql = ["-- region Empty", "-- endregion", "", "-- region CommentOnly", "-- just a note", "-- endregion", "", "SELECT", "-- region MidStatement", "  1 AS a,", "  2 AS b", "-- endregion", "FROM dual;", "", "-- region Runnable", "SET @a = 1;", "SET @b = 2;", "-- endregion"].join("\n");

    const ranges = executableStatementRanges(sql, "mysql");
    const blocks = parseSqlCodeBlocks(sql, "mysql");
    expect(blocks.map((block) => [block.name, isCodeBlockExecutable(block, ranges)])).toEqual([
      ["Empty", false],
      ["CommentOnly", false],
      ["MidStatement", false],
      ["Runnable", true],
    ]);
  });

  it("preserves MySQL DELIMITER prefix and exact statement offsets for code block execution", () => {
    const procedure = "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND //";
    const sql = ["DELIMITER //", "-- region Routine", procedure, "-- endregion", "DELIMITER ;", "SELECT 2;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const blockHeaderLine = doc.line(2);

    const execution = executableCodeBlockRangeStartingAt(cache, blockHeaderLine.from);
    expect(execution).not.toBeNull();
    expect(execution!.cursorFrom).toBe(blockHeaderLine.from);
    expect(execution!.range.sql).toBe(`DELIMITER //\n${procedure}`);

    const parsed = executableStatementRanges(execution!.range.sql, "mysql");
    expect(parsed).toHaveLength(1);
    expect(execution!.range.from + parsed[0]!.from).toBe(sql.indexOf("CREATE PROCEDURE"));
    expect(execution!.range.from + parsed[0]!.to).toBe(sql.indexOf("END //") + "END".length);
  });

  it("tracks code block starts in StatementGutterStartIndex across edits", () => {
    const doc = Text.of(["-- region Params", "SET @a = 1;", "-- endregion"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const index = statementGutterStartIndexForCache(cache);
    expect(statementGutterCodeBlockAt(index, 0)).toEqual({ name: "Params" });

    const state = EditorState.create({ doc });
    const tr = state.update({ changes: { from: 0, insert: "\n" } });
    const mapped = mapStatementGutterStartIndex(index, tr.changes);
    expect(statementGutterCodeBlockAt(mapped, 0)).toBeNull();
    expect(statementGutterCodeBlockAt(mapped, 1)).toEqual({ name: "Params" });
  });

  it("wraps selections cleanly with indentation preservation and selects the block name", () => {
    const source = "SELECT 0;\n  SET @a = 1;\n    SET @b = 2;\nSELECT 3;";
    const doc = Text.of(source.split("\n"));
    // Selection ending at column 0 of line 4 should not swallow line 4
    const edit = buildWrapCodeBlockEdit(doc, { from: source.indexOf("SET @a"), to: source.indexOf("SELECT 3") }, { databaseType: "mysql", name: "Block 1" });

    const result = applyEdit(source, edit);
    expect(result.text).toBe(["SELECT 0;", "  -- region Block 1", "  SET @a = 1;", "    SET @b = 2;", "  -- endregion", "SELECT 3;"].join("\n"));
    expect(result.selected).toBe("Block 1");

    // Round-trip unwrap restores the exact original document
    const wrappedDoc = Text.of(result.text.split("\n"));
    const [block] = parseSqlCodeBlocksInDoc(wrappedDoc, "mysql");
    expect(block).toBeDefined();
    const unwrapped = applyEdit(result.text, buildUnwrapCodeBlockEdit(wrappedDoc, block!));
    expect(unwrapped.text).toBe(source);
  });

  it("round-trips wrapping and unwrapping at EOF and handles empty-block unwrap", () => {
    const eofSource = "SELECT 1;\nSELECT 2;";
    const doc = Text.of(eofSource.split("\n"));
    const wrapped = applyEdit(eofSource, buildWrapCodeBlockEdit(doc, { from: 0, to: eofSource.length }, { databaseType: "mysql", name: "All" }));
    expect(wrapped.text).toBe("-- region All\nSELECT 1;\nSELECT 2;\n-- endregion");

    const wrappedDoc = Text.of(wrapped.text.split("\n"));
    const [block] = parseSqlCodeBlocksInDoc(wrappedDoc, "mysql");
    const unwrapped = applyEdit(wrapped.text, buildUnwrapCodeBlockEdit(wrappedDoc, block!));
    expect(unwrapped.text).toBe(eofSource);

    const emptyDocText = "SELECT 1;\n-- region Empty\n-- endregion\nSELECT 2;";
    const emptyDoc = Text.of(emptyDocText.split("\n"));
    const [emptyBlock] = parseSqlCodeBlocksInDoc(emptyDoc, "mysql");
    expect(executableCodeBlockRange(emptyDoc, emptyBlock!, executableStatementRanges(emptyDocText, "mysql"))).toBeNull();
    const unwrappedEmpty = applyEdit(emptyDocText, buildUnwrapCodeBlockEdit(emptyDoc, emptyBlock!));
    expect(unwrappedEmpty.text).toBe("SELECT 1;\nSELECT 2;");
  });

  it("picks the lowest unused sequential default name", () => {
    const sql = ["-- region Block 1", "SELECT 1;", "-- endregion", "-- region Block 3", "SELECT 2;", "-- endregion"].join("\n");
    const blocks = parseSqlCodeBlocks(sql, "mysql");
    expect(nextDefaultCodeBlockName(blocks, "Block")).toBe("Block 2");
  });
});
