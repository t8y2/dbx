import { describe, expect, it } from "vitest";
import { isMissingTableMetadataError, isSqlServerTempTableName, overlaySessionCompletionColumns, sessionObjectCacheSuffix, sessionObjectQuerySchema, supportsSessionObjectColumns } from "@/lib/sql/sessionObjectCompletion";

describe("sessionObjectCompletion", () => {
  it("limits session-object column reads to engines with session temp tables", () => {
    expect(supportsSessionObjectColumns("mysql")).toBe(true);
    expect(supportsSessionObjectColumns("postgres")).toBe(true);
    expect(supportsSessionObjectColumns("sqlite")).toBe(true);
    expect(supportsSessionObjectColumns("sqlserver")).toBe(true);
    expect(supportsSessionObjectColumns("oracle")).toBe(false);
  });

  it("detects SQL Server local and global temp table names", () => {
    expect(isSqlServerTempTableName("#stage")).toBe(true);
    expect(isSqlServerTempTableName("##global_stage")).toBe(true);
    expect(isSqlServerTempTableName("[#stage]")).toBe(true);
    expect(isSqlServerTempTableName("orders")).toBe(false);
  });

  it("scopes session-object cache keys by tab session", () => {
    expect(sessionObjectCacheSuffix({ clientSessionId: "tab-1", sessionObject: true })).toBe(":session:tab-1");
    expect(sessionObjectCacheSuffix({ clientSessionId: "tab-1" })).toBe("");
  });

  it("uses empty schema for unqualified PostgreSQL session-object lookups", () => {
    expect(sessionObjectQuerySchema("postgres", "public", true)).toBe("");
    expect(sessionObjectQuerySchema("postgres", "analytics", false)).toBe("analytics");
    expect(sessionObjectQuerySchema("mysql", "app", true)).toBe("app");
  });

  it("recognizes missing-table metadata errors and ignores timeouts", () => {
    expect(isMissingTableMetadataError(new Error("Table 'app.tmp_live' doesn't exist"))).toBe(true);
    expect(isMissingTableMetadataError(new Error("ERROR 1146 (42S02)"))).toBe(true);
    expect(isMissingTableMetadataError(new Error("metadata request timed out"))).toBe(false);
  });

  it("overlays this tab's session columns onto the shared diagnostic keys", () => {
    const columnsByTable = new Map<string, { name: string }[]>([
      ["perm_orders", [{ name: "id" }]],
      ["tmp_live:session:tab-1", [{ name: "amount" }]],
      ["tmp_live:session:tab-2", [{ name: "other" }]],
    ]);
    const overlay = overlaySessionCompletionColumns(columnsByTable, "tab-1");
    expect(overlay.get("tmp_live")).toEqual([{ name: "amount" }]);
    expect(overlay.get("perm_orders")).toEqual([{ name: "id" }]);
    expect(columnsByTable.has("tmp_live")).toBe(false);
  });
});
