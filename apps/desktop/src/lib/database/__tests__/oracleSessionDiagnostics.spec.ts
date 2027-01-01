import { describe, expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";
import { readOracleBindSamples, captureOracleDiagnosticTarget, collectOracleSessionDiagnostics, oracleLongOperationProgress, OracleDiagnosticSessionChangedError, parseOracleCachedPlan } from "../oracleSessionDiagnostics";
import { emptySessionDiagnostics, mergeSessionDiagnostics, type SessionDiagnosticsSnapshot } from "../sessionDiagnostics";

const sqlId = "0123456789abc";
const session = { id: "17", serial: "8", instance: "2", container: "3", user: "APP'X", auditSession: "9007199254740993", logonTime: "2026-10-21 10:00:00" };
const live = { SQL_ID: sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "9007199254740995", SQL_EXEC_START: "2026-10-21T20:00:00", EVENT: "db file sequential read", WAIT_CLASS: "User I/O", STATE: "WAITING", SECONDS_IN_WAIT: "0", BLOCKING_INSTANCE: null, BLOCKING_SESSION: null };
const sqlText = "SELECT '中文😀' FROM DUAL";
const cursor = {
  SQL_ID: sqlId,
  CHILD_NUMBER: "1",
  CHILD_ADDRESS: "000000001234ABCD",
  FIRST_LOAD_TIME: "2026-10-21/19:50:00",
  PLAN_HASH: "9007199254740997",
  EXECUTIONS: "9007199254740999",
  ROWS_PROCESSED: "3",
  BUFFER_GETS: "0",
  DISK_READS: "0",
  ELAPSED_TIME: "1000",
  CPU_TIME: "400",
  USERS_EXECUTING: "2",
  SQL_TEXT: sqlText,
  SOURCE_LENGTH: String(sqlText.length),
};
const planRows = [
  { ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", OPTIONS: null, OBJECT_OWNER: null, OBJECT_NAME: null, OBJECT_TYPE: null, COST: "2", ESTIMATED_ROWS: "100", ACCESS_PREDICATES: null, FILTER_PREDICATES: null },
  { ID: "1", PARENT_ID: "0", OPERATION: "TABLE ACCESS", OPTIONS: "FULL", OBJECT_OWNER: "APP", OBJECT_NAME: "T", OBJECT_TYPE: "TABLE", COST: "2", ESTIMATED_ROWS: "100", ACCESS_PREDICATES: null, FILTER_PREDICATES: '"T"."X">1' },
];
const longop = {
  SID: "17",
  SERIAL_NUMBER: "8",
  INSTANCE_ID: "2",
  OPNAME: "Table Scan",
  TARGET: "APP.T",
  SOFAR: "9007199254740999",
  TOTALWORK: "18014398509481998",
  UNITS: "Blocks",
  START_TIME: "2026-10-21T20:00:00",
  LAST_UPDATE_TIME: "2026-10-21T20:01:00",
  ELAPSED_SECONDS: "60",
  TIME_REMAINING: "60",
  MESSAGE: "fixture",
  SQL_ID: sqlId,
  SQL_EXEC_ID: live.SQL_EXEC_ID,
  SQL_EXEC_START: live.SQL_EXEC_START,
};
function result(rows: Record<string, unknown>[], extra: Partial<QueryResult> = {}): QueryResult {
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return { columns, rows: rows.map((row) => columns.map((column) => row[column] as string | null)), affected_rows: 0, execution_time_ms: 1, ...extra };
}
type SessionRow = Record<string, unknown>;
function fixture(
  options: {
    rowError?: string;
    cursorError?: string;
    planError?: string;
    changedCursor?: boolean;
    sqlLength?: string;
    notCollected?: boolean;
    idle?: boolean;
    sqlSwitched?: boolean;
    liveSqlId?: string;
    sessionMissing?: boolean;
    sessionError?: string;
    sessionRow?: (read: number) => SessionRow | null;
    actualAfter?: SessionRow;
    longOpsRow?: (read: number) => SessionRow | null;
  } = {},
) {
  let sessionReads = 0,
    cursorReads = 0,
    longOpsReads = 0;
  const activeSqlId = options.liveSqlId ?? sqlId;
  const query = vi.fn(async (sql: string) => {
    if (sql.includes("PRODUCT_COMPONENT_VERSION")) return result([{ VERSION: "11.2.0.4.0" }]);
    if (sql.includes("FROM GV$SESSION_LONGOPS")) {
      longOpsReads++;
      if (options.longOpsRow) {
        const row = options.longOpsRow(longOpsReads);
        return result(row ? [row] : []);
      }
      return result([longop]);
    }
    if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) {
      if (options.rowError) throw new Error(options.rowError);
      return result([{ STARTS: options.notCollected ? "0" : "2", OUTPUT_ROWS: "9" }]);
    }
    if (sql.includes("FROM GV$SQL_PLAN p")) {
      if (options.planError) throw new Error(options.planError);
      return result(planRows);
    }
    if (sql.includes("FROM GV$SESSION s")) {
      sessionReads++;
      if (options.sessionError) throw new Error(options.sessionError);
      if (options.sessionRow) {
        const row = options.sessionRow(sessionReads);
        return result(row ? [row] : []);
      }
      if (options.sessionMissing) return result([]);
      if (options.actualAfter && sessionReads > 1) {
        const actual = { ...session, ...live, SQL_ID: activeSqlId, ...options.actualAfter };
        const matches =
          sql.includes(`s.SID=${actual.id}`) &&
          sql.includes(`s.SERIAL#=${actual.serial}`) &&
          sql.includes(`s.INST_ID=${actual.instance}`) &&
          sql.includes(`s.CON_ID=${actual.container}`) &&
          sql.includes(`s.USERNAME='${String(actual.user).replaceAll("'", "''")}'`) &&
          sql.includes(`s.AUDSID=${actual.auditSession}`) &&
          sql.includes(`TO_CHAR(s.LOGON_TIME,'YYYY-MM-DD HH24:MI:SS')='${String(actual.logonTime)}'`);
        if (!matches) return result([]);
        return result([
          {
            SQL_ID: actual.SQL_ID ?? null,
            CHILD_NUMBER: actual.CHILD_NUMBER ?? null,
            SQL_EXEC_ID: actual.SQL_EXEC_ID ?? null,
            SQL_EXEC_START: actual.SQL_EXEC_START ?? null,
            EVENT: live.EVENT,
            WAIT_CLASS: live.WAIT_CLASS,
            STATE: live.STATE,
            SECONDS_IN_WAIT: live.SECONDS_IN_WAIT,
            BLOCKING_INSTANCE: live.BLOCKING_INSTANCE,
            BLOCKING_SESSION: live.BLOCKING_SESSION,
          },
        ]);
      }
      return result([{ ...live, SQL_ID: activeSqlId, ...(options.idle ? { SQL_ID: null, CHILD_NUMBER: null, SQL_EXEC_ID: null, SQL_EXEC_START: null } : {}), ...(options.sqlSwitched && sessionReads > 1 ? { SQL_ID: "fedcba9876543" } : {}) }]);
    }
    if (sql.includes("FROM GV$SQL_BIND_CAPTURE b")) return result([{ POSITION: 1, NAME: ":n", WAS_CAPTURED: "YES", VALUE_STRING: "sample" }]);
    if (sql.includes("FROM GV$SQL s")) {
      cursorReads++;
      if (options.cursorError) throw new Error(options.cursorError);
      const queriedSqlId = sql.match(/SQL_ID='([a-z0-9]+)'/)?.[1] ?? activeSqlId;
      return result([{ ...cursor, SQL_ID: queriedSqlId, ...(options.changedCursor && cursorReads > 2 ? { FIRST_LOAD_TIME: "new-generation" } : {}), ...(options.sqlLength ? { SOURCE_LENGTH: options.sqlLength } : {}) }]);
    }
    throw new Error(`Unexpected diagnostic query: ${sql}`);
  });
  const reader = { query, readCell: vi.fn(async (value: QueryResult, row: number, column: number) => String(value.rows[row]?.[column] ?? "")), stop: vi.fn(), close: vi.fn(), closed: Promise.resolve(), cleanupError: undefined };
  const state = { value: emptySessionDiagnostics("oracle") as SessionDiagnosticsSnapshot };
  return {
    reader,
    query,
    get snapshot() {
      return state.value;
    },
    publish: (patch: Partial<SessionDiagnosticsSnapshot>) => {
      state.value = mergeSessionDiagnostics(state.value, patch);
    },
  };
}

describe("Oracle session-linked diagnostics", () => {
  it("does not attach a new SQL to an idle row selected before that SQL began", async () => {
    const f = fixture();
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId: "" }, 19, f.reader);
    expect(target).toMatchObject({ sqlId: "", sqlSnapshotChanged: true });
    expect(f.query).toHaveBeenCalledOnce();
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.stale).toBe(true);
    expect(f.snapshot.sqlChanged).toBe(true);
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.waits?.data?.rows[0]?.[0]).toBe("current_wait");
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL s"))).toBe(false);
  });

  it("keeps session-level diagnostics when another SQL replaced the selected row SQL", async () => {
    const nextSqlId = "fedcba9876543";
    const f = fixture({ liveSqlId: nextSqlId });
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader);
    expect(target).toMatchObject({ sqlId, sqlSnapshotChanged: true, childNumber: "", sqlExecId: "" });
    expect(target.cursor).toBeUndefined();
    expect(f.query).toHaveBeenCalledOnce();
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.stale).toBe(true);
    expect(f.snapshot.sqlChanged).toBe(true);
    expect(f.snapshot.identity).toMatchObject({ sqlId });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL s") || sql.includes("FROM GV$SQL_PLAN"))).toBe(false);
  });

  it("does not return SQL data for a selected SQL when the session is now idle", async () => {
    const f = fixture({ idle: true });
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader);
    expect(target).toMatchObject({ sqlId, sqlSnapshotChanged: true });
    expect(f.query).toHaveBeenCalledOnce();
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sqlChanged).toBe(true);
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL s"))).toBe(false);
  });

  it("rejects the diagnosis with a session-changed error when the selected session identity no longer matches", async () => {
    const f = fixture({ sessionMissing: true });
    await expect(captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader)).rejects.toBeInstanceOf(OracleDiagnosticSessionChangedError);
    expect(f.query).toHaveBeenCalledOnce();
  });

  it("explicitly captures the latest SQL when asked to diagnose it", async () => {
    const nextSqlId = "fedcba9876543";
    const f = fixture({ liveSqlId: nextSqlId });
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader, "latest");
    expect(target).toMatchObject({ sqlId: nextSqlId, sqlSnapshotChanged: false, childNumber: live.CHILD_NUMBER, sqlExecId: live.SQL_EXEC_ID });
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sqlChanged).toBe(false);
    expect(f.snapshot.stale).toBe(false);
    expect(f.snapshot.identity).toMatchObject({ sqlId: nextSqlId });
    expect(f.snapshot.sql).toMatchObject({ state: "ready", data: { text: sqlText } });
    expect(f.query.mock.calls.some(([sql]) => sql.includes(nextSqlId))).toBe(true);
  });

  it("keeps RAC/container/child identity and separates estimated rows from real cumulative counters", async () => {
    const f = fixture();
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sql).toMatchObject({ state: "ready", data: { text: sqlText, completeness: "complete" } });
    expect(f.snapshot.sqlChanged).toBe(false);
    expect(f.snapshot.stale).toBe(false);
    expect(f.snapshot.identity).toMatchObject({ instance: "2", container: "3", childNumber: "1", sqlExecId: live.SQL_EXEC_ID });
    expect(f.snapshot.plan?.data?.plan.nodes[0]?.rows).toBe("100");
    expect(f.snapshot.metrics?.data).toContainEqual(expect.objectContaining({ name: "executions", value: cursor.EXECUTIONS, scope: "cursor_cumulative" }));
    expect(f.snapshot.metrics?.data).toContainEqual(expect.objectContaining({ name: "root_output_rows", value: "9", scope: "cursor_cumulative" }));
    const query = f.query.mock.calls.find(([sql]) => sql.includes("FROM GV$SQL_PLAN p"))?.[0] ?? "";
    expect(query).toContain("p.INST_ID=2 AND p.CON_ID=3");
    expect(query).toContain("p.CHILD_NUMBER=1");
    expect(query).toContain("RAWTOHEX(p.CHILD_ADDRESS)='000000001234ABCD'");
    expect(f.query.mock.calls.some(([sql]) => /USERS_EXECUTING\s*=\s*0|DISPLAY_CURSOR|EXPLAIN PLAN FOR/.test(sql))).toBe(false);
  });

  it("keeps Oracle 11g queries free of container columns and safely scopes full session identity", async () => {
    const f = fixture();
    const target = await captureOracleDiagnosticTarget({ ...session, container: "0" }, undefined, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(target.legacy).toBe(true);
    expect(f.query.mock.calls.every(([sql]) => !sql.includes("CON_ID"))).toBe(true);
    const query = f.query.mock.calls.find(([sql]) => sql.includes("FROM GV$SESSION s"))?.[0] ?? "";
    expect(query).toContain(`s.AUDSID=${session.auditSession}`);
    expect(query).toContain("s.USERNAME='APP''X'");
    expect(query).toContain("s.SERIAL#=8 AND s.INST_ID=2");
  });

  it("does not relabel a length-mismatched SQL prefix as complete", async () => {
    const f = fixture({ sqlLength: "999999" });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sql).toMatchObject({ state: "ready", incomplete: true, data: { completeness: "fragment" } });
    expect(f.snapshot.metrics?.state).toBe("ready");
  });

  it("keeps counters available when SQL snapshot materialization fails", async () => {
    const f = fixture();
    f.reader.readCell.mockRejectedValue(new Error("LOB snapshot expired"));
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sql).toMatchObject({ incomplete: true, error: expect.stringContaining("expired"), data: { completeness: "fragment" } });
    expect(f.snapshot.metrics?.state).toBe("ready");
  });

  it("retains ordinary cursor counters beside a row-source permission failure", async () => {
    const f = fixture({ rowError: "ORA-01031: insufficient privileges" });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.metrics).toMatchObject({ state: "ready", reason: "permission_denied", error: expect.stringContaining("ORA-01031") });
    expect(f.snapshot.metrics?.data?.length).toBe(10);
  });

  it("does not replace uncollected root output rows with optimizer cardinality", async () => {
    const f = fixture({ notCollected: true });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.metrics?.data).toContainEqual(expect.objectContaining({ name: "root_output_rows", value: null }));
    expect(f.snapshot.metrics?.reason).toBe("not_collected");
  });

  it("rejects a replacement cursor generation while keeping independent session waits", async () => {
    const f = fixture({ changedCursor: true });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.waits?.state).toBe("ready");
  });

  it("keeps session-level diagnostics and invalidates the SQL snapshot when the session moves to another SQL", async () => {
    const f = fixture({ sqlSwitched: true });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    expect(target.cursor).toBeDefined();
    const captureCursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.stale).toBe(true);
    expect(f.snapshot.sqlChanged).toBe(true);
    expect(f.snapshot.sessionChanged).toBe(false);
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.waits?.data?.rows[0]?.[0]).toBe("current_wait");
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.sql?.data).toBeUndefined();
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan?.data).toBeUndefined();
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics?.data).toBeUndefined();
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(captureCursorReads);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL"))).toBe(false);
  });

  it.each([
    ["CHILD_NUMBER", { CHILD_NUMBER: "2" }],
    ["SQL_EXEC_ID", { SQL_EXEC_ID: "9007199254740999" }],
    ["SQL_EXEC_START", { SQL_EXEC_START: "2026-10-21T20:00:01" }],
  ] as const)("invalidates the SQL snapshot when only %s changes after capture", async (_field, change) => {
    const f = fixture({ actualAfter: change });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    expect(target.cursor).toBeDefined();
    const captureCursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: true, sessionChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(captureCursorReads);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL"))).toBe(false);
  });

  it("does not bind a new execution of the same SQL_ID after capture", async () => {
    const f = fixture({ actualAfter: { SQL_EXEC_ID: "9007199254740999", SQL_EXEC_START: "2026-10-21T20:00:01" } });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(target).toMatchObject({ sqlId, childNumber: "1", sqlExecId: live.SQL_EXEC_ID });
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: true });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
  });

  it("does not return SQL data after a captured SQL becomes empty", async () => {
    const f = fixture({ actualAfter: { SQL_ID: null, CHILD_NUMBER: null, SQL_EXEC_ID: null, SQL_EXEC_START: null } });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    const captureCursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: true, sessionChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(captureCursorReads);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL"))).toBe(false);
  });

  it("discards previously displayed SQL-level data when a later refresh detects a SQL change", async () => {
    const f = fixture({
      sessionRow: (read) => (read <= 3 ? live : { ...live, SQL_ID: "fedcba9876543" }),
    });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.sql).toMatchObject({ state: "ready", data: { text: sqlText } });
    expect(f.snapshot.plan?.data?.binding).toBe("cursor");
    expect(f.snapshot.metrics?.data?.length).toBeGreaterThan(0);
    expect(f.snapshot.waits?.state).toBe("ready");
    const cursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    const planReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL_PLAN")).length;
    const rowReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")).length;

    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: true, sessionChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.sql?.data).toBeUndefined();
    expect(f.snapshot.sql?.dataSampledAt).toBeUndefined();
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan?.data).toBeUndefined();
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics?.data).toBeUndefined();
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(cursorReads);
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL_PLAN")).length).toBe(planReads);
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")).length).toBe(rowReads);
  });

  it("does not issue SQL-level queries on repeated refresh after a SQL change", async () => {
    const f = fixture({ actualAfter: { SQL_ID: "fedcba9876543", CHILD_NUMBER: "", SQL_EXEC_ID: "", SQL_EXEC_START: "" } });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    const sqlLevel = () => f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s") || sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")).length;
    const afterFirst = sqlLevel();
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(sqlLevel()).toBe(afterFirst);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: true });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
  });

  it("invalidates the SQL snapshot when the session switches SQL while long operations are sampled", async () => {
    const f = fixture({
      sessionRow: (read) => (read === 1 || read === 2 ? live : { ...live, SQL_ID: "fedcba9876543", SQL_EXEC_ID: "9007199254740999" }),
    });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SESSION_LONGOPS"))).toBe(true);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: true, sessionChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "ready" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations?.data).toBeUndefined();
  });

  it("stops the diagnosis without reading cached cursors when the captured session disappears", async () => {
    const f = fixture({ sessionRow: (read) => (read === 1 ? live : null) });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    expect(target.cursor).toBeDefined();
    const captureCursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(captureCursorReads);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL") || sql.includes("FROM GV$SESSION_LONGOPS"))).toBe(false);
  });

  it.each([
    ["SERIAL#", { serial: "9" }],
    ["AUDSID", { auditSession: "9007199254740994" }],
    ["LOGON_TIME", { logonTime: "2026-10-21 10:00:01" }],
    ["USERNAME", { user: "OTHER'X" }],
  ] as const)("rejects a captured session whose %s changed while its cursor remains cached", async (_field, change) => {
    const f = fixture({ actualAfter: change });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    expect(target.cursor).toBeDefined();
    const captureCursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(captureCursorReads);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL") || sql.includes("FROM GV$SESSION_LONGOPS"))).toBe(false);
  });

  it("prioritizes a lost session identity over an earlier SQL snapshot change", async () => {
    const f = fixture({
      liveSqlId: "fedcba9876543",
      sessionRow: (read) => (read === 1 ? { ...live, SQL_ID: "fedcba9876543" } : null),
    });
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader);
    expect(target.sqlSnapshotChanged).toBe(true);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.snapshot.longOperations).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL s") || sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SESSION_LONGOPS"))).toBe(false);
  });

  it("clears an earlier SQL snapshot change flag when the session read fails", async () => {
    const f = fixture({ liveSqlId: "fedcba9876543" });
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader);
    expect(target.sqlSnapshotChanged).toBe(true);
    const original = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM GV$SESSION s")) throw new Error("ORA-01031: insufficient privileges");
      return original(sql);
    });
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: false, sessionChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "unavailable", reason: "permission_denied" });
  });

  it("reports an unreadable session as a read failure instead of a confirmed SQL switch", async () => {
    const f = fixture({ sessionRow: (read) => (read === 1 ? live : null) });
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    const captureCursorReads = f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length;
    const original = f.query.getMockImplementation()!;
    f.query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM GV$SESSION s")) throw new Error("ORA-01031: insufficient privileges");
      return original(sql);
    });
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot).toMatchObject({ stale: true, sqlChanged: false, sessionChanged: false });
    expect(f.snapshot.waits).toMatchObject({ state: "unavailable", reason: "permission_denied" });
    expect(f.snapshot.sql).toMatchObject({ state: "unavailable", reason: "permission_denied" });
    expect(f.snapshot.plan).toMatchObject({ state: "unavailable", reason: "permission_denied" });
    expect(f.snapshot.metrics).toMatchObject({ state: "unavailable", reason: "permission_denied" });
    expect(f.snapshot.longOperations).toMatchObject({ state: "unavailable", reason: "permission_denied" });
    expect(f.query.mock.calls.filter(([sql]) => sql.includes("FROM GV$SQL s")).length).toBe(captureCursorReads);
    expect(f.query.mock.calls.some(([sql]) => sql.includes("FROM GV$SQL_PLAN") || sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL") || sql.includes("FROM GV$SESSION_LONGOPS"))).toBe(false);
  });

  it("labels long operations as execution-bound only with the complete execution identity", async () => {
    const f = fixture();
    const target = await captureOracleDiagnosticTarget(session, 19, f.reader);
    await collectOracleSessionDiagnostics(target, f.reader, f.publish);
    expect(f.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("execution");
    expect(f.snapshot.longOperations?.data?.rows[0]?.at(-1)).toBe("50");
    const g = fixture({ idle: true });
    const idle = await captureOracleDiagnosticTarget(session, 19, g.reader);
    await collectOracleSessionDiagnostics(idle, g.reader, g.publish);
    expect(g.snapshot.sql?.reason).toBe("not_collected");
    expect(g.snapshot.longOperations?.data?.rows[0]?.[0]).toBe("session_sample");
    expect(g.query.mock.calls.some(([sql]) => sql.includes("PREV_SQL_ID"))).toBe(false);
  });

  it("uses progress units conservatively and keeps big counters out of floating-point arithmetic", () => {
    expect(oracleLongOperationProgress("1", "3", "Rows")).toBe("33.3");
    expect(oracleLongOperationProgress("9007199254740999", "18014398509481998", "Blocks")).toBe("50");
    expect(oracleLongOperationProgress("100", "0", "Blocks")).toBeNull();
    expect(oracleLongOperationProgress("10", "20", "")).toBeNull();
    expect(oracleLongOperationProgress("1.5", "20", "Blocks")).toBeNull();
  });

  it("keeps malformed or disconnected plans as raw Oracle evidence", () => {
    expect(parseOracleCachedPlan(result(planRows)).plan.nodes[0]?.children[0]?.relation).toBe("APP.T");
    expect(parseOracleCachedPlan(result([{ ...planRows[1], PARENT_ID: "99" }])).incomplete).toBe(true);
    expect(parseOracleCachedPlan(result([planRows[0], { ...planRows[1], PARENT_ID: "1" }])).plan.nodes).toEqual([]);
    expect(parseOracleCachedPlan(result(planRows, { has_more: true })).plan.databaseType).toBe("oracle");
    expect(parseOracleCachedPlan(result(planRows, { has_more: true })).plan.nodes).toEqual([]);
    expect(parseOracleCachedPlan(result([]))).toMatchObject({ incomplete: false, plan: { databaseType: "oracle", nodes: [] } });
    for (const row of [
      { ...planRows[0], ID: null },
      { ...planRows[1], PARENT_ID: "invalid" },
    ]) {
      const raw = result([row]);
      expect(parseOracleCachedPlan(raw)).toMatchObject({ incomplete: true, plan: { databaseType: "oracle", raw, nodes: [] } });
    }
  });
});

