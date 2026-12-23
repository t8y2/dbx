import { describe, expect, it, vi } from "vitest";
import {
  findInfluxDbAdjacentSegment,
  findInfluxDbOpenWindow,
  hasInfluxDbTimeLowerBound,
  INFLUXDB_DEFAULT_SHARD_GROUP_MS,
  influxDbFilteredWhere,
  influxDbPointProbeSql,
  influxDbSegmentWhere,
  influxDbSeriesProbeSql,
  influxDbShardGroupStart,
  influxDbTimeLiteral,
  parseInfluxDbDuration,
  parseInfluxDbSegmentWhere,
  type InfluxPointProbe,
  type InfluxSegment,
  type InfluxSeriesProbe,
} from "../influxDbOpenWindow";
import { defaultRetentionShardGroupMs, firstRowTime } from "../influxDbOpenWhere";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = INFLUXDB_DEFAULT_SHARD_GROUP_MS;
const NOW = new Date("2026-12-22T09:00:00Z");
/** InfluxDB 2.x: the reported 168h may be shorter than the real shards, so located groups are confirmed. */
const V2 = { now: NOW, confirmWithPoints: true };

/**
 * A measurement with points at the given times, stored in shards of
 * `shardMs`. The series probe answers the way `SHOW SERIES ... WHERE time`
 * does: per shard, not per point. The point probe reads actual points.
 */
function measurementWithPoints(times: string[], shardMs = WEEK_MS) {
  const points = times.map((time) => Date.parse(time));
  const shards = points.map((point) => influxDbShardGroupStart(point, shardMs));
  const series = vi.fn<InfluxSeriesProbe>(async (from, to) => shards.some((start) => start + shardMs > from.getTime() && (!to || start < to.getTime())));
  const point = vi.fn<InfluxPointProbe>(async (from, to, order) => {
    const inRange = points.filter((time) => time >= from.getTime() && time < to.getTime());
    if (!inRange.length) return undefined;
    return new Date(order === "desc" ? Math.max(...inRange) : Math.min(...inRange));
  });
  return { series, point };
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
    const measurement = measurementWithPoints(["2026-12-22T08:59:00Z"]);
    const window = await findInfluxDbOpenWindow(measurement, { now: NOW });
    expect(window).toEqual({ kind: "found", start: new Date("2026-12-21T00:00:00Z"), end: new Date("2026-12-28T00:00:00Z"), where: "time >= '2026-12-21T00:00:00Z' AND time < '2026-12-28T00:00:00Z'" });
    // One probe finds the current group, one rules out a later one.
    expect(measurement.series).toHaveBeenCalledTimes(2);
    // 1.x reports its real shard duration: the index is trusted, no rows are read.
    expect(measurement.point).not.toHaveBeenCalled();
    await findInfluxDbOpenWindow(measurement, V2);
    expect(measurement.point).toHaveBeenCalledTimes(1);
  });

  it("keeps points from earlier in the current shard group even when the last hour is quiet", async () => {
    // The probe hits on the last hour because the shard holds the measurement, not because of recent points.
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurementWithPoints(["2026-12-21T02:00:00Z"]), { now: NOW }), "2026-12-21T02:00:00Z");
  });

  it("finds data that stopped years ago and opens its newest shard group", async () => {
    // The shape that took down a 590-shard test database: the newest point is in May 2024.
    const measurement = measurementWithPoints(["2023-01-01T00:00:00Z", "2024-05-19T23:55:00Z"]);
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurement, { now: NOW }), "2024-05-19T23:55:00Z");
    expect(measurement.series.mock.calls.length).toBeLessThanOrEqual(20);
    expect(measurement.point).not.toHaveBeenCalled();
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

  it("opens the week holding the newest point when the real shards are longer than reported", async () => {
    // InfluxDB 2.x reports 168h for every bucket. With 52-week shards the index
    // answers for every week a shard covers, including weeks after the last point.
    for (const newest of ["2026-03-02T10:00:00Z", "2026-12-21T08:00:00Z", "2025-06-11T00:00:00Z"]) {
      const measurement = measurementWithPoints(["2024-01-10T00:00:00Z", newest], 52 * WEEK_MS);
      expectOpensNewestShard(await findInfluxDbOpenWindow(measurement, V2), newest);
      expect(measurement.point.mock.calls.length, newest).toBeLessThanOrEqual(10);
      // Each read stays within a few weeks, never the whole shard history.
      for (const [from, to] of measurement.point.mock.calls) expect(to.getTime() - from.getTime()).toBeLessThanOrEqual(16 * WEEK_MS);
    }
  });

  it("reports an empty measurement so it can be read without a range", async () => {
    expect(await findInfluxDbOpenWindow(measurementWithPoints([]), { now: NOW })).toEqual({ kind: "empty" });
  });

  it("finds data older than every probed distance", async () => {
    const measurement = measurementWithPoints(["1900-01-01T00:00:00Z"]);
    expectOpensNewestShard(await findInfluxDbOpenWindow(measurement, { now: NOW }), "1900-01-01T00:00:00Z");
    expect(measurement.series.mock.calls.length).toBeLessThanOrEqual(30);
    // The server rejects time literals before 1677-09-21T00:12:44Z.
    for (const [from] of measurement.series.mock.calls) expect(from.getTime()).toBeGreaterThanOrEqual(Date.parse("1677-09-21T00:12:44Z"));
  });

  it("stops at InfluxDB's earliest time when walking back past the oldest data", async () => {
    const measurement = measurementWithPoints(["1677-09-22T00:00:00Z", "1677-10-01T00:00:00Z"]);
    const opened = await findInfluxDbOpenWindow(measurement, { now: NOW });
    expect(opened.kind).toBe("found");
    if (opened.kind !== "found") return;
    expect(opened.start.toISOString()).toBe("1677-09-27T00:00:00.000Z");
    const first = await findInfluxDbAdjacentSegment(measurement, opened, "older", { now: NOW });
    // The first shard group starts before InfluxDB's earliest time, so its range is clipped to it.
    expect(first?.where).toBe("time >= '1677-09-21T00:12:44Z' AND time < '1677-09-27T00:00:00Z'");
    expect(await findInfluxDbAdjacentSegment(measurement, first!, "older", { now: NOW })).toBeUndefined();
    for (const [from, to] of [...measurement.series.mock.calls, ...measurement.point.mock.calls]) {
      expect(from.getTime()).toBeGreaterThanOrEqual(Date.parse("1677-09-21T00:12:44Z"));
      if (to) expect(to.getTime()).toBeGreaterThanOrEqual(Date.parse("1677-09-21T00:12:44Z"));
    }
  });

  it("falls back to the last hour instead of running unbounded when probing fails", async () => {
    const series = vi.fn<InfluxSeriesProbe>().mockRejectedValue(new Error("not authorized"));
    const point = vi.fn<InfluxPointProbe>();
    expect(await findInfluxDbOpenWindow({ series, point }, { now: NOW })).toEqual({ kind: "fallback", where: "time > now() - 1h", reason: "not authorized" });
  });
});

