import { beforeEach, describe, expect, it } from "vitest";
import {
  isConnectionWidePostgresTupleLocatorRejection,
  isPostgresTupleLocatorRejection,
  markRowIdLocatorSupported,
  markRowIdLocatorUnsupported,
  markRowIdLocatorUnsupportedForError,
  queryResultErrorText,
  resetRowIdLocatorStateForTests,
  rowIdLocatorTableKey,
  rowIdLocatorUnsupported,
  shouldKeepRowIdLocatorDisabled,
  shouldRetryWithoutRowIdLocator,
} from "@/lib/table/tableRowIdSupport";
import type { QueryResult } from "@/types/database";

const locatorSql = `SELECT tableoid::text || ':' || ctid::text || ':' || xmin::text AS "__DBX_ROWID", * FROM "public"."events" LIMIT 200;`;
const plainSql = `SELECT * FROM "public"."events" LIMIT 200;`;

function resultOf(executionError: boolean): QueryResult {
  return { columns: ["id"], rows: executionError ? [["db error"]] : [[1]], affected_rows: 0, execution_time_ms: 1, execution_error: executionError } as unknown as QueryResult;
}

describe("tableRowIdSupport", () => {
  beforeEach(() => {
    resetRowIdLocatorStateForTests();
  });

  it("retries once for a failed load whose SQL carried the locator", () => {
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(true))).toBe(true);
  });

  it("does not retry successful loads, plain SQL, or missing results", () => {
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(false))).toBe(false);
    expect(shouldRetryWithoutRowIdLocator(plainSql, resultOf(true))).toBe(false);
    expect(shouldRetryWithoutRowIdLocator(locatorSql, undefined)).toBe(false);
  });

  it("still retries an already-issued locator query after another request disables the connection", () => {
    markRowIdLocatorUnsupported("conn-1");
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(true))).toBe(true);
  });

  it("keeps the flag only after a successful fallback and restores it on a failed one", () => {
    markRowIdLocatorUnsupported("conn-1");
    expect(shouldKeepRowIdLocatorDisabled(resultOf(false))).toBe(true);
    expect(shouldKeepRowIdLocatorDisabled(resultOf(true))).toBe(false);
    expect(shouldKeepRowIdLocatorDisabled(undefined)).toBe(false);

    markRowIdLocatorSupported("conn-1");
    expect(rowIdLocatorUnsupported("conn-1")).toBe(false);
  });

  it("tracks unsupported connections independently", () => {
    markRowIdLocatorUnsupported("conn-1");
    expect(rowIdLocatorUnsupported("conn-1")).toBe(true);
    expect(rowIdLocatorUnsupported("conn-2")).toBe(false);
  });

  it("scopes a table mark to that table only (#15865)", () => {
    const duckdbTable = rowIdLocatorTableKey("conn-1", "app", "chat", undefined, "room_messages");
    const heapTable = rowIdLocatorTableKey("conn-1", "app", "translate", undefined, "strings");
    markRowIdLocatorUnsupported("conn-1", duckdbTable);
    expect(rowIdLocatorUnsupported("conn-1", duckdbTable)).toBe(true);
    // The heap table on the same connection keeps its locator.
    expect(rowIdLocatorUnsupported("conn-1", heapTable)).toBe(false);
    expect(rowIdLocatorUnsupported("conn-1")).toBe(false);

    markRowIdLocatorSupported("conn-1", duckdbTable);
    expect(rowIdLocatorUnsupported("conn-1", duckdbTable)).toBe(false);
  });

  it("lets a connection-wide mark cover every table", () => {
    const table = rowIdLocatorTableKey("conn-1", "app", "chat", undefined, "room_messages");
    markRowIdLocatorUnsupported("conn-1");
    expect(rowIdLocatorUnsupported("conn-1", table)).toBe(true);
  });
});

