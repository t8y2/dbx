import { describe, expect, it } from "vitest";
import type { QueryResult } from "@/types/database";
import { resolveProcessListDriverForConnection } from "@/lib/database/processListDrivers";
import type { ConnectionConfig } from "@/types/database";
import { buildCancelQuerySql, buildTerminateSessionSql, clampInterval, createProcessListLoadCoordinator, mapProcessRows, processListExecutionError, processListSessionCount, supportsProcessList } from "@/lib/database/mysqlProcessList";

function result(columns: string[], rows: (string | number | boolean | null)[][]): QueryResult {
  return { columns, rows, affected_rows: 0, execution_time_ms: 0 };
}

describe("mapProcessRows", () => {
  it("maps a SHOW FULL PROCESSLIST result into typed rows", () => {
    const rows = mapProcessRows(result(["Id", "User", "Host", "db", "Command", "Time", "State", "Info"], [[8213, "app", "10.0.0.4:5123", "shop", "Query", 12, "Sending data", "SELECT * FROM orders"]]));
    expect(rows).toEqual([
      {
        id: 8213,
        user: "app",
        host: "10.0.0.4:5123",
        db: "shop",
        command: "Query",
        time: 12,
        state: "Sending data",
        info: "SELECT * FROM orders",
      },
    ]);
  });

  it("tolerates NULL db/state/info and case-variant column names", () => {
    const rows = mapProcessRows(result(["ID", "USER", "HOST", "DB", "COMMAND", "TIME", "STATE", "INFO"], [["8199", "root", "localhost", null, "Sleep", "340", null, null]]));
    expect(rows[0]).toMatchObject({ id: 8199, user: "root", db: null, state: null, info: null, time: 340 });
  });

  it("returns an empty array for empty or malformed input", () => {
    expect(mapProcessRows(null)).toEqual([]);
    expect(mapProcessRows(undefined)).toEqual([]);
    expect(mapProcessRows(result([], []))).toEqual([]);
  });
});

describe("buildCancelQuerySql", () => {
  it("builds KILL QUERY for a valid id without disconnecting the session", () => {
    expect(buildCancelQuerySql(8213)).toBe("KILL QUERY 8213");
  });

  it("rejects non-integer or nonpositive ids", () => {
    expect(() => buildCancelQuerySql(1.5)).toThrow();
    expect(() => buildCancelQuerySql(0)).toThrow();
    expect(() => buildCancelQuerySql(-1)).toThrow();
    expect(() => buildCancelQuerySql(Number.NaN)).toThrow();
  });
});

describe("buildTerminateSessionSql", () => {
  it("builds KILL for a valid id so an idle session is really disconnected", () => {
    expect(buildTerminateSessionSql(8213)).toBe("KILL 8213");
  });

  it("rejects non-integer or nonpositive ids", () => {
    expect(() => buildTerminateSessionSql(1.5)).toThrow();
    expect(() => buildTerminateSessionSql(0)).toThrow();
    expect(() => buildTerminateSessionSql(-1)).toThrow();
    expect(() => buildTerminateSessionSql(Number.NaN)).toThrow();
  });
});

describe("clampInterval", () => {
  it("clamps below the minimum to 1 second", () => {
    expect(clampInterval(0)).toBe(1);
    expect(clampInterval(-5)).toBe(1);
  });

  it("caps at the maximum", () => {
    expect(clampInterval(999999)).toBe(3600);
  });

  it("floors fractional seconds and falls back for non-finite input", () => {
    expect(clampInterval(4.9)).toBe(4);
    expect(clampInterval(Number.NaN)).toBe(5);
  });
});

describe("createProcessListLoadCoordinator", () => {
  it("prevents overlapping manual and timer-driven refreshes", () => {
    const coordinator = createProcessListLoadCoordinator();
    expect(coordinator.tryStart()).toBe(true);
    expect(coordinator.tryStart()).toBe(false);
    coordinator.finish();
    expect(coordinator.tryStart()).toBe(true);
  });
});

describe("processListExecutionError", () => {
  it("returns the message from a synthesized execution error", () => {
    expect(processListExecutionError([{ ...result(["Error"], [["command denied"]]), execution_error: true }])).toBe("command denied");
  });

  it("does not treat a successful Error column as a failure", () => {
    expect(processListExecutionError([result(["Error"], [["application value"]])])).toBeNull();
  });
});

describe("processListSessionCount", () => {
  it("marks truncated counts as a lower bound", () => {
    expect(processListSessionCount(5000, true)).toBe("5000+");
    expect(processListSessionCount(42, false)).toBe(42);
  });
});

describe("supportsProcessList", () => {
  it("is limited to connections using the MySQL driver type", () => {
    expect(supportsProcessList("mysql")).toBe(true);
    expect(supportsProcessList("doris")).toBe(false);
    expect(supportsProcessList("starrocks")).toBe(false);
    expect(supportsProcessList("goldendb")).toBe(false);
    expect(supportsProcessList("postgres")).toBe(false);
    expect(supportsProcessList("sqlite")).toBe(false);
    expect(supportsProcessList(undefined)).toBe(false);
  });
});

describe("MySQL session lock details", () => {
  const driver = (options: Partial<ConnectionConfig> = {}) => resolveProcessListDriverForConnection({ db_type: "mysql", ...options } as ConnectionConfig);
  it("reads both sides of InnoDB and table metadata waits without a management action", () => {
    const sql = driver()?.buildLockDetailsSql?.({ id: 27, info: "do not copy me", user: "do not copy me" });
    expect(sql).toContain("sys.innodb_lock_waits");
    expect(sql).toContain("sys.schema_table_lock_waits");
    expect(sql?.match(/waiting_pid = 27/g)).toHaveLength(2);
    expect(sql?.match(/blocking_pid = 27/g)).toHaveLength(2);
    expect(sql).not.toMatch(/kill|do not copy me|;|select \*/i);
  });
  it("excludes non-native profiles and JDBC", () => {
    expect(driver({ driver_profile: "mysql" })?.buildLockDetailsSql).toBeTypeOf("function");
    expect(driver({ driver_profile: "tidb" })?.buildLockDetailsSql).toBeUndefined();
    expect(driver({ driver_profile: "mariadb" })?.buildLockDetailsSql).toBeUndefined();
    expect(driver({ db_type: "jdbc", connection_string: "jdbc:mysql://db/app" })?.buildLockDetailsSql).toBeUndefined();
  });
  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "27 OR 1=1"])("rejects unsafe id %s", (id) => {
    expect(() => driver()?.buildLockDetailsSql?.({ id })).toThrow();
  });
});
