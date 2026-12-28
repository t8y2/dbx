import { strict as assert } from "node:assert";
import { afterEach, test, vi } from "vitest";
import { compressSqlText, formatSqlText, MAX_SQL_FORMAT_CHARS } from "../../apps/desktop/src/lib/sql/sqlFormatter.ts";

afterEach(() => {
  vi.doUnmock("sql-formatter");
});

test("rejects very large SQL before importing formatter", async () => {
  vi.resetModules();
  vi.doMock("sql-formatter", () => {
    throw new Error("formatter should not load");
  });

  const { formatSqlText: isolatedFormatSqlText, MAX_SQL_FORMAT_CHARS: isolatedMaxSqlFormatChars } = await import("../../apps/desktop/src/lib/sql/sqlFormatter.ts");

  await assert.rejects(() => isolatedFormatSqlText("x".repeat(isolatedMaxSqlFormatChars + 1), "generic"), /too large/i);
});

test("formats SQL with uppercase keywords and readable line breaks by default", async () => {
  const formatted = await formatSqlText("select id, name, email, created_at, updated_at, deleted_at, tenant_id from users where active = 1 and verified = 1 order by name, created_at desc", "postgres");

  assert.match(formatted, /^SELECT\b/);
  assert.match(formatted, /\nFROM\b/);
  assert.match(formatted, /\nWHERE\b/);
  assert.match(formatted, /\nORDER BY\b/);
});

test("aligns SELECT field continuations under the first field", async () => {
  const formatted = await formatSqlText("select id, name from users where active = 1 order by name", "postgres");

  assert.equal(formatted, "SELECT id,\n       name\nFROM users\nWHERE active = 1\nORDER BY name");
  assert.equal(await formatSqlText(formatted, "postgres"), formatted);
});

test("aligns explicit SELECT aliases in the default layout", async () => {
  const formatted = await formatSqlText("select bh.id as unique_value, bh.title as title, bh.house_type as type from biz_house bh", "mysql");

  assert.equal(formatted, "SELECT bh.id         AS unique_value,\n       bh.title      AS title,\n       bh.house_type AS type\nFROM biz_house bh");
  assert.equal(await formatSqlText(formatted, "mysql"), formatted);
});

test("collapses a single-field statement that fits on one line", async () => {
  const formatted = await formatSqlText("select id from users where active = 1 order by id", "postgres");

  assert.equal(formatted, "SELECT id FROM users WHERE active = 1 ORDER BY id");
});

test("formats SQL with custom keyword case and indentation settings", async () => {
  const formatted = await formatSqlText("select id, name, email, created_at, updated_at, deleted_at, tenant_id from users where active = 1 and verified = 1 order by name, created_at desc", "postgres", {
    keywordCase: "lower",
    dataTypeCase: "preserve",
    functionCase: "preserve",
    useTabs: true,
    tabWidth: 2,
    logicalOperatorNewline: "before",
    expressionWidth: 50,
    linesBetweenQueries: 1,
    denseOperators: false,
    newlineBeforeSemicolon: false,
  });

  assert.match(formatted, /^select\b/);
  assert.match(formatted, /\nfrom\b/);
  // Continuations align under the first element, and that padding is indentation
  // at a column past the first tab stop, so it starts with tabs.
  assert.match(formatted, /\n\t+ name,/);
  assert.doesNotMatch(formatted, /^SELECT\b/);
});

test("leaves blank SQL unchanged", async () => {
  assert.equal(await formatSqlText("  \n\t", "mysql"), "  \n\t");
});

test("rejects very large SQL before loading formatter work", async () => {
  await assert.rejects(() => formatSqlText("x".repeat(MAX_SQL_FORMAT_CHARS + 1), "generic"), /too large/i);
});

test("keeps a trailing line comment on its field line without swallowing the next column", async () => {
  // A `--` comment consumes the rest of its source line. When the comment was
  // written after the field's comma, keep it there and put the next column on
  // a new line so it is still valid SQL (#12615).
  const formatted = await formatSqlText('CREATE VIEW "TEMP_TEST_VIEW" AS SELECT trunc(sysdate) AS dates, -- 测试\n(SELECT sysdate FROM dual t) AS nows\nFROM dual;', "oracle", { keywordCase: "upper" });

  assert.equal(formatted, 'CREATE VIEW "TEMP_TEST_VIEW" AS\nSELECT trunc(sysdate) AS dates, -- 测试\n       (SELECT sysdate FROM dual t) AS nows\nFROM dual;');
});

