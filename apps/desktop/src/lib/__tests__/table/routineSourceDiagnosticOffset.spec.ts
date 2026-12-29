import { describe, expect, it } from "vitest";
import { oracleDeclarationDiagnosticOffset } from "@/lib/table/routineSourceDiagnosticOffset";

describe("OceanBase Oracle compiler diagnostics", () => {
  it("converts a byte column to the matching character in the submitted declaration", () => {
    const sql = "CREATE OR REPLACE PACKAGE BODY P AS\n  -- 表😀 problem\nEND;";
    const linePrefix = "  -- 表😀 ";
    const byteColumn = new TextEncoder().encode(linePrefix).length + 1;
    expect(oracleDeclarationDiagnosticOffset(sql, { line: 2, position: byteColumn }, "")).toBe(sql.indexOf("problem"));
    expect(oracleDeclarationDiagnosticOffset(sql, { line: 2, position: 7 }, "")).toBeNull();
  });
});
