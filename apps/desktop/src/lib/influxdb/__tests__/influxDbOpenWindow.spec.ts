import { describe, expect, it, vi } from "vitest";
import {
  findInfluxDbAdjacentSegment,
  findInfluxDbOpenWindow,
  INFLUXDB_DEFAULT_SHARD_GROUP_MS,
  influxDbSegmentWhere,
  influxDbSeriesProbeSql,
  influxDbShardGroupStart,
  influxDbTimeLiteral,
  parseInfluxDbDuration,
  parseInfluxDbSegmentWhere,
  type InfluxSegment,
  type InfluxSeriesProbe,
} from "../influxDbOpenWindow";
import { defaultRetentionShardGroupMs } from "../influxDbOpenWhere";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = INFLUXDB_DEFAULT_SHARD_GROUP_MS;
const NOW = new Date("2026-12-22T09:00:00Z");

/**
 * A measurement with points at the given times, probed the way
 * `SHOW SERIES ... WHERE time` answers: per shard group, not per point.
 */
function measurementWithPoints(times: string[], shardGroupMs = WEEK_MS) {
  const shards = times.map((time) => influxDbShardGroupStart(new Date(time).getTime(), shardGroupMs));
  return vi.fn<InfluxSeriesProbe>(async (from, to) => shards.some((start) => start + shardGroupMs > from.getTime() && (!to || start < to.getTime())));
}

/** The opened range must be exactly the shard group holding the newest point. */
function expectOpensNewestShard(window: Awaited<ReturnType<typeof findInfluxDbOpenWindow>>, newest: string, shardGroupMs = WEEK_MS) {
  expect(window.kind, newest).toBe("found");
  if (window.kind !== "found") return;
  const point = new Date(newest).getTime();
  expect(window.start.getTime(), newest).toBe(influxDbShardGroupStart(point, shardGroupMs));
  expect(window.end.getTime(), newest).toBe(window.start.getTime() + shardGroupMs);
  expect(window.where).toBe(`time >= ${influxDbTimeLiteral(window.start)} AND time < ${influxDbTimeLiteral(window.end)}`);
}

describe("findInfluxDbOpenWindow", () => {
  it("opens the current shard group when data is being written", async () => {
    const probe = measurementWithPoints(["2026-12-22T08:59:00Z"]);
    const window = await findInfluxDbOpenWindow(probe, { now: NOW });
    expect(window).toEqual({ kind: "found", start: new Date("2026-12-21T00:00:00Z"), end: new Date("2026-12-28T00:00:00Z"), where: "time >= '2026-12-21T00:00:00Z' AND time < '2026-12-28T00:00:00Z'" });
    // One probe finds the current group, one rules out a later one.
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps points from earlier in the current shard group even when the last hour is quiet", async () => {
    // The probe hits on the last hour because the shard holds the measurement, not because of recent points.
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints(["2026-12-21T02:00:00Z"]), { now: NOW }), "2026-12-21T02:00:00Z");
  });

  it("finds data that stopped years ago and opens its newest shard group", async () => {
    // The shape that took down a 590-shard test database: the newest point is in May 2024.
    const probe = measurementWithPoints(["2023-01-01T00:00:00Z", "2024-05-19T23:55:00Z"]);
    expectOpensNewestShard(await findInfluxDbOpenWindow(probe, { now: NOW }), "2024-05-19T23:55:00Z");
    expect(probe.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it("keeps points at the start of a shard group that the probes only see as a whole", async () => {
    // Points early in the week: narrowing toward the shard's end must not drop them.
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints(["2019-04-29T03:00:00Z"]), { now: NOW }), "2019-04-29T03:00:00Z");
  });

  it("opens the newest shard group wherever the newest point falls", async () => {
    for (const newest of ["2026-12-15T09:30:00Z", "2026-11-02T00:00:01Z", "2019-07-04T12:00:00Z", "1999-12-31T23:59:59Z", "1970-01-01T00:00:00Z"]) {
      expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints([newest]), { now: NOW }), newest);
    }
  });

  it("follows the retention policy's shard group duration", async () => {
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints(["2025-03-10T17:20:00Z"], DAY_MS), { now: NOW, shardGroupMs: DAY_MS }), "2025-03-10T17:20:00Z", DAY_MS);
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints(["2026-12-22T05:20:00Z"], HOUR_MS), { now: NOW, shardGroupMs: HOUR_MS }), "2026-12-22T05:20:00Z", HOUR_MS);
  });

  it("counts points stamped in the future as the newest data", async () => {
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints(["2026-12-20T00:00:00Z", "2027-03-01T00:00:00Z"]), { now: NOW }), "2027-03-01T00:00:00Z");
  });

  it("reports an empty measurement so it can be read without a range", async () => {
    expect(await findInfluxDbOpenWindow(measurementWithPoints([]), { now: NOW })).toEqual({ kind: "empty" });
  });

  it("finds data older than every probed distance", async () => {
    const probe = measurementWithPoints(["1900-01-01T00:00:00Z"]);
    expectOpensNewestShard(await findInfluxDbOpenWindow(probe, { now: NOW }), "1900-01-01T00:00:00Z");
    expect(probe.mock.calls.length).toBeLessThanOrEqual(30);
    // The server rejects time literals before 1677-09-21T00:12:44Z.
    for (const [from] of probe.mock.calls) expect(from.getTime()).toBeGreaterThanOrEqual(Date.parse("1677-09-21T00:12:44Z"));
  });

  it("stops at InfluxDB's earliest time when walking back past the oldest data", async () => {
    const probe = measurementWithPoints(["1677-09-22T00:00:00Z", "1677-10-01T00:00:00Z"]);
    const opened = await findInfluxDbOpenWindow(probe, { now: NOW });
    expect(opened.kind).toBe("found");
    if (opened.kind !== "found") return;
    expect(opened.start.toISOString()).toBe("1677-09-27T00:00:00.000Z");
    const first = await findInfluxDbAdjacentSegment(probe, opened, "older", { now: NOW });
    // The first shard group starts before InfluxDB's earliest time, so its range is clipped to it.
    expect(first?.where).toBe("time >= '1677-09-21T00:12:44Z' AND time < '1677-09-27T00:00:00Z'");
    expect(await findInfluxDbAdjacentSegment(probe, first!, "older", { now: NOW })).toBeUndefined();
    for (const [from, to] of probe.mock.calls) {
      expect(from.getTime()).toBeGreaterThanOrEqual(Date.parse("1677-09-21T00:12:44Z"));
      if (to) expect(to.getTime()).toBeGreaterThanOrEqual(Date.parse("1677-09-21T00:12:44Z"));
    }
  });

  it("falls back to the last hour instead of running unbounded when probing fails", async () => {
    const probe = vi.fn<InfluxSeriesProbe>().mockRejectedValue(new Error("not authorized"));
    expect(await findInfluxDbOpenWindow(probe, { now: NOW })).toEqual({ kind: "fallback", where: "time > now() - 1h", reason: "not authorized" });
  });
});

