/**
 * Time segments for browsing an InfluxDB 1.x/2.x measurement (InfluxQL).
 *
 * Without a `time` predicate InfluxQL plans an iterator for every shard,
 * series and field in the measurement before it can return the newest rows.
 * On a database with hundreds of shards and wide measurements that is a full
 * scan: it can take minutes and run the server out of memory. A fixed
 * `now() - 5m` window is not the answer either (#15673): measurements whose
 * newest data is older than the window open empty, and paging can never
 * reach older rows.
 *
 * Instead the table data view reads one shard group at a time. It opens the
 * newest shard group that holds the measurement, as a visible, editable
 * `time >= '…' AND time < '…'` condition, pages within it, and steps to the
 * next older or newer shard group that holds data. Every read is bounded by
 * one shard group, and every point stays reachable.
 *
 * Shard groups are located with `SHOW SERIES ... WHERE time` probes, which
 * read only the series index (milliseconds). A probe answers per shard, not
 * per point: a shard whose time range overlaps the probe counts as a hit when
 * it indexes the measurement. The search therefore works on whole shard
 * groups, numbered the way InfluxDB lays them out.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const YEAR_MS = 365 * DAY_MS;

/** Shard group duration of an infinite retention policy, InfluxDB's default. */
export const INFLUXDB_DEFAULT_SHARD_GROUP_MS = 7 * DAY_MS;
/** Distances probed from the starting point before narrowing down; InfluxDB's time bound follows. */
const SEARCH_DISTANCES_MS = [HOUR_MS, DAY_MS, 7 * DAY_MS, 30 * DAY_MS, YEAR_MS, 5 * YEAR_MS, 20 * YEAR_MS, 60 * YEAR_MS];
/** Used when the newest data can't be located, so the open never runs unbounded. */
export const INFLUXDB_FALLBACK_OPEN_WHERE = "time > now() - 1h";
const MAX_PROBES = 60;
/** The earliest and latest times InfluxDB can store. */
const INFLUXDB_MIN_TIME_MS = Date.parse("1677-09-21T00:12:44Z");
const INFLUXDB_MAX_TIME_MS = Date.parse("2262-04-11T23:47:16Z");
/** Go's zero time (0001-01-01T00:00:00Z), which InfluxDB truncates shard group starts against. */
const GO_ZERO_TIME_MS = -62135596800000;

/** True when a shard overlapping [from, to) indexes the measurement (`to` open-ended when omitted). */
export type InfluxSeriesProbe = (from: Date, to?: Date) => Promise<boolean>;

/** One shard group's time range, [start, end). */
export interface InfluxSegment {
  start: Date;
  end: Date;
  where: string;
}

export type InfluxOpenWindow =
  /** Newest shard group located; open it. */
  | ({ kind: "found" } & InfluxSegment)
  /** The measurement has no series, so an unbounded read is cheap. */
  | { kind: "empty" }
  /** Probing failed; open the fallback window. */
  | { kind: "fallback"; where: string; reason: string };

export interface InfluxSegmentSearchOptions {
  now?: Date;
  /** Shard group duration of the retention policy the measurement is read from. */
  shardGroupMs?: number;
}

export function influxDbQuoteIdentifier(name: string): string {
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** RFC 3339 with whole seconds, the form InfluxQL time literals accept. */
export function influxDbTimeLiteral(date: Date): string {
  return `'${new Date(Math.floor(date.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z")}'`;
}

export function influxDbSeriesProbeSql(measurement: string, from?: Date, to?: Date): string {
  const conditions = [from ? `time >= ${influxDbTimeLiteral(from)}` : "", to ? `time < ${influxDbTimeLiteral(to)}` : ""].filter(Boolean);
  return `SHOW SERIES FROM ${influxDbQuoteIdentifier(measurement)}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} LIMIT 1`;
}

export function influxDbSegmentWhere(start: Date, end: Date): string {
  return `time >= ${influxDbTimeLiteral(start)} AND time < ${influxDbTimeLiteral(end)}`;
}

const SEGMENT_WHERE = /^\s*\(?\s*time\s*>=\s*'([^']+)'\s+and\s+time\s*<\s*'([^']+)'\s*\)?\s*;?\s*$/i;

/** Reads a `time >= '…' AND time < '…'` condition back into its range; undefined for any other condition. */
export function parseInfluxDbSegmentWhere(where: string | undefined): { start: Date; end: Date } | undefined {
  const match = where ? SEGMENT_WHERE.exec(where) : null;
  if (!match) return undefined;
  const start = Date.parse(match[1]!);
  const end = Date.parse(match[2]!);
  return Number.isFinite(start) && Number.isFinite(end) && start < end ? { start: new Date(start), end: new Date(end) } : undefined;
}

/** Start of the shard group containing `timeMs`, as InfluxDB lays them out (weekly groups begin on Mondays). */
export function influxDbShardGroupStart(timeMs: number, shardGroupMs: number): number {
  const offset = (((timeMs - GO_ZERO_TIME_MS) % shardGroupMs) + shardGroupMs) % shardGroupMs;
  return timeMs - offset;
}

/** Parses an InfluxDB duration such as `168h0m0s`; undefined for an unknown or zero value. */
export function parseInfluxDbDuration(text: string): number | undefined {
  const units: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60_000, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS };
  const parts = [...text.trim().matchAll(/(\d+)(ns|us|µs|ms|s|m|h|d|w)/g)];
  if (!parts.length || parts.map((part) => part[0]).join("") !== text.trim()) return undefined;
  const ms = parts.reduce((sum, [, amount, unit]) => sum + Number(amount) * units[unit!]!, 0);
  return ms > 0 ? ms : undefined;
}

