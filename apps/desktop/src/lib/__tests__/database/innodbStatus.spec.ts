import { describe, it, expect } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { connectionSupportsInnodbStatus, parseInnodbStatus } from "@/lib/database/mysqlServerStatus";

describe("InnoDB 状态快照", () => {
  it.each([
    ["LRU 2, flush list 5", 7],
    ["LRU 0, flush list 0", 0],
    ["LRU 2, flush list 5, single page 3", 10],
    ["LRU 2, flush list 5, single page", undefined],
  ])("兼容 MariaDB 和 MySQL 待写入队列：%s", (counters, expected) => {
    const raw = "----------------------\nBUFFER POOL AND MEMORY\n----------------------\nPending writes: " + counters + "\n";
    expect(parseInnodbStatus({ columns: ["Status"], rows: [[raw]], affected_rows: 0, execution_time_ms: 1 })?.writes).toBe(expected);
  });

  it("仅对可用的原生及 JDBC MySQL、MariaDB 连接开放快照", () => {
    const supports = (config: Partial<ConnectionConfig>) => connectionSupportsInnodbStatus(config as ConnectionConfig);
    expect(supports({ db_type: "mysql" })).toBe(true);
    expect(supports({ db_type: "mysql", driver_profile: "mariadb" })).toBe(true);
    expect(supports({ db_type: "jdbc", connection_string: "jdbc:mysql://localhost/demo" })).toBe(true);
    expect(supports({ db_type: "jdbc", connection_string: "jdbc:mariadb://localhost/demo" })).toBe(true);
    expect(supports({ db_type: "mysql", driver_profile: "tidb" })).toBe(false);
    expect(supports({ db_type: "jdbc", driver_profile: "kyuubi", connection_string: "jdbc:hive2://localhost/default" })).toBe(false);
    expect(supports({ db_type: "jdbc", driver_profile: "tidb", connection_string: "jdbc:mysql://localhost/demo" })).toBe(false);
    expect(supports({ db_type: "mysql", driver_profile: "doris" })).toBe(false);
    expect(connectionSupportsInnodbStatus(undefined)).toBe(false);
  });

  it("按列名定位，多行死锁记录不跨区，按实际分母换算命中率", () => {
    const raw = `=====================================
INNODB MONITOR OUTPUT
------------------------
LATEST DETECTED DEADLOCK
------------------------
2026-12-30 08:00:00
*** (1) TRANSACTION:
UPDATE orders SET amount = 100 WHERE id = 1
*** WE ROLL BACK TRANSACTION (1)
------------
TRANSACTIONS
------------
----------------------
BUFFER POOL AND MEMORY
----------------------
Buffer pool size   8192
Free buffers       243
Modified db pages  521
Pending reads      3
Pending writes: LRU 1, flush list 2, single page 0
Buffer pool hit rate 995 / 1000
`.replaceAll("\n", "\r\n");
    const summary = parseInnodbStatus({ columns: ["STATUS", "Engine"], rows: [[raw, "InnoDB"]], affected_rows: 0, execution_time_ms: 1 });
    expect(summary).toMatchObject({ raw, pages: 8192, free: 243, dirty: 521, reads: 3, writes: 3, hit: 99.5 });
    expect(summary?.deadlock).toContain("WE ROLL BACK");
    expect(summary?.deadlock).not.toContain("TRANSACTIONS");
  });
  it("未知格式只保留原文，不能把缺失或分母为零当成零命中", () => {
    const raw = "Buffer pool hit rate 0 / 0\nSELECT 'LATEST DETECTED DEADLOCK'";
    const summary = parseInnodbStatus({ columns: ["Status"], rows: [[raw]], affected_rows: 0, execution_time_ms: 1 });
    expect(summary?.raw).toBe(raw);
    expect(summary?.hit).toBeUndefined();
    expect(summary?.deadlock).toBeUndefined();
    expect(summary?.writes).toBeUndefined();
  });
  it("空响应及截断结果不输出诊断", () => {
    const result = { columns: ["Status"], rows: [[""]], affected_rows: 0, execution_time_ms: 1 };
    expect(parseInnodbStatus(result)).toBeNull();
    expect(parseInnodbStatus({ ...result, rows: [["partial"]], truncated: true })).toBeNull();
    expect(parseInnodbStatus({ ...result, rows: [["partial"]], has_more: true })).toBeNull();
  });
});