describe("Oracle historical bind samples", () => {
  it.each([11, 19])("scopes a read to the selected child, generation and instance on Oracle %d", async (major) => {
    const f = fixture();
    const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, major, f.reader);
    const samples = await readOracleBindSamples(target, f.reader);
    expect(samples.data?.rows[0]).toEqual([1, ":n", "YES", "sample"]);
    const sql = f.query.mock.calls.find(([query]) => query.includes("GV$SQL_BIND_CAPTURE"))![0];
    expect(sql.startsWith("SELECT ")).toBe(true);
    for (const part of ["s.INST_ID=2", "b.INST_ID=s.INST_ID", "b.CHILD_ADDRESS=s.CHILD_ADDRESS", "b.HASH_VALUE=s.HASH_VALUE", "s.CHILD_NUMBER=1", "s.SQL_ID='0123456789abc'", "RAWTOHEX(s.CHILD_ADDRESS)='000000001234ABCD'", "s.FIRST_LOAD_TIME='2026-10-21/19:50:00'"]) expect(sql).toContain(part);
    expect(sql.includes("CON_ID")).toBe(major >= 12);
    if (major >= 12) expect(sql).toContain("b.CON_ID=s.CON_ID");
  });
  it("never queries binds for a switched session and drops results on cursor replacement", async () => {
    for (const options of [{ sqlSwitched: true }, { changedCursor: true }, { sessionRow: (read: number) => (read > 2 ? null : live) }]) {
      const f = fixture(options);
      const target = await captureOracleDiagnosticTarget({ ...session, sqlId }, 19, f.reader);
      const samples = await readOracleBindSamples(target, f.reader);
      expect(samples.reason).toBe("target_changed");
      expect(samples.data).toBeUndefined();
      if ("sqlSwitched" in options) expect(f.query.mock.calls.some(([query]) => query.includes("GV$SQL_BIND_CAPTURE"))).toBe(false);
    }
  });
});
