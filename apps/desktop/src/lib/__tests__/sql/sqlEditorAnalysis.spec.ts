import { EditorState, Text } from "@codemirror/state";
import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { describe, expect, it, vi } from "vitest";
import { createDbxCodeMirrorSqlDialect, sqlRegionDialectSpec } from "@/lib/editor/codemirrorSqlDialect";
import { analyzeSqlCompletion, SqlCompletionAnalysisEngine, type SqlCompletionAnalysisRequest } from "@/lib/sql/sqlCompletionAnalysis";
import { completionCursorSyntax } from "@/lib/sql/sqlCompletionAnalysisWorker";
import { analyzeSqlStatements, SqlStatementAnalysisEngine, type SqlStatementAnalysisRequest } from "@/lib/sql/sqlStatementAnalysis";
import { executableStatementRangeCacheForDoc } from "@/lib/sql/executableStatementRangeCache";
import { analyzeSqlDiagnostics } from "@/lib/sql/sqlDiagnosticAnalysis";
import { sqlSemanticDiagnosticRangesForViewport, sqlServerRoutineDefinitionRangesForViewport } from "@/lib/sql/semantic/diagnostics";
import { computeBlockFoldRanges } from "@/lib/editor/codemirrorSqlBlockFolding";
import { QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH } from "@/lib/editor/queryEditorLargeDocument";
import { queryEditorStatementDatabaseType } from "@/lib/mongo/mongoSql";

function withParsedSyntax(state: EditorState, timeout: number) {
  // 补全解析只更新解析上下文，空事务让后续分析从编辑器状态读到完整的语法树。
  expect(ensureSyntaxTree(state, state.doc.length, timeout)).not.toBeNull();
  return state.update({}).state;
}

