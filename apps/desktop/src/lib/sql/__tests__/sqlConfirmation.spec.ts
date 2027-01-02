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
it.each([
  ["WITH w AS (UPDATE t SET n=0 RETURNING id) SELECT * FROM w WHERE id=1", true],
  ["WITH w AS (UPDATE t SET n=0 WHERE id=1 RETURNING id) SELECT * FROM w", false],
  ["WITH a AS (SELECT 1), w AS (DELETE FROM t RETURNING *) SELECT * FROM w", true],
  ["WITH a AS (SELECT * FROM t FOR UPDATE) SELECT * FROM a", false],
  ["WITH a AS (SELECT * FROM t) UPDATE t SET v=1 WHERE id=1", false],
] as const)("keeps writable CTE confirmations in the originating scope: %s", (sql, expected) => {
  expect(requiresSqlConfirmation(sql, "postgres", { confirmUnfilteredUpdatesOnly: true })).toBe(expected);
});
it.each(["UPDATE t SET n=0\nSELECT id FROM u WHERE id=1", "UPDATE t SET v=0 UPDATE u SET v=1 WHERE id=2", "UPDATE t SET v=0 WHERE id=1\nUPDATE u SET v=1"])("does not borrow another batch statement's WHERE: %s", (sql) => {
  expect(requiresSqlConfirmation(sql, "sqlserver", { confirmUnfilteredUpdatesOnly: true })).toBe(true);
});
it("distinguishes SQL Server scalar REPLACE calls from statement boundaries", () => {
  expect(requiresSqlConfirmation("SELECT REPLACE(name,'x','y') FROM users", "sqlserver")).toBe(false);
  expect(requiresSqlConfirmation("UPDATE users SET name=REPLACE(name,'x','y') WHERE id=3", "sqlserver", { confirmUnfilteredUpdatesOnly: true })).toBe(false);
  expect(requiresSqlConfirmation("REPLACE INTO users VALUES(1)", "mysql")).toBe(true);
});

it.each([
  ["SELECT * FROM a INNER MERGE JOIN b ON b.id=a.id", false],
  ["SELECT t.replace, REPLACE(t.v, 'x', 'y') FROM t", false],
  ["SELECT replace FROM t", false],
  ["UPDATE a SET v=b.v FROM a LEFT OUTER MERGE /*hint*/ JOIN b ON b.id=a.id WHERE a.id=1", false],
  ["UPDATE a SET v=b.v FROM a MERGE JOIN b ON b.id=a.id", true],
  ["SELECT t.replace FROM t UPDATE u SET n=1", true],
  ["SELECT 1. UPDATE u SET n=1", true],
  ["SELECT 1 MERGE INTO t USING s ON s.id=t.id WHEN MATCHED THEN UPDATE SET v=s.v;", true],
] as const)("handles SQL Server join hints, identifiers and real batch commands in %s", (sql, expected) => {
  expect(requiresSqlConfirmation(sql, "sqlserver", { confirmUnfilteredUpdatesOnly: true })).toBe(expected);
});
