import { describe, expect, it } from "vitest";
import { splitSqlStatementRanges, sqlServerStatementRunOrder } from "@/lib/sql/sqlStatementRanges";

function runOrder(sql: string, limit = 100) {
  const statements = splitSqlStatementRanges(sql, "sqlserver");
  return sqlServerStatementRunOrder(sql, statements, limit).map((index) => statements[index]!.sql);
}

describe("SQL Server GO separators", () => {
  it("accepts a count and a trailing comment", () => {
    const sql = "SELECT 1\nGO 3\nSELECT 2\r\ngo 2 -- twice\r\nSELECT 3\nGO -- done\n";
    expect(splitSqlStatementRanges(sql, "sqlserver").map((range) => range.sql)).toEqual(["SELECT 1", "SELECT 2", "SELECT 3"]);
  });

  it("repeats every statement of a counted batch and skips GO 0", () => {
    expect(runOrder("SELECT 1; SELECT 2\nGO 2\nSELECT 3\nGO 0\nSELECT 4")).toEqual(["SELECT 1", "SELECT 2", "SELECT 1", "SELECT 2", "SELECT 4"]);
  });

  it("ignores GO lines inside block comments", () => {
    expect(runOrder("SELECT 1;\n/*\nGO 0\n/* nested */\nGO 3\n*/\nSELECT 2\nGO 2\nSELECT 3")).toEqual(["SELECT 1", "SELECT 2", "SELECT 1", "SELECT 2", "SELECT 3"]);
    expect(runOrder("SELECT 1; -- /*\nGO 2\nSELECT 2")).toEqual(["SELECT 1", "SELECT 1", "SELECT 2"]);
  });

  it("stops once every result has a statement", () => {
    expect(runOrder("SELECT 1\nGO 1000000\n", 3)).toHaveLength(3);
  });
});
