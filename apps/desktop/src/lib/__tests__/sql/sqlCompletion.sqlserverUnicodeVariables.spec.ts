import { describe, expect, it } from "vitest";
import { buildSqlCompletionItemsFromContext } from "@/lib/sql/sqlCompletion";
import { analyzeSqlCompletion } from "@/lib/sql/sqlCompletionAnalysis";

describe.each([false, true])("SQL Server Unicode variable completion, semantic=%s (#8702)", (semanticCompletionEnabled) => {
  function variables(sql: string) {
    const { completionContext } = analyzeSqlCompletion({ sql, cursor: sql.length, databaseType: "sqlserver", semanticCompletionEnabled });
    return buildSqlCompletionItemsFromContext(completionContext, { databaseType: "sqlserver", tables: [], columnsByTable: new Map() })
      .filter((i) => i.type === "variable")
      .map((i) => i.label);
  }
  it("filters mixed-script declarations by the typed prefix", () => {
    expect(variables("DECLARE @业务_1 INT, @订单ID NVARCHAR(20), @ordinary INT; SELECT @业")).toEqual(["@业务_1"]);
  });
  it("offers procedure and function parameters as well as local declarations", () => {
    expect(variables("CREATE OR ALTER PROC dbo.p @参数 AS INT, @café VARCHAR(20) AS BEGIN DECLARE @订单 INT; SELECT @").sort()).toEqual(["@参数", "@café", "@订单"].sort());
    expect(variables("CREATE FUNCTION dbo.f(@数量 INT, @单价 MONEY) RETURNS MONEY AS BEGIN RETURN @单")).toEqual(["@单价"]);
  });
  it("respects batch and token boundaries and never collects system variables or literals", () => {
    const sql = "DECLARE @旧 INT;\nGO\nDECLARE @新 INT; -- DECLARE @注释 INT\nSELECT 'DECLARE @内容 INT'; SELECT @@ROWCOUNT; SELECT @";
    expect(variables(sql)).toEqual(["@新"]);
    expect(variables(sql + "@")).toEqual([]);
  });
});
