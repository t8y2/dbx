import * as langSql from "@codemirror/lang-sql";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { createLargeDocumentSqlLanguage } from "@/lib/editor/codemirrorLargeDocumentSqlLanguage";
import { isSqlStringOrCommentAt, resolveLexicalLeafFromSyntaxTree, resolveSqlStatementWindow, resolveStatementWindowFromSyntaxTree } from "@/lib/sql/sqlSyntaxTreeWindow";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import type { DatabaseType } from "@/types/database";

// Forces CM6's background parse to completion so tests are deterministic instead of racing the
// idle-time parse scheduler. Production code never does this (see sqlSyntaxTreeWindow.ts's doc
// comment on why it only ever consults syntaxTree/syntaxTreeAvailable, never ensureSyntaxTree).
function fullyParsed(state: EditorState): EditorState {
  if (!ensureSyntaxTree(state, state.doc.length, 5_000)) throw new Error("SQL test document did not finish parsing");
  // ensureSyntaxTree advances the parse context. Publish it to syntaxTree(state)
  // even when CodeMirror ran out of time during EditorState.create.
  return state.update({}).state;
}

function stateFor(doc: string, dialectName: "mysql" | "postgres" | "sqlserver" = "postgres", databaseType?: DatabaseType, parameterOptions?: SqlParameterOptions): EditorState {
  const state = EditorState.create({
    doc,
    extensions: [langSql.sql({ dialect: createDbxCodeMirrorSqlDialect(langSql, dialectName, databaseType, undefined, parameterOptions) })],
  });
  return fullyParsed(state);
}

