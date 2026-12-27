import { expect, it, vi } from "vitest";
import { parseConnectionSections, planConnectionScript } from "@/lib/sql/sqlConnectionDirectives";
import { useMultiDbExecution } from "@/composables/useMultiDbExecution";
import type { ConnectionConfig } from "@/types/database";

const connections = [
  { id: "c1", name: "A", db_type: "mysql", database: "app" },
  { id: "c2", name: "B 两个字", db_type: "mysql", database: "other" },
] as ConnectionConfig[];
const sql = "-- title\r\n-- @dbx connection=A\r\n  SELECT ';';\r\n-- @DBX CONNECTION = B 两个字\r\nUSE tenant; UPDATE t SET x=1;\r\n-- @dbx connection=A\nSELECT 2";
const source = { connectionId: "c1", database: "selected" };

it("routes exact names in source order, preserves offsets and never inherits the editor's database on another connection", () => {
  const plan = planConnectionScript(sql, "mysql", connections, "mysql", source)!;
  expect(plan.error).toBeUndefined();
  expect(plan.steps.map((s) => [s.target.connectionId, s.target.database, s.sql])).toEqual([
    ["c1", "selected", "SELECT ';';"],
    ["c2", "other", "USE tenant; UPDATE t SET x=1;"],
    ["c1", "selected", "SELECT 2"],
  ]);
  for (const step of plan.steps) expect(sql.slice(step.offset, step.offset + step.sql.length)).toBe(step.sql);
});
it("rejects the entire plan for ambiguous, unknown or incompatible destinations", () => {
  for (const configs of [connections.slice(0, 1), [...connections, { ...connections[1]!, id: "duplicate" }], [connections[0]!, { ...connections[1]!, db_type: "postgres" as const }]]) {
    const plan = planConnectionScript(sql, "mysql", configs, "mysql", source)!;
    expect(plan.error).toBeTruthy();
    expect(plan.steps).toEqual([]);
  }
});
it.each([
  "SELECT 1;\n-- @dbx connection=A\nSELECT 2",
  "-- @dbx connection=\n SELECT 1",
  "-- @dbx connection=A\n-- ignored\n-- @dbx connection=B\nSELECT 2",
  "-- @dbx connection=A\n SELECT 1\n-- @dbx connection=B\nSELECT 2",
  "SELECT 1; -- @dbx connection=A\nSELECT 2",
  "-- @dbx connection=A\nSELECT 1;\n-- @dbx connection=B\n;",
  "-- @dbx connection=A\nSELECT (1;\n-- @dbx connection=B\nSELECT 2)",
  "/*! UPDATE t SET a=1 */;\n-- @dbx connection=A\nSELECT 2",
])("rejects dangling, misplaced or incomplete directives in %s", (text) => expect(parseConnectionSections(text)).toBe("invalid"));
it.each([
  ["mysql", "SELECT '-- @dbx connection=A', 2;"],
  ["mysql", "SELECT 1; /*\n-- @dbx connection=A\n*/\nSELECT 2"],
  ["postgres", "SELECT $x$\n-- @dbx connection=A\n$x$;"],
  ["postgres", "/* outer /* inner */\n-- @dbx connection=A\n*/ SELECT 1;"],
  ["oracle", "SELECT q'[a'b\n-- @dbx connection=A\n]' FROM dual"],
  ["sqlserver", "SELECT [a\n-- @dbx connection=A\n]"],
] as const)("ignores fake directives in %s", (dialect, text) => expect(parseConnectionSections(text, dialect)).toBeUndefined());

it.each([true, false])("serializes sections even when parallel fan-out is configured, stopOnError=%s", async (stopOnError) => {
  const steps = planConnectionScript(sql, "mysql", connections, "mysql", source)!.steps;
  const executeTarget = vi.fn(async () => ({ status: "failed" as const, errorMessage: "expected" }));
  const execution = useMultiDbExecution({ executeTarget }, { sourceTabId: "tab" });
  const batch = await execution.start(sql, [], {}, "parallel", { steps, stopOnError });
  expect(batch?.items.map((item) => item.status)).toEqual(stopOnError ? ["failed", "not_executed", "not_executed"] : ["failed", "failed", "failed"]);
  expect(executeTarget).toHaveBeenCalledTimes(stopOnError ? 1 : 3);
});

it("cancels the waiting section using its distinct confirmation scope", async () => {
  const steps = planConnectionScript(sql, "mysql", connections, "mysql", source)!.steps;
  const cancelPending = vi.fn();
  const cancelTarget = vi.fn();
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const executeTarget = vi.fn(async () => {
    await pending;
    return { status: "cancelled" as const };
  });
  const execution = useMultiDbExecution({ executeTarget, cancelPending, cancelTarget }, { sourceTabId: "tab" });
  const result = execution.start(sql, [], {}, "serial", { steps, stopOnError: false });
  await execution.cancel();
  unblock();
  const batch = await result;
  expect(cancelPending).toHaveBeenCalledWith(batch!.items[0]!.id);
  expect(cancelTarget).toHaveBeenCalledWith("tab", batch!.items[0]!.id);
  expect(batch!.items.map((s) => s.status)).toEqual(["cancelled", "not_executed", "not_executed"]);
});

it.each(["", "DELIMITER //\n"])("never reroutes from a stored routine body beginning with %s", (delimiter) => {
  const end = delimiter ? "END//\nDELIMITER ;" : "END;";
  const text = "-- @dbx connection=A\n" + delimiter + "CREATE PROCEDURE p() BEGIN SELECT 1;\n-- @dbx connection=other\nUPDATE x SET y=1; " + end + "\n-- @dbx connection=A\nSELECT 3;";
  expect(parseConnectionSections(text, "mysql")).toBe("invalid");
  const valid = text.replace("-- @dbx connection=other\n", "");
  expect(parseConnectionSections(valid, "mysql")).toHaveLength(2);
});

it("refuses a malformed directive instead of silently reusing the previous connection", () => {
  expect(parseConnectionSections("-- @dbx connection=A\nSELECT 1;\n--@dbx connection=B\nUPDATE x SET y=1;")).toBe("invalid");
});

it("captures a connection change under the same name and id without exposing credentials", () => {
  const original = planConnectionScript(sql, "mysql", connections, "mysql", source)!;
  const next = planConnectionScript(
    sql,
    "mysql",
    connections.map((c) => ({ ...c, host: "other", password: "test-credential" })),
    "mysql",
    source,
  )!;
  expect(next.steps[0]).not.toEqual(original.steps[0]);
  expect(JSON.stringify(next.steps)).not.toContain("test-credential");
});
