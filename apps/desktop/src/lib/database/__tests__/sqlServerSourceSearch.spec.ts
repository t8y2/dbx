import { describe, expect, it } from "vitest";
import { effectiveDatabaseSearchScope } from "@/lib/database/databaseStructureSearch";
import { buildSqlServerSourceSearchSql, mapSqlServerSourceRows } from "@/lib/database/sqlServerSourceSearch";

describe("SQL Server source search", () => {
  it("limits the new scope to native SQL Server", () => {
    expect(effectiveDatabaseSearchScope("source", "sqlserver")).toBe("source");
    expect(effectiveDatabaseSearchScope("source", "sqlserver", "sqlserver")).toBe("source");
    expect(effectiveDatabaseSearchScope("source", "sqlserver", "sqlserver-legacy")).toBe("data");
    expect(effectiveDatabaseSearchScope("source", "sqlserver", " SQLSERVER-Legacy ")).toBe("data");
    expect(effectiveDatabaseSearchScope("structure", "sqlserver", "sqlserver-legacy")).toBe("structure");
    expect(effectiveDatabaseSearchScope("source", "mysql")).toBe("data");
    expect(effectiveDatabaseSearchScope("source", "jdbc", "mysql")).toBe("data");
  });

  it("escapes Unicode literals and searches the definition without LIKE wildcard expansion", () => {
    const sql = buildSqlServerSourceSearchSql("请检查 O'Brien 100%_[]", "ALL", 501, "财务'部");
    expect(sql).toContain("CHARINDEX(N'请检查 O''Brien 100%_[]', m.definition)");
    expect(sql).toContain("s.name = N'财务''部'");
    expect(sql).toContain("o.type IN ('P','V','FN','IF','TF')");
    expect(sql).toContain("SELECT TOP (500)");
    expect(sql).toContain("SUBSTRING(m.definition");
    expect(sql).toContain("hit.pos > 0");
    expect(sql).toContain("o.is_ms_shipped = 0");
    expect(sql).not.toContain("LIKE");
  });

  it.each([
    ["VIEW", "'V'"],
    ["FUNCTION", "'FN','IF','TF'"],
    ["PROCEDURE", "'P'"],
  ] as const)("selects only %s and applies no implicit schema", (kind, types) => {
    const sql = buildSqlServerSourceSearchSql("x", kind, 1.9);
    expect(sql).toContain(`o.type IN (${types})`);
    expect(sql).toContain("SELECT TOP (1)");
    expect(sql).not.toContain("s.name =");
  });

  it("rejects invalid filters from saved tabs and unsupported literals", () => {
    for (const kind of ["constructor", "toString", "P') OR 1=1 --"]) {
      expect(() => buildSqlServerSourceSearchSql("a", kind as "ALL", 5)).toThrow();
    }
    for (const term of [" ", "a\0b", "A".repeat(8001)]) {
      expect(() => buildSqlServerSourceSearchSql(term, "ALL", 5)).toThrow();
    }
  });

  it("preserves schema, name and kind for navigation and skips unavailable source", () => {
    const results = mapSqlServerSourceRows(
      ["OBJECT_TYPE", "snippet", "object_name", "object_schema"],
      [
        ["VIEW", "select\n   1", "a.b", "audit"],
        ["VIEW", "select 2", "b", "audit.a"],
        ["FUNCTION", null, "private", "dbo"],
        ["TRIGGER", "ignored", "t", "dbo"],
        ["PROCEDURE", "return", "p", null],
      ],
    );
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ searchScope: "source", sourceKind: "VIEW", schema: "audit", tableName: "a.b", preview: "select 1" });
    expect(results[0]?.id).not.toBe(results[1]?.id);
  });
});
