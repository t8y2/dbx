import { buildExecutionCandidates, executableStatementRanges, hasMultipleExecutionTargets, splitSqlStatementRanges, statementRangeAtCursor } from "@/lib/sql/sqlStatementRanges";
import { ChangeSet, Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import {
  executableStatementRangeAtCursor,
  executableStatementRangeCacheForDoc,
  executableStatementRangeStartingAt,
  mapStatementGutterStartIndex,
  statementGutterStartIndexForCache,
  statementGutterStartIndexHasStartAt,
  type ExecutableStatementRangeParser,
} from "@/lib/sql/executableStatementRangeCache";
import { queryEditorStatementDatabaseType } from "@/lib/mongo/mongoSql";

describe("executableStatementRangeCacheForDoc", () => {
  it.each([
    "DECLARE @x int=1;\n\nSELECT @x;\nSELECT @x + 1",
    "DECLARE @x int=1\nSELECT @x",
    "DECLARE @x int=1;\nBEGIN SELECT @x; END",
    "IF 1=1 BEGIN DECLARE @x int=1; END; SELECT @x",
    "DECLARE @x decimal(9,2), @y int; SELECT @y",
    "DECLARE @x int=1; DECLARE @y int=@x; SELECT @y",
    "DECLARE @x int=1; IF @x>0\nSELECT @x",
    "DECLARE @x int=1; SELECT N'中文\nGO\n', @x",
  ])("keeps SQL Server declarations in cached and uncached execution targets for %s", (batch) => {
    const sql = "SET NOCOUNT ON;\n" + batch + ";\nDELETE FROM other;\nGO\nSELECT @x;";
    const pos = sql.indexOf(batch) + batch.length - 1;
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "sqlserver");
    expect(cache.ranges.map((range) => range.sql)).toEqual(["SET NOCOUNT ON", batch, "DELETE FROM other", "SELECT @x"]);
    expect(executableStatementRangeAtCursor(cache, pos)?.sql).toBe(batch);
    expect(buildExecutionCandidates(sql, pos, "sqlserver", undefined, cache.statements, false, cache.softRanges)[0]?.sql).toBe(batch);
    expect(statementRangeAtCursor(sql, pos, "sqlserver")?.sql).toBe(batch);
    expect(statementRangeAtCursor(sql, pos, "jdbc", { syntaxDialect: "sqlserver" })?.sql).toBe(batch);
    expect(statementRangeAtCursor(sql, sql.lastIndexOf("SELECT @x"), "sqlserver")?.sql).toBe("SELECT @x");
    expect(statementRangeAtCursor(sql, sql.indexOf("DELETE"), "sqlserver")?.sql).toBe("DELETE FROM other");
  });

  it.each([
    ["IF @x = 1 UPDATE t\nSET a=1", "SET @y = 2"],
    ["IF @x = 1\nINSERT INTO t VALUES(1)", "SELECT 2"],
    ["WHILE @x > 0\nSET @x = @x - 1", "SELECT 2"],
    ["IF @x = 1\nIF 2=2 UPDATE t\nSET a=1", "SELECT 2"],
  ])("joins a declaration with its guarded statement %s only", (guard, following) => {
    const batch = "DECLARE @x int = 1;\n" + guard;
    const sql = batch + "\n" + following;
    const cache = executableStatementRangeCacheForDoc(null, Text.of(sql.split("\n")), "sqlserver");
    expect(cache.ranges.map((range) => range.sql)).toEqual([batch, following]);
    expect(buildExecutionCandidates(sql, batch.length - 1, "sqlserver", undefined, cache.statements, false, cache.softRanges)[0]?.sql).toBe(batch);
    expect(statementRangeAtCursor(sql, sql.length - 1, "sqlserver")?.sql).toBe(following);
  });

  it("offers a single execution when all statements depend on the declaration", () => {
    const sql = "DECLARE @x int = 1; SELECT @x;";
    expect(buildExecutionCandidates(sql, sql.lastIndexOf("@x"), "sqlserver")).toMatchObject([{ sql, supportedKinds: ["cursor", "all"] }]);
    expect(hasMultipleExecutionTargets(sql, "sqlserver")).toBe(false);
    expect(hasMultipleExecutionTargets(sql + "\nGO\nSELECT 2", "sqlserver")).toBe(true);
  });

  it("keeps source statements distinct and ignores masked DECLARE or variable lookalikes", () => {
    const sql = "DECLARE @x int; SELECT @x; SELECT '@x'; SELECT @@ROWCOUNT;";
    expect(splitSqlStatementRanges(sql, "sqlserver")).toHaveLength(4);
    expect(executableStatementRanges(sql, "sqlserver").map((range) => range.sql)).toEqual(["DECLARE @x int; SELECT @x", "SELECT '@x'", "SELECT @@ROWCOUNT"]);
    expect(executableStatementRanges("SELECT @declare, [DECLARE], 'DECLARE @x', 1 /* DECLARE @x */; SELECT @x;", "sqlserver")).toHaveLength(2);
    expect(executableStatementRanges("DECLARE @x int; SELECT @x;", "mysql")).toHaveLength(2);
  });

  it("invalidates the JDBC cursor and gutter boundaries when the driver resolves to Dameng", () => {
    const block = "BEGIN x := 1; y := 2; END;";
    const doc = Text.of([block, "SELECT 2;"]);
    const fallback = { databaseType: "jdbc" as const, syntaxDialect: "mysql" as const };
    const original = executableStatementRangeCacheForDoc(null, doc, "jdbc", fallback);
    const options = { ...fallback, rangeDialect: "dameng" as const };
    const resolved = executableStatementRangeCacheForDoc(original, doc, "jdbc", options);
    expect(resolved).not.toBe(original);
    expect(resolved.ranges).toHaveLength(2);
    const current = executableStatementRangeAtCursor(resolved, block.indexOf("y :="));
    expect(current?.sql).toBe(block);
    expect(executableStatementRangeStartingAt(resolved, 0)).toEqual(current);
    expect(executableStatementRangeCacheForDoc(resolved, doc, "jdbc", fallback).ranges).toEqual(original.ranges);
  });

  it.each(["SELECT 1\n  SELECT 2;\n\n SELECT 3;", "SELECT * FROM (SELECT 1) t;", "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;\nSELECT 2;"])("reuses soft boundaries without changing cursor ownership for %s", (sql) => {
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const hit = vi.spyOn(cache.softRanges!, "get");
    for (let pos = 0; pos <= sql.length; pos++) {
      for (const nested of [false, true]) {
        expect(buildExecutionCandidates(sql, pos, "mysql", undefined, cache.statements, nested, cache.softRanges)).toEqual(buildExecutionCandidates(sql, pos, "mysql", undefined, undefined, nested));
      }
    }
    expect(hit).toHaveBeenCalled();
    const changed = executableStatementRangeCacheForDoc(cache, Text.of(["SELECT 3"]), "mysql");
    expect(changed.softRanges).not.toBe(cache.softRanges);
    expect(executableStatementRangeCacheForDoc(cache, doc, "postgres").softRanges).not.toBe(cache.softRanges);
  });

  it("reuses upstream soft boundaries alongside named region execution indexes", () => {
    const sql = ["-- region A", "SELECT 1;", "SELECT 2;", "-- endregion", "SELECT 3;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    expect(cache.codeBlocks).toHaveLength(1);
    expect(cache.executableCodeBlockByHeaderFrom.get(doc.line(1).from)).toBe(cache.codeBlocks[0]);
    const hit = vi.spyOn(cache.softRanges!, "get");
    for (let pos = 0; pos <= sql.length; pos++) {
      for (const nested of [false, true]) {
        expect(buildExecutionCandidates(sql, pos, "mysql", undefined, cache.statements, nested, cache.softRanges)).toEqual(buildExecutionCandidates(sql, pos, "mysql", undefined, undefined, nested));
      }
    }
    expect(hit).toHaveBeenCalled();
    expect(executableStatementRangeCacheForDoc(cache, doc, "mysql")).toBe(cache);
    const edited = Text.of(["SELECT 3;"]);
    const changed = executableStatementRangeCacheForDoc(cache, edited, "mysql");
    expect(changed.softRanges).not.toBe(cache.softRanges);
    expect(changed.executableCodeBlockByHeaderFrom.size).toBe(0);
  });

  it("tracks MongoDB commands for current-statement framing", () => {
    const sql = 'db.users.find({})\n\ndb.getCollection("audit.logs").countDocuments({})';
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mongodb");

    expect(executableStatementRangeAtCursor(cache, sql.indexOf("users"))?.sql).toBe("db.users.find({})");
    expect(executableStatementRangeAtCursor(cache, sql.indexOf("audit.logs"))?.sql).toBe('db.getCollection("audit.logs").countDocuments({})');
    expect(executableStatementRangeAtCursor(cache, doc.line(2).from)).toBeNull();
  });

  it("reuses parsed executable statement ranges for the same document and database type", () => {
    const doc = Text.of(["SELECT 1;", "SELECT 2;"]);
    const parse = vi.fn<ExecutableStatementRangeParser>(() => [
      { from: 0, to: 8, sql: "SELECT 1" },
      { from: 10, to: 18, sql: "SELECT 2" },
    ]);

    const first = executableStatementRangeCacheForDoc(null, doc, "mysql", parse);
    const second = executableStatementRangeCacheForDoc(first, doc, "mysql", parse);

    expect(second).toBe(first);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(executableStatementRangeStartingAt(second, 10)?.sql).toBe("SELECT 2");
  });

  it("rebuilds code-block results when the semantic region dialect changes", () => {
    const doc = Text.of(["/* outer /* inner */", "-- region Nested", "SELECT 1;", "-- endregion", "*/"]);
    const nested = executableStatementRangeCacheForDoc(null, doc, "postgres", undefined, undefined, { regionNestedBlockComments: true });
    const flat = executableStatementRangeCacheForDoc(nested, doc, "postgres", undefined, undefined, { regionNestedBlockComments: false });
    const equivalent = executableStatementRangeCacheForDoc(flat, doc, "postgres", undefined, undefined, { regionNestedBlockComments: false });

    expect(nested.codeBlocks).toHaveLength(0);
    expect(flat.codeBlocks).toHaveLength(1);
    expect(flat).not.toBe(nested);
    expect(equivalent).toBe(flat);
  });

  it("uses SQL region support for MongoDB SQL while keeping Shell excluded", () => {
    const doc = Text.of(["-- region A", "SELECT * FROM users;", "-- endregion"]);
    const sqlDatabaseType = queryEditorStatementDatabaseType("mongodb", "sql");
    const sql = executableStatementRangeCacheForDoc(null, doc, sqlDatabaseType, undefined, undefined, {});
    const shell = executableStatementRangeCacheForDoc(null, doc, "mongodb", undefined, undefined, {});

    expect(sqlDatabaseType).toBeUndefined();
    expect(sql.codeBlocks).toHaveLength(1);
    expect(sql.executableCodeBlockByHeaderFrom.size).toBe(1);
    expect(shell.codeBlocks).toEqual([]);
  });

  it("follows upstream region folds without permitting a partial statement to execute", () => {
    const doc = Text.of(["SELECT #{value}, 'first line", "-- region A", "SELECT 1;", "-- endregion", "last line';"]);
    const enabled = executableStatementRangeCacheForDoc(null, doc, "mysql", { enabledSyntaxes: ["mybatis"] }, undefined, { hashComments: true });
    const disabled = executableStatementRangeCacheForDoc(null, doc, "mysql", { enabledSyntaxes: ["shell"] }, undefined, { hashComments: true });

    expect(enabled.codeBlocks).toEqual(disabled.codeBlocks);
    expect(disabled.codeBlocks).toHaveLength(1);
    expect(enabled.executableCodeBlockByHeaderFrom.size).toBe(0);
  });

  it("resolves the exact multi-line statement for a gutter run button", () => {
    const doc = Text.of(["SELECT *", "FROM apis AS ap", "LIMIT 100;", "", "SELECT *", "FROM menus AS mn", "LIMIT 100;"]);

    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const secondStatementLine = doc.line(5);

    expect(executableStatementRangeStartingAt(cache, secondStatementLine.from)?.sql).toBe("SELECT *\nFROM menus AS mn\nLIMIT 100");
  });

  it("only exposes the routine start as executable when a MySQL procedure contains a CASE expression", () => {
    const sql = [
      "CREATE PROCEDURE p_case()",
      "BEGIN",
      "  INSERT INTO audit_log (status_text)",
      "  SELECT CASE WHEN active = 1 THEN 'active' ELSE 'inactive' END;",
      "  CASE WHEN active = 1 THEN SET @status_code = 1; ELSE SET @status_code = 0; END CASE;",
      "  DELETE FROM stale_rows WHERE expires_at < NOW();",
      "END;",
    ].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeStartingAt(cache, doc.line(1).from)?.sql).toBe(sql.slice(0, -1));
    expect(executableStatementRangeStartingAt(cache, doc.line(6).from)).toBeNull();
    expect(executableStatementRangeAtCursor(cache, doc.line(6).from + 4)?.sql).toBe(sql.slice(0, -1));
  });

  it("keeps MyBatis parameters in a Kingbase gutter execution range", () => {
    const sql = ["SELECT sum(nvl(a.medfee_sumamt, 0)) AS medfee_sumamt, a.insutype", "FROM yd_org_decla_detail a", "WHERE a.busin_type = '1' AND a.clr_ym = #{ym}", "GROUP BY a.clr_ym, a.insutype;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "kingbase");

    expect(executableStatementRangeStartingAt(cache, doc.line(1).from)?.sql).toBe(sql.slice(0, -1));
  });

  it.each(["-- 存储过程说明\n-- 作者 : 张三", "/* 说明 /* 内部说明 */\nGO\n保留完整注释 */"])("includes SQL Server procedure header comments when running from the CREATE line: %s", (header) => {
    const procedure = `${header}\nCREATE PROCEDURE dbo.p AS\nBEGIN\n    SELECT 1;\n    SELECT 2;\nEND;`;
    const sql = `${procedure}\nGO\nSELECT 3;`;
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "sqlserver");

    expect(executableStatementRangeStartingAt(cache, doc.lineAt(sql.indexOf("CREATE PROCEDURE")).from)?.sql).toBe(procedure);
    expect(executableStatementRangeStartingAt(cache, doc.lineAt(sql.indexOf("SELECT 1")).from)).toBeNull();
    expect(executableStatementRangeAtCursor(cache, sql.indexOf("SELECT 2"))?.sql).toBe(procedure);
  });

  it("keeps a valid placeholder-only line executable and respects disabled MyBatis syntax", () => {
    const sql = ["SELECT *", "FROM t", "#{where_clause};"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const enabled = executableStatementRangeCacheForDoc(null, doc, "kingbase", { enabledSyntaxes: ["mybatis"] });
    const disabled = executableStatementRangeCacheForDoc(enabled, doc, "kingbase", { enabledSyntaxes: ["shell"] });

    expect(executableStatementRangeAtCursor(enabled, doc.line(3).from + 2)?.sql).toBe(sql.slice(0, -1));
    expect(executableStatementRangeAtCursor(disabled, doc.line(3).from + 2)).toBeNull();
    expect(disabled).not.toBe(enabled);
  });

  it("resolves statements with leading whitespace for gutter run buttons", () => {
    const doc = Text.of([" SELECT 1;", "  SELECT 2;", "\t SELECT 3;", "", "    "]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeStartingAt(cache, doc.line(1).from)?.sql).toBe("SELECT 1");
    expect(executableStatementRangeStartingAt(cache, doc.line(2).from)?.sql).toBe("SELECT 2");
    expect(executableStatementRangeStartingAt(cache, doc.line(3).from)?.sql).toBe("SELECT 3");
    expect(executableStatementRangeStartingAt(cache, doc.line(4).from)).toBeNull();
    expect(executableStatementRangeStartingAt(cache, doc.line(5).from)).toBeNull();
  });

  it.each(["/*& tenant:'gdx' */", "/*&tenant:mctest*/", "/*+ MAX_EXECUTION_TIME(1000) */", "/*@global:true*/", "/*proxy*/"])("resolves the SQL line after a preserved leading directive for gutter execution: %s", (directive) => {
    const sql = `SELECT 0;\n${directive}\nSELECT 1;`;
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeStartingAt(cache, doc.line(3).from)?.sql).toBe(`${directive}\nSELECT 1`);
  });

  it("keeps a same-line tenant hint in the gutter execution range", () => {
    const sql = "/*& tenant:'gdx' */ SELECT\n*\nFROM table";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeStartingAt(cache, doc.line(1).from)?.sql).toBe(sql);
  });

  it("treats a SQL Server temporary table after a hint as executable content", () => {
    const sql = "/*+ hint */\n#temporary_table";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "sqlserver");

    expect(executableStatementRangeStartingAt(cache, doc.line(2).from)?.sql).toBe(sql);
    expect(executableStatementRangeAtCursor(cache, doc.line(2).from + 2)?.sql).toBe(sql);
  });

  it("keeps Kingbase SQLServer temporary tables executable at the cursor and gutter", () => {
    const sql = "/*+ hint */\nSELECT\n#temporary_table.id\nFROM #temporary_table";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "kingbase", { compatibilityMode: "sqlserver" });
    expect(executableStatementRangeStartingAt(cache, doc.line(2).from)?.sql).toBe(sql);
    expect(executableStatementRangeAtCursor(cache, doc.line(3).from + 2)?.sql).toBe(sql);
  });

  it("resolves the SQL gutter after a Kingbase MySQL proxy directive", () => {
    const sql = "/*proxy*/\nSELECT 1;";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "kingbase", { compatibilityMode: "mysql" });
    expect(executableStatementRangeStartingAt(cache, doc.line(2).from)?.sql).toBe(sql.slice(0, -1));
  });

  it("preserves PG JSON path operators in statements and cursor ranges", () => {
    const statement = `SELECT '{"a":{"b":7}}'::jsonb\n#>> '{a,b}' AS value`;
    const doc = Text.of(`${statement};\nSELECT 2;`.split("\n"));
    for (const type of ["kingbase", "postgres"] as const) {
      const cache = executableStatementRangeCacheForDoc(null, doc, type, { compatibilityMode: "pg" });
      expect(cache.ranges.map((range) => range.sql)).toEqual([statement, "SELECT 2"]);
      expect(executableStatementRangeAtCursor(cache, doc.line(2).from + 2)?.sql).toBe(statement);
    }
  });

  it("does not attach ordinary leading block comments to gutter execution", () => {
    const doc = Text.of(["/* comment */", "SELECT 1;", "/* comment only */"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeStartingAt(cache, doc.line(1).from)).toBeNull();
    expect(executableStatementRangeStartingAt(cache, doc.line(2).from)?.sql).toBe("SELECT 1");
    expect(executableStatementRangeStartingAt(cache, doc.line(3).from)).toBeNull();
  });

  it("resolves a same-line leading TDSQL directive for gutter execution", () => {
    const sql = "/*sets:allsets */ SELECT 1;";
    const doc = Text.of([sql]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeStartingAt(cache, doc.line(1).from)?.sql).toBe(sql.slice(0, -1));
  });

  it("resolves the current statement from a cursor inside a continuation line", () => {
    const doc = Text.of(["SELECT *", "FROM apis AS ap", "LIMIT 100;", "", "SELECT *", "FROM menus AS mn", "LIMIT 100;"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const cursor = doc.toString().indexOf("menus");

    expect(executableStatementRangeAtCursor(cache, cursor)?.sql).toBe("SELECT *\nFROM menus AS mn\nLIMIT 100");
  });

  it("keeps indentation and same-line semicolon gaps attached to the current statement", () => {
    const doc = Text.of(["SELECT 1;", "    SELECT 2;"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const indentationCursor = doc.line(2).from + 2;
    const semicolonGapCursor = doc.toString().indexOf(";") + 1;

    expect(executableStatementRangeAtCursor(cache, indentationCursor)?.sql).toBe("SELECT 2");
    expect(executableStatementRangeAtCursor(cache, semicolonGapCursor)?.sql).toBe("SELECT 1");
  });

  it("keeps a standalone next-line semicolon attached to the current statement", () => {
    const sql = "SELECT *\nFROM users\n;\n\nSELECT * FROM audit;";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const delimiterCursor = sql.indexOf(";");

    expect(executableStatementRangeAtCursor(cache, delimiterCursor)?.sql).toBe("SELECT *\nFROM users");
    expect(executableStatementRangeAtCursor(cache, delimiterCursor + 1)?.sql).toBe("SELECT *\nFROM users");
  });

  it("resolves a trailing-whitespace cursor on a multi-line statement tail to that statement", () => {
    const sql = "WITH x AS (SELECT 1)\nSELECT 2   \nSELECT 3;";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;

    expect(executableStatementRangeAtCursor(cache, contentEnd)?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
    expect(executableStatementRangeAtCursor(cache, contentEnd + 1)?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
    expect(executableStatementRangeAtCursor(cache, contentEnd + 2)?.sql).toBe("WITH x AS (SELECT 1)\nSELECT 2");
  });

  it("keeps the simple single-line trailing-whitespace case on the current statement", () => {
    const sql = "SELECT 1;\nSELECT 2   \nSELECT 3;";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const contentEnd = sql.indexOf("SELECT 2") + "SELECT 2".length;

    expect(executableStatementRangeAtCursor(cache, contentEnd)?.sql).toBe("SELECT 2");
    expect(executableStatementRangeAtCursor(cache, contentEnd + 1)?.sql).toBe("SELECT 2");
  });

  it("keeps a trailing-whitespace cursor on a non-final line of a multi-line statement in the frame cache", () => {
    const sql = "SELECT * FROM `profiles`;\nSELECT * FROM `users` AS uu   \nWHERE id = 2\nSELECT * FROM `orders`;";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const markerEnd = sql.indexOf("uu") + 2;
    const lineEnd = sql.indexOf("\n", markerEnd);
    const expected = "SELECT * FROM `users` AS uu   \nWHERE id = 2";

    for (let pos = markerEnd; pos < lineEnd; pos += 1) {
      expect(executableStatementRangeAtCursor(cache, pos)?.sql).toBe(expected);
    }
  });

  it("does not attach a semicolon after a blank line to the previous statement", () => {
    const sql = "SELECT 1\n\n;";
    const doc = Text.of(sql.split("\n"));
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeAtCursor(cache, sql.indexOf(";"))).toBeNull();
  });

  it("returns null for blank and pure comment cursor lines", () => {
    const doc = Text.of(["SELECT 1;", "-- comment", "/* block comment */", "", "SELECT 2;"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeAtCursor(cache, doc.line(2).from + 3)).toBeNull();
    expect(executableStatementRangeAtCursor(cache, doc.line(3).from + 3)).toBeNull();
    expect(executableStatementRangeAtCursor(cache, doc.line(4).from)).toBeNull();
  });

  it("preserves a same-line TDSQL directive while ignoring a cursor inside its comment", () => {
    const sql = "/*sets:allsets */ SELECT 1;";
    const doc = Text.of([sql]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");

    expect(executableStatementRangeAtCursor(cache, sql.indexOf("SELECT"))?.sql).toBe(sql.slice(0, -1));
    expect(executableStatementRangeAtCursor(cache, sql.indexOf("sets"))).toBeNull();
  });

  it("rebuilds the cache when the document instance changes", () => {
    const firstDoc = Text.of(["SELECT 1;"]);
    const secondDoc = Text.of(["SELECT 1;"]);
    const parse = vi.fn<ExecutableStatementRangeParser>(() => [{ from: 0, to: 8, sql: "SELECT 1" }]);

    const first = executableStatementRangeCacheForDoc(null, firstDoc, "mysql", parse);
    const second = executableStatementRangeCacheForDoc(first, secondDoc, "mysql", parse);

    expect(second).not.toBe(first);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the cache when the database type changes", () => {
    const doc = Text.of(["SELECT 1;"]);
    const parse = vi.fn<ExecutableStatementRangeParser>(() => [{ from: 0, to: 8, sql: "SELECT 1" }]);

    const mysql = executableStatementRangeCacheForDoc(null, doc, "mysql", parse);
    const postgres = executableStatementRangeCacheForDoc(mysql, doc, "postgres", parse);

    expect(postgres).not.toBe(mysql);
    expect(parse).toHaveBeenCalledTimes(2);
  });
});

describe("statementGutterStartIndex", () => {
  it("derives membership from both statement starts and executable line starts", () => {
    const doc = Text.of(["/*+ hint */", "SELECT 1;", "", "SELECT 2;"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const index = statementGutterStartIndexForCache(cache);

    // First statement: executable start lands on the directive's following line.
    expect(statementGutterStartIndexHasStartAt(index, doc.line(2).from)).toBe(true);
    expect(statementGutterStartIndexHasStartAt(index, doc.line(4).from)).toBe(true);
    expect(statementGutterStartIndexHasStartAt(index, doc.line(3).from)).toBe(false);
  });

  it("shifts start positions through insertions and deletions", () => {
    const doc = Text.of(["SELECT 1;", "SELECT 2;"]);
    const cache = executableStatementRangeCacheForDoc(null, doc, "mysql");
    const index = statementGutterStartIndexForCache(cache);
    const secondLineStart = doc.line(2).from;
    expect(statementGutterStartIndexHasStartAt(index, secondLineStart)).toBe(true);

    const header = "-- lead\n";
    const afterInsert = mapStatementGutterStartIndex(index, ChangeSet.of({ from: 0, to: 0, insert: header }, doc.length));
    expect(statementGutterStartIndexHasStartAt(afterInsert, secondLineStart)).toBe(false);
    expect(statementGutterStartIndexHasStartAt(afterInsert, secondLineStart + header.length)).toBe(true);

    const afterDelete = mapStatementGutterStartIndex(index, ChangeSet.of({ from: 0, to: "SELECT 1;\n".length, insert: "" }, doc.length));
    expect(statementGutterStartIndexHasStartAt(afterDelete, secondLineStart - "SELECT 1;\n".length)).toBe(true);
    expect(statementGutterStartIndexHasStartAt(afterDelete, 0)).toBe(true);
  });
});
