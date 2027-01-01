import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import { resultFilterDraftSource, resultFilterDraftSql } from "../resultFilterDraft";

function result(sourceStatement: string, overrides: Partial<QueryResult> = {}): QueryResult {
  return { sourceStatement, columns: ["name"], rows: [], affected_rows: 0, execution_time_ms: 0, has_more: false, ...overrides };
}

describe("query result WHERE drafts", () => {
  it("filters projected aliases after aggregation, ordering and the user's limit", () => {
    const sql = "SELECT region AS area, count(*) AS n FROM orders GROUP BY region ORDER BY n DESC LIMIT 4";
    const source = resultFilterDraftSource(result(sql + ";", { columns: ["area", "n"], page_has_more: true }), "postgres");
    expect(source).toBe(sql);
    expect(resultFilterDraftSql(source!, ["\"area\" IS NULL OR \"area\" = 'O''Reilly'", '"n" > 1'])).toBe(`SELECT * FROM (\n${sql}\n) dbx_filtered_result\nWHERE ("area" IS NULL OR "area" = 'O''Reilly')\n  AND ("n" > 1)`);
  });

  it.each(["mysql", "postgres", "sqlite", "duckdb", "oracle", "sqlserver", "clickhouse"] as const)("uses the individual statement for %s", (dialect) => {
    const sql = "SELECT 'a;b' AS name FROM users";
    expect(resultFilterDraftSource(result(sql + ";"), dialect)).toBe(sql);
  });

  it.each([
    result("SELECT name FROM users", { columns: ["name", "Name"] }),
    result("SELECT name FROM users", { columns: ["name", " "] }),
    result("SELECT name FROM users", { sourceStatementAmbiguous: true }),
    result("SELECT name FROM users", { sourcePreamble: "DECLARE @x INT;" }),
    result("SELECT name FROM users", { execution_error: true }),
    result("SELECT name FROM users; SELECT 2;"),
    result("DELETE FROM users RETURNING name"),
    result("SELECT name INTO backup FROM users"),
    result("WITH d AS (DELETE FROM users RETURNING name) SELECT name FROM d"),
  ])("does not draft ambiguous or non-query results", (source) => {
    expect(resultFilterDraftSource(source, "postgres")).toBeUndefined();
  });

  it.each(["SELECT name FROM users WITH (NOLOCK)", "SELECT u.name FROM dbo.users AS u WITH /* hint */ (INDEX(ix_name), ROWLOCK)"])("keeps SQL Server table hints inside the draft: %s", (sql) => {
    const source = resultFilterDraftSource(result(sql), "sqlserver");
    expect(source).toBe(sql);
    expect(resultFilterDraftSql(source!, ["[name] IS NULL"])).toBe(`SELECT * FROM (\n${sql}\n) dbx_filtered_result\nWHERE ([name] IS NULL)`);
  });

  it.each(["WITH c AS (SELECT name FROM users) SELECT name FROM c", "SELECT name FROM users WITH (NOLOCK) ORDER BY name", "SELECT name FROM users WITH (NOLOCK) OPTION (RECOMPILE)", "SELECT name INTO backup FROM users WITH (NOLOCK)"])(
    "still rejects unsafe or incompatible SQL Server clauses: %s",
    (sql) => {
      expect(resultFilterDraftSource(result(sql), "sqlserver")).toBeUndefined();
    },
  );

  it("does not wrap incompatible dialect clauses or incomplete conditions", () => {
    expect(resultFilterDraftSource(result("SELECT name FROM t ORDER BY name"), "sqlserver")).toBeUndefined();
    expect(resultFilterDraftSource(result("SELECT name FROM t FORMAT JSONCompact"), "clickhouse")).toBeUndefined();
    expect(resultFilterDraftSource(result("SELECT name FROM t"), "mongodb")).toBeUndefined();
    expect(resultFilterDraftSql("SELECT name FROM t", ["name IS NULL", undefined])).toBeUndefined();
    expect(resultFilterDraftSql("SELECT name FROM t", [])).toBeUndefined();
  });
});
