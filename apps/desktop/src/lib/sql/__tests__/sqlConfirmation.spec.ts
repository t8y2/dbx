import { describe, expect, it } from "vitest";
import { requiresSqlConfirmation, normalizeDangerousSqlOperations, SQL_CONFIRMATION_OPERATIONS } from "@/lib/sql/sqlConfirmation";
import { evaluateSqlDangerGuard } from "@/lib/sql/ddlExecutionGuard";
import { normalizeEditorSettings } from "@/stores/settingsStore";

describe("editor SQL confirmations", () => {
  const custom = { confirmUnfilteredUpdatesOnly: true };

  it("keeps existing defaults and restores them for malformed settings", () => {
    for (const operation of SQL_CONFIRMATION_OPERATIONS) expect(requiresSqlConfirmation(operation + " t WHERE id = 1")).toBe(true);
    expect(normalizeEditorSettings({}).dangerousSqlOperations).toEqual(SQL_CONFIRMATION_OPERATIONS);
    expect(normalizeDangerousSqlOperations(["unknown"])).toEqual(SQL_CONFIRMATION_OPERATIONS);
    expect(normalizeDangerousSqlOperations(["UPDATE", "DROP", "UPDATE"])).toEqual(["DROP", "UPDATE"]);
    expect(normalizeEditorSettings({ dangerousSqlOperations: [], ...custom })).toMatchObject({ dangerousSqlOperations: [], ...custom });
  });

  it("uses only the selected operations, without changing the DDL block", () => {
    const isDangerousSql = (sql: string) => requiresSqlConfirmation(sql, "mysql", { dangerousSqlOperations: ["UPDATE"] });
    expect(isDangerousSql("DELETE FROM t; DROP TABLE t;")).toBe(false);
    expect(isDangerousSql("DELETE FROM t; UPDATE t SET a=1 WHERE id=1;")).toBe(true);
    expect(evaluateSqlDangerGuard("DROP TABLE t", { confirmDangerousSqlExecution: true, blockDdlExecution: true, isDangerousSql }).action).toBe("block-ddl");
  });

  it.each([
    ["UPDATE t SET a=1 WHERE id=1", false],
    ["UPDATE t SET a=(SELECT b FROM u WHERE b>1)", true],
    ["UPDATE t SET a='; WHERE id=1' /* WHERE */ -- WHERE", true],
    ['UPDATE t SET "where" = 0', true],
    ["WITH x AS (SELECT * FROM u WHERE a=1) UPDATE t SET a=2", true],
    ["WITH x AS (SELECT * FROM u WHERE a=1) UPDATE t SET a=2 WHERE id IN (SELECT id FROM x)", false],
    ["UPDATE t SET a=1 WHERE id=1; UPDATE t SET a=2", true],
    ["SELECT 'UPDATE t'; UPDATE t SET a=0; SELECT a FROM t WHERE a=1", true],
    ["UPDATE t SET a=1 WHERE id=1; DELETE FROM u WHERE b=1", true],
  ] as const)("inspects the outer WHERE in %s", (text, expected) => {
    expect(requiresSqlConfirmation(text, "postgres", custom)).toBe(expected);
  });

  it("respects dialect-specific executable comments and batch separators", () => {
    expect(requiresSqlConfirmation("/*! UPDATE t SET a=1 */", "mysql", custom)).toBe(true);
    expect(requiresSqlConfirmation("UPDATE t SET a=1 # WHERE id=5", "mysql", custom)).toBe(true);
    expect(requiresSqlConfirmation("SELECT 1\nGO\nUPDATE t SET [WHERE]=1", "sqlserver", custom)).toBe(true);
  });
});
