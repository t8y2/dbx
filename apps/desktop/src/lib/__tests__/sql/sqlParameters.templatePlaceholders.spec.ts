import { describe, expect, it } from "vitest";
import { extractSqlParameterDescriptors, sqlParameterAnalysisRanges, substituteSqlParameters, type SqlParameterInput } from "@/lib/sql/sqlParameters";

const template = `-- Author:		<Author,,Name>
-- Create date: <Create Date,,>
CREATE FUNCTION <Scalar_Function_Name, sysname, FunctionName>
(
	<@Param1, sysname, @p1> <Data_Type_For_Param1, , int>
)
RETURNS <Function_Data_Type, ,int>
AS
BEGIN
	SELECT <@Param1, sysname, @p1>
END`;
const options = { databaseType: "sqlserver" } as const;

function defaults(sql: string): Record<string, SqlParameterInput> {
  return Object.fromEntries(extractSqlParameterDescriptors(sql, options).map((parameter) => [parameter.key, { kind: "raw" as const, value: parameter.defaultValue ?? "" }]));
}

describe("SQL Server template placeholders", () => {
  it("lists each placeholder once with its default", () => {
    expect(extractSqlParameterDescriptors(template, options).map(({ name, syntax, defaultValue }) => [name, syntax, defaultValue])).toEqual([
      ["Author", "template", "Name"],
      ["Create Date", "template", ""],
      ["Scalar_Function_Name", "template", "FunctionName"],
      ["@Param1", "template", "@p1"],
      ["Data_Type_For_Param1", "template", "int"],
      ["Function_Data_Type", "template", "int"],
    ]);
  });

  it("produces runnable SQL from the defaults", () => {
    const sql = substituteSqlParameters(template, defaults(template), options);
    expect(sql).not.toMatch(/[<>]/);
    expect(sql).toContain("CREATE FUNCTION FunctionName");
    expect(sql).toContain("\t@p1 int");
    expect(sql).toContain("SELECT @p1");
    expect(extractSqlParameterDescriptors(sql, options)).toEqual([]);
  });

  it("still finds other parameters around a placeholder", () => {
    const sql = "SELECT * FROM <Table_Name, sysname, dbo.t> WHERE id = @id";
    expect(extractSqlParameterDescriptors(sql, options).map(({ name, syntax }) => [name, syntax])).toEqual([
      ["Table_Name", "template"],
      ["id", "sqlserver"],
    ]);
  });

  it.each(["SELECT 1 WHERE a < b AND c > d", "SELECT IIF(a <b, 1, 2), IIF(c> d, 1, 2)", "SELECT '<root>'"])("ignores ordinary SQL: %s", (sql) => {
    expect(extractSqlParameterDescriptors(sql, options)).toEqual([]);
  });

  it("stays off for other databases, when disabled, and in statement analysis", () => {
    expect(extractSqlParameterDescriptors("SELECT <a, int, 1>", { databaseType: "mysql" })).toEqual([]);
    expect(extractSqlParameterDescriptors("SELECT <a, int, 1>", { ...options, enabledSyntaxes: ["sqlserver"] })).toEqual([]);
    expect(sqlParameterAnalysisRanges("SELECT <a, int, 1>", options)).toEqual([]);
  });
});
