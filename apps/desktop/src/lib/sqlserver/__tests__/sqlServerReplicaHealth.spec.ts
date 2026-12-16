import { describe, expect, it, vi } from "vitest";
import { loadSqlServerReplicaHealth, SQL_SERVER_REPLICA_HEALTH_LIMIT } from "../sqlServerReplicaHealth";

const capability = (enabled: number | null, state: number, definitions = 1) => ({ columns: ["HADR_ENABLED", "CAN_VIEW_STATE", "CAN_VIEW_DEFINITIONS"], rows: [[enabled, state, definitions]] });
const healthColumns = ["group_name", "replica_name", "local_role", "log_send_kib", "redo_kib", "primary_replica", "database_name", "synchronization_health"];

describe("SQL Server replica health", () => {
  it.each([
    [null, 1, 1, "unsupported"],
    [0, 1, 1, "unsupported"],
    [1, 0, 1, "permission"],
    [1, 1, 0, "permission"],
  ] as const)("avoids catalog access for capability %s/%s/%s", async (enabled, state, definitions, status) => {
    const query = vi.fn().mockResolvedValue(capability(enabled, state, definitions));
    expect(await loadSqlServerReplicaHealth(query)).toEqual({ status });
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^SELECT[\s\S]*VIEW SERVER PERFORMANCE STATE[\s\S]*VIEW SERVER STATE/), 1);
  });

  it("distinguishes an empty visible inventory", async () => {
    const query = vi.fn().mockResolvedValueOnce(capability(1, 1)).mockResolvedValueOnce({ columns: healthColumns, rows: [] });
    expect(await loadSqlServerReplicaHealth(query)).toEqual({ status: "empty" });
  });

  it("labels secondary visibility and preserves zero, null and large queue values", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce(capability(1, 1))
      .mockResolvedValueOnce({
        columns: healthColumns,
        rows: [
          ["Orders", "db-b", "SECONDARY", 0, null, "db-a", "orders", "NOT_HEALTHY"],
          ["Orders", "db-b", "SECONDARY", null, "9223372036854775807", "db-a", "orders_archive", "HEALTHY"],
        ],
      });
    const data = await loadSqlServerReplicaHealth(query);
    expect(data).toMatchObject({
      status: "ready",
      partial: true,
      limited: false,
      rows: [
        { group: "Orders", primary: "db-a", database: "orders", health: "NOT_HEALTHY", sendQueue: "0", redoQueue: "" },
        { sendQueue: "", redoQueue: "9223372036854775807" },
      ],
    });
    expect(query).toHaveBeenLastCalledWith(expect.stringMatching(/^SELECT[\s\S]+LEFT JOIN sys\.dm_hadr_database_replica_states/), SQL_SERVER_REPLICA_HEALTH_LIMIT + 1);
  });

  it("reports the row cap without treating primary-only data as partial", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce(capability(1, 1))
      .mockResolvedValueOnce({ columns: healthColumns, rows: Array.from({ length: SQL_SERVER_REPLICA_HEALTH_LIMIT + 1 }, () => ["Orders", "db-a", "PRIMARY"]) });
    const data = await loadSqlServerReplicaHealth(query);
    expect(data).toMatchObject({ status: "ready", partial: false, limited: true });
    expect(data.status === "ready" && data.rows.length).toBe(SQL_SERVER_REPLICA_HEALTH_LIMIT);
  });
});
