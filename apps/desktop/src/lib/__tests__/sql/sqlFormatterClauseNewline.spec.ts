import { describe, expect, it } from "vitest";
import { formatSqlText } from "@/lib/sql/sqlFormatter";
import { DEFAULT_SQL_FORMATTER_SETTINGS, normalizeSqlFormatterSettings, parseSqlFormatterConfig, serializeSqlFormatterConfig, sqlFormatterOptions, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

const lines = (...rows: string[]) => rows.join("\n");
const clauseNewline = (overrides: Partial<SqlFormatterSettings> = {}): Partial<SqlFormatterSettings> => ({
  layoutStyle: "clauseNewline",
  ...overrides,
});

describe("clauseNewline SQL formatting style (issue #16952)", () => {
  it("places major SQL clauses on their own line with indented bodies", async () => {
    const sql = "SELECT employee_id, first_name FROM employees WHERE department_id = 10;";
    const result = await formatSqlText(sql, "mysql", clauseNewline());

    expect(result).toBe(lines("SELECT", "  employee_id,", "  first_name", "FROM", "  employees", "WHERE", "  department_id = 10;"));
    expect(await formatSqlText(result, "mysql", clauseNewline())).toBe(result);
  });

  it("never collapses short single-column statements and ignores fromClauseLayout sameLine default", async () => {
    const sql = "SELECT id FROM users WHERE active = 1;";
    const options = clauseNewline({ fromClauseLayout: "sameLine", collapseShortStatements: true });
    const result = await formatSqlText(sql, "mysql", options);

    expect(result).toBe(lines("SELECT", "  id", "FROM", "  users", "WHERE", "  active = 1;"));
    expect(await formatSqlText(result, "mysql", options)).toBe(result);
  });

  it("formats JOIN, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT and OFFSET on their own lines", async () => {
    const sql = "SELECT a.id, b.name FROM users a LEFT JOIN orders b ON a.id = b.user_id AND b.status = 1 INNER JOIN items c ON b.id = c.order_id WHERE a.active = 1 AND b.total > 100 GROUP BY a.id, b.name HAVING count(*) > 1 ORDER BY a.id DESC, b.name ASC LIMIT 10 OFFSET 5;";
    const result = await formatSqlText(sql, "mysql", clauseNewline());

    expect(result).toBe(
      lines(
        "SELECT",
        "  a.id,",
        "  b.name",
        "FROM",
        "  users a",
        "LEFT JOIN",
        "  orders b ON a.id = b.user_id",
        "  AND b.status = 1",
        "INNER JOIN",
        "  items c ON b.id = c.order_id",
        "WHERE",
        "  a.active = 1",
        "  AND b.total > 100",
        "GROUP BY",
        "  a.id,",
        "  b.name",
        "HAVING",
        "  count(*) > 1",
        "ORDER BY",
        "  a.id DESC,",
        "  b.name ASC",
        "LIMIT",
        "  10",
        "OFFSET",
        "  5;",
      ),
    );
    expect(await formatSqlText(result, "mysql", clauseNewline())).toBe(result);
  });

  it("formats multi-statement SELECT, INSERT, UPDATE, DELETE and INSERT...SELECT scripts consistently", async () => {
    const sql = "SELECT id, name, created_at FROM users WHERE active = 1 AND role = 'admin';\n\nINSERT INTO users (id, name) VALUES (1, 'Ada');\n\nUPDATE users SET name = 'Ada', active = 1 WHERE id = 1;\n\nDELETE FROM users WHERE id = 1 AND active = 0;";
    const result = await formatSqlText(sql, "postgres", clauseNewline());

    expect(result).toBe(
      lines(
        "SELECT",
        "  id,",
        "  name,",
        "  created_at",
        "FROM",
        "  users",
        "WHERE",
        "  active = 1",
        "  AND role = 'admin';",
        "",
        "INSERT INTO",
        "  users (id, name)",
        "VALUES",
        "  (1, 'Ada');",
        "",
        "UPDATE users",
        "SET",
        "  name = 'Ada',",
        "  active = 1",
        "WHERE",
        "  id = 1;",
        "",
        "DELETE FROM users",
        "WHERE",
        "  id = 1",
        "  AND active = 0;",
      ),
    );
    expect(await formatSqlText(result, "postgres", clauseNewline())).toBe(result);

    const insertSelect = "INSERT INTO archive_users (id, name) SELECT id, name FROM users WHERE active = 0;";
    expect(await formatSqlText(insertSelect, "postgres", clauseNewline())).toBe(lines("INSERT INTO", "  archive_users (id, name)", "SELECT", "  id,", "  name", "FROM", "  users", "WHERE", "  active = 0;"));

    const returningSql = "UPDATE users SET active = 0 WHERE id = 1 RETURNING id, active;";
    expect(await formatSqlText(returningSql, "postgres", clauseNewline())).toBe(lines("UPDATE users", "SET", "  active = 0", "WHERE", "  id = 1", "RETURNING", "  id,", "  active;"));
  });

  it("expands multiple CTEs, derived tables with nested JOINs, IN/EXISTS subqueries and window OVER clauses", async () => {
    const sql = "WITH active_users AS (SELECT id, name FROM users WHERE active = 1), recent_orders AS (SELECT user_id FROM orders WHERE total > 100) SELECT id, row_number() OVER (PARTITION BY dept_id ORDER BY id DESC) AS rn FROM active_users WHERE id IN (SELECT user_id FROM recent_orders);";
    const result = await formatSqlText(sql, "mysql", clauseNewline());

    expect(result).toBe(
      lines(
        "WITH",
        "  active_users AS (",
        "    SELECT",
        "      id,",
        "      name",
        "    FROM",
        "      users",
        "    WHERE",
        "      active = 1",
        "  ),",
        "  recent_orders AS (",
        "    SELECT",
        "      user_id",
        "    FROM",
        "      orders",
        "    WHERE",
        "      total > 100",
        "  )",
        "SELECT",
        "  id,",
        "  row_number() OVER (",
        "    PARTITION BY",
        "      dept_id",
        "    ORDER BY",
        "      id DESC",
        "  ) AS rn",
        "FROM",
        "  active_users",
        "WHERE",
        "  id IN (",
        "    SELECT",
        "      user_id",
        "    FROM",
        "      recent_orders",
        "  );",
      ),
    );
    expect(await formatSqlText(result, "mysql", clauseNewline())).toBe(result);

    const nestedJoinSql = "SELECT x.id FROM (SELECT a.id FROM t1 a LEFT JOIN t2 b ON a.id = b.id WHERE a.flag = 1) x LEFT JOIN (SELECT id, user_id FROM orders WHERE status = 1) o ON x.id = o.user_id AND o.id > 0 WHERE EXISTS (SELECT 1 FROM audit au WHERE au.ref_id = x.id);";
    const nestedJoin = await formatSqlText(nestedJoinSql, "mysql", clauseNewline());
    expect(nestedJoin).toBe(
      lines(
        "SELECT",
        "  x.id",
        "FROM",
        "  (",
        "    SELECT",
        "      a.id",
        "    FROM",
        "      t1 a",
        "    LEFT JOIN",
        "      t2 b ON a.id = b.id",
        "    WHERE",
        "      a.flag = 1",
        "  ) x",
        "LEFT JOIN",
        "  (",
        "    SELECT",
        "      id,",
        "      user_id",
        "    FROM",
        "      orders",
        "    WHERE",
        "      status = 1",
        "  ) o ON x.id = o.user_id",
        "  AND o.id > 0",
        "WHERE",
        "  EXISTS (",
        "    SELECT",
        "      1",
        "    FROM",
        "      audit au",
        "    WHERE",
        "      au.ref_id = x.id",
        "  );",
      ),
    );
    expect(await formatSqlText(nestedJoin, "mysql", clauseNewline())).toBe(nestedJoin);
  });

  it("formats UNION ALL and parenthesized set-operation branches without losing branches", async () => {
    const sql = "SELECT a.id FROM ((SELECT id FROM t1) UNION ALL (SELECT id FROM t2)) a UNION ALL SELECT b.id FROM t3 b ORDER BY id;";
    const result = await formatSqlText(sql, "mysql", clauseNewline());

    expect(result).toBe(
      lines("SELECT", "  a.id", "FROM", "  (", "    (", "      SELECT", "        id", "      FROM", "        t1", "    )", "    UNION ALL", "    (", "      SELECT", "        id", "      FROM", "        t2", "    )", "  ) a", "UNION ALL", "SELECT", "  b.id", "FROM", "  t3 b", "ORDER BY", "  id;"),
    );
    expect(await formatSqlText(result, "mysql", clauseNewline())).toBe(result);
  });

  it("honours tabWidth, useTabs, keywordCase, commaPosition, logicalOperatorNewline and newlineBeforeSemicolon", async () => {
    const sql = "SELECT employee_id, first_name FROM employees WHERE department_id = 10 AND active = 1;";

    expect(await formatSqlText(sql, "mysql", clauseNewline({ tabWidth: 4 }))).toBe(lines("SELECT", "    employee_id,", "    first_name", "FROM", "    employees", "WHERE", "    department_id = 10", "    AND active = 1;"));

    expect(await formatSqlText(sql, "mysql", clauseNewline({ useTabs: true, newlineBeforeSemicolon: true }))).toBe(lines("SELECT", "\temployee_id,", "\tfirst_name", "FROM", "\temployees", "WHERE", "\tdepartment_id = 10", "\tAND active = 1", ";"));

    expect(await formatSqlText(sql, "mysql", clauseNewline({ keywordCase: "lower" }))).toBe(lines("select", "  employee_id,", "  first_name", "from", "  employees", "where", "  department_id = 10", "  and active = 1;"));

    const leadingComma = await formatSqlText(sql, "mysql", clauseNewline({ commaPosition: "before" }));
    expect(leadingComma).toBe(lines("SELECT", "  employee_id", "  , first_name", "FROM", "  employees", "WHERE", "  department_id = 10", "  AND active = 1;"));
    expect(await formatSqlText(leadingComma, "mysql", clauseNewline({ commaPosition: "before" }))).toBe(leadingComma);

    expect(await formatSqlText(sql, "mysql", clauseNewline({ logicalOperatorNewline: "after" }))).toBe(lines("SELECT", "  employee_id,", "  first_name", "FROM", "  employees", "WHERE", "  department_id = 10 AND", "  active = 1;"));

    expect(await formatSqlText(sql, "mysql", clauseNewline({ logicalOperatorNewline: "none" }))).toBe(lines("SELECT", "  employee_id,", "  first_name", "FROM", "  employees", "WHERE", "  department_id = 10 AND active = 1;"));

    const betweenSql = "SELECT id FROM users WHERE (status = 1 OR status = 2) AND age BETWEEN 18 AND 65 AND role IN ('admin', 'ops');";
    expect(await formatSqlText(betweenSql, "mysql", clauseNewline())).toBe(lines("SELECT", "  id", "FROM", "  users", "WHERE", "  (status = 1 OR status = 2)", "  AND age BETWEEN 18 AND 65", "  AND role IN ('admin', 'ops');"));

    const trailingInSql = "SELECT id FROM users WHERE active = 1 AND role IN ('admin', 'ops');";
    expect(await formatSqlText(trailingInSql, "mysql", clauseNewline())).toBe(lines("SELECT", "  id", "FROM", "  users", "WHERE", "  active = 1", "  AND role IN ('admin', 'ops');"));
  });

  it("composes cleanly with custom rules while keeping major clauses on their own lines", async () => {
    const joinSql = "SELECT a.id, a.name FROM users a LEFT JOIN orders b ON a.id = b.user_id AND b.status = 1 WHERE a.active = 1 AND b.total > 100;";
    const singleLineSelect = clauseNewline({ customRulesEnabled: true, selectListLayout: "singleLine", newlineBeforeJoinOn: true });
    const joinResult = await formatSqlText(joinSql, "postgres", singleLineSelect);

    expect(joinResult).toBe(lines("SELECT", "  a.id, a.name", "FROM", "  users a", "LEFT JOIN", "  orders b", "  ON a.id = b.user_id", "     AND b.status = 1", "WHERE", "  a.active = 1", "  AND b.total > 100;"));
    expect(await formatSqlText(joinResult, "postgres", singleLineSelect)).toBe(joinResult);

    const aliasSql = "SELECT id AS user_id, first_name AS full_name FROM users WHERE active = 1;";
    const aliasRules = clauseNewline({ customRulesEnabled: true, alignSelectAliases: true, collapseShortStatements: true });
    const aliasResult = await formatSqlText(aliasSql, "oracle", aliasRules);
    expect(aliasResult).toBe(lines("SELECT", "  id         AS user_id,", "  first_name AS full_name", "FROM", "  users", "WHERE", "  active = 1;"));
    expect(await formatSqlText(aliasResult, "oracle", aliasRules)).toBe(aliasResult);

    const shortSql = "SELECT id FROM users WHERE active = 1;";
    expect(await formatSqlText(shortSql, "oracle", clauseNewline({ customRulesEnabled: true, collapseShortStatements: true }))).toBe(lines("SELECT", "  id", "FROM", "  users", "WHERE", "  active = 1;"));
  });

  it("keeps tabular indent styles working when explicitly combined with clauseNewline", async () => {
    const sql = "SELECT A.C_SAPWLH, SUM(A.C_SL) FROM T_BIAO A WHERE A.C_CKBH = '1017' GROUP BY A.C_SAPWLH;";
    expect(await formatSqlText(sql, "oracle", clauseNewline({ indentStyle: "tabularRightFirstKeyword" }))).toBe(lines("SELECT A.C_SAPWLH,", "       SUM(A.C_SL)", "  FROM T_BIAO A", " WHERE A.C_CKBH = '1017'", " GROUP BY A.C_SAPWLH;"));
  });

  it("handles SQL Server, CREATE TABLE DDL, PL/SQL fallback, comments, placeholders and protected literals", async () => {
    const pgOnGeneric = "SELECT a.id::text, a.name FROM users a LEFT JOIN orders b ON a.id = b.user_id WHERE a.active = 1;";
    expect(await formatSqlText(pgOnGeneric, "generic", clauseNewline())).toBe(lines("SELECT", "  a.id::text,", "  a.name", "FROM", "  users a", "LEFT JOIN", "  orders b ON a.id = b.user_id", "WHERE", "  a.active = 1;"));

    const tsql = "SELECT TOP 10 [employee id], [first name] FROM [employees] WHERE [department id] = 10;";
    expect(await formatSqlText(tsql, "sqlserver", clauseNewline())).toBe(lines("SELECT", "  TOP 10 [employee id],", "  [first name]", "FROM", "  [employees]", "WHERE", "  [department id] = 10;"));

    const ddl = "CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(50));";
    const formattedDdl = await formatSqlText(ddl, "mysql", clauseNewline());
    expect(formattedDdl).toBe(lines("CREATE TABLE users", "(", "  id   INT         PRIMARY KEY,", "  name VARCHAR(50)", ");"));
    expect(await formatSqlText(formattedDdl, "mysql", clauseNewline())).toBe(formattedDdl);

    const plsqlBlock = "BEGIN SELECT id FROM users WHERE active = 1; END;";
    const formattedPlsql = await formatSqlText(plsqlBlock, "oracle", clauseNewline({ customRulesEnabled: true }));
    expect(formattedPlsql).toContain("FROM\n");
    expect(formattedPlsql).not.toContain("FROM users");

    const commented = "-- head\nSELECT\n  -- col1\n  a, -- inline\n  b\nFROM t -- table\nLEFT JOIN u /* block */ ON t.id = u.id\nWHERE x = 1 AND label = 'SELECT FROM WHERE'; -- end";
    const formattedCommented = await formatSqlText(commented, "mysql", clauseNewline());
    expect(formattedCommented).toContain("-- head");
    expect(formattedCommented).toContain("-- col1");
    expect(formattedCommented).toContain("a, -- inline");
    expect(formattedCommented).toContain("/* block */");
    expect(formattedCommented).toContain("'SELECT FROM WHERE'");
    expect(tokenizeSqlSemantic(formattedCommented, "mysql").map((token) => token.normalized)).toEqual(tokenizeSqlSemantic(commented, "mysql").map((token) => token.normalized));
    expect(await formatSqlText(formattedCommented, "mysql", clauseNewline())).toBe(formattedCommented);

    const oracleProtected = `SELECT ${"${col}"} AS c, q'[FROM fake\nWHERE fake]' AS note FROM dual WHERE id = #{id};`;
    const formattedOracle = await formatSqlText(oracleProtected, "oracle", clauseNewline());
    expect(formattedOracle).toContain("${col}");
    expect(formattedOracle).toContain("#{id}");
    expect(formattedOracle).toContain("q'[FROM fake\nWHERE fake]'");
    expect(await formatSqlText(formattedOracle, "oracle", clauseNewline())).toBe(formattedOracle);
  });

  it("preserves default dbx and classic styles untouched and round-trips clauseNewline config", async () => {
    const sql = "SELECT id FROM users WHERE active = 1;";
    expect(await formatSqlText(sql, "mysql", DEFAULT_SQL_FORMATTER_SETTINGS)).toBe("SELECT id FROM users WHERE active = 1;");

    const normalized = normalizeSqlFormatterSettings({ layoutStyle: "clauseNewline" });
    expect(normalized.layoutStyle).toBe("clauseNewline");
    expect("layoutStyle" in sqlFormatterOptions(normalized)).toBe(false);

    const parsed = parseSqlFormatterConfig(serializeSqlFormatterConfig(normalized));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.settings.layoutStyle).toBe("clauseNewline");
  });
});
