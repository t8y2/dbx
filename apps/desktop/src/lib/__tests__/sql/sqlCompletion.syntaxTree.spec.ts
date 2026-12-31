import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { buildSqlCompletionItemsFromContext, isSqlCompletionSuppressedContext, isSqlLikeCompletionStatement, shouldAutoOpenSqlCompletion } from "@/lib/sql/sqlCompletion";
import { analyzeSqlCompletion, SqlCompletionAnalysisEngine } from "@/lib/sql/sqlCompletionAnalysis";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { DatabaseType } from "@/types/database";

// Forces CM6's background parse to completion so tests are deterministic. Production code never
// does this -- see sqlSyntaxTreeWindow.ts's doc comment.
function stateFor(doc: string, dialectName: "mysql" | "postgres" | "sqlserver" = "postgres", databaseType: DatabaseType = "postgres", parameterOptions?: SqlParameterOptions): EditorState {
  const state = EditorState.create({
    doc,
    extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, dialectName, databaseType, undefined, parameterOptions) })],
  });
  expect(ensureSyntaxTree(state, doc.length, 5_000)).not.toBeNull();
  // 补全读取的是编辑器状态里的语法树，解析完成后需要同步这份快照。
  return state.update({}).state;
}

describe("isSqlCompletionSuppressedContext with a live EditorState", () => {
  // 前置语句让字符串起点落在初始解析范围之外，稳定覆盖解析尚未追上光标的情况。
  it.each([0, 400])("suppresses completion inside the maintainer's round-4 counterexample (unterminated string with 120,000 repeated ';') where the pure-string fallback gets the boundary wrong (%i preceding statements)", (precedingStatements) => {
    const sql = `${"SELECT 1;\n".repeat(precedingStatements)}SELECT 'unterminated ${";".repeat(120_000)}`;
    const cursor = sql.length - 5;
    const state = stateFor(sql);

    // Pure-string call (no live EditorState): exercises the documented bounded fallback, which
    // is the path affected by the still-open, disclosed heuristic limitation.
    const withoutTree = isSqlCompletionSuppressedContext(sql, cursor, { databaseType: "postgres" });
    // With the live EditorState: resolved via the syntax tree, which correctly sees this whole
    // 50,000-character run as one unterminated string literal.
    const withTree = isSqlCompletionSuppressedContext(sql, cursor, { databaseType: "postgres", editorState: state });

    expect(withTree).toBe(true);
    // Documents the contrast, not a requirement: the pure-string fallback (no live EditorState)
    // still exhibits the maintainer's exact round-4 counterexample, because it's unchanged --
    // see insertValueHints.ts's doc comment and the reframed test in insertValueHints.test.ts. A
    // real editor session always has a live EditorState, so `withTree` (asserted above) is what
    // actually reaches a user typing in the editor.
    expect(withoutTree).toBe(false);
  });

  it("does not suppress completion on real code immediately before the unterminated string opens", () => {
    const sql = `SELECT id, ${";".repeat(50)}'unterminated forever`;
    const cursor = sql.indexOf("id") + 1;
    const state = stateFor(sql);

    expect(isSqlCompletionSuppressedContext(sql, cursor, { databaseType: "postgres", editorState: state })).toBe(false);
  });

  it("auto-opens table completion while editing double-quoted Oracle-family names", () => {
    const databaseTypes: DatabaseType[] = ["oracle", "dameng", "yashandb", "oscar", "oceanbase-oracle"];

    for (const databaseType of databaseTypes) {
      for (const sql of ['SELECT * FROM "fo"', 'SELECT * FROM "fo']) {
        const cursor = sql.endsWith('"') ? sql.length - 1 : sql.length;
        const state = stateFor(sql, "mysql", databaseType);
        const options = { databaseType, dialect: "mysql" as const, editorState: state };

        expect(isSqlCompletionSuppressedContext(sql, cursor, options), `${databaseType}: ${sql}`).toBe(false);
        expect(shouldAutoOpenSqlCompletion(sql, cursor, options), `${databaseType}: ${sql}`).toBe(true);
      }
    }
  });
});

