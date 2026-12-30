import { describe, expect, it } from "vitest";
import { resolveProcessListDriverForConnection } from "@/lib/database/processListDrivers";
import type { ConnectionConfig } from "@/types/database";

const driver = resolveProcessListDriverForConnection({ db_type: "sqlserver" } as ConnectionConfig);

describe("SQL Server 会话管理", () => {
  it("保留空闲用户会话并仅显示当前请求的语句", () => {
    expect(driver?.listSql).toContain("sys.dm_exec_sessions");
    expect(driver?.listSql).toContain("s.is_user_process = 1");
    expect(driver?.listSql).toContain("OUTER APPLY");
    expect(driver?.listSql).toContain("statement_start_offset");
    expect(driver?.listSql).toContain("blocking_session_id");
    expect(driver?.listSql).toContain("@@SPID");
    expect(driver?.buildTerminateSessionSql).toBeUndefined();
  });

  it("按列名映射阻塞、耗时与当前连接，避免连接池切换时误标", () => {
    const rows = driver!.mapRows({
      columns: ["PID", "user", "query", "time", "blocker", "own_id"],
      rows: [
        ["72", "report", "SELECT 1", 12, "59", 72],
        [59, "other", null, 0, null, 72],
      ],
      affected_rows: 0,
      execution_time_ms: 1,
    });
    expect(rows[0]).toMatchObject({ id: 72, user: "report", query: "SELECT 1", blocker: 59, time: 12 });
    expect(rows[1]).toMatchObject({ id: 59, query: null, blocker: null });
    expect(driver!.ownSessionMatches!(rows[0], [59])).toBe(true);
    expect(driver!.ownSessionMatches!(rows[1], [59])).toBe(false);
  });

  it("按已知服务端版本控制入口和空闲会话数据库", () => {
    const resolve = (productVersion: string) => resolveProcessListDriverForConnection({ db_type: "sqlserver", database_info: { productVersion } } as ConnectionConfig);
    expect(resolve("8.00.2039")).toBeNull();
    expect(resolve("10.50.6000")?.listSql).not.toContain("s.database_id");
    expect(resolve("11.0.7001")?.listSql).toContain("DB_NAME(COALESCE(r.database_id, s.database_id))");
    expect(resolve("16.0.1000")?.listSql).toContain("s.database_id");
  });

  it("不把非正数阻塞标志当成会话编号", () => {
    const rows = driver!.mapRows({ columns: ["pid", "blocker"], rows: [-5, -4, -3, -2, 0, 71].map((value, i) => [i + 1, value]), affected_rows: 0, execution_time_ms: 1 });
    expect(rows.map((row) => row.blocker)).toEqual([null, null, null, null, null, 71]);
  });

  it("锁详情只接受有效会话编号", () => {
    expect(driver!.buildLockDetailsSql!({ id: 72 })).toContain("request_session_id = 72");
    for (const id of [0, -1, 1.5, "12; SELECT 1", 32768]) expect(() => driver!.buildLockDetailsSql!({ id })).toThrow();
  });
});
