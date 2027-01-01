import { describe, expect, it } from "vitest";
import { formatSqlText, type SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import { DEFAULT_SQL_FORMATTER_SETTINGS, normalizeSqlFormatterSettings, parseSqlFormatterConfig, serializeSqlFormatterConfig, sqlFormatterOptions, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

const ISSUE_16470_SQL = "select id, case when cast(df as numeric) >= 95 then '1' when cast(df as numeric) >= 90 then '2' else '5' end as dwkhjgm from t;";

function semanticTokens(sql: string, dialect: SqlFormatDialect) {
  return tokenizeSqlSemantic(sql, dialect === "generic" ? "generic" : dialect).map((token) => token.normalized);
}

describe("CASE WHEN layout formatting (issue #16470)", () => {
  it("preserves existing auto behavior across DBX, classic, and custom rules modes", async () => {
    const shortSql = "select id, case when cast(df as numeric) >= 95 then '1' else '5' end as dwkhjgm from t;";

    expect(await formatSqlText(shortSql, "postgres", { caseWhenLayout: "auto" })).toBe(await formatSqlText(shortSql, "postgres"));
    expect(await formatSqlText(ISSUE_16470_SQL, "postgres", { layoutStyle: "classic", caseWhenLayout: "auto" })).toBe(await formatSqlText(ISSUE_16470_SQL, "postgres", { layoutStyle: "classic" }));
    expect(await formatSqlText(ISSUE_16470_SQL, "postgres", { customRulesEnabled: true, listLayout: "vertical", caseWhenLayout: "auto" })).toContain("WHEN cast(df AS numeric) >= 95 THEN\n           '1'\n         WHEN cast(df AS numeric) >= 90 THEN\n           '2'\n         ELSE\n           '5'");
  });

  it("keeps WHEN ... THEN and ELSE inline across DBX, classic, custom rules, and tabular modes", async () => {
    const expectedDbxInline = ["SELECT id,", "       CASE", "         WHEN cast(df AS numeric) >= 95 THEN '1'", "         WHEN cast(df AS numeric) >= 90 THEN '2'", "         ELSE '5'", "       END AS dwkhjgm", "FROM t;"].join("\n");

    const dbxResult = await formatSqlText(ISSUE_16470_SQL, "postgres", { caseWhenLayout: "inline" });
    expect(dbxResult).toBe(expectedDbxInline);
    expect(await formatSqlText(dbxResult, "postgres", { caseWhenLayout: "inline" })).toBe(dbxResult);

    const customRulesOptions: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      listLayout: "vertical",
      selectListLayout: "vertical",
      caseWhenLayout: "inline",
    };
    const customRulesResult = await formatSqlText(ISSUE_16470_SQL, "postgres", customRulesOptions);
    expect(customRulesResult).toBe(expectedDbxInline);
    expect(await formatSqlText(customRulesResult, "postgres", customRulesOptions)).toBe(customRulesResult);

    const classicOptions: Partial<SqlFormatterSettings> = { layoutStyle: "classic", caseWhenLayout: "inline" };
    const classicResult = await formatSqlText(ISSUE_16470_SQL, "postgres", classicOptions);
    expect(classicResult).toBe(["SELECT", "  id,", "  CASE", "    WHEN cast(df AS numeric) >= 95 THEN '1'", "    WHEN cast(df AS numeric) >= 90 THEN '2'", "    ELSE '5'", "  END AS dwkhjgm", "FROM t;"].join("\n"));
    expect(await formatSqlText(classicResult, "postgres", classicOptions)).toBe(classicResult);

    const tabularOptions: Partial<SqlFormatterSettings> = { indentStyle: "tabularRightFirstKeyword", caseWhenLayout: "inline" };
    const tabularResult = await formatSqlText(ISSUE_16470_SQL, "postgres", tabularOptions);
    expect(tabularResult).toBe(["SELECT id,", "       CASE", "              WHEN cast(df AS numeric) >= 95 THEN '1'", "              WHEN cast(df AS numeric) >= 90 THEN '2'", "              ELSE '5'", "       END AS dwkhjgm", "  FROM t;"].join("\n"));
    expect(await formatSqlText(tabularResult, "postgres", tabularOptions)).toBe(tabularResult);
  });

  it("supports breaking THEN and ELSE results onto new indented lines across all layout modes", async () => {
    const dbxOptions: Partial<SqlFormatterSettings> = { caseWhenLayout: "newLine" };
    const dbxResult = await formatSqlText(ISSUE_16470_SQL, "postgres", dbxOptions);
    expect(dbxResult).toBe(["SELECT id,", "       CASE", "         WHEN cast(df AS numeric) >= 95 THEN", "           '1'", "         WHEN cast(df AS numeric) >= 90 THEN", "           '2'", "         ELSE", "           '5'", "       END AS dwkhjgm", "FROM t;"].join("\n"));
    expect(await formatSqlText(dbxResult, "postgres", dbxOptions)).toBe(dbxResult);

    const classicOptions: Partial<SqlFormatterSettings> = { layoutStyle: "classic", caseWhenLayout: "newLine" };
    const classicResult = await formatSqlText(ISSUE_16470_SQL, "postgres", classicOptions);
    expect(classicResult).toBe(["SELECT", "  id,", "  CASE", "    WHEN cast(df AS numeric) >= 95 THEN", "      '1'", "    WHEN cast(df AS numeric) >= 90 THEN", "      '2'", "    ELSE", "      '5'", "  END AS dwkhjgm", "FROM t;"].join("\n"));
    expect(await formatSqlText(classicResult, "postgres", classicOptions)).toBe(classicResult);

    const tabularOptions: Partial<SqlFormatterSettings> = { indentStyle: "tabularRightFirstKeyword", caseWhenLayout: "newLine" };
    const tabularResult = await formatSqlText(ISSUE_16470_SQL, "postgres", tabularOptions);
    expect(tabularResult).toBe(
      ["SELECT id,", "       CASE", "              WHEN cast(df AS numeric) >= 95 THEN", "                     '1'", "              WHEN cast(df AS numeric) >= 90 THEN", "                     '2'", "              ELSE", "                     '5'", "       END AS dwkhjgm", "  FROM t;"].join("\n"),
    );
    expect(await formatSqlText(tabularResult, "postgres", tabularOptions)).toBe(tabularResult);
  });

  it("works harmoniously with clauseNewline layout style for inline and newLine branches", async () => {
    const expectedInline = ["SELECT", "  id,", "  CASE", "    WHEN cast(df AS numeric) >= 95 THEN '1'", "    WHEN cast(df AS numeric) >= 90 THEN '2'", "    ELSE '5'", "  END AS dwkhjgm", "FROM", "  t;"].join("\n");
    for (const options of [
      { layoutStyle: "clauseNewline", caseWhenLayout: "inline" },
      { layoutStyle: "clauseNewline", customRulesEnabled: true, listLayout: "vertical", caseWhenLayout: "inline" },
    ] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(ISSUE_16470_SQL, "postgres", options);
      expect(result).toBe(expectedInline);
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }

    const expectedNewLine = ["SELECT", "  id,", "  CASE", "    WHEN cast(df AS numeric) >= 95 THEN", "      '1'", "    WHEN cast(df AS numeric) >= 90 THEN", "      '2'", "    ELSE", "      '5'", "  END AS dwkhjgm", "FROM", "  t;"].join("\n");
    for (const options of [
      { layoutStyle: "clauseNewline", caseWhenLayout: "newLine" },
      { layoutStyle: "clauseNewline", customRulesEnabled: true, listLayout: "vertical", caseWhenLayout: "newLine" },
    ] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(ISSUE_16470_SQL, "postgres", options);
      expect(result).toBe(expectedNewLine);
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }
  });

  it("formats bare CASE selections without an enclosing SELECT clause", async () => {
    const bare = "case when cast(df as numeric) >= 95 then '1' when cast(df as numeric) >= 90 then '2' else '5' end as dwkhjgm";

    expect(await formatSqlText(bare, "postgres", { caseWhenLayout: "inline", keywordCase: "lower" })).toBe(["case", "  when cast(df as numeric) >= 95 then '1'", "  when cast(df as numeric) >= 90 then '2'", "  else '5'", "end as dwkhjgm"].join("\n"));

    expect(await formatSqlText(bare, "postgres", { caseWhenLayout: "newLine", keywordCase: "lower" })).toBe(["case", "  when cast(df as numeric) >= 95 then", "    '1'", "  when cast(df as numeric) >= 90 then", "    '2'", "  else", "    '5'", "end as dwkhjgm"].join("\n"));
  });

  it("formats simple CASE expr WHEN ... THEN ... ELSE ... END expressions cleanly", async () => {
    const sql = "select case status when 'A' then 'Active' when 'I' then 'Inactive' else 'Unknown' end as label from users;";
    const expected = ["SELECT CASE status", "         WHEN 'A' THEN 'Active'", "         WHEN 'I' THEN 'Inactive'", "         ELSE 'Unknown'", "       END AS label", "FROM users;"].join("\n");

    for (const options of [{ caseWhenLayout: "inline" }, { customRulesEnabled: true, caseWhenLayout: "inline" }] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(sql, "postgres", options);
      expect(result).toBe(expected);
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }
  });

  it("indents nested CASE expressions inside THEN and ELSE cleanly while keeping leaf branches inline", async () => {
    const nestedThen = "select id, case when a = 1 then case when b = 2 then 'x' else 'y' end else 'z' end as v from t;";
    const expectedNestedThen = ["SELECT id,", "       CASE", "         WHEN a = 1 THEN", "           CASE", "             WHEN b = 2 THEN 'x'", "             ELSE 'y'", "           END", "         ELSE 'z'", "       END AS v", "FROM t;"].join("\n");

    for (const options of [{ caseWhenLayout: "inline" }, { customRulesEnabled: true, caseWhenLayout: "inline" }] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(nestedThen, "postgres", options);
      expect(result).toBe(expectedNestedThen);
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }

    const nestedElse = "select case when a = 1 then '1' else case when b = 2 then '2' else '3' end end as v from t;";
    const expectedNestedElse = ["SELECT CASE", "         WHEN a = 1 THEN '1'", "         ELSE", "           CASE", "             WHEN b = 2 THEN '2'", "             ELSE '3'", "           END", "       END AS v", "FROM t;"].join("\n");

    for (const options of [{ caseWhenLayout: "inline" }, { customRulesEnabled: true, caseWhenLayout: "inline" }] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(nestedElse, "postgres", options);
      expect(result).toBe(expectedNestedElse);
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }
  });

  it("handles multiline subqueries inside THEN (...) safely and idempotently", async () => {
    const sql = "select id, case when a = 1 then (select x from y where z = 1 and w = 2) else 0 end as v from t;";

    for (const options of [
      { caseWhenLayout: "inline", expressionWidth: 40 },
      { customRulesEnabled: true, caseWhenLayout: "inline", expressionWidth: 40 },
      { layoutStyle: "classic", caseWhenLayout: "inline", expressionWidth: 40 },
    ] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(sql, "postgres", options);
      expect(result).toContain("WHEN a = 1 THEN (");
      expect(result).toContain("ELSE 0");
      expect(semanticTokens(result, "postgres")).toEqual(semanticTokens(sql, "postgres"));
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }
  });

  it("preserves line and block comments inside CASE without swallowing result expressions", async () => {
    const inlineCommentSql = "select case -- c0\n when a = 1 then -- c1\n 'x' -- c2\n when a = 2 then /* inline */ 'y' else -- c3\n 'z' end as v from t;";
    const expectedInlineComments = ["SELECT CASE -- c0", "         WHEN a = 1 THEN -- c1", "           'x' -- c2", "         WHEN a = 2 THEN /* inline */ 'y'", "         ELSE -- c3", "           'z'", "       END AS v", "FROM t;"].join("\n");

    for (const options of [{ caseWhenLayout: "inline" }, { customRulesEnabled: true, caseWhenLayout: "inline" }] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(inlineCommentSql, "postgres", options);
      expect(result).toBe(expectedInlineComments);
      expect(semanticTokens(result, "postgres")).toEqual(semanticTokens(inlineCommentSql, "postgres"));
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }

    const standaloneCommentsSql = "SELECT CASE\n  -- before when\n  WHEN a = 1 THEN\n    -- before result\n    'x'\n  -- before else\n  ELSE\n    -- before else result\n    'y'\n  -- before end\nEND AS v FROM t;";
    for (const options of [{ caseWhenLayout: "inline" }, { customRulesEnabled: true, caseWhenLayout: "inline" }, { layoutStyle: "classic", caseWhenLayout: "inline" }] as Partial<SqlFormatterSettings>[]) {
      const result = await formatSqlText(standaloneCommentsSql, "postgres", options);
      expect(result).toContain("-- before when");
      expect(result).toContain("-- before result");
      expect(result).toContain("-- before else");
      expect(result).toContain("-- before else result");
      expect(result).toContain("-- before end");
      expect(semanticTokens(result, "postgres")).toEqual(semanticTokens(standaloneCommentsSql, "postgres"));
      expect(await formatSqlText(result, "postgres", options)).toBe(result);
    }
  });

  it.each([
    ["postgres", "select id, case when df::numeric >= 95 then '1' else '5' end as grade from t;"],
    ["mysql", "select `id`, case when `df` >= 95 then '1' else '5' end as `grade` from `t`;"],
    ["oracle", "select id, case when df >= 95 then '1' else '5' end as grade from dual;"],
    ["sqlserver", "select [id], case when [df] >= 95 then '1' else '5' end as [grade] from [t];"],
    ["sqlite", "select id, case when df >= 95 then '1' else '5' end as grade from t;"],
    ["clickhouse", "select id, case when df >= 95 then '1' else '5' end as grade from t;"],
    ["duckdb", "select id, case when df >= 95 then '1' else '5' end as grade from t;"],
    ["dameng", "select id, case when df >= 95 then '1' else '5' end as grade from t;"],
    ["generic", "select id, case when df >= 95 then '1' else '5' end as grade from t;"],
  ] as const)("formats CASE WHEN inline and newLine cleanly in %s dialect", async (dialect, sql) => {
    for (const caseWhenLayout of ["inline", "newLine"] as const) {
      const options: Partial<SqlFormatterSettings> = { caseWhenLayout };
      const result = await formatSqlText(sql, dialect, options);
      if (caseWhenLayout === "inline") {
        expect(result).toMatch(/WHEN .+ >= 95 THEN '1'\n\s+ELSE '5'/);
      } else {
        expect(result).toMatch(/WHEN .+ >= 95 THEN\n\s+'1'\n\s+ELSE\n\s+'5'/);
      }
      expect(semanticTokens(result, dialect)).toEqual(semanticTokens(sql, dialect));
      expect(await formatSqlText(result, dialect, options)).toBe(result);
    }
  });

  it("works cleanly with tabs, custom tabWidth, leading commas, and CASE inside UPDATE/SUM", async () => {
    const leadingComma = await formatSqlText("SELECT id, CASE WHEN score >= 95 THEN '1' ELSE '5' END AS grade, name FROM users;", "postgres", {
      commaPosition: "before",
      caseWhenLayout: "inline",
    });
    expect(leadingComma).toBe(["SELECT id", "     , CASE", "         WHEN score >= 95 THEN '1'", "         ELSE '5'", "       END AS grade", "     , name", "FROM users;"].join("\n"));

    const inUpdate = await formatSqlText("UPDATE t SET grade = CASE WHEN score >= 90 THEN 'A' ELSE 'B' END WHERE flag = CASE WHEN active = 1 THEN 'Y' ELSE 'N' END;", "postgres", {
      customRulesEnabled: true,
      caseWhenLayout: "inline",
    });
    expect(inUpdate).toContain("WHEN score >= 90 THEN 'A'");
    expect(inUpdate).toContain("WHEN active = 1 THEN 'Y'");
    expect(await formatSqlText(inUpdate, "postgres", { customRulesEnabled: true, caseWhenLayout: "inline" })).toBe(inUpdate);

    const withTabs = await formatSqlText("SELECT SUM(CASE WHEN active = 1 THEN amount ELSE 0 END) AS active_sum FROM orders;", "postgres", {
      useTabs: true,
      tabWidth: 4,
      caseWhenLayout: "inline",
    });
    expect(withTabs).toContain("WHEN active = 1 THEN amount");
    expect(withTabs).toContain("ELSE 0");
    expect(await formatSqlText(withTabs, "postgres", { useTabs: true, tabWidth: 4, caseWhenLayout: "inline" })).toBe(withTabs);
  });

  it("round-trips caseWhenLayout in config serialization and omits it from third-party sql-formatter options", () => {
    expect(DEFAULT_SQL_FORMATTER_SETTINGS.caseWhenLayout).toBe("auto");
    for (const caseWhenLayout of ["auto", "inline", "newLine"] as const) {
      const normalized = normalizeSqlFormatterSettings({ caseWhenLayout });
      expect(normalized.caseWhenLayout).toBe(caseWhenLayout);
      expect("caseWhenLayout" in sqlFormatterOptions(normalized)).toBe(false);

      const parsed = parseSqlFormatterConfig(serializeSqlFormatterConfig(normalized));
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.settings.caseWhenLayout).toBe(caseWhenLayout);
    }

    const invalid = parseSqlFormatterConfig(JSON.stringify({ version: 2, formatter: "sql-formatter", options: { caseWhenLayout: "compact" } }));
    expect(invalid).toEqual({ ok: false, message: "Invalid formatter option value: caseWhenLayout." });
  });
});
