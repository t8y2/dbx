import { describe, expect, it } from "vitest";
import { findActiveSqlStatementSpan, isSuppressedSqlSemanticContext, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";

describe("sqlSemanticTokens", () => {
  it("tokenizes comments, strings, quoted identifiers, brackets, and backticks", () => {
    const sql = "select [User Name], `order`, \"Mixed\" from users -- comment\nwhere name = 'it''s ok'";
    const tokens = tokenizeSqlSemantic(sql);

    expect(tokens.some((token) => token.kind === "quoted_identifier" && unquoteSqlSemanticIdentifier(token) === "User Name")).toBe(true);
    expect(tokens.some((token) => token.kind === "quoted_identifier" && unquoteSqlSemanticIdentifier(token) === "order")).toBe(true);
    expect(tokens.some((token) => token.kind === "quoted_identifier" && unquoteSqlSemanticIdentifier(token) === "Mixed")).toBe(true);
    expect(tokens.some((token) => token.kind === "comment" && token.text.includes("comment"))).toBe(true);
    expect(tokens.some((token) => token.kind === "string" && token.text === "'it''s ok'")).toBe(true);
  });

  it("tokenizes Unicode identifier prefixes as complete word tokens", () => {
    const tokens = tokenizeSqlSemantic("SELECT 名称 客户名称 𠀀字段", "sqlserver");

    expect(tokens.filter((token) => token.kind === "word").map((token) => token.text)).toEqual(["SELECT", "名称", "客户名称", "𠀀字段"]);
  });

  it("marks comments and string literals as suppressed contexts", () => {
    const sql = "select * from users -- user.";
    const tokens = tokenizeSqlSemantic(sql);

    expect(isSuppressedSqlSemanticContext(tokens, sql.length)).toBe(true);
    expect(isSuppressedSqlSemanticContext(tokens, "select * from users".length)).toBe(false);
  });

  it("records whether quoted tokens have a closing delimiter", () => {
    const complete = tokenizeSqlSemantic("select 'value'").find((token) => token.kind === "string");
    const incomplete = tokenizeSqlSemantic("select '''").find((token) => token.kind === "string");

    expect(complete?.closed).toBe(true);
    expect(incomplete?.closed).toBe(false);
  });

  it("tokenizes PostgreSQL escape strings with backslash-escaped quotes", () => {
    const sql = "SELECT E'it\\'s DROP DATABASE legacy', e''";
    const tokens = tokenizeSqlSemantic(sql, "postgres");
    const strings = tokens.filter((token) => token.kind === "string");

    expect(strings.map((token) => token.text)).toEqual(["E'it\\'s DROP DATABASE legacy'", "e''"]);
    expect(strings.every((token) => token.closed)).toBe(true);
    expect(tokens.some((token) => token.kind === "word" && token.normalized === "drop")).toBe(false);
  });

  it("tokenizes nested PostgreSQL and SQL Server block comments as one comment", () => {
    for (const dialectId of ["postgres", "sqlserver"]) {
      const sql = "SELECT 1 /* outer /* inner */ DROP DATABASE legacy */";
      const tokens = tokenizeSqlSemantic(sql, dialectId);

      expect(
        tokens.filter((token) => token.kind === "comment").map((token) => token.text),
        dialectId,
      ).toEqual(["/* outer /* inner */ DROP DATABASE legacy */"]);
      expect(
        tokens.some((token) => token.kind === "word" && token.normalized === "drop"),
        dialectId,
      ).toBe(false);
    }
  });

  it("preserves Oracle alternative-quoted token boundaries and following parameters", () => {
    for (const prefix of ["q", "Q", "nq", "NQ", "Nq", "nQ"]) {
      for (const [opener, closer] of [
        ["[", "]"],
        ["'", "'"],
        ["😀", "😀"],
      ]) {
        const literal = `${prefix}'${opener}O'Reilly :hidden${closer}'`;
        const sql = `SELECT ${literal}, :id`;
        const tokens = tokenizeSqlSemantic(sql, "oracle");
        expect(tokens.filter((token) => token.kind === "string")).toMatchObject([{ text: literal, quote: `${prefix.toLowerCase()}'`, span: { start: 7, end: 7 + literal.length }, closed: true }]);
        expect(tokens.filter((token) => token.kind === "parameter")).toMatchObject([{ text: ":id", span: { start: 9 + literal.length, end: 12 + literal.length } }]);
      }
    }
  });

  it("marks an unterminated Oracle national alternative-quoted token as incomplete", () => {
    const sql = "SELECT nq'[O'Reilly :hidden";
    const tokens = tokenizeSqlSemantic(sql, "oracle");
    expect(tokens.filter((token) => token.kind === "string")).toMatchObject([{ text: "nq'[O'Reilly :hidden", span: { start: 7, end: sql.length }, closed: false }]);
    expect(tokens.filter((token) => token.kind === "parameter")).toEqual([]);
  });

  it("keeps national alternative-quote recognition specific to Oracle", () => {
    for (const dialect of ["mysql", "postgres", "sqlserver"]) {
      const tokens = tokenizeSqlSemantic("SELECT nq'[O' AS label, :id", dialect);
      expect(tokens.filter((token) => token.kind === "string").map((token) => token.text)).toEqual(["'[O'"]);
      expect(tokens.filter((token) => token.kind === "parameter").map((token) => token.text)).toEqual([":id"]);
    }
  });

  it("handles hash tokens according to the SQL dialect", () => {
    const sqlServerSql = "SELECT * FROM #temp; SELECT * FROM ##global_temp; SELECT * FROM tempdb..#temp";
    const sqlServerTokens = tokenizeSqlSemantic(sqlServerSql, "sqlserver");
    const postgresTokens = tokenizeSqlSemantic("SELECT left_value#right_value", "postgres");

    expect(sqlServerTokens.filter((token) => token.kind === "word" && token.text.startsWith("#")).map((token) => token.text)).toEqual(["#temp", "##global_temp", "#temp"]);
    expect(sqlServerTokens.some((token) => token.kind === "comment")).toBe(false);
    expect(postgresTokens.some((token) => token.kind === "operator" && token.text === "#")).toBe(true);
    expect(postgresTokens.some((token) => token.kind === "comment")).toBe(false);
    expect(tokenizeSqlSemantic("SELECT 1 # comment", "mysql").some((token) => token.kind === "comment" && token.text === "# comment")).toBe(true);
  });

  it("finds active statement spans across semicolon-separated scripts", () => {
    const sql = "select * from users;\nselect * from orders where id = 1;";
    const cursor = sql.indexOf("orders");
    const span = findActiveSqlStatementSpan(sql, tokenizeSqlSemantic(sql), cursor);

    expect(sql.slice(span.start, span.end)).toBe("select * from orders where id = 1");
  });

  it('treats "..." as identifier quoting by default, modeling MySQL\'s ANSI_QUOTES sql_mode', () => {
    const sql = 'SELECT "col" FROM "orders"';
    const tokens = tokenizeSqlSemantic(sql, "mysql");

    expect(tokens.some((token) => token.kind === "quoted_identifier" && unquoteSqlSemanticIdentifier(token) === "col")).toBe(true);
    expect(tokens.some((token) => token.kind === "quoted_identifier" && unquoteSqlSemanticIdentifier(token) === "orders")).toBe(true);
    expect(tokens.some((token) => token.kind === "string")).toBe(false);
  });

  it('opts into treating "..." as a string literal, modeling MySQL\'s default (non-ANSI_QUOTES) sql_mode', () => {
    const sql = 'SELECT "col" FROM "orders"';
    const tokens = tokenizeSqlSemantic(sql, "mysql", { mysqlDoubleQuoteIsString: true });

    expect(tokens.some((token) => token.kind === "string" && token.text === '"col"')).toBe(true);
    expect(tokens.some((token) => token.kind === "string" && token.text === '"orders"')).toBe(true);
    expect(tokens.some((token) => token.kind === "quoted_identifier")).toBe(false);
  });

  it('applies MySQL backslash escaping inside a mysqlDoubleQuoteIsString "..." string when opted in', () => {
    const sql = 'SELECT "it\\"s ok"';
    const tokens = tokenizeSqlSemantic(sql, "mysql", { mysqlDoubleQuoteIsString: true, mysqlBackslashEscape: true });

    expect(tokens.some((token) => token.kind === "string" && token.text === '"it\\"s ok"')).toBe(true);
  });

  it.each(["mysql", "doris"] as const)("keeps default #%s hash comments unless braced parameter syntax is explicitly enabled", (dialectId) => {
    const commentLineSql = "#{tag} SELECT * FROM users;\nsel";
    for (const options of [undefined, { parameterOptions: { enabledSyntaxes: [] as const } }, { parameterOptions: { enabledSyntaxes: ["shell"] as const } }]) {
      const tokens = tokenizeSqlSemantic(commentLineSql, dialectId, options);
      expect(tokens[0]).toMatchObject({ kind: "comment", text: "#{tag} SELECT * FROM users;" });
      expect(tokens.some((token) => token.kind === "parameter")).toBe(false);
      expect(tokens.some((token) => token.kind === "punctuation" && token.text === ";")).toBe(false);
      expect(tokens.some((token) => token.kind === "word" && token.normalized === "select")).toBe(false);
    }

    const trailingPlaceholderSql = "SELECT * FROM users WHERE id = #{id};\nsel";
    const defaultTokens = tokenizeSqlSemantic(trailingPlaceholderSql, dialectId);
    expect(defaultTokens.some((token) => token.kind === "comment" && token.text === "#{id};")).toBe(true);
    expect(defaultTokens.some((token) => token.kind === "punctuation" && token.text === ";")).toBe(false);
    expect(findActiveSqlStatementSpan(trailingPlaceholderSql, defaultTokens, trailingPlaceholderSql.length)).toEqual({
      start: 0,
      end: trailingPlaceholderSql.length,
    });
  });

  it.each(["mysql", "doris"] as const)("tokenizes braced placeholders without swallowing trailing semicolons when explicitly enabled in %s", (dialectId) => {
    const enabledOptions = { parameterOptions: { enabledSyntaxes: ["mybatis", "shell"] as const } };
    for (const placeholder of ["#{id}", "#{占位符}", "#{params.user.id}", "#{ id }", "${id}"]) {
      const sql = `SELECT * FROM users WHERE id = ${placeholder};\nsel`;
      const tokens = tokenizeSqlSemantic(sql, dialectId, enabledOptions);
      const span = findActiveSqlStatementSpan(sql, tokens, sql.length);

      expect(
        tokens.some((token) => token.kind === "parameter" && token.text === placeholder),
        `${dialectId}: ${placeholder}`,
      ).toBe(true);
      expect(
        tokens.some((token) => token.kind === "punctuation" && token.text === ";"),
        `${dialectId}: ${placeholder}`,
      ).toBe(true);
      expect(sql.slice(span.start, span.end), `${dialectId}: ${placeholder}`).toBe("sel");
    }

    const leadingTagSql = "#{tag} SELECT * FROM users;\nsel";
    const leadingTagTokens = tokenizeSqlSemantic(leadingTagSql, dialectId, { parameterOptions: { enabledSyntaxes: ["mybatis"] } });
    expect(leadingTagTokens[0]).toMatchObject({ kind: "parameter", text: "#{tag}" });
    expect(leadingTagTokens.some((token) => token.kind === "word" && token.normalized === "select")).toBe(true);
    expect(leadingTagTokens.some((token) => token.kind === "punctuation" && token.text === ";")).toBe(true);
  });

  it("keeps real MySQL hash comments, malformed placeholders, strings, and disabled MyBatis syntax distinct", () => {
    const enabledOptions = { parameterOptions: { enabledSyntaxes: ["mybatis", "shell"] as const } };
    for (const commentText of ["# comment;", "# note #{id};", "#{};", "#{1bad};", "#{not a name};", "#{unclosed;"]) {
      const sql = `SELECT * FROM users WHERE id = 1 ${commentText}\nsel`;
      const tokens = tokenizeSqlSemantic(sql, "mysql", enabledOptions);
      const span = findActiveSqlStatementSpan(sql, tokens, sql.length);

      expect(
        tokens.some((token) => token.kind === "comment" && token.text === commentText),
        commentText,
      ).toBe(true);
      expect(
        tokens.some((token) => token.kind === "punctuation" && token.text === ";"),
        commentText,
      ).toBe(false);
      expect(sql.slice(span.start, span.end), commentText).toBe(sql);
    }

    const quotedSql = "SELECT * FROM users WHERE name = '#{id}';\nsel";
    const quotedTokens = tokenizeSqlSemantic(quotedSql, "mysql", enabledOptions);
    expect(quotedTokens.some((token) => token.kind === "string" && token.text === "'#{id}'")).toBe(true);
    expect(quotedSql.slice(findActiveSqlStatementSpan(quotedSql, quotedTokens, quotedSql.length).start)).toBe("sel");

    const disabledSql = "SELECT * FROM users WHERE id = #{id};\nsel";
    const disabledTokens = tokenizeSqlSemantic(disabledSql, "mysql", { parameterOptions: { enabledSyntaxes: ["shell"] } });
    expect(disabledTokens.some((token) => token.kind === "comment" && token.text === "#{id};")).toBe(true);
    expect(findActiveSqlStatementSpan(disabledSql, disabledTokens, disabledSql.length)).toEqual({ start: 0, end: disabledSql.length });
  });
});