test("keeps a line comment from swallowing the separator after it", async () => {
  const formatted = await formatSqlText("select a -- c\n, b from t", "postgres", { keywordCase: "upper" });

  assert.equal(formatted, "SELECT a -- c\n,\n       b\nFROM t");
});

test("keeps a line comment from swallowing the statement terminator", async () => {
  const formatted = await formatSqlText("select a -- c\n;", "postgres", { keywordCase: "upper" });

  assert.equal(formatted, "SELECT a -- c\n;");
});

test("keeps a source trailing comment on the field line", async () => {
  const formatted = await formatSqlText("select a, -- c\nb from t", "postgres", { keywordCase: "upper" });

  assert.equal(formatted, "SELECT a, -- c\n       b\nFROM t");
});

test("compressSqlText collapses whitespace into single spaces", () => {
  const sql = "SELECT   id,\n\t\tname\n  FROM\n   users\nWHERE   active = 1";
  assert.equal(compressSqlText(sql), "SELECT id, name FROM users WHERE active = 1");
});

test("compressSqlText collapses leading/trailing whitespace and trims", () => {
  const sql = "\n\n  SELECT 1  \n\n";
  assert.equal(compressSqlText(sql), "SELECT 1");
});

test("compressSqlText collapses a multi-statement script into one line", () => {
  const sql = "SELECT 1;\nSELECT 2;\n  SELECT 3;";
  assert.equal(compressSqlText(sql), "SELECT 1; SELECT 2; SELECT 3;");
});

test("compressSqlText removes single-line comments", () => {
  const sql = "-- top comment\nSELECT id -- trailing\nFROM users -- table\nWHERE 1 = 1";
  assert.equal(compressSqlText(sql), "SELECT id FROM users WHERE 1 = 1");
});

test("compressSqlText removes block comments and collapses surrounding whitespace", () => {
  const sql = "SELECT id /* inline */ , name /*\n multi\n line */ FROM users";
  assert.equal(compressSqlText(sql), "SELECT id , name FROM users");
});

test("compressSqlText preserves single-quoted string literals including escaped quotes", () => {
  const sql = "SELECT 'hello   world'\n, 'it''s  ok' FROM t";
  assert.equal(compressSqlText(sql), "SELECT 'hello   world' , 'it''s  ok' FROM t");
});

test("compressSqlText does not strip -- inside single-quoted strings", () => {
  const sql = "SELECT 'a -- b'\nFROM t";
  assert.equal(compressSqlText(sql), "SELECT 'a -- b' FROM t");
});

test("compressSqlText preserves double-quoted identifiers including escaped quotes", () => {
  const sql = 'SELECT "my   column"\n, "quote""inside" FROM "my table"';
  assert.equal(compressSqlText(sql), 'SELECT "my   column" , "quote""inside" FROM "my table"');
});

test("compressSqlText preserves backtick-quoted identifiers with internal whitespace", () => {
  const sql = "SELECT `my   col`\nFROM `weird\t name`";
  assert.equal(compressSqlText(sql), "SELECT `my   col` FROM `weird\t name`");
});

test("compressSqlText returns empty/whitespace input unchanged", () => {
  assert.equal(compressSqlText(""), "");
  assert.equal(compressSqlText("   \n\t "), "   \n\t ");
});

test("compressSqlText leaves already-compressed SQL unchanged", () => {
  const sql = "SELECT id FROM users WHERE active = 1";
  assert.equal(compressSqlText(sql), sql);
});

test("compressSqlText keeps SQL executable: commas stay adjacent-free via single space", () => {
  const sql = "SELECT a\n  , b\n  , c FROM t";
  assert.equal(compressSqlText(sql), "SELECT a , b , c FROM t");
});

// ── 方言感知回归测试 ──

test("MySQL: preserves /*! ... */ executable comment content", () => {
  const sql = "SELECT /*! SQL_CALC_FOUND_ROWS */ id\nFROM users";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT /*! SQL_CALC_FOUND_ROWS */ id FROM users");
});

test("MySQL: preserves /*!50000 ... */ versioned executable comment", () => {
  const sql = "SELECT /*!50000 id, */ name\nFROM t";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT /*!50000 id, */ name FROM t");
});

test("MySQL: preserves /*+ ... */ optimizer hint", () => {
  const sql = "SELECT /*+ NO_RANGE_OPTIMIZATION(t) */ id\nFROM t";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT /*+ NO_RANGE_OPTIMIZATION(t) */ id FROM t");
});

test("MySQL: removes ordinary /* ... */ block comment while preserving executable comments", () => {
  const sql = "SELECT /* plain */ /*! KEEP */ id\nFROM t";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT /*! KEEP */ id FROM t");
});

