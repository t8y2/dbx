import { describe, expect, it } from "vitest";
import { formatSqlText } from "@/lib/sql/sqlFormatter";
import { normalizeSqlFormatterSettings, parseSqlFormatterConfig, serializeSqlFormatterConfig, sqlFormatterOptions, type SqlFormatterSettings } from "@/lib/sql/sqlFormatterConfig";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

const ISSUE_15969_SQL = "SELECT A.C_SAPWLH, SUM(A.C_SL) FROM T_BIAO A WHERE A.C_CKBH = '1017' AND A.C_SAPWLH NOT LIKE 'Y%' GROUP BY A.C_SAPWLH;";

describe("tabularRightFirstKeyword SQL formatting (issue #15969)", () => {
  it("aligns Oracle SELECT/FROM/WHERE/AND to SELECT width and keeps GROUP BY at 1 leading space (default mode)", async () => {
    const options: Partial<SqlFormatterSettings> = { indentStyle: "tabularRightFirstKeyword" };
    const result = await formatSqlText(ISSUE_15969_SQL, "oracle", options);

    expect(result).toBe(["SELECT A.C_SAPWLH,", "       SUM(A.C_SL)", "  FROM T_BIAO A", " WHERE A.C_CKBH = '1017'", "   AND A.C_SAPWLH NOT LIKE 'Y%'", " GROUP BY A.C_SAPWLH;"].join("\n"));
    expect(await formatSqlText(result, "oracle", options)).toBe(result);
  });

  it("matches exact PL/SQL Developer single-line SELECT output with custom rules", async () => {
    const options: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      indentStyle: "tabularRightFirstKeyword",
      selectListLayout: "singleLine",
    };
    const result = await formatSqlText(ISSUE_15969_SQL, "oracle", options);

    expect(result).toBe(["SELECT A.C_SAPWLH, SUM(A.C_SL)", "  FROM T_BIAO A", " WHERE A.C_CKBH = '1017'", "   AND A.C_SAPWLH NOT LIKE 'Y%'", " GROUP BY A.C_SAPWLH;"].join("\n"));
    expect(await formatSqlText(result, "oracle", options)).toBe(result);
  });

  it("matches default vertical SELECT alignment in custom rules mode", async () => {
    const options: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      indentStyle: "tabularRightFirstKeyword",
    };
    const result = await formatSqlText(ISSUE_15969_SQL, "oracle", options);

    expect(result).toBe(["SELECT A.C_SAPWLH,", "       SUM(A.C_SL)", "  FROM T_BIAO A", " WHERE A.C_CKBH = '1017'", "   AND A.C_SAPWLH NOT LIKE 'Y%'", " GROUP BY A.C_SAPWLH;"].join("\n"));
    expect(await formatSqlText(result, "oracle", options)).toBe(result);
  });

  it("preserves existing tabularRight behavior untouched", async () => {
    const classicResult = await formatSqlText(ISSUE_15969_SQL, "oracle", { indentStyle: "tabularRight" });
    expect(classicResult.startsWith("   SELECT A.C_SAPWLH,")).toBe(true);

    const rulesResult = await formatSqlText(ISSUE_15969_SQL, "oracle", {
      customRulesEnabled: true,
      indentStyle: "tabularRight",
      selectListLayout: "singleLine",
    });
    expect(rulesResult.startsWith("  SELECT A.C_SAPWLH, SUM(A.C_SL)")).toBe(true);
    expect(rulesResult).toContain("\nGROUP BY A.C_SAPWLH;");
  });

  it("aligns GROUP BY, HAVING, ORDER BY, OR and multiline continuations consistently", async () => {
    const sql = "SELECT A.C_SAPWLH, SUM(A.C_SL) FROM T_BIAO A WHERE A.C_CKBH = '1017' AND A.C_SAPWLH NOT LIKE 'Y%' OR A.C_CKBH = '1018' GROUP BY A.C_SAPWLH, A.C_CKBH HAVING SUM(A.C_SL) > 0 AND COUNT(*) > 1 ORDER BY A.C_SAPWLH DESC, A.C_CKBH;";
    const options: Partial<SqlFormatterSettings> = { indentStyle: "tabularRightFirstKeyword" };
    const result = await formatSqlText(sql, "oracle", options);

    expect(result).toBe(
      [
        "SELECT A.C_SAPWLH,",
        "       SUM(A.C_SL)",
        "  FROM T_BIAO A",
        " WHERE A.C_CKBH = '1017'",
        "   AND A.C_SAPWLH NOT LIKE 'Y%'",
        "    OR A.C_CKBH = '1018'",
        " GROUP BY A.C_SAPWLH,",
        "          A.C_CKBH",
        "HAVING SUM(A.C_SL) > 0",
        "   AND COUNT(*) > 1",
        " ORDER BY A.C_SAPWLH DESC,",
        "          A.C_CKBH;",
      ].join("\n"),
    );
    expect(await formatSqlText(result, "oracle", options)).toBe(result);

    const rulesOptions: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      indentStyle: "tabularRightFirstKeyword",
      selectListLayout: "singleLine",
    };
    const rulesResult = await formatSqlText(sql, "oracle", rulesOptions);
    expect(rulesResult).toBe(
      ["SELECT A.C_SAPWLH, SUM(A.C_SL)", "  FROM T_BIAO A", " WHERE A.C_CKBH = '1017'", "   AND A.C_SAPWLH NOT LIKE 'Y%'", "    OR A.C_CKBH = '1018'", " GROUP BY A.C_SAPWLH, A.C_CKBH", "HAVING SUM(A.C_SL) > 0", "   AND COUNT(*) > 1", " ORDER BY A.C_SAPWLH DESC, A.C_CKBH;"].join("\n"),
    );
    expect(await formatSqlText(rulesResult, "oracle", rulesOptions)).toBe(rulesResult);
  });

  it("right-aligns JOIN clause first words in both default and custom rules modes", async () => {
    const sql = "SELECT A.ID, B.NAME FROM T_A A LEFT JOIN T_B B ON A.ID = B.ID AND B.ACTIVE = 1 INNER JOIN T_C C ON B.CID = C.ID RIGHT JOIN T_D D ON C.DID = D.ID WHERE A.X = 1 AND A.Y = 2;";

    const defaultResult = await formatSqlText(sql, "oracle", { indentStyle: "tabularRightFirstKeyword" });
    expect(defaultResult).toBe(["SELECT A.ID,", "       B.NAME", "  FROM T_A A", "  LEFT JOIN T_B B ON A.ID = B.ID", "   AND B.ACTIVE = 1", " INNER JOIN T_C C ON B.CID = C.ID", " RIGHT JOIN T_D D ON C.DID = D.ID", " WHERE A.X = 1", "   AND A.Y = 2;"].join("\n"));
    expect(await formatSqlText(defaultResult, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(defaultResult);

    const rulesOptions: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      indentStyle: "tabularRightFirstKeyword",
      selectListLayout: "singleLine",
      newlineBeforeJoinOn: true,
    };
    const rulesResult = await formatSqlText(sql, "oracle", rulesOptions);
    expect(rulesResult).toBe(["SELECT A.ID, B.NAME", "  FROM T_A A", "  LEFT JOIN T_B B", "    ON A.ID = B.ID", "   AND B.ACTIVE = 1", " INNER JOIN T_C C", "    ON B.CID = C.ID", " RIGHT JOIN T_D D", "    ON C.DID = D.ID", " WHERE A.X = 1", "   AND A.Y = 2;"].join("\n"));
    expect(await formatSqlText(rulesResult, "oracle", rulesOptions)).toBe(rulesResult);
  });

  it("aligns nested subqueries in WHERE and FROM independently to their own first keyword", async () => {
    const whereSubquery = "SELECT A.ID FROM T_A A WHERE A.X = 1 AND A.ID IN (SELECT B.ID FROM T_B B WHERE B.Y = 2 AND B.Z = 3 GROUP BY B.ID) ORDER BY A.ID;";
    const defaultResult = await formatSqlText(whereSubquery, "oracle", { indentStyle: "tabularRightFirstKeyword" });
    expect(defaultResult).toBe(["SELECT A.ID", "  FROM T_A A", " WHERE A.X = 1", "   AND A.ID IN (", "       SELECT B.ID", "         FROM T_B B", "        WHERE B.Y = 2", "          AND B.Z = 3", "        GROUP BY B.ID", "       )", " ORDER BY A.ID;"].join("\n"));
    expect(await formatSqlText(defaultResult, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(defaultResult);

    const rulesOptions: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      indentStyle: "tabularRightFirstKeyword",
      selectListLayout: "singleLine",
      collapseShortStatements: false,
    };
    const rulesResult = await formatSqlText(whereSubquery, "oracle", rulesOptions);
    expect(rulesResult).toBe(["SELECT A.ID", "  FROM T_A A", " WHERE A.X = 1", "   AND A.ID IN (SELECT B.ID", "                  FROM T_B B", "                 WHERE B.Y = 2", "                   AND B.Z = 3", "                 GROUP BY B.ID)", " ORDER BY A.ID;"].join("\n"));
    expect(await formatSqlText(rulesResult, "oracle", rulesOptions)).toBe(rulesResult);

    const fromSubquery = "SELECT T.ID FROM (SELECT A.ID, A.NAME FROM T_A A WHERE A.X = 1 AND A.Y = 2 GROUP BY A.ID, A.NAME) T WHERE T.ID > 0;";
    const fromResult = await formatSqlText(fromSubquery, "oracle", { indentStyle: "tabularRightFirstKeyword" });
    expect(fromResult).toBe(["SELECT T.ID", "  FROM (", "       SELECT A.ID,", "              A.NAME", "         FROM T_A A", "        WHERE A.X = 1", "          AND A.Y = 2", "        GROUP BY A.ID,", "                 A.NAME", "       ) T", " WHERE T.ID > 0;"].join("\n"));
    expect(await formatSqlText(fromResult, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(fromResult);
  });

  it("keeps parenthesized conditions inside WHERE aligned to their group under custom rules", async () => {
    const sql = "SELECT A.ID FROM T_A A WHERE (A.X = 1 AND A.Y = 2) AND A.Z = 3 GROUP BY A.ID;";
    const options: Partial<SqlFormatterSettings> = {
      customRulesEnabled: true,
      indentStyle: "tabularRightFirstKeyword",
      selectListLayout: "singleLine",
    };
    const result = await formatSqlText(sql, "oracle", options);

    expect(result).toBe(["SELECT A.ID", "  FROM T_A A", " WHERE (A.X = 1", "        AND A.Y = 2)", "   AND A.Z = 3", " GROUP BY A.ID;"].join("\n"));
    expect(await formatSqlText(result, "oracle", options)).toBe(result);
  });

  it("handles CTEs, UNION ALL, DML statements, SELECT DISTINCT, and hierarchical Oracle clauses", async () => {
    const cteSql = "WITH CTE AS (SELECT A.ID FROM T_A A WHERE A.X = 1 AND A.Y = 2 GROUP BY A.ID) SELECT C.ID FROM CTE C WHERE C.ID > 0 ORDER BY C.ID;";
    const cteResult = await formatSqlText(cteSql, "oracle", { indentStyle: "tabularRightFirstKeyword" });
    expect(cteResult).toBe(["  WITH CTE AS (", "       SELECT A.ID", "         FROM T_A A", "        WHERE A.X = 1", "          AND A.Y = 2", "        GROUP BY A.ID", "       )", "SELECT C.ID", "  FROM CTE C", " WHERE C.ID > 0", " ORDER BY C.ID;"].join("\n"));

    const unionSql = "SELECT A.ID FROM T_A A WHERE A.X = 1 UNION ALL SELECT B.ID FROM T_B B WHERE B.Y = 2 ORDER BY ID;";
    expect(await formatSqlText(unionSql, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(["SELECT A.ID", "  FROM T_A A", " WHERE A.X = 1", " UNION ALL", "SELECT B.ID", "  FROM T_B B", " WHERE B.Y = 2", " ORDER BY ID;"].join("\n"));

    const dmlSql = "UPDATE T_A SET COL1 = 1, COL2 = 2 WHERE ID = 10 AND STATUS = 'OK'; DELETE FROM T_A WHERE ID = 10 AND STATUS = 'OK'; INSERT INTO T_A (ID, NAME) VALUES (1, 'Ada');";
    expect(await formatSqlText(dmlSql, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(
      ["UPDATE T_A", "   SET COL1 = 1,", "       COL2 = 2", " WHERE ID = 10", "   AND STATUS = 'OK';", "", "DELETE FROM T_A", " WHERE ID = 10", "   AND STATUS = 'OK';", "", "INSERT INTO T_A (ID, NAME)", "VALUES (1, 'Ada');"].join("\n"),
    );

    const hierarchicalSql = "SELECT LEVEL, EMPNO FROM EMP START WITH MGR IS NULL CONNECT BY PRIOR EMPNO = MGR ORDER BY LEVEL;";
    expect(await formatSqlText(hierarchicalSql, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(["SELECT LEVEL,", "       EMPNO", "  FROM EMP", " START WITH MGR IS NULL", "CONNECT BY PRIOR EMPNO = MGR", " ORDER BY LEVEL;"].join("\n"));
  });

  it("supports generic, PostgreSQL, MySQL dialects and formatter option combinations without corrupting strings or comments", async () => {
    const pgSql = "SELECT a.id::text, a.name FROM users a WHERE a.active = 1 AND a.role = 'admin' GROUP BY a.id, a.name ORDER BY a.id LIMIT 10 OFFSET 5;";
    const pgResult = await formatSqlText(pgSql, "generic", { indentStyle: "tabularRightFirstKeyword" });
    expect(pgResult).toBe(["SELECT a.id::text,", "       a.name", "  FROM users a", " WHERE a.active = 1", "   AND a.role = 'admin'", " GROUP BY a.id,", "          a.name", " ORDER BY a.id", " LIMIT 10", "OFFSET 5;"].join("\n"));

    expect(await formatSqlText(ISSUE_15969_SQL, "oracle", { indentStyle: "tabularRightFirstKeyword", keywordCase: "lower" })).toBe(["select A.C_SAPWLH,", "       SUM(A.C_SL)", "  from T_BIAO A", " where A.C_CKBH = '1017'", "   and A.C_SAPWLH not like 'Y%'", " group by A.C_SAPWLH;"].join("\n"));

    expect(await formatSqlText("SELECT A.ID FROM T_A A WHERE A.X = 1 AND A.Y = 2 GROUP BY A.ID;", "generic", { indentStyle: "tabularRightFirstKeyword", logicalOperatorNewline: "after" })).toBe(["SELECT A.ID", "  FROM T_A A", " WHERE A.X = 1 AND", "       A.Y = 2", " GROUP BY A.ID;"].join("\n"));

    expect(await formatSqlText("SELECT A.ID FROM T_A A WHERE A.X = 1 AND A.Y = 2 GROUP BY A.ID;", "mysql", { indentStyle: "tabularRightFirstKeyword", logicalOperatorNewline: "none" })).toBe(["SELECT A.ID", "  FROM T_A A", " WHERE A.X = 1 AND A.Y = 2", " GROUP BY A.ID;"].join("\n"));

    const leadingComma = await formatSqlText("SELECT DISTINCT A.ID, A.NAME FROM T_A A WHERE A.X = 1 AND A.Y = 2 GROUP BY A.ID, A.NAME;", "oracle", { indentStyle: "tabularRightFirstKeyword", commaPosition: "before" });
    expect(leadingComma).toBe(["SELECT DISTINCT A.ID", "              , A.NAME", "  FROM T_A A", " WHERE A.X = 1", "   AND A.Y = 2", " GROUP BY A.ID", "        , A.NAME;"].join("\n"));

    const protectedSql = "SELECT '   FROM fake\n GROUP BY fake' AS S, A.ID -- keep comment\nFROM T_A A WHERE A.X = 1 AND A.Y = 2 GROUP BY A.ID;";
    const protectedResult = await formatSqlText(protectedSql, "oracle", { indentStyle: "tabularRightFirstKeyword" });
    expect(protectedResult).toContain("'   FROM fake\n GROUP BY fake'");
    expect(protectedResult).toContain("-- keep comment");
    expect(tokenizeSqlSemantic(protectedResult, "oracle").map((token) => token.normalized)).toEqual(tokenizeSqlSemantic(protectedSql, "oracle").map((token) => token.normalized));
    expect(await formatSqlText(protectedResult, "oracle", { indentStyle: "tabularRightFirstKeyword" })).toBe(protectedResult);
  });

  it("round-trips tabularRightFirstKeyword in config serialization and maps safely for upstream sql-formatter", () => {
    const normalized = normalizeSqlFormatterSettings({ indentStyle: "tabularRightFirstKeyword" });
    expect(normalized.indentStyle).toBe("tabularRightFirstKeyword");
    expect(sqlFormatterOptions(normalized).indentStyle).toBe("tabularRight");

    const parsed = parseSqlFormatterConfig(serializeSqlFormatterConfig(normalized));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.settings.indentStyle).toBe("tabularRightFirstKeyword");
  });
});
