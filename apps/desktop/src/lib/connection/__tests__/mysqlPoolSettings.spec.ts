import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { connectionConfigFingerprint } from "../connectionDatabaseInfo";
import { mysqlConnectionLimit, supportsMysqlPoolSettings } from "../mysqlPoolSettings";

describe("MySQL connection limits", () => {
  it("round trips an unset limit and positive integers, rejecting invalid values", () => {
    for (const v of [undefined, null, ""]) expect(mysqlConnectionLimit(v)).toBeUndefined();
    for (const v of [1, 3, 100]) expect(mysqlConnectionLimit(v)).toBe(v);
    for (const v of [0, -1, 1.2, NaN, Infinity, 2 ** 32]) expect(() => mysqlConnectionLimit(v)).toThrow();
  });

  it("keeps capacity and idle changes separate from connection identity", () => {
    const config = { id: "a", db_type: "mysql", name: "test", idle_timeout_secs: 60 } as ConnectionConfig;
    expect(supportsMysqlPoolSettings(config)).toBe(true);
    expect(supportsMysqlPoolSettings({ ...config, driver_profile: "doris" })).toBe(false);
    expect(supportsMysqlPoolSettings({ ...config, db_type: "postgres" })).toBe(false);
    const before = connectionConfigFingerprint(config);
    expect(connectionConfigFingerprint({ ...config, mysql_max_connections: 1, idle_timeout_secs: 0 })).toBe(before);
    expect(connectionConfigFingerprint({ ...config, username: "other" })).not.toBe(before);
  });
});