describe("background SQL completion parity", () => {
  function parsedScript(tail: string) {
    const sql = "SELECT 1;\n".repeat(2_000) + tail;
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql") })] });
    const request: SqlCompletionAnalysisRequest = { sql, cursor: sql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true };
    return { state: withParsedSyntax(state, 5000), request };
  }

  it.each(["SELECT ", "SELECT id FROM ", "SELECT id FROM orders WHERE ", "SELECT 1 /* ; comment */ FROM orders o JOIN users u ", "SELECT o.id FROM orders o WHERE o.", "WITH recent(id) AS (SELECT 1) SELECT recent.id FROM recent", "SELECT 'literal;still open", "SELECT 1 /* ; comment */ FROM users"])(
    "reuses complete cursor syntax on a cold worker for %s",
    (tail) => {
      const { state, request } = parsedScript(tail);
      const cursorSyntax = completionCursorSyntax(request, state);
      expect(cursorSyntax).toBeDefined();
      const expected = new SqlCompletionAnalysisEngine().analyze(request);
      const create = vi.spyOn(EditorState, "create");
      try {
        const actual = new SqlCompletionAnalysisEngine().analyze(structuredClone({ ...request, cursorSyntax }));
        expect(create).not.toHaveBeenCalled();
        expect(actual).toEqual(expected);
      } finally {
        create.mockRestore();
      }
    },
  );

  it("requires a matching SQL tree and leaves UPDATE continuations and oversized statements to the worker", () => {
    const { state, request } = parsedScript("UPDATE orders ");
    expect(completionCursorSyntax(request, state)).toBeUndefined();
    const { state: parsed, request: input } = parsedScript("SELECT o.id FROM orders o WHERE o.");
    expect(completionCursorSyntax({ ...input, sql: input.sql.replace("orders", "people") }, parsed)).toBeUndefined();
    expect(completionCursorSyntax(input, EditorState.create({ doc: input.sql }))).toBeUndefined();
    const huge = parsedScript("SELECT '" + "x".repeat(50_000) + "'");
    expect(completionCursorSyntax(huge.request, huge.state)).toBeUndefined();
  });

  it("keeps incremental revisions aligned across snapshots and multi-position lookups", () => {
    const { state, request } = parsedScript("SELECT o.id FROM orders o WHERE o.");
    const worker = new SqlCompletionAnalysisEngine();
    let current = state;
    for (const insert of ["id", " ", "=1", " "]) {
      const edit = current.update({ changes: { from: current.doc.length, insert } });
      current = edit.state;
      const input = { ...request, sql: current.doc.toString(), cursor: current.doc.length };
      const cursorSyntax = completionCursorSyntax(input, current);
      expect(cursorSyntax).toBeDefined();
      expect(worker.analyze({ ...input, cursorSyntax }, edit.changes, current.doc)).toEqual(new SqlCompletionAnalysisEngine().analyze(input));
    }
  });

  it.each([
    ["mysql", "WITH recent(id) AS (SELECT id FROM orders) SELECT recent. FROM recent"],
    ["postgres", "SELECT nextval('orders_id_seq')"],
    ["oracle", "SELECT * FROM orders@remote"],
    ["sqlserver", "USE reporting; SELECT * FROM dbo.orders WHERE "],
    ["mysql", "SELECT 'literal; still literal' -- comment"],
    ["mysql", "SELECT 1;\n".repeat(350) + "SELECT 'literal; still literal' -- comment"],
  ] as const)("preserves %s context and trigger policy", (databaseType, sql) => {
    const dialect = databaseType === "oracle" ? "mysql" : databaseType;
    const request: SqlCompletionAnalysisRequest = { sql, cursor: sql.indexOf("recent.") >= 0 ? sql.indexOf("recent.") + 7 : sql.length, databaseType, dialect, semanticCompletionEnabled: true };
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, dialect, databaseType) })] });
    const expected = analyzeSqlCompletion(request, withParsedSyntax(state, 1000));
    expect(new SqlCompletionAnalysisEngine().analyze(request)).toEqual(expected);
    expect(structuredClone(expected)).toEqual(expected);
  });

  it("preserves distant CTE columns in an oversized statement", () => {
    const sql = `WITH recent(id, total) AS (SELECT id, total FROM orders WHERE 1=1\n${"AND 1=1\n".repeat(5_000)}) SELECT recent. FROM recent`;
    const engine = new SqlCompletionAnalysisEngine();
    const request: SqlCompletionAnalysisRequest = { sql, cursor: sql.lastIndexOf("recent.") + 7, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true };
    const result = engine.analyze(request);
    expect(result.completionContext.qualifier).toBe("recent");
    expect(result.cteDefinitions).toContainEqual({ name: "recent", columns: ["id", "total"] });
    const edited = { ...request, sql: sql.slice(0, request.cursor) + "i" + sql.slice(request.cursor), cursor: request.cursor + 1 };
    expect(engine.analyze(edited)).toEqual(new SqlCompletionAnalysisEngine().analyze(edited));
    const replaced = { ...request, sql: "SELECT o. FROM orders o", cursor: 9 };
    expect(engine.analyze(replaced)).toEqual(new SqlCompletionAnalysisEngine().analyze(replaced));
  });
  it("rebuilds the document-local DDL overlay after edits", () => {
    const engine = new SqlCompletionAnalysisEngine();
    const sql = "CREATE TABLE users (id BIGINT);\nSELECT  FROM users";
    const request: SqlCompletionAnalysisRequest = { sql, cursor: sql.indexOf("  FROM") + 1, databaseType: "postgres", dialect: "postgres", semanticCompletionEnabled: true };
    expect(engine.analyze(request).localSchema.tables[0]?.columns.map((column) => column.name)).toEqual(["id"]);
    const editedSql = "CREATE TABLE users (id BIGINT, display_name TEXT);\nSELECT  FROM users";
    const edited = engine.analyze({ ...request, sql: editedSql, cursor: editedSql.indexOf("  FROM") + 1 });
    expect(edited.localSchema.tables[0]?.columns.map((column) => column.name)).toEqual(["id", "display_name"]);
    expect(structuredClone(edited)).toEqual(edited);
  });

  it("skips full-document Lezer parsing in completion analysis past the syntax budget", () => {
    const padding = "SELECT 1 FROM dummy_table WHERE id = 1;\n".repeat(Math.ceil((QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH + 1) / 40));
    const tail = "WITH local_cte(id, total) AS (SELECT id, total FROM orders) SELECT local_cte. FROM local_cte";
    const sql = `${padding}${tail}`;
    expect(sql.length).toBeGreaterThan(QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH);

    const engine = new SqlCompletionAnalysisEngine();
    const cursor = sql.lastIndexOf("local_cte.") + "local_cte.".length;
    const result = engine.analyze({ sql, cursor, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true });

    expect(result.completionContext.qualifier).toBe("local_cte");
    expect(result.cteDefinitions).toContainEqual({ name: "local_cte", columns: ["id", "total"] });
  });
});

