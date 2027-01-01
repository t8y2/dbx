import { describe, expect, it, vi } from "vitest";
import { orderObjectBrowserDropRows, runBatchTableDrop } from "@/lib/table/batchTableDrop";
import { buildObjectBrowserRows } from "@/lib/table/objectBrowserRows";
import type { ForeignKeyInfo, QueryResult } from "@/types/database";

function queryResult(overrides: Partial<QueryResult> = {}): QueryResult {
  return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1, ...overrides };
}

const plan = [
  { target: "orders", sql: "DROP TABLE orders" },
  { target: "customers", sql: "DROP TABLE customers" },
  { target: "events", sql: "DROP TABLE events" },
];

describe("batch table drop", () => {
  it("preserves distinct object identities and orders same-schema foreign keys and package pairs", async () => {
    const rows = buildObjectBrowserRows({
      objects: [
        { name: "target", object_type: "TABLE", schema: "second" },
        { name: "target", object_type: "TABLE", schema: "first" },
        { name: "target", object_type: "SEQUENCE", schema: "first" },
        { name: "work", object_type: "PACKAGE", schema: "second" },
        { name: "work", object_type: "PACKAGE", schema: "first" },
        { name: "work", object_type: "PACKAGE BODY", schema: "first" },
        { name: "source", object_type: "TABLE", schema: "first" },
      ],
      database: "app",
      fallbackSchema: "first",
    });
    const listForeignKeys = vi.fn(async (row: (typeof rows)[number]): Promise<ForeignKeyInfo[]> => (row.name === "source" ? [{ name: "fk", column: "id", ref_schema: "first", ref_table: "target", ref_column: "id" }] : []));

    const ordered = await orderObjectBrowserDropRows(rows, "first", listForeignKeys);

    expect(ordered.map(({ schema, type, name }) => [schema, type, name])).toEqual([
      ["second", "TABLE", "target"],
      ["first", "TABLE", "source"],
      ["first", "SEQUENCE", "target"],
      ["second", "PACKAGE", "work"],
      ["first", "PACKAGE_BODY", "work"],
      ["first", "PACKAGE", "work"],
      ["first", "TABLE", "target"],
    ]);
    expect(listForeignKeys).toHaveBeenCalledTimes(3);
  });

  it("keeps SQL Server sequential so progress and partial failure stay attributable", async () => {
    const executeStatement = vi.fn(async (sql: string) => {
      if (sql.includes("customers")) throw new Error("permission denied");
    });
    const executeBatch = vi.fn();
    const onProgress = vi.fn();

    const result = await runBatchTableDrop({ databaseType: "sqlserver", plan, executeStatement, executeBatch, onProgress });

    expect(executeStatement.mock.calls.map(([sql]) => sql)).toEqual(["DROP TABLE orders", "DROP TABLE customers"]);
    expect(executeBatch).not.toHaveBeenCalled();
    expect(result.succeeded).toEqual(["orders"]);
    expect(result.failed?.message).toBe("permission denied");
    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { completed: 1, total: 3, success: true },
      { completed: 2, total: 3, success: false },
    ]);
  });

  it("maps indexed batch results back to their exact targets", async () => {
    const result = await runBatchTableDrop({
      databaseType: "mysql",
      plan,
      executeStatement: vi.fn(),
      executeBatch: async () => [queryResult({ statement_index: 0 }), queryResult({ statement_index: 1, execution_error: true, columns: ["Error"], rows: [["locked"]] })],
      onProgress: vi.fn(),
    });

    expect(result.succeeded).toEqual(["orders"]);
    expect(result.failed?.message).toBe("locked");
  });

  it("treats a successful atomic HTTP SQLite batch as all-or-nothing", async () => {
    const onProgress = vi.fn();
    const result = await runBatchTableDrop({
      databaseType: "turso",
      plan,
      executeStatement: vi.fn(),
      executeBatch: async () => [queryResult()],
      onProgress,
    });

    expect(result.succeeded).toEqual(["orders", "customers", "events"]);
    expect(result.failed).toBeUndefined();
    expect(onProgress).toHaveBeenLastCalledWith({ completed: 3, total: 3, success: true });
  });

  it("fails closed when a non-atomic batch omits statement indexes", async () => {
    const result = await runBatchTableDrop({
      databaseType: "postgres",
      plan,
      executeStatement: vi.fn(),
      executeBatch: async () => [queryResult()],
      onProgress: vi.fn(),
    });

    expect(result.succeeded).toEqual([]);
    expect(result.failed?.message).toBe("Batch drop did not report a result for every statement");
  });

  it("succeeds for single table drop when backend returns an indexless result", async () => {
    const singlePlan = [{ target: "platforms", sql: "DROP TABLE `platforms`" }];
    const onProgress = vi.fn();
    const result = await runBatchTableDrop({
      databaseType: "mysql",
      plan: singlePlan,
      executeStatement: vi.fn(),
      executeBatch: async () => [queryResult()],
      onProgress,
    });

    expect(result.succeeded).toEqual(["platforms"]);
    expect(result.failed).toBeUndefined();
    expect(onProgress).toHaveBeenCalledWith({ completed: 1, total: 1, success: true });
  });

  it("reports failure for single table drop when execution error occurs", async () => {
    const singlePlan = [{ target: "platforms", sql: "DROP TABLE `platforms`" }];
    const onProgress = vi.fn();
    const result = await runBatchTableDrop({
      databaseType: "oceanbase-oracle",
      plan: singlePlan,
      executeStatement: vi.fn(),
      executeBatch: async () => [
        queryResult({
          execution_error: true,
          error: {
            version: 1,
            code: "OBE-00942",
            messageKey: "error.database",
            messageParams: {},
            source: "agent",
            operationOutcome: "unknown",
            detail: "table or view does not exist",
          },
        }),
      ],
      onProgress,
    });

    expect(result.succeeded).toEqual([]);
    expect(result.failed?.message).toBe("table or view does not exist");
  });

  it("maps 1-to-1 sequential indexless batch results when lengths match", async () => {
    const twoPlan = [
      { target: "orders", sql: "DROP TABLE orders" },
      { target: "customers", sql: "DROP TABLE customers" },
    ];
    const onProgress = vi.fn();
    const result = await runBatchTableDrop({
      databaseType: "mysql",
      plan: twoPlan,
      executeStatement: vi.fn(),
      executeBatch: async () => [queryResult(), queryResult({ execution_error: true, rows: [["foreign key constraint fails"]] })],
      onProgress,
    });

    expect(result.succeeded).toEqual(["orders"]);
    expect(result.failed?.message).toBe("foreign key constraint fails");
  });

  it("handles empty drop plan immediately without executing queries", async () => {
    const executeStatement = vi.fn();
    const executeBatch = vi.fn();
    const onProgress = vi.fn();
    const result = await runBatchTableDrop({
      databaseType: "mysql",
      plan: [],
      executeStatement,
      executeBatch,
      onProgress,
    });

    expect(result.succeeded).toEqual([]);
    expect(result.failed).toBeUndefined();
    expect(executeStatement).not.toHaveBeenCalled();
    expect(executeBatch).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("continues dropping remaining SQL Server tables when continueOnError is enabled", async () => {
    const plan = [
      { target: "parent_tbl", sql: "DROP TABLE [parent_tbl]" },
      { target: "child_tbl", sql: "DROP TABLE [child_tbl]" },
      { target: "other_tbl", sql: "DROP TABLE [other_tbl]" },
    ];
    const executeStatement = vi.fn().mockRejectedValueOnce(new Error("FOREIGN KEY constraint")).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const onProgress = vi.fn();

    const result = await runBatchTableDrop({
      databaseType: "sqlserver",
      plan,
      continueOnError: true,
      executeStatement,
      executeBatch: vi.fn(),
      onProgress,
    });

    expect(executeStatement).toHaveBeenCalledTimes(3);
    expect(result.succeeded).toEqual(["child_tbl", "other_tbl"]);
    expect(result.failures?.map((f) => ({ target: f.target, message: f.error.message }))).toEqual([{ target: "parent_tbl", message: "FOREIGN KEY constraint" }]);
    expect(result.failed?.message).toBe("FOREIGN KEY constraint");
    expect(onProgress).toHaveBeenCalledTimes(3);
  });

  it("forwards continueOnError to executeBatch and collects both succeeded and failed targets", async () => {
    const plan = [
      { target: "parent_tbl", sql: "DROP TABLE `parent_tbl`" },
      { target: "child_tbl", sql: "DROP TABLE `child_tbl`" },
      { target: "orphan_tbl", sql: "DROP TABLE `orphan_tbl`" },
    ];
    const executeBatch = vi.fn(async () => [queryResult({ statement_index: 0, execution_error: true, rows: [["Cannot drop table referenced by a foreign key"]] }), queryResult({ statement_index: 1 }), queryResult({ statement_index: 2 })]);

    const result = await runBatchTableDrop({
      databaseType: "mysql",
      plan,
      continueOnError: true,
      executeStatement: vi.fn(),
      executeBatch,
      onProgress: vi.fn(),
    });

    expect(executeBatch).toHaveBeenCalledWith("DROP TABLE `parent_tbl`;\nDROP TABLE `child_tbl`;\nDROP TABLE `orphan_tbl`", expect.any(Function), { continueOnError: true });
    expect(result.succeeded).toEqual(["child_tbl", "orphan_tbl"]);
    expect(result.failures?.map((f) => f.target)).toEqual(["parent_tbl"]);
    expect(result.failed?.message).toBe("Cannot drop table referenced by a foreign key");
  });
});
