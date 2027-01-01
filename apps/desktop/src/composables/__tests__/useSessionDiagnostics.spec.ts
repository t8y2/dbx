import { effectScope, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";
import { useSessionDiagnostics, type SessionDiagnosticsContext } from "../useSessionDiagnostics";

const api = vi.hoisted(() => ({ executeQuery: vi.fn(), cancelQuery: vi.fn(), closeClientConnectionSession: vi.fn(), readLargeValueChunk: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

const scopes: ReturnType<typeof effectScope>[] = [];
const sqlId = "0123456789abc";
function result(row: Record<string, unknown>): QueryResult {
  return { columns: Object.keys(row), rows: [Object.values(row) as string[]], affected_rows: 0, execution_time_ms: 1 };
}
function context(connectionId = "oracle"): SessionDiagnosticsContext {
  return {
    connection: { id: connectionId, name: connectionId, db_type: "oracle", host: "localhost", port: 1521, username: "APP" },
    database: "",
    engine: "oracle",
    versionMajor: 19,
    row: { id: "17", serial: "8", instance: "1", container: "3", user: "APP", auditSession: "99", logonTime: "2026-10-21 10:00:00", sqlId },
  };
}
function start(value = context()) {
  const current = ref(value),
    scope = effectScope();
  scopes.push(scope);
  const diagnostics = scope.run(() => useSessionDiagnostics(current))!;
  return { current, diagnostics, scope };
}
beforeEach(() => {
  vi.useRealTimers();
  api.cancelQuery.mockReset().mockResolvedValue(true);
  api.closeClientConnectionSession.mockReset().mockResolvedValue(true);
  api.readLargeValueChunk.mockReset();
  api.executeQuery.mockReset().mockImplementation(async (connectionId: string, _db: string, sql: string) => {
    if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
    if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
    if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
    if (sql.includes("FROM GV$SESSION s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
    if (sql.includes("FROM GV$SQL_BIND_CAPTURE b")) return result({ NAME: ":code", VALUE_STRING: "sample" });
    if (sql.includes("FROM GV$SQL s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: connectionId, SOURCE_LENGTH: String(connectionId.length), EXECUTIONS: "2" });
    throw new Error("Unexpected query");
  });
});
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  vi.useRealTimers();
});

describe("session diagnostic sampling lifecycle", () => {
  it("samples the full workflow and closes its own session, keeping engine and captured identity", async () => {
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("oracle");
    expect(diagnostics.snapshot.value.plan.data?.binding).toBe("cursor");
    expect(diagnostics.snapshot.value.metrics.data?.some((value) => value.scope === "cursor_cumulative")).toBe(true);
    expect(diagnostics.snapshot.value.longOperations.state).toBe("empty");
    expect(diagnostics.snapshot.value.startedAt).toBeTruthy();
    expect(diagnostics.snapshot.value.finishedAt).toBeTruthy();
    await vi.waitFor(() => expect(api.closeClientConnectionSession).toHaveBeenCalledOnce());
  });

  it("stops busy locally and ignores a capture result that arrives after a connection switch", async () => {
    let finish!: (value: QueryResult) => void;
    api.executeQuery.mockImplementationOnce(
      () =>
        new Promise<QueryResult>((resolve) => {
          finish = resolve;
        }),
    );
    api.cancelQuery.mockReturnValue(new Promise(() => {}));
    const { current, diagnostics } = start(context("first"));
    expect(diagnostics.busy.value).toBe(true);
    current.value = context("second");
    expect(diagnostics.busy.value).toBe(false);
    expect(diagnostics.snapshot.value.sql.data).toBeUndefined();
    expect(api.executeQuery.mock.calls.some(([id]) => id === "second")).toBe(false);
    await diagnostics.refresh();
    await vi.waitFor(() => expect(diagnostics.snapshot.value.sql.data?.text).toBe("second"));
    finish(result({ SQL_ID: "fedcba9876543", CHILD_NUMBER: "9" }));
    await Promise.resolve();
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("second");
    expect(api.executeQuery.mock.calls.filter(([id]) => id === "first")).toHaveLength(1);
    expect(api.cancelQuery).toHaveBeenCalledWith(api.executeQuery.mock.calls[0]?.[4]);
  });

  it("preserves verified data with its original data timestamp when a refresh loses permission", async () => {
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    const original = diagnostics.snapshot.value.sql.dataSampledAt;
    const originalQuery = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation(async (...args) => {
      if (String(args[2]).includes("FROM GV$SQL s")) throw new Error("ORA-01031: insufficient privileges");
      return originalQuery(...args);
    });
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "permission_denied", dataSampledAt: original, data: { text: "oracle" } });
    expect(diagnostics.snapshot.value.waits.state).toBe("ready");
  });

  it("stops reading without discarding already verified sections", async () => {
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    const originalQuery = api.executeQuery.getMockImplementation()!;
    api.executeQuery.mockImplementation((...args) => (String(args[2]).includes("FROM GV$SQL_PLAN p") ? new Promise(() => {}) : originalQuery(...args)));
    void diagnostics.refresh();
    await vi.waitFor(() => expect(diagnostics.snapshot.value.sql.state).toBe("ready"));
    diagnostics.stop();
    expect(diagnostics.busy.value).toBe(false);
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("oracle");
    expect(diagnostics.snapshot.value.plan.state).toBe("cancelled");
    expect(diagnostics.snapshot.value.interrupted).toBe("cancelled");
    expect(diagnostics.snapshot.value.plan.data?.binding).toBe("cursor");
  });

  it("reports an asynchronous session-cleanup failure without replacing collected evidence", async () => {
    api.closeClientConnectionSession.mockRejectedValue(new Error("fixture cleanup failure"));
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.cleanupFailed.value).toBe(true));
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("oracle");
  });

  it("invalidates an in-flight sample when disposed and sends no later queries", async () => {
    api.executeQuery.mockReturnValue(new Promise(() => {}));
    const { diagnostics, scope } = start();
    scope.stop();
    expect(diagnostics.busy.value).toBe(false);
    await Promise.resolve();
    expect(api.executeQuery).toHaveBeenCalledOnce();
    expect(api.cancelQuery).toHaveBeenCalledOnce();
  });

  it("keeps the original SQL snapshot on refresh and switches only when latest SQL is requested", async () => {
    const live = { sqlId, childNumber: "1", sqlExecId: "2", sqlExecStart: "2026-10-21T20:00:00", active: true };
    const cursors = new Map([
      [sqlId, { childNumber: "1", execId: "2", execStart: "2026-10-21T20:00:00", firstLoad: "2026-10-21/19:00:00", text: "original sql" }],
      ["fedcba9876543", { childNumber: "1", execId: "3", execStart: "2026-10-21T20:05:00", firstLoad: "2026-10-21/19:05:00", text: "latest sql" }],
    ]);
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (!live.active) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: live.sqlId, CHILD_NUMBER: live.childNumber, SQL_EXEC_ID: live.sqlExecId, SQL_EXEC_START: live.sqlExecStart, STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) {
        const queriedSqlId = sql.match(/SQL_ID='([a-z0-9]+)'/)?.[1] ?? live.sqlId;
        const cursor = cursors.get(queriedSqlId);
        if (!cursor) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: queriedSqlId, CHILD_NUMBER: cursor.childNumber, CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: cursor.firstLoad, PLAN_HASH: "9", SQL_TEXT: cursor.text, SOURCE_LENGTH: String(cursor.text.length), EXECUTIONS: "2" });
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const cursorQueries = () => api.executeQuery.mock.calls.filter(([, , sql]) => String(sql).includes("FROM GV$SQL s")).length;
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: false, stale: false });
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("original sql");

    live.sqlId = "fedcba9876543";
    live.sqlExecId = "3";
    live.sqlExecStart = "2026-10-21T20:05:00";
    const beforeRefresh = cursorQueries();
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe(sqlId);
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: true, stale: true, sessionChanged: false });
    expect(diagnostics.snapshot.value.waits).toMatchObject({ state: "ready" });
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(diagnostics.snapshot.value.sql.data).toBeUndefined();
    expect(cursorQueries()).toBe(beforeRefresh);

    await diagnostics.refresh();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe(sqlId);
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(cursorQueries()).toBe(beforeRefresh);

    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: false, stale: false });
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");
    expect(diagnostics.snapshot.value.waits.state).toBe("ready");
  });

  it("marks the SQL snapshot changed without binding the live SQL for a stale selected row", async () => {
    const nextSqlId = "fedcba9876543";
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SESSION s")) return result({ SQL_ID: nextSqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      if (sql.includes("FROM GV$SQL s")) return result({ SQL_ID: nextSqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: "latest sql", SOURCE_LENGTH: "10", EXECUTIONS: "2" });
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL") || sql.includes("FROM GV$SQL_PLAN p")) throw new Error(`Unexpected SQL-level query: ${sql}`);
      throw new Error(`Unexpected query: ${sql}`);
    });
    const selected = context();
    selected.row = { ...selected.row, sqlId: "" };
    const { diagnostics } = start(selected);
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: true, stale: true });
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("");
    expect(diagnostics.snapshot.value.waits.state).toBe("ready");
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(api.executeQuery.mock.calls.some(([, , sql]) => String(sql).includes("FROM GV$SQL s"))).toBe(false);

    await diagnostics.refresh();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("");
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(api.executeQuery.mock.calls.some(([, , sql]) => String(sql).includes("FROM GV$SQL s"))).toBe(false);

    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe(nextSqlId);
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: false, stale: false });
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");
  });

  it("ignores repeated refresh and latest requests while a diagnosis is running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    const base = api.executeQuery.getMockImplementation()!;
    let gated = 0;
    api.executeQuery.mockImplementation(async (...args) => {
      if (String(args[2]).includes("FROM GV$SESSION s")) {
        gated++;
        await gate;
      }
      return base(...args);
    });
    const first = diagnostics.refresh();
    await diagnostics.refresh();
    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.busy.value).toBe(true);
    expect(gated).toBe(1);
    release();
    await first;
    expect(diagnostics.busy.value).toBe(false);
    expect(gated).toBe(3);
    expect(diagnostics.snapshot.value.sqlChanged).toBe(false);
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("oracle");
  });

  it("keeps the explicitly captured latest target when a later recapture fails and refresh is clicked", async () => {
    const live = { sqlId, failCapture: false };
    const cursors = new Map([
      [sqlId, "original sql"],
      ["fedcba9876543", "latest sql"],
    ]);
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (live.failCapture) throw new Error("ORA-01031: insufficient privileges");
        return result({ SQL_ID: live.sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) {
        const queriedSqlId = sql.match(/SQL_ID='([a-z0-9]+)'/)?.[1] ?? live.sqlId;
        const text = cursors.get(queriedSqlId);
        if (!text) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: queriedSqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: text, SOURCE_LENGTH: String(text.length), EXECUTIONS: "2" });
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value.identity.sqlId).toBe(sqlId);

    live.sqlId = "fedcba9876543";
    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");
    const finishedAt = diagnostics.snapshot.value.finishedAt;

    live.failCapture = true;
    const realNow = Date.now;
    Date.now = () => realNow() + 60_000;
    try {
      await diagnostics.diagnoseLatestSql();
    } finally {
      Date.now = realNow;
    }
    expect(diagnostics.error.value).toContain("ORA-01031");
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");
    expect(diagnostics.snapshot.value.waits.state).toBe("ready");
    expect(diagnostics.snapshot.value.finishedAt).toBe(finishedAt);

    live.failCapture = false;
    await diagnostics.refresh();
    expect(diagnostics.error.value).toBe("");
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");
    expect(diagnostics.snapshot.value.sqlChanged).toBe(false);
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");
  });

  it("keeps the explicitly captured latest target when a later recapture is cancelled", async () => {
    const live = { sqlId, gateCapture: false };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (live.gateCapture) await gate;
        return result({ SQL_ID: live.sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) {
        const queriedSqlId = sql.match(/SQL_ID='([a-z0-9]+)'/)?.[1] ?? live.sqlId;
        const text = queriedSqlId === sqlId ? "original sql" : "latest sql";
        return result({ SQL_ID: queriedSqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: text, SOURCE_LENGTH: String(text.length), EXECUTIONS: "2" });
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    live.sqlId = "fedcba9876543";
    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");

    const { startedAt, finishedAt } = diagnostics.snapshot.value;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    live.gateCapture = true;
    const pending = diagnostics.diagnoseLatestSql();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(true));
    diagnostics.stop();
    release();
    await pending;
    expect(diagnostics.snapshot.value).toMatchObject({ startedAt, finishedAt });
    expect(diagnostics.snapshot.value.interrupted).toBe("cancelled");
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");

    live.gateCapture = false;
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value.identity.sqlId).toBe("fedcba9876543");
    expect(diagnostics.snapshot.value.sqlChanged).toBe(false);
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("latest sql");
  });

  it("shows session loss when the selected session is gone before initial capture", async () => {
    api.executeQuery.mockResolvedValueOnce({ columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(api.executeQuery).toHaveBeenCalledOnce();
  });

  it("invalidates the displayed snapshot when latest-SQL recapture confirms the session is gone", async () => {
    const live = { active: true };
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (!live.active) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: "original sql", SOURCE_LENGTH: "12", EXECUTIONS: "2" });
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("original sql");

    live.active = false;
    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.error.value).toContain("Selected session identity changed");
    expect(diagnostics.snapshot.value).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    for (const section of ["waits", "sql", "plan", "metrics", "longOperations"] as const) {
      expect(diagnostics.snapshot.value[section]).toMatchObject({ state: "unavailable", reason: "target_changed" });
      expect(diagnostics.snapshot.value[section].data).toBeUndefined();
    }
  });

  it("shows confirmed session loss instead of the previous SQL change banner when latest-SQL recapture fails", async () => {
    const live = { sqlId, sqlExecId: "2", sqlExecStart: "2026-10-21T20:00:00", active: true };
    const cursors = new Map([
      [sqlId, "original sql"],
      ["fedcba9876543", "latest sql"],
    ]);
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (!live.active) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: live.sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: live.sqlExecId, SQL_EXEC_START: live.sqlExecStart, STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) {
        const queriedSqlId = sql.match(/SQL_ID='([a-z0-9]+)'/)?.[1] ?? live.sqlId;
        const text = cursors.get(queriedSqlId);
        if (!text) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: queriedSqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: text, SOURCE_LENGTH: String(text.length), EXECUTIONS: "2" });
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    live.sqlId = "fedcba9876543";
    live.sqlExecId = "3";
    live.sqlExecStart = "2026-10-21T20:05:00";
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: true, stale: true, sessionChanged: false });

    live.active = false;
    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.error.value).toContain("Selected session identity changed");
    expect(diagnostics.snapshot.value).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    for (const section of ["waits", "sql", "plan", "metrics", "longOperations"] as const) {
      expect(diagnostics.snapshot.value[section]).toMatchObject({ state: "unavailable", reason: "target_changed" });
      expect(diagnostics.snapshot.value[section].data).toBeUndefined();
    }
  });

  it("invalidates the displayed snapshot when latest-SQL recapture finds a changed session identity", async () => {
    const live = { serial: "8" };
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (!sql.includes(`s.SERIAL#=${live.serial}`)) return { columns: ["SQL_ID"], rows: [], affected_rows: 0, execution_time_ms: 1 };
        return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: "original sql", SOURCE_LENGTH: "12", EXECUTIONS: "2" });
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("original sql");

    live.serial = "9";
    await diagnostics.diagnoseLatestSql();
    expect(diagnostics.error.value).toContain("Selected session identity changed");
    expect(diagnostics.snapshot.value).toMatchObject({ stale: true, sessionChanged: true, sqlChanged: false });
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "target_changed" });
    expect(diagnostics.snapshot.value.sql.data).toBeUndefined();
    expect(diagnostics.snapshot.value.waits.data).toBeUndefined();
  });

  it("clears a previous SQL change banner when a later session read fails", async () => {
    const live = { sqlId, sqlExecId: "2", sqlExecStart: "2026-10-21T20:00:00", failSession: false };
    api.executeQuery.mockImplementation(async (_connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) {
        if (live.failSession) throw new Error("ORA-01031: insufficient privileges");
        return result({ SQL_ID: live.sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: live.sqlExecId, SQL_EXEC_START: live.sqlExecStart, STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      }
      if (sql.includes("FROM GV$SQL s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: "original sql", SOURCE_LENGTH: "12", EXECUTIONS: "2" });
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { diagnostics } = start();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    live.sqlId = "fedcba9876543";
    live.sqlExecId = "3";
    live.sqlExecStart = "2026-10-21T20:05:00";
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value).toMatchObject({ sqlChanged: true, sessionChanged: false });

    live.failSession = true;
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value).toMatchObject({ stale: true, sqlChanged: false, sessionChanged: false });
    expect(diagnostics.snapshot.value.waits).toMatchObject({ state: "unavailable", reason: "permission_denied" });
    expect(diagnostics.snapshot.value.sql).toMatchObject({ state: "unavailable", reason: "permission_denied" });
  });

  it("does not let an older latest-SQL capture overwrite a newer context", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armGate = false;
    let gated = false;
    api.executeQuery.mockImplementation(async (connectionId: string, _db: string, sql: string) => {
      if (sql.includes("FROM GV$SESSION s") && connectionId === "first" && armGate && !gated) {
        gated = true;
        await gate;
      }
      if (sql.includes("FROM GV$SESSION_LONGOPS")) return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 1 };
      if (sql.includes("FROM GV$SQL_PLAN_STATISTICS_ALL")) return result({ STARTS: "1", OUTPUT_ROWS: "1" });
      if (sql.includes("FROM GV$SQL_PLAN p")) return result({ ID: "0", PARENT_ID: null, OPERATION: "SELECT STATEMENT", COST: "0", ESTIMATED_ROWS: "1" });
      if (sql.includes("FROM GV$SESSION s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", SQL_EXEC_ID: "2", SQL_EXEC_START: "2026-10-21T20:00:00", STATE: "WAITING", EVENT: "fixture", WAIT_CLASS: "Other", SECONDS_IN_WAIT: "0" });
      if (sql.includes("FROM GV$SQL s")) return result({ SQL_ID: sqlId, CHILD_NUMBER: "1", CHILD_ADDRESS: "000000001234ABCD", FIRST_LOAD_TIME: "2026-10-21/19:00:00", PLAN_HASH: "9", SQL_TEXT: connectionId, SOURCE_LENGTH: String(connectionId.length), EXECUTIONS: "2" });
      throw new Error(`Unexpected query: ${sql}`);
    });
    const { current, diagnostics } = start(context("first"));
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    armGate = true;
    const stale = diagnostics.diagnoseLatestSql();
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(true));
    current.value = context("second");
    expect(diagnostics.busy.value).toBe(false);
    await diagnostics.refresh();
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("second");
    release();
    await stale;
    await Promise.resolve();
    expect(diagnostics.snapshot.value.sql.data?.text).toBe("second");
    expect(diagnostics.snapshot.value.identity.sqlId).toBe(sqlId);
  });

  it("does not switch OceanBase diagnostics to a latest-SQL mode", async () => {
    api.executeQuery.mockRejectedValue(new Error("fixture stop"));
    const selected = { ...context("oceanbase"), engine: "oceanbase-oracle" as const, row: { id: "17", user: "APP", tenant: "tenant_a", serverIp: "127.0.0.1", serverPort: "2882", proxySessionId: null } };
    const { diagnostics } = start(selected);
    await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
    const calls = api.executeQuery.mock.calls.length;
    await diagnostics.diagnoseLatestSql();
    expect(api.executeQuery.mock.calls.length).toBe(calls);
  });
});

