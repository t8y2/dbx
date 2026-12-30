import { EditorState, Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { executableCodeBlockRangeStartingAt, executableStatementRangeCacheForDoc, mapStatementGutterStartIndex, statementGutterCodeBlockAt, statementGutterStartIndexForCache } from "@/lib/sql/executableStatementRangeCache";
import { buildUnwrapCodeBlockEdit, buildWrapCodeBlockEdit, executableCodeBlockRange, findEnclosingCodeBlock, isCodeBlockExecutable, nextDefaultCodeBlockName, parseSqlCodeBlocksInDoc, validatedWrapCodeBlockEdit } from "@/lib/sql/sqlCodeBlocks";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";
import * as langSql from "@codemirror/lang-sql";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec, type CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { computeBlockFoldRanges } from "@/lib/editor/codemirrorSqlBlockFolding";
import { sqlRegionDialect, sqlRegionFoldRanges } from "@/lib/editor/sqlRegionFoldRanges";
import { supportsSqlRegionFolding } from "@/lib/editor/sqlRegionDialectPolicy";
import type { DatabaseType } from "@/types/database";

// Mirrors the spec the editor installs in its `sqlRegionDialect` facet.
function regionSpec(databaseType: DatabaseType) {
  const name: CodeMirrorSqlDialectName = databaseType === "postgres" ? "postgres" : databaseType === "sqlserver" ? "sqlserver" : "mysql";
  return sqlRegionDialectSpec(createDbxCodeMirrorSqlDialect(langSql, name, databaseType), name, databaseType);
}

function parseSqlCodeBlocks(sql: string, databaseType: DatabaseType) {
  return parseSqlCodeBlocksInDoc(Text.of(sql.split("\n")), regionSpec(databaseType));
}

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
  it("keeps VictoriaMetrics regions foldable without offering executable code blocks", () => {
    const state = EditorState.create({
      doc: "-- region Metrics\nup\n-- endregion",
      extensions: [sqlRegionDialect.of(regionSpec("victoriametrics"))],
    });
    expect(computeBlockFoldRanges(state, "victoriametrics").has(1)).toBe(true);
    const cache = executableStatementRangeCacheForDoc(null, state.doc, "victoriametrics", undefined, undefined, state.facet(sqlRegionDialect));
    expect(cache.codeBlocks).toEqual([]);
    expect(cache.executableCodeBlockByHeaderFrom.size).toBe(0);
  });

  it("accepts complete nesting but rejects a selection crossing one existing region boundary", () => {
    const source = "-- region A\nSELECT 1;\n-- endregion\nSELECT 2;";
    const state = EditorState.create({ doc: source, extensions: [sqlRegionDialect.of(regionSpec("postgres"))] });
    const from = source.indexOf("SELECT 1;");
    const options = { databaseType: "postgres", name: "New" } as const;
    const nested = validatedWrapCodeBlockEdit(state, { from, to: source.indexOf("-- endregion") }, options);
    expect(nested).not.toBeNull();
    const updated = state.update({ changes: nested!.changes }).state;
    expect(parseSqlCodeBlocksInDoc(updated.doc, updated.facet(sqlRegionDialect)).map((block) => [block.name, block.depth])).toEqual([
      ["A", 0],
      ["New", 1],
    ]);
    expect(validatedWrapCodeBlockEdit(state, { from, to: state.doc.length }, options)).toBeNull();
  });

  it("rejects a selection inside a multiline literal", () => {
    const source = "SELECT $$\nmiddle\n$$;";
    const state = EditorState.create({ doc: source, extensions: [sqlRegionDialect.of(regionSpec("postgres"))] });
    const from = source.indexOf("middle");
    expect(validatedWrapCodeBlockEdit(state, { from, to: from + "middle".length }, { databaseType: "postgres", name: "New" })).toBeNull();
  });

  it("parses upstream spaced and unspaced region markers case-insensitively", () => {
    const sql = ["-- region 1. 定义查询参数", "SET @keyword = '123';", "SET @keyword = TRIM(@keyword);", "-- endregion", "", "  --REGION 2. Init Vars  ", "  SET @a = NULL;", "  --ENDREGION trailing note"].join("\n");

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

  it("parses Text without calling doc.toString(), including CRLF input normalized by the editor", () => {
    const crlfDoc = EditorState.create({ doc: "-- region CRLF Block\r\nSELECT 1;\r\nSELECT 2;\r\n-- endregion" }).doc;
    const crlfBlocks = parseSqlCodeBlocksInDoc(crlfDoc, regionSpec("mysql"));
    expect(crlfBlocks).toHaveLength(1);
    expect(crlfDoc.sliceString(crlfBlocks[0]!.bodyFrom, crlfBlocks[0]!.bodyTo)).toBe("SELECT 1;\nSELECT 2;");

    const doc = Text.of(["-- region Doc Block", "SELECT 1;", "-- endregion"]);
    const toStringSpy = vi.spyOn(doc, "toString");
    const docBlocks = parseSqlCodeBlocksInDoc(doc, regionSpec("mysql"));
    expect(toStringSpy).not.toHaveBeenCalled();
    expect(docBlocks).toHaveLength(1);
    expect(docBlocks[0]!.name).toBe("Doc Block");
    expect(doc.sliceString(docBlocks[0]!.bodyFrom, docBlocks[0]!.bodyTo)).toBe("SELECT 1;");
  });

  it("ignores non-keyword words like -- regional", () => {
    const sql = ["-- regional stats", "SELECT 1;", "-- endregional", "SELECT 2; -- region inline", "-- endregion"].join("\n");
    expect(parseSqlCodeBlocks(sql, "mysql")).toEqual([]);
  });

  it("gives no code blocks to sources excluded from region folding, such as MongoDB", () => {
    const mongo = ["// region Queries", "db.users.find({})", "// endregion"].join("\n");
    const spec = regionSpec("mongodb");
    const doc = Text.of(mongo.split("\n"));
    expect(supportsSqlRegionFolding("mongodb")).toBe(false);
    expect(executableStatementRangeCacheForDoc(null, doc, "mongodb", undefined, undefined, spec).codeBlocks).toEqual([]);
    expect(computeBlockFoldRanges(EditorState.create({ doc, extensions: [sqlRegionDialect.of(spec)] }), "mongodb").size).toBe(0);
    const dashes = Text.of(["-- region A", "SELECT 1;", "-- endregion"]);
    expect(executableStatementRangeCacheForDoc(null, dashes, "redis", undefined, undefined, regionSpec("redis")).codeBlocks).toEqual([]);
  });

  describe("fold, gutter button and executed range come from the same scanner", () => {
    function expectParity(sql: string, databaseType: DatabaseType, expected: Array<{ name: string; startLine: number; endLine: number; body?: string }>) {
      const spec = regionSpec(databaseType);
      // A real language gives each state its own syntax tree, so the fold cache is not shared.
      const name = databaseType === "postgres" ? "postgres" : databaseType === "sqlserver" ? "sqlserver" : "mysql";
      const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, name, databaseType) }), sqlRegionDialect.of(spec)] });
      const cache = executableStatementRangeCacheForDoc(null, state.doc, databaseType, undefined, undefined, spec);
      expect(cache.codeBlocks.map(({ name, startLine, endLine }) => ({ name, startLine, endLine }))).toEqual(expected.map(({ name, startLine, endLine }) => ({ name, startLine, endLine })));
      const folds = computeBlockFoldRanges(state, databaseType);
      for (const block of cache.codeBlocks) expect(folds.get(block.startLine)).toEqual({ from: block.headerTo, to: block.footerTo });
      expect(
        [...sqlRegionFoldRanges(state).keys()].sort((a, b) => a - b),
        "every region fold has a code block",
      ).toEqual(cache.codeBlocks.map((block) => block.startLine));
      for (const { body, startLine } of expected) {
        if (body === undefined) continue;
        const block = cache.codeBlocks.find((candidate) => candidate.startLine === startLine)!;
        expect(state.sliceDoc(block.bodyFrom, block.bodyTo)).toBe(body);
      }
    }

    it("BigQuery: a region inside a triple-quoted string is not a block", () => {
      expectParity(["SELECT '''", "it's", "-- region A", "SELECT 1;", "-- endregion", "'''"].join("\n"), "bigquery", []);
    });

    it("PostgreSQL: nested block comments hide the region, and an apostrophe after the inner */ keeps the real one", () => {
      expectParity(["/* a /* b */", "-- region A", "SELECT 1;", "-- endregion", "*/"].join("\n"), "postgres", []);
      expectParity(["/* a /* b */ it's", "-- region Fake", "SELECT 1;", "-- endregion", "*/", "-- region Real", "SELECT 2;", "-- endregion"].join("\n"), "postgres", [{ name: "Real", startLine: 6, endLine: 8, body: "SELECT 2;" }]);
    });

    it.each(["snowflake", "redshift"] as const)("%s: a backslash-escaped quote before endregion does not hide the block or move its end", (databaseType) => {
      expectParity(["-- region A", "SELECT 'it\\'s';", "-- endregion"].join("\n"), databaseType, [{ name: "A", startLine: 1, endLine: 3, body: "SELECT 'it\\'s';" }]);
      expectParity(["-- region A", "SELECT 'it\\'s';", "-- endregion", "SELECT 'x\\'';", "-- endregion"].join("\n"), databaseType, [{ name: "A", startLine: 1, endLine: 3, body: "SELECT 'it\\'s';" }]);
    });

    it("MySQL and SQL Server follow their own policies", () => {
      expectParity(["SELECT 'a\\'", "-- region A", "SELECT 1;", "-- endregion"].join("\n"), "mysql", []);
      expectParity(["/* a /* b */", "-- region A", "SELECT 1;", "-- endregion", "*/"].join("\n"), "sqlserver", []);
    });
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

  it("matches upstream hash-comment recognition but never executes a partial MyBatis statement", () => {
    const sql = ["SELECT #{value}, 'first line", "-- region A", "SELECT 1;", "-- endregion", "last line';"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql", { enabledSyntaxes: ["mybatis"] }, undefined, regionSpec("mysql"));
    expect(cache.codeBlocks).toHaveLength(1);
    expect(cache.executableCodeBlockByHeaderFrom.size).toBe(0);
  });

  it("does not recognize hash-prefixed directives that upstream does not fold", () => {
    const sql = "-- #region A\nSELECT 1;\n-- #endregion";
    expect(parseSqlCodeBlocks(sql, "mysql")).toEqual([]);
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

  it("rejects a block whose body starts inside a statement that began before the header", () => {
    const sql = ["SELECT 1,", "-- region A", "2;", "SELECT 3;", "-- endregion"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const [block] = parseSqlCodeBlocksInDoc(doc, regionSpec("mysql"));
    const ranges = executableStatementRanges(sql, "mysql");
    expect(block).toBeDefined();
    expect(isCodeBlockExecutable(block!, ranges)).toBe(false);
    expect(executableCodeBlockRange(doc, block!, ranges)).toBeNull();
  });

  it("rejects a block when any statement touching its body crosses the block footer", () => {
    const sql = ["-- region A", "SELECT 1;", "SELECT 2", "-- endregion", "+ 3;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql", undefined, undefined, regionSpec("mysql"));
    const [block] = cache.codeBlocks;

    expect(block).toBeDefined();
    expect(cache.ranges.some((range) => range.from < block!.bodyTo && range.to > block!.bodyTo)).toBe(true);
    expect(isCodeBlockExecutable(block!, cache.ranges, "mysql")).toBe(false);
    expect(executableCodeBlockRange(doc, block!, cache.ranges, undefined, "mysql")).toBeNull();
    expect(cache.executableCodeBlockByHeaderFrom.has(block!.headerFrom)).toBe(false);
  });

  it("accepts multiple complete statements inside a code block", () => {
    const sql = ["-- region A", "SELECT 1;", "SELECT 2 + 3;", "-- endregion"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql", undefined, undefined, regionSpec("mysql"));
    const [block] = cache.codeBlocks;

    expect(block).toBeDefined();
    expect(isCodeBlockExecutable(block!, cache.ranges, "mysql")).toBe(true);
    expect(executableCodeBlockRange(doc, block!, cache.ranges, undefined, "mysql")?.range.sql).toBe("SELECT 1;\nSELECT 2 + 3;");
  });

  it("uses the actual SQL start for SQL Server module batches that retain leading comments", () => {
    const sql = ["-- Module description", "-- region A", "CREATE VIEW dbo.hello AS SELECT 1 AS x;", "GO", "SELECT 2 AS y;", "-- endregion"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "sqlserver", undefined, undefined, regionSpec("sqlserver"));
    const [block] = cache.codeBlocks;

    expect(block).toBeDefined();
    expect(cache.ranges[0]!.from).toBeLessThan(block!.headerFrom);
    expect(isCodeBlockExecutable(block!, cache.ranges, "sqlserver")).toBe(true);
    expect(executableCodeBlockRange(doc, block!, cache.ranges, undefined, "sqlserver")?.range.sql).toBe("CREATE VIEW dbo.hello AS SELECT 1 AS x;\nGO\nSELECT 2 AS y;");
    expect(cache.executableCodeBlockByHeaderFrom.has(block!.headerFrom)).toBe(true);
    expect(executableCodeBlockRangeStartingAt(cache, block!.headerFrom)?.range.sql).toBe("CREATE VIEW dbo.hello AS SELECT 1 AS x;\nGO\nSELECT 2 AS y;");
  });
  it("preserves MySQL DELIMITER prefix and exact statement offsets for code block execution", () => {
    const procedure = "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND //";
    const sql = ["DELIMITER //", "-- region Routine", procedure, "-- endregion", "DELIMITER ;", "SELECT 2;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql", undefined, undefined, regionSpec("mysql"));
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
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql", undefined, undefined, regionSpec("mysql"));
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
    const [block] = parseSqlCodeBlocksInDoc(wrappedDoc, regionSpec("mysql"));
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
    const [block] = parseSqlCodeBlocksInDoc(wrappedDoc, regionSpec("mysql"));
    const unwrapped = applyEdit(wrapped.text, buildUnwrapCodeBlockEdit(wrappedDoc, block!));
    expect(unwrapped.text).toBe(eofSource);

    const emptyDocText = "SELECT 1;\n-- region Empty\n-- endregion\nSELECT 2;";
    const emptyDoc = Text.of(emptyDocText.split("\n"));
    const [emptyBlock] = parseSqlCodeBlocksInDoc(emptyDoc, regionSpec("mysql"));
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