describe("isPostgresTupleLocatorRejection", () => {
  it("recognizes PostgreSQL executor rejections as relation-specific", () => {
    const message = "ERROR: cannot retrieve a system column in this context";
    expect(isPostgresTupleLocatorRejection(message)).toBe(true);
    expect(isConnectionWidePostgresTupleLocatorRejection(message)).toBe(false);
  });

  it("matches explicit system-column rejections from PostgreSQL-compatible engines", () => {
    // Exact wording reported by Crunchy bridge for external tables (#15071).
    expect(isPostgresTupleLocatorRejection('System column "xmin" is not supported for crunchy_lake_analytics table "dim_zip3"')).toBe(true);
    expect(isPostgresTupleLocatorRejection("System column tableoid is not supported for foreign table ft_events")).toBe(true);
    expect(isPostgresTupleLocatorRejection("ERROR: System column 'ctid' is not supported for iceberg DIM_ZIP3")).toBe(true);
  });

  it("limits TimescaleDB decompression fallback to the table that rejected the locator", () => {
    const message = "ERROR: transparent decompression only supports tableoid system column";
    const compressed = rowIdLocatorTableKey("timescale", "db", "public", undefined, "metrics");
    const heap = rowIdLocatorTableKey("timescale", "db", "public", undefined, "sensors");
    expect(isPostgresTupleLocatorRejection(message)).toBe(true);
    expect(isPostgresTupleLocatorRejection("ERROR: transparent decompression failed")).toBe(false);
    markRowIdLocatorUnsupportedForError("timescale", compressed, message);
    expect(rowIdLocatorUnsupported("timescale", compressed)).toBe(true);
    expect(rowIdLocatorUnsupported("timescale", heap)).toBe(false);
  });

  it("matches Hologres-style query-translation failures for locator variables", () => {
    const issue15066Error = "ERROR: Variable tableoid with absolute query level 0, varno 1, varattno -7 can't be found in query translation";
    expect(isPostgresTupleLocatorRejection(issue15066Error)).toBe(true);
    expect(isConnectionWidePostgresTupleLocatorRejection(issue15066Error)).toBe(true);
    expect(isPostgresTupleLocatorRejection("ERROR: Variable tableoid can't be found in query translation")).toBe(true);
    expect(isPostgresTupleLocatorRejection("ERROR: Variable ctid cannot be found in query translation")).toBe(true);
    // Storage-engine rejections stay per table rather than disabling the connection (#15071, #15865).
    expect(isConnectionWidePostgresTupleLocatorRejection('System column "xmin" is not supported for crunchy_lake_analytics table "dim_zip3"')).toBe(false);
  });

  it("marks Hologres query-translation failures connection-wide while keeping storage rejections per table (#15066, #15865)", () => {
    resetRowIdLocatorStateForTests();
    const tableA = rowIdLocatorTableKey("holo-1", "app", "public", undefined, "events");
    const tableB = rowIdLocatorTableKey("holo-1", "app", "public", undefined, "other_events");
    markRowIdLocatorUnsupportedForError("holo-1", tableA, "ERROR: Variable tableoid with absolute query level 0, varno 1, varattno -7 can't be found in query translation");
    expect(rowIdLocatorUnsupported("holo-1")).toBe(true);
    expect(rowIdLocatorUnsupported("holo-1", tableA)).toBe(true);
    expect(rowIdLocatorUnsupported("holo-1", tableB)).toBe(true);

    const duckdbTable = rowIdLocatorTableKey("polar-1", "app", "chat", undefined, "room_messages");
    const heapTable = rowIdLocatorTableKey("polar-1", "app", "chat", undefined, "heap_rows");
    markRowIdLocatorUnsupportedForError("polar-1", duckdbTable, 'System column "xmin" is not supported for crunchy_lake_analytics table "room_messages"');
    expect(rowIdLocatorUnsupported("polar-1")).toBe(false);
    expect(rowIdLocatorUnsupported("polar-1", duckdbTable)).toBe(true);
    expect(rowIdLocatorUnsupported("polar-1", heapTable)).toBe(false);

    const structuredErrorResult = {
      columns: ["Error"],
      rows: [["数据库返回了 SQL 错误（阶段：execute）。"]],
      affected_rows: 0,
      execution_time_ms: 1,
      execution_error: true,
      error: { detail: "ERROR: Variable tableoid with absolute query level 0, varno 1, varattno -7 can't be found in query translation" },
    } as unknown as QueryResult;
    expect(isConnectionWidePostgresTupleLocatorRejection(queryResultErrorText(structuredErrorResult))).toBe(true);
  });

  it("does not match permission failures, transport errors, or ordinary column errors", () => {
    expect(isPostgresTupleLocatorRejection("permission denied for table events")).toBe(false);
    expect(isPostgresTupleLocatorRejection("error trying to connect: tcp connect error: Connection refused")).toBe(false);
    expect(isPostgresTupleLocatorRejection('column "xmin" does not exist')).toBe(false);
    expect(isPostgresTupleLocatorRejection("")).toBe(false);
  });
});