describe("findInfluxDbAdjacentSegment", () => {
  const POINTS = ["1970-01-02T00:00:00Z", "2019-04-29T03:00:00Z", "2019-05-01T23:00:00Z", "2023-03-01T09:00:00Z", "2024-05-13T00:00:00Z", "2024-05-19T23:55:00Z", "2026-12-22T08:59:00Z"];
  const DATA_SHARDS = [...new Set(POINTS.map((point) => influxDbShardGroupStart(Date.parse(point), WEEK_MS)))].sort((a, b) => b - a);

  async function walk(start: InfluxSegment, direction: "older" | "newer", probe: InfluxSeriesProbe) {
    const visited: number[] = [];
    for (let segment: InfluxSegment | undefined = start; segment; segment = await findInfluxDbAdjacentSegment(probe, segment, direction, { now: NOW })) {
      visited.push(segment.start.getTime());
    }
    return visited;
  }

  it("steps back through every shard group that holds data, skipping empty years, and stops at the oldest", async () => {
    const probe = measurementWithPoints(POINTS);
    const opened = await findInfluxDbOpenWindow(probe, { now: NOW });
    if (opened.kind !== "found") throw new Error(opened.kind);
    probe.mockClear();
    const visited = await walk(opened, "older", probe);
    expect(visited).toEqual(DATA_SHARDS);
    // Every step is a handful of index probes, even across a 49-year gap.
    expect(probe.mock.calls.length / visited.length).toBeLessThanOrEqual(25);
  });

  it("steps forward again through the same shard groups", async () => {
    const probe = measurementWithPoints(POINTS);
    const oldest = DATA_SHARDS[DATA_SHARDS.length - 1]!;
    const start = { start: new Date(oldest), end: new Date(oldest + WEEK_MS), where: "" };
    expect(await walk(start, "newer", probe)).toEqual([...DATA_SHARDS].reverse());
  });

  it("never returns a segment overlapping the current one", async () => {
    const probe = measurementWithPoints(["2024-05-14T00:00:00Z", "2024-05-15T00:00:00Z"]);
    const current = { start: new Date("2024-05-13T00:00:00Z"), end: new Date("2024-05-20T00:00:00Z") };
    expect(await findInfluxDbAdjacentSegment(probe, current, "older", { now: NOW })).toBeUndefined();
    expect(await findInfluxDbAdjacentSegment(probe, current, "newer", { now: NOW })).toBeUndefined();
  });

  it("follows shorter shard groups", async () => {
    const probe = measurementWithPoints(["2026-12-20T05:00:00Z", "2026-12-22T05:20:00Z"], DAY_MS);
    const segment = await findInfluxDbAdjacentSegment(probe, { start: new Date("2026-12-22T00:00:00Z"), end: new Date("2026-12-23T00:00:00Z") }, "older", { now: NOW, shardGroupMs: DAY_MS });
    expect(segment?.where).toBe("time >= '2026-12-20T00:00:00Z' AND time < '2026-12-21T00:00:00Z'");
  });
});