describe("resolveStatementWindowFromSyntaxTree", () => {
  it("finds the true statement start (0) for an unterminated string with 120,000 repeated ';' -- the maintainer's exact round-4 counterexample, at a scale that reproduces it", () => {
    const sql = `SELECT 'unterminated ${";".repeat(120_000)}`;
    const cursor = sql.length - 5;
    const state = stateFor(sql);

    const window = resolveStatementWindowFromSyntaxTree(state, cursor);

    expect(window).not.toBeNull();
    expect(window?.from).toBe(0);
    expect(window?.to).toBe(sql.length);
  });

  it("resolves a normal multi-statement document and trims the trailing ';'", () => {
    const sql = "select id from users; select id from orders;";
    const cursor = sql.indexOf("orders");
    const state = stateFor(sql);

    const window = resolveStatementWindowFromSyntaxTree(state, cursor);

    expect(window).not.toBeNull();
    expect(sql.slice(window!.from, window!.to)).toBe("select id from orders");
  });

  it("resolves the statement when the cursor sits in trailing whitespace after the last token", () => {
    const sql = "select id from users;   \n  ";
    const cursor = sql.length - 2;
    const state = stateFor(sql);

    const window = resolveStatementWindowFromSyntaxTree(state, cursor);

    expect(window).not.toBeNull();
    expect(sql.slice(window!.from, window!.to)).toBe("select id from users");
  });

  it("returns null (safe fallback) when a nearby dollar-quote tag makes the tree's boundary untrustworthy", () => {
    // This app disables doubleDollarQuotedStrings (issue #788), so the tree parses each ';'
    // inside the $$ body as a real statement boundary instead of treating the body as one unit.
    const body = Array.from({ length: 400 }, (_, index) => `SELECT ${index};`).join(" ");
    const sql = `CREATE FUNCTION f() RETURNS void AS $$ ${body} $$ LANGUAGE sql;`;
    const cursor = sql.indexOf(body) + 2000;
    const state = stateFor(sql);

    const window = resolveStatementWindowFromSyntaxTree(state, cursor);

    expect(window).toBeNull();
  });

  it("requires the exact tagged delimiter before trusting a statement boundary", () => {
    const sql = `CREATE FUNCTION f() RETURNS void AS $outer$ SELECT '$inner$'; SELECT 2; $outer$ LANGUAGE sql;`;
    const cursor = sql.indexOf("SELECT 2") + 3;
    const state = stateFor(sql);

    expect(resolveStatementWindowFromSyntaxTree(state, cursor)).toBeNull();
  });

  it.each([
    ["next statement after #{id};", "SELECT * FROM users WHERE id = #{id};\nsel", -1, "sel"],
    ["next statement after IN (#{id});", "SELECT * FROM users WHERE id IN (#{id});\nsel", -1, "sel"],
    ["same-line next statement after #{id};", "SELECT * FROM users WHERE id = #{id}; sel", -1, "sel"],
    ["same-line predicate after #{id}", "SELECT * FROM users WHERE id = #{id} AND sel", -1, "SELECT * FROM users WHERE id = #{id} AND sel"],
    ["cursor before #{x} on the same line", "SELECT col, #{x} FROM users;", 10, "SELECT col, #{x} FROM users"],
  ] as const)("falls back when a MySQL SqlParameterLine overlay makes tree boundaries incomplete: %s", (_label, sql, offset, expected) => {
    const cursor = offset < 0 ? sql.length : offset;
    const mybatisOptions: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: ["mybatis"] };
    const state = stateFor(sql, "mysql", "mysql", mybatisOptions);

    expect(resolveStatementWindowFromSyntaxTree(state, cursor)).toBeNull();
    const resolved = resolveSqlStatementWindow(sql, cursor, state, "mysql", mybatisOptions);
    expect(sql.slice(resolved.from, resolved.to)).toBe(expected);
  });

  it("contrasts MyBatis enabled vs disabled/omitted statement windows on the same MySQL script", () => {
    const sql = "SELECT * FROM users WHERE id = #{id};\nsel";
    const enabledOptions: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: ["mybatis"] };
    const disabledOptions: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: [] };

    const enabledState = stateFor(sql, "mysql", "mysql", enabledOptions);
    const enabledWindow = resolveSqlStatementWindow(sql, sql.length, enabledState, "mysql", enabledOptions);
    expect(sql.slice(enabledWindow.from, enabledWindow.to)).toBe("sel");

    // Omitting parameterOptions keeps default dialect '#' comment rules even when falling back.
    const defaultWindow = resolveSqlStatementWindow(sql, sql.length, enabledState, "mysql");
    expect(sql.slice(defaultWindow.from, defaultWindow.to)).toBe(sql);

    const disabledState = stateFor(sql, "mysql", "mysql", disabledOptions);
    const disabledTreeWindow = resolveStatementWindowFromSyntaxTree(disabledState, sql.length);
    expect(disabledTreeWindow && sql.slice(disabledTreeWindow.from, disabledTreeWindow.to)).toBe(sql);
    const disabledWindow = resolveSqlStatementWindow(sql, sql.length, disabledState, "mysql", disabledOptions);
    expect(sql.slice(disabledWindow.from, disabledWindow.to)).toBe(sql);
  });

  it("keeps trusting the syntax tree for string literals, real hash comments, and disabled MyBatis syntax", () => {
    const mybatisOptions: SqlParameterOptions = { databaseType: "mysql", enabledSyntaxes: ["mybatis"] };
    const quotedSql = "SELECT '#{id}' FROM users;\nsel";
    const quotedWindow = resolveStatementWindowFromSyntaxTree(stateFor(quotedSql, "mysql", "mysql", mybatisOptions), quotedSql.indexOf("FROM"));
    expect(quotedWindow && quotedSql.slice(quotedWindow.from, quotedWindow.to)).toBe("SELECT '#{id}' FROM users");

    const commentSql = "SELECT * FROM users WHERE id = 1 # comment;\nsel";
    const commentWindow = resolveStatementWindowFromSyntaxTree(stateFor(commentSql, "mysql", "mysql", mybatisOptions), commentSql.length);
    expect(commentWindow && commentSql.slice(commentWindow.from, commentWindow.to)).toBe(commentSql);

    const tagCommentSql = "#{tag} SELECT * FROM users;\nsel";
    const disabledState = stateFor(tagCommentSql, "mysql", "mysql", { databaseType: "mysql", enabledSyntaxes: [] });
    const tagCommentLeaf = resolveLexicalLeafFromSyntaxTree(disabledState, tagCommentSql.indexOf("SELECT") + 1);
    expect(tagCommentLeaf).toEqual({ inLineComment: true, inBlockComment: false, inStringLiteral: false });
  });
});

