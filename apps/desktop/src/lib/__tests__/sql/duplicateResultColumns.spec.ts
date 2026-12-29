import { describe, expect, it } from "vitest";
import { duplicateResultColumns } from "@/lib/sql/duplicateResultColumns";
import { analyzeSqlDiagnosticDocument } from "@/lib/sql/sqlDiagnosticAnalysis";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";

function labels(sql: string, databaseType: "mysql" | "postgres" | "sqlserver" = "mysql") {
  return duplicateResultColumns(executableStatementRanges(sql, databaseType), { databaseType }).map(({ from, to }) => sql.slice(from, to));
}

describe("duplicate result column warnings", () => {
  it("only marks the repeated alias, including after a multibyte string or comment", () => {
    const sql = "SELECT jiv.sys_code,\n CONCAT_WS('🔍:', jiv.sys_name, jiv.sys_code) AS /* name */ sys_code FROM job_info_view jiv";
    const start = sql.lastIndexOf("sys_code");
    expect(duplicateResultColumns(executableStatementRanges(sql, "mysql"), { databaseType: "mysql" })).toEqual([{ name: "sys_code", from: start, to: start + 8 }]);
    expect(labels(sql.replace("*/ sys_code", "*/ sys_label"))).toEqual([]);
  });

  it("handles qualified references and repeated implicit and explicit aliases", () => {
    expect(labels("SELECT DISTINCT a.id, b.id, count(*) id, c.code AS id FROM a JOIN b JOIN c")).toEqual(["id", "id", "id"]);
    expect(labels("SELECT a.[编号], b.[编号] FROM a JOIN b ON a.id = b.id", "sqlserver")).toEqual(["[编号]"]);
    expect(labels("SELECT 1 AS `订单号`, 2 AS `订单号`")).toEqual(["`订单号`"]);
  });

  it.each(["TOP 10", "TOP 10 PERCENT", "DISTINCT TOP (10)", "TOP (@size) PERCENT WITH TIES"])("skips SQL Server %s before the first result column", (modifier) => {
    expect(labels(`SELECT ${modifier} a.id, b.id FROM a JOIN b ON a.id = b.id ORDER BY a.id`, "sqlserver")).toEqual(["id"]);
  });

  it("keeps ordinary columns named top", () => {
    expect(labels("SELECT top, top FROM t")).toEqual(["top"]);
    expect(labels("SELECT [top], [top] FROM t", "sqlserver")).toEqual(["[top]"]);
  });

  it("does not mistake CASE terminators for aliases", () => {
    expect(labels("SELECT CASE WHEN x THEN 1 ELSE 0 END, CASE WHEN y THEN 2 ELSE 0 END FROM t")).toEqual([]);
    expect(labels("SELECT 1 AS '状态', CASE WHEN x THEN 1 ELSE 0 END 状态 FROM t")).toEqual(["状态"]);
  });

  it("respects dialect case folding and quoted identifiers", () => {
    expect(labels('SELECT 1 AS ID, 2 AS id, 3 AS "ID", 4 AS "id"', "postgres")).toEqual(["id", '"id"']);
    expect(labels("SELECT 1 AS ID, 2 AS id")).toEqual([]);
  });

  it("does not infer labels from stars, expressions, or nested statements", () => {
    expect(labels("SELECT a.*, b.*, a.id, b.x + b.id, CAST(t.id AS text), CAST(t.z AS text), (SELECT id FROM b) FROM a")).toEqual([]);
    expect(labels("WITH x AS (SELECT id FROM t) SELECT id FROM x UNION ALL SELECT id FROM t; SELECT id FROM t")).toEqual([]);
    expect(labels("SELECT 1 AS id UNION ALL SELECT 2 AS id, 3 AS id")).toEqual([]);
    expect(labels("SELECT a.id, (SELECT id FROM t) AS id FROM a")).toEqual(["id"]);
  });

  it("checks only visible statements in local-only worker analysis and preserves document offsets", () => {
    const sql = "SELECT 1 AS x, 2 AS x;\nSELECT 1 AS y, 2 AS y;";
    const result = analyzeSqlDiagnosticDocument({ sql, databaseType: "mysql", cursor: 0, visibleRanges: [{ from: sql.lastIndexOf("SELECT"), to: sql.length }], duplicateColumnsOnly: true });
    expect(result.duplicateColumns).toEqual([{ name: "y", from: sql.lastIndexOf("y"), to: sql.length - 1 }]);
    expect(result.mysqlRoutineAnalysis).toBeNull();
  });
});
