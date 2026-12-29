import { expandSqlVariables } from "@/lib/sql/sqlVariables";
import { describe, expect, it } from "vitest";
import { extractSqlParameters, substituteSqlParameters } from "@/lib/sql/sqlParameters";
import { executableStatementRanges, splitSqlStatementRanges, statementRangeAtCursor } from "@/lib/sql/sqlStatementRanges";

describe("quoted dynamic SQL (#17502)", () => {
  it.each(["goldendb", "mysql"] as const)("keeps escaped quotes, parameter markers and delimiters in %s string data", (databaseType) => {
    const text = String.raw`SET @s = "SELECT '{\"@TODAY;:fake\":\"?\"}'"`;
    const sql = text + "; SELECT :real";
    const options = { databaseType };
    expect(extractSqlParameters(sql, options)).toEqual(["real"]);
    expect(substituteSqlParameters(sql, { real: { kind: "number", value: "42" } }, options)).toBe(text + "; SELECT 42");
    expect(executableStatementRanges(sql, databaseType).map((r) => r.sql)).toEqual([text, "SELECT :real"]);
    expect(statementRangeAtCursor(sql, sql.indexOf(":fake"), databaseType)?.sql).toBe(text);
  });

  it.each(["goldendb", "mysql"] as const)("does not split at a line-start keyword inside an escaped %s literal", (databaseType) => {
    const sql = String.raw`SELECT "first \"
SELECT :embedded
\" last"`;
    expect(executableStatementRanges(sql, databaseType).map((r) => r.sql)).toEqual([sql]);
  });

  it("recognizes a closing quote after an even number of backslashes and a doubled inner quote", () => {
    const text = String.raw`SELECT "first ""@data;"" \\"`;
    const sql = text + "; SELECT :value";
    expect(extractSqlParameters(sql, { databaseType: "goldendb" })).toEqual(["value"]);
    expect(executableStatementRanges(sql, "goldendb").map((r) => r.sql)).toEqual([text, "SELECT :value"]);
  });
  it("uses the resolved grammar for JDBC parameters and GoldenDB variable expansion", () => {
    const text = String.raw`"SELECT '{\"@TODAY;:fake\":\"?\"}'"`;
    const sql = `SET @s = ${text}; SELECT :real`;
    expect(extractSqlParameters(sql, { databaseType: "jdbc", syntaxDialect: "mysql" })).toEqual(["real"]);
    expect(extractSqlParameters(sql, { databaseType: "jdbc", rangeDialect: "goldendb" })).toEqual(["real"]);
    expect(expandSqlVariables(`@set body = ${text}; SELECT @body`, { databaseType: "goldendb" }).sql.trim()).toBe(`SELECT ${text}`);
  });
  it("honors escape overrides at newline statement boundaries", () => {
    const sql = String.raw`SELECT "field\"
SELECT 2`;
    expect(executableStatementRanges(sql, "goldendb", { backslashEscapes: false })).toHaveLength(2);
    expect(executableStatementRanges(sql, "postgres", { backslashEscapes: true })).toHaveLength(1);
  });
  it("respects explicit escape overrides and standard quoted identifiers", () => {
    const sql = String.raw`SELECT "column\"; SELECT :real`;
    expect(extractSqlParameters(sql, { databaseType: "postgres" })).toEqual(["real"]);
    expect(splitSqlStatementRanges(sql, "postgres")).toHaveLength(2);
    expect(splitSqlStatementRanges(sql, "goldendb", { backslashEscapes: false })).toHaveLength(2);
    expect(splitSqlStatementRanges(sql, "goldendb", { backslashEscapes: true })).toHaveLength(1);
  });
});
