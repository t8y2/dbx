import { beforeEach, describe, expect, it, vi } from "vitest";

const executeQuery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ executeQuery }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const connection = vi.hoisted(() => ({ external_config: { version: "1" } as { version: string } }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig: () => connection }) }));

import { influxDbBoundedWhere } from "../influxDbOpenWhere";

const TARGET = { connectionId: "c1", database: "telemetry", tableName: "cpu" };
/** Newest point of the measurement; every shard group up to it holds data. */
const NEWEST = "2024-05-15T12:00:00Z";
const NEWEST_WEEK = "time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'";

function result(columns: string[], rows: unknown[][]) {
  return { columns, rows, affected_rows: 0, execution_time_ms: 1 };
}

/** Answers the InfluxQL the window search sends, for a measurement whose newest point is NEWEST. */
function serve(sql: string) {
  if (sql.startsWith("SHOW RETENTION POLICIES")) return result(["name", "duration", "shardGroupDuration", "replicaN", "default"], [["autogen", "0s", "168h0m0s", 1, true]]);
  const from = /time >= '([^']+)'/.exec(sql)?.[1];
  const to = /time < '([^']+)'/.exec(sql)?.[1];
  // The series index answers per shard: the whole week holding NEWEST.
  const overlapsShard = (!from || Date.parse(from) < Date.parse("2024-05-20T00:00:00Z")) && (!to || Date.parse(to) > Date.parse("2024-05-13T00:00:00Z"));
  if (sql.startsWith("SHOW SERIES")) return result(["key"], overlapsShard ? [["cpu,host=a"]] : []);
  const holdsPoint = (!from || Date.parse(from) <= Date.parse(NEWEST)) && (!to || Date.parse(to) > Date.parse(NEWEST));
  if (sql.startsWith("SELECT")) return result(["time", "usage"], holdsPoint ? [[NEWEST, 1]] : []);
  throw new Error(`unexpected ${sql}`);
}

describe("influxDbBoundedWhere", () => {
  beforeEach(() => {
    executeQuery.mockReset();
    connection.external_config.version = "1";
    executeQuery.mockImplementation(async (_connection: string, _database: string, sql: string) => serve(sql));
  });

  it("gives a tab restored without a WHERE the newest shard group", async () => {
    expect(await influxDbBoundedWhere(TARGET, undefined)).toBe(NEWEST_WEEK);
    expect(await influxDbBoundedWhere(TARGET, "")).toBe(NEWEST_WEEK);
  });

  it("AND-s the range onto a saved tag filter instead of scanning every shard with it", async () => {
    expect(await influxDbBoundedWhere(TARGET, "host = 'a'")).toBe(`host = 'a' AND ${NEWEST_WEEK}`);
  });

  it("keeps a condition that already bounds time from below, without querying", async () => {
    for (const where of [NEWEST_WEEK, "time > now() - 1h", "host = 'a' AND time >= '2020-01-01T00:00:00Z'"]) {
      expect(await influxDbBoundedWhere(TARGET, where)).toBe(where);
    }
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("reads rows to confirm the range only over the 2.x API, and then only bounded ones", async () => {
    await influxDbBoundedWhere(TARGET, "host = 'a'");
    expect(executeQuery.mock.calls.some(([, , sql]) => (sql as string).startsWith("SELECT"))).toBe(false);
    connection.external_config.version = "2";
    expect(await influxDbBoundedWhere(TARGET, "host = 'a'")).toBe(`host = 'a' AND ${NEWEST_WEEK}`);
    const reads = executeQuery.mock.calls.map(([, , sql]) => sql as string).filter((sql) => sql.startsWith("SELECT"));
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) expect(sql).toMatch(/WHERE time >= '[^']+' AND time < '[^']+' ORDER BY time (ASC|DESC) LIMIT 1$/);
  });
});
