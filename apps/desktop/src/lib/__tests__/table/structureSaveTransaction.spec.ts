import { describe, expect, it } from "vitest";
import { sqlServerMemoryOptimizedProbeSql } from "@/lib/table/structureSaveTransaction";

describe("sqlServerMemoryOptimizedProbeSql", () => {
  it("names the table with brackets and quotes it as a Unicode literal", () => {
    expect(sqlServerMemoryOptimizedProbeSql("dbo", "o'brien]s 部件")).toBe("SELECT OBJECTPROPERTY(OBJECT_ID(N'[dbo].[o''brien]]s 部件]'), 'TableIsMemoryOptimized')");
    expect(sqlServerMemoryOptimizedProbeSql(undefined, "t")).toBe("SELECT OBJECTPROPERTY(OBJECT_ID(N'[t]'), 'TableIsMemoryOptimized')");
  });
});