test("MySQL: preserves backslash escapes inside single-quoted strings", () => {
  const sql = "SELECT 'it\\'s  ok'\n, 'tab\\there' FROM t";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT 'it\\'s  ok' , 'tab\\there' FROM t");
});

test("MySQL: backslash escape prevents premature string termination", () => {
  // \' should not end the string; the real closing quote is the last one
  const sql = "SELECT 'a\\'b'\nFROM t";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT 'a\\'b' FROM t");
});

test("MySQL: preserves backslash escapes inside double-quoted strings", () => {
  const sql = 'SELECT "a\\" -- still a string"\nFROM t';
  assert.equal(compressSqlText(sql, "mysql"), 'SELECT "a\\" -- still a string" FROM t');
});

test("MySQL: removes # line comments", () => {
  const sql = "SELECT 1 # comment\n+ 2";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT 1 + 2");
});

test("MySQL: does not treat -- without following whitespace as a comment", () => {
  const sql = "SELECT 1--2\nFROM t";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT 1--2 FROM t");
});

test("MySQL: executable comments preserve whitespace inside strings", () => {
  const sql = "SELECT /*! CONCAT('a   b',\n'c') */ 1";
  assert.equal(compressSqlText(sql, "mysql"), "SELECT /*! CONCAT('a   b', 'c') */ 1");
});

test("generic dialect does NOT apply MySQL backslash escaping", () => {
  // In standard SQL, backslash is not an escape; the string 'a\' ends at the second quote
  const sql = "SELECT 'a\\' + 1\nFROM t";
  assert.equal(compressSqlText(sql), "SELECT 'a\\' + 1 FROM t");
});

test("PostgreSQL: preserves dollar-quoted string $$...$$", () => {
  const sql = "SELECT $$a -- b\n c$$\nFROM t";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT $$a -- b\n c$$ FROM t");
});

test("PostgreSQL: preserves tagged dollar-quoted string $tag$...$tag$", () => {
  const sql = "SELECT $body$ /* not a comment */\n  x := 1;$body$\nFROM fn()";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT $body$ /* not a comment */\n  x := 1;$body$ FROM fn()");
});

test("PostgreSQL: dollar-quoted string preserves internal $$ without early termination", () => {
  // $$...$$ body may contain $$ only as the closing delimiter; inner content is verbatim
  const sql = "SELECT $$line1\nline2$$\nFROM t";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT $$line1\nline2$$ FROM t");
});

test("PostgreSQL: removes ordinary block comment but preserves dollar-quoted content", () => {
  const sql = "SELECT /* plain */ $$keep me$$\nFROM t";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT $$keep me$$ FROM t");
});

test("PostgreSQL: preserves backslash escapes inside E strings", () => {
  const sql = "SELECT E'a\\' -- still a string'\nFROM t";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT E'a\\' -- still a string' FROM t");
});

test("PostgreSQL: removes nested block comments", () => {
  const sql = "SELECT 1 /* outer /* inner */ still outer */ + 2";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT 1 + 2");
});

test("PostgreSQL: keeps the newline required between adjacent string literals", () => {
  const sql = "SELECT 'foo'\n'bar'";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT 'foo'\n'bar'");
});

test("PostgreSQL: dollar tags inside identifiers are not treated as strings", () => {
  const sql = "SELECT foo$tag$bar -- comment\nFROM t";
  assert.equal(compressSqlText(sql, "postgres"), "SELECT foo$tag$bar FROM t");
});

test("SQL Server: preserves bracket identifiers [weird name]", () => {
  const sql = "SELECT [my   column]\nFROM [order]";
  assert.equal(compressSqlText(sql, "sqlserver"), "SELECT [my   column] FROM [order]");
});

test("SQL Server: preserves escaped ]] inside bracket identifiers", () => {
  const sql = "SELECT [a]]b]\nFROM t";
  assert.equal(compressSqlText(sql, "sqlserver"), "SELECT [a]]b] FROM t");
});

test("generic dialect does NOT treat [ as identifier delimiter", () => {
  // In generic mode, [ is just a normal character
  const sql = "SELECT [1, 2, 3]\nFROM t";
  assert.equal(compressSqlText(sql), "SELECT [1, 2, 3] FROM t");
});

test("compressSqlText preserves unterminated block comments", () => {
  const sql = "DELETE FROM users /* unfinished";
  assert.equal(compressSqlText(sql), sql);
});