describe("isSqlLikeCompletionStatement with a live EditorState", () => {
  it("resolves the active statement via the syntax tree for a cursor deep inside a large document", () => {
    const filler = Array.from({ length: 2_000 }, (_, index) => `-- comment line ${index}\n`).join("");
    const sql = `${filler}SELECT id FROM users WHERE `;
    const cursor = sql.length;
    const state = stateFor(sql);

    expect(isSqlLikeCompletionStatement(sql, cursor, { databaseType: "postgres", editorState: state })).toBe(true);
  });

  it("builds the completion semantic model from only the active statement", () => {
    const filler = Array.from({ length: 4_000 }, (_, index) => `SELECT ${index};\n`).join("");
    const activeStatement = "SELECT u. FROM users u";
    const sql = filler + activeStatement;
    const cursor = sql.indexOf("u. FROM", filler.length) + 2;
    const state = stateFor(sql);

    const model = buildSqlSemanticModel(sql, cursor, { databaseType: "postgres", editorState: state });

    expect(model.statement.text).toBe(activeStatement);
    expect(model.rowSources).toEqual([expect.objectContaining({ name: "users", alias: "u" })]);
    expect(model.tokens.length).toBeLessThan(10);
    expect(model.tokens.every((token) => token.span.start >= filler.length)).toBe(true);
  });

  it("contrasts MyBatis enabled vs disabled/omitted completion with a live EditorState and analysis engine (#16436)", () => {
    const metadata = {
      databaseType: "mysql" as const,
      tables: [{ name: "users", type: "table" as const }],
      columnsByTable: new Map([
        [
          "users",
          [
            { name: "id", table: "users", dataType: "bigint" },
            { name: "seller_id", table: "users", dataType: "bigint" },
          ],
        ],
      ]),
    };
    const enabledOptions: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: ["mybatis"] };
    const disabledOptions: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: [] };

    for (const sql of ["SELECT * FROM users WHERE id = #{id};\nsel", "SELECT * FROM users WHERE id IN (#{id});\nsel", "SELECT * FROM users WHERE id = #{id}; sel"]) {
      const state = stateFor(sql, "mysql", "mysql", enabledOptions);
      const analysis = analyzeSqlCompletion({ sql, cursor: sql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions: enabledOptions }, state);
      const items = buildSqlCompletionItemsFromContext(analysis.completionContext, metadata);

      expect(analysis.suppressed, sql).toBe(false);
      expect(analysis.completionContext.referencedTables, sql).toEqual([]);
      expect(analysis.completionContext.suggestColumns, sql).toBe(false);
      expect(
        items.some((item) => item.type === "column"),
        sql,
      ).toBe(false);
      expect(
        items.some((item) => item.type === "snippet" && item.label === "select *"),
        sql,
      ).toBe(true);
      expect(
        items.some((item) => item.type === "keyword" && item.label === "SELECT"),
        sql,
      ).toBe(true);
    }

    const sameLineSql = "SELECT * FROM users WHERE id = #{id} AND sel";
    const sameLineState = stateFor(sameLineSql, "mysql", "mysql", enabledOptions);
    const sameLineAnalysis = analyzeSqlCompletion({ sql: sameLineSql, cursor: sameLineSql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions: enabledOptions }, sameLineState);
    expect(sameLineAnalysis.suppressed).toBe(false);
    expect(sameLineAnalysis.completionContext.referencedTables.map((table) => table.name)).toEqual(["users"]);
    expect(buildSqlCompletionItemsFromContext(sameLineAnalysis.completionContext, metadata).some((item) => item.type === "column" && item.label === "seller_id")).toBe(true);

    const beforePlaceholderSql = "SELECT sel, #{id} FROM users;";
    const beforePlaceholderCursor = beforePlaceholderSql.indexOf(",");
    const beforePlaceholderAnalysis = analyzeSqlCompletion({ sql: beforePlaceholderSql, cursor: beforePlaceholderCursor, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions: enabledOptions }, stateFor(beforePlaceholderSql, "mysql", "mysql", enabledOptions));
    expect(beforePlaceholderAnalysis.completionContext.referencedTables.map((table) => table.name)).toEqual(["users"]);
    expect(buildSqlCompletionItemsFromContext(beforePlaceholderAnalysis.completionContext, metadata).some((item) => item.type === "column" && item.label === "seller_id")).toBe(true);

    // Contrast: disabled or omitted parameterOptions keeps MySQL '#' comment rules intact.
    const nextSql = "SELECT * FROM users WHERE id = #{id};\nsel";
    const engine = new SqlCompletionAnalysisEngine();
    for (const parameterOptions of [undefined, disabledOptions]) {
      const offAnalysis = engine.analyze({ sql: nextSql, cursor: nextSql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions });
      expect(offAnalysis.completionContext.referencedTables.map((table) => table.name)).toEqual(["users"]);
      expect(offAnalysis.completionContext.suggestColumns).toBe(true);
      expect(buildSqlCompletionItemsFromContext(offAnalysis.completionContext, metadata).some((item) => item.type === "column" && item.label === "seller_id")).toBe(true);
    }
    const engineEnabled = engine.analyze({ sql: nextSql, cursor: nextSql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions: enabledOptions });
    expect(engineEnabled.completionContext.referencedTables).toEqual([]);
    expect(engineEnabled.completionContext.suggestColumns).toBe(false);

    // Contrast on leading `#{tag} SELECT ...`: comment when OFF/omitted, active SQL when ON.
    const leadingCommentSql = "#{tag} SELECT * FROM users WHERE sel";
    for (const parameterOptions of [undefined, disabledOptions]) {
      const commentAnalysis = engine.analyze({ sql: leadingCommentSql, cursor: leadingCommentSql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions });
      expect(commentAnalysis.suppressed).toBe(true);
    }
    const leadingEnabled = engine.analyze({ sql: leadingCommentSql, cursor: leadingCommentSql.length, databaseType: "mysql", dialect: "mysql", semanticCompletionEnabled: true, parameterOptions: enabledOptions });
    expect(leadingEnabled.suppressed).toBe(false);
    expect(leadingEnabled.completionContext.referencedTables.map((table) => table.name)).toEqual(["users"]);
  });
});