describe("background statement and diagnostic parity", () => {
  it.each([
    ["postgres", "DO $body$ BEGIN PERFORM 1; PERFORM 2; END $body$;\nSELECT 3;"],
    ["mysql", "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$\nDELIMITER ;\nSELECT 3;"],
    ["oracle", "BEGIN\n NULL;\n NULL;\nEND;\n/\nSELECT 3 FROM dual;"],
    ["oracle", "SELECT 1 FROM dual;\n".repeat(180) + "BEGIN\n NULL;\n NULL;\nEND;\n/"],
    ["sqlserver", "CREATE PROCEDURE p AS\nBEGIN\n SELECT 1;\n SELECT 2;\nEND\nGO\nSELECT 3;"],
    ["mysql", "/*+ optimizer hint */ SELECT #{value};\nSELECT 'escaped;literal';"],
  ] as const)("keeps exact %s execution boundaries and viewport diagnostics", (databaseType, sql) => {
    const dialectName = databaseType === "oracle" ? "mysql" : databaseType;
    const parameterOptions = { enabledSyntaxes: ["mybatis" as const] };
    const regionDialect = sqlRegionDialectSpec(createDbxCodeMirrorSqlDialect(langSql, dialectName, databaseType), dialectName, databaseType);
    const request: SqlStatementAnalysisRequest = { sql, databaseType, parameterOptions, regionDialect };
    const { doc: _doc, ...expected } = executableStatementRangeCacheForDoc(null, EditorState.create({ doc: sql }).doc, databaseType, parameterOptions, undefined, regionDialect);
    const result = structuredClone(analyzeSqlStatements(request));
    expect(result).toEqual(expected);
    const dialect = dialectName;
    const state = EditorState.create({ doc: sql, extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, dialect, databaseType) })] });
    expect(analyzeSqlStatements({ ...request, includeFolds: true, syntaxDialect: dialect }).folds).toEqual(computeBlockFoldRanges(withParsedSyntax(state, 1000), databaseType));
    const visibleRanges = [{ from: 0, to: sql.length }];
    const diagnostics = analyzeSqlDiagnostics({ ...request, cursor: 0, visibleRanges }).document!;
    expect(diagnostics.shouldRun).toBe(true);
    expect(diagnostics.diagnosticRanges).toEqual(sqlSemanticDiagnosticRangesForViewport(sql, visibleRanges, databaseType, undefined, request.parameterOptions));
    expect(diagnostics.sqlServerRoutineRanges).toEqual(databaseType === "sqlserver" ? sqlServerRoutineDefinitionRangesForViewport(sql, visibleRanges) : []);
  });

  it("keeps named-region metadata and upstream DO folding aligned after incremental worker edits", () => {
    const sql = ["/*" + "x".repeat(132_000) + "*/", "SELECT 101;", "-- region A", "DO $$", "BEGIN", "  NULL;", "END;", "$$;", "SELECT 303;", "-- endregion", "SELECT 404;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const request = { sql, databaseType: "postgres", syntaxDialect: "postgres", includeFolds: true } as const;
    const worker = new SqlStatementAnalysisEngine();
    const initial = worker.analyze(request, doc);
    expect(initial.codeBlocks).toHaveLength(1);
    expect(initial.executableCodeBlockByHeaderFrom.size).toBe(1);
    expect(initial.folds?.get(4)).toBeDefined();
    const state = EditorState.create({ doc });
    const edit = state.update({ changes: { from: 0, insert: "-- prefix\n" } });
    const next = { ...request, sql: edit.state.doc.toString() };
    const actual = worker.analyze(next, edit.state.doc, edit.changes);
    expect(actual).toEqual(analyzeSqlStatements(next));
    const block = actual.codeBlocks[0]!;
    expect(actual.folds?.get(block.startLine)).toEqual({ from: block.headerTo, to: block.footerTo });
    expect(actual.executableCodeBlockByHeaderFrom.get(block.headerFrom)).toEqual(block);
    expect(edit.state.doc.sliceString(block.bodyFrom, block.bodyTo)).toBe("DO $$\nBEGIN\n  NULL;\nEND;\n$$;\nSELECT 303;");
    expect(actual.folds?.get(5)).toBeDefined();
  });

  it.each([
    ["postgres", "BEGIN"],
    ["mysql", "START TRANSACTION"],
  ] as const)("keeps upstream %s transaction folds independent of named region execution", (databaseType, begin) => {
    const sql = [`${begin};`, "-- region Named", "SELECT 1;", "SELECT 2;", "-- endregion", "COMMIT;", "SELECT 3;"].join("\n");
    const doc = Text.of(sql.split("\n"));
    const request = { sql, databaseType, syntaxDialect: databaseType } as const;
    const fast = analyzeSqlStatements({ ...request, includeFolds: false });
    const full = analyzeSqlStatements({ ...request, includeFolds: true });
    const transaction = { from: doc.line(1).to, to: doc.line(6).from };
    expect(fast.folds?.get(1)).toEqual(transaction);
    expect(full.folds?.get(1)).toEqual(transaction);
    expect(full.codeBlocks).toHaveLength(1);
    expect(fast.codeBlocks).toEqual(full.codeBlocks);
    expect(fast.executableCodeBlockByHeaderFrom).toEqual(full.executableCodeBlockByHeaderFrom);
    const block = full.codeBlocks[0]!;
    expect(full.executableCodeBlockByHeaderFrom.get(block.headerFrom)).toEqual(block);
    expect(full.folds?.get(block.startLine)).toEqual({ from: block.headerTo, to: block.footerTo });
    expect(doc.sliceString(block.bodyFrom, block.bodyTo)).toBe("SELECT 1;\nSELECT 2;");
    expect(full.executableCodeBlockByHeaderFrom.has(doc.line(1).from)).toBe(false);
  });

  it("keeps editor-supplied region rules in the worker result", () => {
    const sql = ["/* outer /* inner */", "-- region Nested", "SELECT 1;", "-- endregion", "*/"].join("\n");
    const regionDialect = { regionNestedBlockComments: true };
    const analysis = analyzeSqlStatements({ sql, databaseType: "postgres", regionDialect });
    const expected = executableStatementRangeCacheForDoc(null, Text.of(sql.split("\n")), "postgres", undefined, undefined, { ...regionDialect });

    expect(analysis.codeBlocks).toEqual([]);
    expect(analysis.regionDialectKey).toBe(expected.regionDialectKey);
  });

  it("keeps upstream region recognition independent of MyBatis parameter options", () => {
    const sql = ["SELECT #{value}, 'first line", "-- region A", "SELECT 1;", "-- endregion", "last line';"].join("\n");
    const enabled = analyzeSqlStatements({ sql, databaseType: "mysql", parameterOptions: { enabledSyntaxes: ["mybatis"] } });
    const disabled = analyzeSqlStatements({ sql, databaseType: "mysql", parameterOptions: { enabledSyntaxes: ["shell"] } });

    expect(enabled.codeBlocks).toEqual(disabled.codeBlocks);
    expect(disabled.codeBlocks).toHaveLength(1);
    expect(enabled.executableCodeBlockByHeaderFrom.size).toBe(0);
  });

  it("uses the same region policy for MongoDB SQL and Shell statement modes", () => {
    const sql = ["-- region A", "SELECT * FROM users;", "-- endregion"].join("\n");
    const sqlDatabaseType = queryEditorStatementDatabaseType("mongodb", "sql");
    const sqlDialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", sqlDatabaseType);
    const sqlRegionDialect = sqlRegionDialectSpec(sqlDialect, "mysql", sqlDatabaseType);
    const sqlAnalysis = analyzeSqlStatements({ sql, databaseType: sqlDatabaseType, syntaxDialect: "mysql", regionDialect: sqlRegionDialect });
    const shellRegionDialect = sqlRegionDialectSpec(createDbxCodeMirrorSqlDialect(langSql, "mysql", "mongodb"), "mysql", "mongodb");
    const shellAnalysis = analyzeSqlStatements({ sql, databaseType: "mongodb", syntaxDialect: "mysql", regionDialect: shellRegionDialect });

    expect(sqlDatabaseType).toBeUndefined();
    expect(sqlAnalysis.codeBlocks).toHaveLength(1);
    expect(sqlAnalysis.executableCodeBlockByHeaderFrom.size).toBe(1);
    expect(shellAnalysis.codeBlocks).toEqual([]);
  });
});