describe("shard groups", () => {
  it("aligns weekly groups to Mondays like InfluxDB", () => {
    // Shard groups seen on a real 1.13 server: 1969-12-29 and 2024-05-13, both Mondays.
    expect(new Date(influxDbShardGroupStart(Date.parse("1970-01-02T10:00:00Z"), WEEK_MS)).toISOString()).toBe("1969-12-29T00:00:00.000Z");
    expect(new Date(influxDbShardGroupStart(Date.parse("2024-05-19T23:55:00Z"), WEEK_MS)).toISOString()).toBe("2024-05-13T00:00:00.000Z");
    expect(new Date(influxDbShardGroupStart(Date.parse("2024-05-13T00:00:00Z"), WEEK_MS)).toISOString()).toBe("2024-05-13T00:00:00.000Z");
    expect(new Date(influxDbShardGroupStart(Date.parse("2024-05-19T23:55:00Z"), DAY_MS)).toISOString()).toBe("2024-05-19T00:00:00.000Z");
  });

  it("parses retention policy durations", () => {
    expect(parseInfluxDbDuration("168h0m0s")).toBe(WEEK_MS);
    expect(parseInfluxDbDuration("24h0m0s")).toBe(DAY_MS);
    expect(parseInfluxDbDuration("1h0m0s")).toBe(HOUR_MS);
    expect(parseInfluxDbDuration("0s")).toBeUndefined();
    expect(parseInfluxDbDuration("weekly")).toBeUndefined();
  });

  it("reads the default retention policy's shard group duration", () => {
    const columns = ["name", "duration", "shardGroupDuration", "replicaN", "default"];
    expect(
      defaultRetentionShardGroupMs({
        columns,
        rows: [
          ["short", "48h0m0s", "1h0m0s", 1, false],
          ["autogen", "0s", "168h0m0s", 1, true],
        ],
      }),
    ).toBe(WEEK_MS);
    expect(defaultRetentionShardGroupMs({ columns: ["name"], rows: [["autogen"]] })).toBeUndefined();
  });
});

describe("InfluxQL text", () => {
  it("builds an index-only series probe with an optional upper bound", () => {
    expect(influxDbSeriesProbeSql("device_data", new Date("2024-05-19T00:00:00.500Z"), new Date("2024-05-20T00:00:00Z"))).toBe(`SHOW SERIES FROM "device_data" WHERE time >= '2024-05-19T00:00:00Z' AND time < '2024-05-20T00:00:00Z' LIMIT 1`);
    expect(influxDbSeriesProbeSql("cpu", new Date("2024-05-19T00:00:00Z"))).toBe(`SHOW SERIES FROM "cpu" WHERE time >= '2024-05-19T00:00:00Z' LIMIT 1`);
  });

  it("escapes quotes and backslashes in measurement names", () => {
    expect(influxDbSeriesProbeSql('we"ird\\name')).toBe(`SHOW SERIES FROM "we\\"ird\\\\name" LIMIT 1`);
  });

  it("writes a segment as a visible, editable time range and reads it back", () => {
    const where = influxDbSegmentWhere(new Date("2024-05-13T00:00:00Z"), new Date("2024-05-20T00:00:00Z"));
    expect(where).toBe("time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'");
    expect(parseInfluxDbSegmentWhere(where)).toEqual({ start: new Date("2024-05-13T00:00:00Z"), end: new Date("2024-05-20T00:00:00Z") });
    expect(parseInfluxDbSegmentWhere(`(${where})`)).toBeDefined();
  });

  it("does not treat other conditions as a segment", () => {
    for (const where of [undefined, "", "time >= '2024-05-13T00:00:00Z'", "time > now() - 1h", "host = 'a' AND time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'", "time >= '2024-05-20T00:00:00Z' AND time < '2024-05-13T00:00:00Z'"]) {
      expect(parseInfluxDbSegmentWhere(where), String(where)).toBeUndefined();
    }
  });
});
