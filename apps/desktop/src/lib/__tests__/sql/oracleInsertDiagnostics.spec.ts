import { describe, expect, it } from "vitest";
import { analyzeSqlDiagnosticDocument } from "@/lib/sql/sqlDiagnosticAnalysis";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";

function analyze(sql: string, databaseType: "oracle" | "oceanbase-oracle" | "mysql" = "oracle", from = 0) {
  return analyzeSqlDiagnosticDocument({ sql, databaseType, cursor: 0, visibleRanges: [{ from, to: sql.length }], duplicateColumnsOnly: true });
}

describe("Oracle自动模式本地INSERT诊断", () => {
  it("在同一初始化脚本定位未知列、多余值和未闭合括号", () => {
    const sql = `CREATE TABLE cfg (id NUMBER, seq NUMBER, label VARCHAR2(32), name VARCHAR2(128));
-- 初始化
INSERT INTO cfg (id, seq, label, name_value) VALUES (1, 10, 'STRING', '示例');
INSERT INTO cfg (id, seq) VALUES (1, 10, 'STRING');
INSERT INTO cfg (id, seq) VALUES (1, 10;`;
    const { oracleInsertIssues } = analyze(sql);
    expect(oracleInsertIssues.map((issue) => [issue.code, sql.slice(issue.from, issue.to)])).toEqual([
      ["unknownColumn", "name_value"],
      ["valueCount", "'STRING'"],
      ["missingParen", "("],
    ]);
    expect(oracleInsertIssues[1]).toMatchObject({ expected: 2, actual: 3 });
  });

  it("大脚本只诊断可见语句，避免用不完整的建表信息断言未知列", () => {
    const sql = "INSERT INTO t (id) VALUES (1,2);\n".repeat(4000);
    const from = sql.lastIndexOf("INSERT");
    const visibleStatements = executableStatementRanges(sql.slice(from), "oracle").map((item) => ({ ...item, from: item.from + from, to: item.to + from }));
    const result = analyzeSqlDiagnosticDocument({ sql, databaseType: "oracle", cursor: from, visibleRanges: [{ from, to: sql.length }], visibleStatements, duplicateColumnsOnly: true });
    expect(result.oracleInsertIssues).toEqual(analyze(sql, "oracle", from).oracleInsertIssues);
    expect(result.oracleInsertIssues).toHaveLength(1);
    expect(result.oracleInsertIssues[0].from).toBe(sql.lastIndexOf("2"));
  });

  it("保持方言隔离，兼容OceanBase Oracle模式", () => {
    const sql = "INSERT INTO t (a,b) VALUES (SYSDATE)";
    expect(analyze(sql, "mysql").oracleInsertIssues).toEqual([]);
    expect(analyze(sql, "oceanbase-oracle").oracleInsertIssues).toMatchObject([{ code: "valueCount", expected: 2, actual: 1 }]);
  });
});