describe("findInfluxDbAdjacentSegment", () => {
  const POINTS = ["1970-01-02T00:00:00Z", "2019-04-29T03:00:00Z", "2019-05-01T23:00:00Z", "2023-03-01T09:00:00Z", "2024-05-13T00:00:00Z", "2024-05-19T23:55:00Z", "2026-12-22T08:59:00Z"];
  const DATA_SHARDS = [...new Set(POINTS.map((point) => influxDbShardGroupStart(Date.parse(point), WEEK_MS)))].sort((a, b) => b - a);

  async function walk(start: InfluxSegment, direction: "older" | "newer", measurement: ReturnType<typeof measurementWithPoints>, options = { now: NOW }) {
    const visited: number[] = [];
    for (let segment: InfluxSegment | undefined = start; segment; segment = await findInfluxDbAdjacentSegment(measurement, segment, direction, options)) {
      visited.push(segment.start.getTime());
    }
    return visited;
  }

  it("steps back through every shard group that holds data, skipping empty years, and stops at the oldest", async () => {
    const measurement = measurementWithPoints(POINTS);
    const opened = await findInfluxDbOpenWindow(measurement, { now: NOW });
    if (opened.kind !== "found") throw new Error(opened.kind);
    measurement.series.mockClear();
    const visited = await walk(opened, "older", measurement);
    expect(visited).toEqual(DATA_SHARDS);
    // Every step is a handful of index probes, even across a 49-year gap.
    expect(measurement.series.mock.calls.length / visited.length).toBeLessThanOrEqual(25);
    expect(measurement.point).not.toHaveBeenCalled();
    // Confirming each group with a row, as on 2.x, visits the same groups.
    expect(await walk(opened, "older", measurement, V2)).toEqual(DATA_SHARDS);
  });

  it("steps forward again through the same shard groups", async () => {
    const measurement = measurementWithPoints(POINTS);
    const oldest = DATA_SHARDS[DATA_SHARDS.length - 1]!;
    const start = { start: new Date(oldest), end: new Date(oldest + WEEK_MS), where: "" };
    expect(await walk(start, "newer", measurement)).toEqual([...DATA_SHARDS].reverse());
  });

  it("walks weeks holding data when the real shards are longer than reported", async () => {
    // A 2.x bucket with 52-week shards: the index can't tell its weeks apart, the point reads can.
    const points = ["2025-02-03T00:00:00Z", "2025-02-20T00:00:00Z", "2025-11-05T00:00:00Z", "2026-07-01T00:00:00Z"];
    const weeks = points.map((point) => influxDbShardGroupStart(Date.parse(point), WEEK_MS));
    const measurement = measurementWithPoints(points, 52 * WEEK_MS);
    const opened = await findInfluxDbOpenWindow(measurement, V2);
    if (opened.kind !== "found") throw new Error(opened.kind);
    const visited = await walk(opened, "older", measurement, V2);
    expect(visited).toEqual([...weeks].reverse());
    const back = { start: new Date(weeks[0]!), end: new Date(weeks[0]! + WEEK_MS), where: "" };
    expect(await walk(back, "newer", measurement, V2)).toEqual(weeks);
  });

  it("never returns a segment overlapping the current one", async () => {
    const measurement = measurementWithPoints(["2024-05-14T00:00:00Z", "2024-05-15T00:00:00Z"]);
    const current = { start: new Date("2024-05-13T00:00:00Z"), end: new Date("2024-05-20T00:00:00Z") };
    expect(await findInfluxDbAdjacentSegment(measurement, current, "older", { now: NOW })).toBeUndefined();
    expect(await findInfluxDbAdjacentSegment(measurement, current, "newer", { now: NOW })).toBeUndefined();
  });

  it("steps away from a range edited off the shard group grid instead of returning the group around it", async () => {
    const measurement = measurementWithPoints(["2024-05-14T00:00:00Z", "2024-05-15T12:00:00Z", "2024-05-16T12:00:00Z"]);
    const oneDay = { start: new Date("2024-05-15T00:00:00Z"), end: new Date("2024-05-16T00:00:00Z") };
    expect((await findInfluxDbAdjacentSegment(measurement, oneDay, "older", { now: NOW }))?.where).toBe("time >= '2024-05-13T00:00:00Z' AND time < '2024-05-15T00:00:00Z'");
    expect((await findInfluxDbAdjacentSegment(measurement, oneDay, "newer", { now: NOW }))?.where).toBe("time >= '2024-05-16T00:00:00Z' AND time < '2024-05-20T00:00:00Z'");
    // No read reaches into the edited range itself.
    for (const [from, to] of measurement.point.mock.calls) expect(to.getTime() <= oneDay.start.getTime() || from.getTime() >= oneDay.end.getTime()).toBe(true);
  });

  it("skips the rest of the surrounding group when it has no points outside the edited range", async () => {
    const measurement = measurementWithPoints(["2024-05-01T00:00:00Z", "2024-05-15T12:00:00Z"]);
    const oneDay = { start: new Date("2024-05-15T00:00:00Z"), end: new Date("2024-05-16T00:00:00Z") };
    expect((await findInfluxDbAdjacentSegment(measurement, oneDay, "older", { now: NOW }))?.where).toBe("time >= '2024-04-29T00:00:00Z' AND time < '2024-05-06T00:00:00Z'");
    expect(await findInfluxDbAdjacentSegment(measurement, oneDay, "newer", { now: NOW })).toBeUndefined();
  });

  it("follows shorter shard groups", async () => {
    const measurement = measurementWithPoints(["2026-12-20T05:00:00Z", "2026-12-22T05:20:00Z"], DAY_MS);
    const segment = await findInfluxDbAdjacentSegment(measurement, { start: new Date("2026-12-22T00:00:00Z"), end: new Date("2026-12-23T00:00:00Z") }, "older", { now: NOW, shardGroupMs: DAY_MS });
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

  it("reads a point's time from a one-row result", () => {
    expect(firstRowTime({ columns: ["time", "value"], rows: [["2024-05-19T23:55:00.123456789Z", 1]] })).toEqual(new Date("2024-05-19T23:55:00.123Z"));
    expect(firstRowTime({ columns: ["time", "value"], rows: [] })).toBeUndefined();
    expect(() => firstRowTime({ columns: ["time"], rows: [["soon"]] })).toThrow();
  });
});

describe("InfluxQL text", () => {
  it("builds an index-only series probe with an optional upper bound", () => {
    expect(influxDbSeriesProbeSql("device_data", new Date("2024-05-19T00:00:00.500Z"), new Date("2024-05-20T00:00:00Z"))).toBe(`SHOW SERIES FROM "device_data" WHERE time >= '2024-05-19T00:00:00Z' AND time < '2024-05-20T00:00:00Z' LIMIT 1`);
    expect(influxDbSeriesProbeSql("cpu", new Date("2024-05-19T00:00:00Z"))).toBe(`SHOW SERIES FROM "cpu" WHERE time >= '2024-05-19T00:00:00Z' LIMIT 1`);
  });

  it("builds a bounded one-row point read", () => {
    expect(influxDbPointProbeSql("cpu", new Date("2024-05-13T00:00:00Z"), new Date("2024-05-20T00:00:00Z"), "desc")).toBe(`SELECT * FROM "cpu" WHERE time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z' ORDER BY time DESC LIMIT 1`);
  });

  it("escapes quotes and backslashes in measurement names", () => {
    expect(influxDbSeriesProbeSql('we"ird\\name')).toBe(`SHOW SERIES FROM "we\\"ird\\\\name" LIMIT 1`);
  });

  it("writes a segment as a visible, editable time range and reads it back", () => {
    const where = influxDbSegmentWhere(new Date("2024-05-13T00:00:00Z"), new Date("2024-05-20T00:00:00Z"));
    expect(where).toBe("time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'");
    expect(parseInfluxDbSegmentWhere(where)).toEqual({ start: new Date("2024-05-13T00:00:00Z"), end: new Date("2024-05-20T00:00:00Z") });
    expect(parseInfluxDbSegmentWhere(`(${where});`)).toBeDefined();
  });

  it("reads a segment AND-ed with a filter, keeping the filter", () => {
    const range = "time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'";
    expect(parseInfluxDbSegmentWhere(`host = 'a' AND ${range}`)?.filter).toBe("host = 'a'");
    expect(parseInfluxDbSegmentWhere(`(host = 'a' OR host = 'b') AND ${range}`)?.filter).toBe("(host = 'a' OR host = 'b')");
    // The grid combines its own filter rules as (typed) AND (rules).
    expect(parseInfluxDbSegmentWhere(`(${range}) AND ("region" = 'eu')`)?.filter).toBe(`("region" = 'eu')`);
    expect(parseInfluxDbSegmentWhere(`note = 'x AND time < 1' AND ${range}`)?.filter).toBe("note = 'x AND time < 1'");
  });

  it("does not treat other conditions as a segment", () => {
    for (const where of [
      undefined,
      "",
      "time >= '2024-05-13T00:00:00Z'",
      "time > now() - 1h",
      "host = 'a' OR time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'",
      "time >= '2024-05-20T00:00:00Z' AND time < '2024-05-13T00:00:00Z'",
      "time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z' AND time < '2024-05-18T00:00:00Z'",
    ]) {
      expect(parseInfluxDbSegmentWhere(where), String(where)).toBeUndefined();
    }
  });

  it("tells conditions that bound time from below from those that would scan every shard", () => {
    for (const where of ["time >= '2024-05-13T00:00:00Z'", "time > now() - 1h", `host = 'a' AND "time" >= '2024-01-01T00:00:00Z'`, "(time = '2024-05-13T00:00:00Z')"]) expect(hasInfluxDbTimeLowerBound(where), where).toBe(true);
    for (const where of [undefined, "", "host = 'a'", "time < '2024-05-13T00:00:00Z'", "host = 'a' OR time > now() - 1h", "time > now() - 1h OR host = 'a'", "(time > now() - 1h OR host = 'a')", "note = 'time > 1'"]) {
      expect(hasInfluxDbTimeLowerBound(where), String(where)).toBe(false);
    }
    // An OR the range is AND-ed onto is bounded as a whole.
    const bounded = influxDbFilteredWhere("time > now() - 1h OR host = 'a'", "time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'");
    expect(bounded).toBe("(time > now() - 1h OR host = 'a') AND time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'");
    expect(hasInfluxDbTimeLowerBound(bounded)).toBe(true);
  });

  it("AND-s a range onto a filter so it can be read back and stepped", () => {
    const range = "time >= '2024-05-13T00:00:00Z' AND time < '2024-05-20T00:00:00Z'";
    expect(influxDbFilteredWhere(undefined, range)).toBe(range);
    expect(influxDbFilteredWhere("  ", range)).toBe(range);
    expect(influxDbFilteredWhere("host = 'a'", range)).toBe(`host = 'a' AND ${range}`);
    expect(influxDbFilteredWhere("host = 'a' OR host = 'b'", range)).toBe(`(host = 'a' OR host = 'b') AND ${range}`);
    for (const filter of ["host = 'a'", "host = 'a' OR host = 'b'", "a = 1 AND b = 2"]) {
      expect(parseInfluxDbSegmentWhere(influxDbFilteredWhere(filter, range))?.start).toEqual(new Date("2024-05-13T00:00:00Z"));
    }
  });
});