it("loads captured values only on demand and discards them on refresh and connection changes", async () => {
  const { current, diagnostics } = start();
  await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
  const bindQueries = () => api.executeQuery.mock.calls.filter(([, , sql]) => sql.includes("GV$SQL_BIND_CAPTURE"));
  expect(bindQueries()).toHaveLength(0);
  await diagnostics.loadBindSamples();
  expect(bindQueries()).toHaveLength(1);
  expect(diagnostics.bindSamples.value?.data?.rows).toEqual([[":code", "sample"]]);
  expect(JSON.stringify(diagnostics.snapshot.value)).not.toContain('"sample"');
  await diagnostics.refresh();
  expect(diagnostics.bindSamples.value).toBeUndefined();
  expect(bindQueries()).toHaveLength(1);
  await diagnostics.loadBindSamples();
  current.value = context("other");
  expect(diagnostics.bindSamples.value).toBeUndefined();
  expect(api.closeClientConnectionSession).toHaveBeenCalledTimes(4);
});

it("confines missing capture privileges to the sample read", async () => {
  const { diagnostics } = start();
  await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
  api.executeQuery.mockRejectedValueOnce(new Error("ORA-01031"));
  await diagnostics.loadBindSamples();
  expect(diagnostics.bindSamples.value?.reason).toBe("permission_denied");
  expect(diagnostics.snapshot.value.sql.data?.text).toBe("oracle");
  expect(diagnostics.busy.value).toBe(false);
});

it("stops the bind read without changing a completed snapshot or publishing late values", async () => {
  const { diagnostics } = start();
  await vi.waitFor(() => expect(diagnostics.busy.value).toBe(false));
  const snapshot = diagnostics.snapshot.value;
  const pending = Promise.withResolvers<ReturnType<typeof result>>();
  api.executeQuery.mockImplementationOnce(() => pending.promise);
  const reading = diagnostics.loadBindSamples();
  expect(diagnostics.busy.value).toBe(true);
  diagnostics.stop();
  expect(diagnostics.busy.value).toBe(false);
  expect(diagnostics.snapshot.value).toBe(snapshot);
  expect(diagnostics.bindSamples.value?.state).toBe("cancelled");
  pending.resolve(result({ VALUE_STRING: "late" }));
  await reading;
  expect(diagnostics.bindSamples.value).toMatchObject({ state: "cancelled" });
  expect(diagnostics.snapshot.value).toBe(snapshot);
  await diagnostics.loadBindSamples();
  expect(diagnostics.bindSamples.value?.data?.rows).toEqual([[":code", "sample"]]);
});
