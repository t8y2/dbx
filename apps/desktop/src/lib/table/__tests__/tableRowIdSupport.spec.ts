import { beforeEach, describe, expect, it } from "vitest";
import {
  captureRowIdLocatorScope,
  isPostgresTupleLocatorRejection,
  markRowIdLocatorSupported,
  markRowIdLocatorUnsupported,
  resetRowIdLocatorStateForTests,
  rowIdLocatorTableKey,
  rowIdLocatorUnsupported,
  shouldKeepRowIdLocatorDisabled,
  shouldRetryWithoutRowIdLocator,
} from "@/lib/table/tableRowIdSupport";
import type { ConnectionConfig, QueryResult } from "@/types/database";

const locatorSql = `SELECT tableoid::text || ':' || ctid::text || ':' || xmin::text AS "__DBX_ROWID", * FROM "public"."events" LIMIT 200;`;
const plainSql = `SELECT * FROM "public"."events" LIMIT 200;`;
const scope = (connectionId: string) => captureRowIdLocatorScope({ getConfig: (id) => ({ id, db_type: "postgres" }) as ConnectionConfig, connectionStateRevision: () => 0 }, connectionId);

function resultOf(executionError: boolean, message = "System column tableoid is not supported"): QueryResult {
  return { columns: ["id"], rows: executionError ? [[message]] : [[1]], affected_rows: 0, execution_time_ms: 1, execution_error: executionError } as unknown as QueryResult;
}

describe("tableRowIdSupport", () => {
  beforeEach(() => {
    resetRowIdLocatorStateForTests();
  });

  it("only retries when the engine explicitly rejects the locator", () => {
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(true))).toBe(true);
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(true, "connection reset by peer"))).toBe(false);
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(true, "permission denied for table events"))).toBe(false);
  });

  it("does not retry successful loads, plain SQL, or missing results", () => {
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(false))).toBe(false);
    expect(shouldRetryWithoutRowIdLocator(plainSql, resultOf(true))).toBe(false);
    expect(shouldRetryWithoutRowIdLocator(locatorSql, undefined)).toBe(false);
  });

  it("still retries an already-issued locator query after another request disables the connection", () => {
    markRowIdLocatorUnsupported(scope("conn-1"));
    expect(shouldRetryWithoutRowIdLocator(locatorSql, resultOf(true))).toBe(true);
  });

  it("keeps the flag only after a successful fallback and restores it on a failed one", () => {
    markRowIdLocatorUnsupported(scope("conn-1"));
    expect(shouldKeepRowIdLocatorDisabled(resultOf(false))).toBe(true);
    expect(shouldKeepRowIdLocatorDisabled(resultOf(true))).toBe(false);
    expect(shouldKeepRowIdLocatorDisabled(undefined)).toBe(false);

    markRowIdLocatorSupported(scope("conn-1"));
    expect(rowIdLocatorUnsupported(scope("conn-1"))).toBe(false);
  });

  it("tracks unsupported connections independently", () => {
    markRowIdLocatorUnsupported(scope("conn-1"));
    expect(rowIdLocatorUnsupported(scope("conn-1"))).toBe(true);
    expect(rowIdLocatorUnsupported(scope("conn-2"))).toBe(false);
  });

  it("scopes a table mark to that table only (#15865)", () => {
    const duckdbTable = rowIdLocatorTableKey("conn-1", "app", "chat", undefined, "room_messages");
    const heapTable = rowIdLocatorTableKey("conn-1", "app", "translate", undefined, "strings");
    markRowIdLocatorUnsupported(scope("conn-1"), duckdbTable);
    expect(rowIdLocatorUnsupported(scope("conn-1"), duckdbTable)).toBe(true);
    // The heap table on the same connection keeps its locator.
    expect(rowIdLocatorUnsupported(scope("conn-1"), heapTable)).toBe(false);
    expect(rowIdLocatorUnsupported(scope("conn-1"))).toBe(false);

    markRowIdLocatorSupported(scope("conn-1"), duckdbTable);
    expect(rowIdLocatorUnsupported(scope("conn-1"), duckdbTable)).toBe(false);
  });

  it("lets a connection-wide mark cover every table", () => {
    const table = rowIdLocatorTableKey("conn-1", "app", "chat", undefined, "room_messages");
    markRowIdLocatorUnsupported(scope("conn-1"));
    expect(rowIdLocatorUnsupported(scope("conn-1"), table)).toBe(true);
  });

  it("keeps the new session's table marks when an old retry finishes late", () => {
    let revision = 0;
    const store = { getConfig: (id: string) => ({ id, db_type: "postgres" }) as ConnectionConfig, connectionStateRevision: () => revision };
    const oldScope = captureRowIdLocatorScope(store, "conn-1");
    markRowIdLocatorUnsupported(oldScope);

    revision += 1;
    const currentScope = captureRowIdLocatorScope(store, "conn-1");
    const table = rowIdLocatorTableKey("conn-1", "app", "chat", undefined, "room_messages");
    expect(rowIdLocatorUnsupported(currentScope, table)).toBe(false);
    markRowIdLocatorUnsupported(currentScope, table);
    markRowIdLocatorUnsupported(oldScope);
    expect(rowIdLocatorUnsupported(currentScope, table)).toBe(true);
    expect(rowIdLocatorUnsupported(currentScope)).toBe(false);
  });
});

describe("isPostgresTupleLocatorRejection", () => {
  it("matches explicit system-column rejections from PostgreSQL-compatible engines", () => {
    // Exact wording reported by Crunchy bridge for external tables (#15071).
    expect(isPostgresTupleLocatorRejection('System column "xmin" is not supported for crunchy_lake_analytics table "dim_zip3"')).toBe(true);
    expect(isPostgresTupleLocatorRejection("System column tableoid is not supported for foreign table ft_events")).toBe(true);
    expect(isPostgresTupleLocatorRejection("ERROR: System column 'ctid' is not supported for iceberg DIM_ZIP3")).toBe(true);
  });

  it("matches Hologres-style query-translation failures for locator variables", () => {
    expect(isPostgresTupleLocatorRejection("ERROR: Variable tableoid can't be found in query translation")).toBe(true);
    expect(isPostgresTupleLocatorRejection("ERROR: Variable ctid can't be found in query translation")).toBe(true);
  });

  it("does not match permission failures, transport errors, or ordinary column errors", () => {
    expect(isPostgresTupleLocatorRejection("permission denied for table events")).toBe(false);
    expect(isPostgresTupleLocatorRejection("error trying to connect: tcp connect error: Connection refused")).toBe(false);
    expect(isPostgresTupleLocatorRejection('column "xmin" does not exist')).toBe(false);
    expect(isPostgresTupleLocatorRejection("")).toBe(false);
  });
});