describe("resolveLexicalLeafFromSyntaxTree", () => {
  it("classifies a position inside a single-quoted string as a string literal", () => {
    const sql = "select * from t where name = 'hello world'";
    const cursor = sql.indexOf("hello");
    const state = stateFor(sql);

    expect(resolveLexicalLeafFromSyntaxTree(state, cursor)).toEqual({
      inLineComment: false,
      inBlockComment: false,
      inStringLiteral: true,
    });
  });

  it("classifies a position inside an unterminated string spanning the rest of the document as a string literal", () => {
    const sql = `select 'unterminated ${";".repeat(40_000)}`;
    const cursor = sql.length - 3;
    const state = stateFor(sql);

    expect(resolveLexicalLeafFromSyntaxTree(state, cursor)?.inStringLiteral).toBe(true);
  });

  it("classifies a position inside an unterminated block comment as a comment", () => {
    const sql = `select 1;\n/* unterminated ${"x".repeat(40_000)}`;
    const cursor = sql.length - 3;
    const state = stateFor(sql);

    expect(resolveLexicalLeafFromSyntaxTree(state, cursor)).toEqual({
      inLineComment: false,
      inBlockComment: true,
      inStringLiteral: false,
    });
  });

  it("classifies a position inside a line comment as a comment", () => {
    const sql = "select 1; -- trailing comment\nselect 2;";
    const cursor = sql.indexOf("trailing");
    const state = stateFor(sql);

    expect(resolveLexicalLeafFromSyntaxTree(state, cursor)).toEqual({
      inLineComment: true,
      inBlockComment: false,
      inStringLiteral: false,
    });
  });

  it("does not treat a double-quoted or backtick-quoted identifier as a string literal", () => {
    const doubleQuoted = 'select "user_name" from users';
    const doubleQuotedState = stateFor(doubleQuoted);
    expect(resolveLexicalLeafFromSyntaxTree(doubleQuotedState, doubleQuoted.indexOf("user_name"))?.inStringLiteral).toBe(false);

    const backtickQuoted = "select `user_name` from users";
    const backtickState = stateFor(backtickQuoted, "mysql", "mysql");
    expect(resolveLexicalLeafFromSyntaxTree(backtickState, backtickQuoted.indexOf("user_name"))?.inStringLiteral).toBe(false);
  });

  it("does not treat edited Oracle-family table identifiers as string literals", () => {
    const databaseTypes: DatabaseType[] = ["oracle", "dameng", "yashandb", "oscar", "oceanbase-oracle"];

    for (const databaseType of databaseTypes) {
      const paired = 'SELECT * FROM "fo"';
      const pairedCursor = paired.length - 1;
      expect(resolveLexicalLeafFromSyntaxTree(stateFor(paired, "mysql", databaseType), pairedCursor)?.inStringLiteral, `${databaseType} paired`).toBe(false);

      const unclosed = 'SELECT * FROM "fo';
      expect(resolveLexicalLeafFromSyntaxTree(stateFor(unclosed, "mysql", databaseType), unclosed.length)?.inStringLiteral, `${databaseType} unclosed`).toBe(false);

      const stringLiteral = "SELECT * FROM users WHERE name = 'fo'";
      expect(resolveLexicalLeafFromSyntaxTree(stateFor(stringLiteral, "mysql", databaseType), stringLiteral.indexOf("fo"))?.inStringLiteral, `${databaseType} string`).toBe(true);
    }
  });

  it("classifies plain code as neither a comment nor a string literal", () => {
    const sql = "select id from users";
    const cursor = sql.indexOf("id");
    const state = stateFor(sql);

    expect(resolveLexicalLeafFromSyntaxTree(state, cursor)).toEqual({
      inLineComment: false,
      inBlockComment: false,
      inStringLiteral: false,
    });
  });
});

describe("documents highlighted by the large-document stream tokenizer", () => {
  function streamStateFor(doc: string): EditorState {
    const state = EditorState.create({ doc, extensions: [createLargeDocumentSqlLanguage(langSql, "mysql", "mysql")] });
    return fullyParsed(state);
  }

  it("reports the lexical context as unknown instead of claiming the cursor is outside strings and comments", () => {
    const sql = "select 'abc' -- note\nfrom t";
    const state = streamStateFor(sql);

    expect(resolveLexicalLeafFromSyntaxTree(state, sql.indexOf("abc") + 1)).toBeNull();
    expect(resolveLexicalLeafFromSyntaxTree(state, sql.indexOf("note") + 1)).toBeNull();
  });

  it("distinguishes comments and literals from quoted names for navigation hover", () => {
    const sql = "select 'payload', `column_name` from table_name -- line note\n/* block note */";
    for (const state of [stateFor(sql, "mysql", "mysql"), streamStateFor(sql)]) {
      expect(isSqlStringOrCommentAt(state, sql.indexOf("payload") + 1)).toBe(true);
      expect(isSqlStringOrCommentAt(state, sql.indexOf("line note") + 1)).toBe(true);
      expect(isSqlStringOrCommentAt(state, sql.indexOf("block note") + 1)).toBe(true);
      expect(isSqlStringOrCommentAt(state, sql.indexOf("column_name") + 1)).toBe(false);
      expect(isSqlStringOrCommentAt(state, sql.indexOf("table_name") + 1)).toBe(false);
    }
  });

  it("leaves statement boundaries to the bounded scanner", () => {
    const sql = "select 1; select 2;";
    expect(resolveStatementWindowFromSyntaxTree(streamStateFor(sql), 3)).toBeNull();
  });
});