/** Shard groups numbered from Go's zero time, so group k covers [start(k), start(k + 1)). */
class ShardGroups {
  private probes = 0;
  private readonly min: number;
  private readonly max: number;

  constructor(
    private readonly probe: InfluxSeriesProbe,
    private readonly durationMs: number,
  ) {
    this.min = this.indexOf(INFLUXDB_MIN_TIME_MS);
    this.max = this.indexOf(INFLUXDB_MAX_TIME_MS);
  }

  indexOf(timeMs: number): number {
    return Math.floor((timeMs - GO_ZERO_TIME_MS) / this.durationMs);
  }

  start(index: number): Date {
    return new Date(GO_ZERO_TIME_MS + index * this.durationMs);
  }

  /** The group's start, kept inside InfluxDB's time range so it can be written as a literal. */
  private bound(index: number): Date {
    return new Date(Math.min(Math.max(GO_ZERO_TIME_MS + index * this.durationMs, INFLUXDB_MIN_TIME_MS), INFLUXDB_MAX_TIME_MS));
  }

  segment(index: number): InfluxSegment {
    const start = this.bound(index);
    const end = this.bound(index + 1);
    return { start, end, where: influxDbSegmentWhere(start, end) };
  }

  /** Whether any group in [from, to) holds the measurement; `to` open-ended when omitted. */
  private async holdsData(from: number, to?: number): Promise<boolean> {
    if (++this.probes > MAX_PROBES) throw new Error("too many probes");
    return this.probe(this.bound(from), to === undefined ? undefined : this.bound(to));
  }

  /** Group indexes at growing distances from `timeMs` in the search direction, ending at InfluxDB's time bound. */
  private candidates(timeMs: number, direction: -1 | 1): number[] {
    return [...SEARCH_DISTANCES_MS.map((distance) => this.indexOf(timeMs + direction * distance)), direction < 0 ? this.min : this.max];
  }

  /**
   * The newest group before group `before` (exclusive) that holds data, or
   * the newest overall when `before` is omitted. Probes growing distances
   * back until a range holds data, then halves the gap to a single group.
   */
  async newest(nowMs: number, before?: number): Promise<number | undefined> {
    let hit: number | undefined;
    let miss = before;
    for (const index of this.candidates(before === undefined ? nowMs : this.start(before).getTime() - 1, -1)) {
      const candidate = miss === undefined ? index : Math.min(index, miss - 1);
      if (candidate < this.min) break;
      if (await this.holdsData(candidate, before)) {
        hit = candidate;
        break;
      }
      miss = candidate;
    }
    if (hit === undefined) return undefined;
    if (miss === undefined) {
      // An open-ended search hit straight away: points may be stamped in the future.
      let step = 1;
      miss = hit + step;
      while (miss <= this.max && (await this.holdsData(miss))) {
        hit = miss;
        step *= 2;
        miss = Math.min(hit + step, this.max + 1);
      }
    }
    while (miss - hit > 1) {
      const middle = Math.floor((hit + miss) / 2);
      if (await this.holdsData(middle, before)) hit = middle;
      else miss = middle;
    }
    return hit;
  }

  /** The oldest group at or after group `from` that holds data. */
  async oldest(from: number): Promise<number | undefined> {
    if (!(await this.holdsData(from))) return undefined;
    let miss = from - 1;
    let hit: number | undefined;
    for (const index of this.candidates(this.start(from).getTime(), 1)) {
      const candidate = Math.max(index, miss + 1);
      if (await this.holdsData(from, candidate + 1)) {
        hit = candidate;
        break;
      }
      miss = candidate;
    }
    if (hit === undefined) return undefined;
    while (hit - miss > 1) {
      const middle = Math.floor((hit + miss) / 2);
      if (await this.holdsData(from, middle + 1)) hit = middle;
      else miss = middle;
    }
    return hit;
  }
}

/** Finds the newest shard group that holds the measurement, the segment a table data view opens. */
export async function findInfluxDbOpenWindow(probe: InfluxSeriesProbe, options: InfluxSegmentSearchOptions = {}): Promise<InfluxOpenWindow> {
  const groups = new ShardGroups(probe, options.shardGroupMs ?? INFLUXDB_DEFAULT_SHARD_GROUP_MS);
  try {
    const newest = await groups.newest((options.now ?? new Date()).getTime());
    return newest === undefined ? { kind: "empty" } : { kind: "found", ...groups.segment(newest) };
  } catch (error) {
    return { kind: "fallback", where: INFLUXDB_FALLBACK_OPEN_WHERE, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The shard group next to `current` that holds data: the newest one before
 * its start (`older`) or the oldest one from its end (`newer`). Undefined when
 * there is none. Groups without data in between are skipped.
 */
export async function findInfluxDbAdjacentSegment(probe: InfluxSeriesProbe, current: { start: Date; end: Date }, direction: "older" | "newer", options: InfluxSegmentSearchOptions = {}): Promise<InfluxSegment | undefined> {
  // A segment clipped to InfluxDB's time range has nothing beyond it.
  if (direction === "older" ? current.start.getTime() <= INFLUXDB_MIN_TIME_MS : current.end.getTime() >= INFLUXDB_MAX_TIME_MS) return undefined;
  const groups = new ShardGroups(probe, options.shardGroupMs ?? INFLUXDB_DEFAULT_SHARD_GROUP_MS);
  const index =
    direction === "older"
      ? // The group holding `start` stays older than the segment when `start` is not on a group boundary.
        await groups.newest((options.now ?? new Date()).getTime(), groups.indexOf(current.start.getTime() - 1) + 1)
      : await groups.oldest(groups.indexOf(current.end.getTime()));
  return index === undefined ? undefined : groups.segment(index);
}