test("Oracle: formats byte and code-point function variants with functionCase", async () => {
  const formattedLower = await formatSqlText("SELECT SUBSTR(a, 1), SUBSTRB(b, 1), INSTRB(c, 'x'), LENGTHB(d) FROM dual", "oracle", {
    functionCase: "lower",
  });
  assert.match(formattedLower, /\bsubstr\(/);
  assert.match(formattedLower, /\bsubstrb\(/);
  assert.match(formattedLower, /\binstrb\(/);
  assert.match(formattedLower, /\blengthb\(/);

  const formattedUpper = await formatSqlText("select substr(a, 1), substrb(b, 1), instrb(c, 'x'), lengthb(d) from dual", "oracle", {
    functionCase: "upper",
  });
  assert.match(formattedUpper, /\bSUBSTR\(/);
  assert.match(formattedUpper, /\bSUBSTRB\(/);
  assert.match(formattedUpper, /\bINSTRB\(/);
  assert.match(formattedUpper, /\bLENGTHB\(/);
});

test("formats SQL preserving original keyword case when keywordCase is preserve (#11382)", async () => {
  const sql = "select id, name as user_name from users where id = 1 and status in (1, 2) order by id desc limit 10";
  const formatted = await formatSqlText(sql, "generic", { keywordCase: "preserve" });
  assert.match(formatted, /^select\b/);
  assert.match(formatted, /\bas\b/);
  assert.match(formatted, /\bfrom\b/);
  assert.match(formatted, /\bwhere\b/);
  assert.match(formatted, /\band\b/);
  assert.match(formatted, /\bin\b/);
  assert.match(formatted, /\border by\b/);
  assert.match(formatted, /\bdesc\b/);
  assert.match(formatted, /\blimit\b/);
  assert.doesNotMatch(formatted, /\bSELECT\b/);
  assert.doesNotMatch(formatted, /\bFROM\b/);
  assert.doesNotMatch(formatted, /\bWHERE\b/);
});

test("formats SQL placing semicolons on their own line when newlineBeforeSemicolon is true (#12440)", async () => {
  const selectSql = "SELECT id, name FROM users WHERE id = 1;";
  const formattedSelect = await formatSqlText(selectSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: true,
  });
  assert.match(formattedSelect, /\n;$/);

  const updateSql = "UPDATE users SET name = 'Alice' WHERE id = 1;";
  const formattedUpdate = await formatSqlText(updateSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: true,
  });
  assert.match(formattedUpdate, /\n;$/);

  const collapsedSql = "SELECT 1;";
  const formattedCollapsed = await formatSqlText(collapsedSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: true,
  });
  assert.equal(formattedCollapsed, "SELECT 1\n;");

  const ddlSql = "CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(50));";
  const formattedDdl = await formatSqlText(ddlSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: true,
  });
  assert.match(formattedDdl, /\n;$/);

  const multiSql = "SELECT 1; SELECT 2;";
  const formattedMulti = await formatSqlText(multiSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: true,
  });
  assert.match(formattedMulti, /SELECT 1\n;\n\nSELECT 2\n;/);
});

test("formats SQL with semicolons on same line by default when newlineBeforeSemicolon is false (#12440)", async () => {
  const selectSql = "SELECT id, name FROM users WHERE id = 1;";
  const formattedSelect = await formatSqlText(selectSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: false,
  });
  assert.match(formattedSelect, /1;$/);
  assert.doesNotMatch(formattedSelect, /\n;$/);

  const collapsedSql = "SELECT 1;";
  const formattedCollapsed = await formatSqlText(collapsedSql, "mysql", {
    layoutStyle: "dbx",
    newlineBeforeSemicolon: false,
  });
  assert.equal(formattedCollapsed, "SELECT 1;");
});

test("formats SQL with major clauses on their own line when layoutStyle is clauseNewline (#16952)", async () => {
  const sql = "SELECT employee_id, first_name FROM employees LEFT JOIN departments ON employees.department_id = departments.id WHERE department_id = 10 GROUP BY employee_id, first_name ORDER BY employee_id;";
  const formatted = await formatSqlText(sql, "mysql", { layoutStyle: "clauseNewline" });
  assert.equal(formatted, ["SELECT", "  employee_id,", "  first_name", "FROM", "  employees", "LEFT JOIN", "  departments ON employees.department_id = departments.id", "WHERE", "  department_id = 10", "GROUP BY", "  employee_id,", "  first_name", "ORDER BY", "  employee_id;"].join("\n"));
  assert.equal(await formatSqlText(formatted, "mysql", { layoutStyle: "clauseNewline" }), formatted);
});
