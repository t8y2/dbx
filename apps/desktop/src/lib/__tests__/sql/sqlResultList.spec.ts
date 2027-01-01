import { describe, expect, it } from "vitest";
import { extractSqlParameterDescriptors, sqlInListParameterKeys, substituteSqlParameters } from "@/lib/sql/sqlParameters";
import { createSqlResultList, resultListLiteral } from "@/lib/sql/sqlResultList";

describe("temporary query result lists", () => {
  it("keeps apostrophes, SQL-like text, NULL and numeric-looking strings as individual values", () => {
    const list = createSqlResultList("code", ["001", "O'Brien", "x'); SELECT 2; --", "", null], "varchar")!;
    const sql = "SELECT code FROM orders WHERE code IN (:codes)";
    const param = extractSqlParameterDescriptors(sql)[0]!;
    expect(sqlInListParameterKeys(sql)).toContain(param.key);
    expect(substituteSqlParameters(sql, { [param.key]: resultListLiteral(list, "mysql") })).toBe("SELECT code FROM orders WHERE code IN ('001', 'O''Brien', 'x''); SELECT 2; --', '', NULL)");
    expect(resultListLiteral(list, "sqlserver").value).toContain("N'O''Brien'");
  });

  it("keeps numeric text exact and never guesses that arbitrary text is a number", () => {
    const list = createSqlResultList("id", [1, "9007199254740993", "1.20", null], "decimal")!;
    expect(resultListLiteral(list, "mysql")).toEqual({ kind: "raw", value: "1, 9007199254740993, 1.20, NULL" });
    expect(createSqlResultList("id", ["2); SELECT 3"], "int")).toBeUndefined();
  });

  it("rejects a whole selection on unsupported values, ambiguous escapes or size overflow", () => {
    for (const value of [NaN, 9007199254740992, Infinity, {}, false, undefined, "a\\b", "a\0b", "x".repeat(65537)]) {
      expect(createSqlResultList("id", [1, value])).toBeUndefined();
    }
    expect(createSqlResultList("id", [])).toBeUndefined();
    expect(createSqlResultList("id", Array(1001).fill(1))).toBeUndefined();
  });

  it("only offers a list for unquoted parameters used solely as the complete IN contents", () => {
    for (const sql of ["SELECT :n", "SELECT 1 WHERE n IN (:n, 2)", "SELECT :n WHERE n IN (:n)", "SELECT 1 WHERE n IN ('${n}')", "SELECT 1 WHERE n IN (:n) AND m = :n", "SELECT 1 WHERE n IN (:n) AND m IN (:n) AND x = :n"]) {
      expect(sqlInListParameterKeys(sql).size).toBe(0);
    }
    const sql = "SELECT 1 WHERE n in ( :n ) AND m IN (:n) -- :n";
    expect(sqlInListParameterKeys(sql).size).toBe(1);
    expect(sqlInListParameterKeys(sql, { enabledSyntaxes: [] }).size).toBe(0);
  });
});
