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
 *
 * The shard group duration comes from the retention policy, but InfluxDB 2.x
 * reports 168h there whatever the bucket uses. When the real shards are
 * longer, every week a shard covers answers the index probe, so on 2.x the
 * group the probes settle on is confirmed with a one-row read (`ORDER BY time
 * DESC LIMIT 1`, bounded to that group), and the search moves on past groups
 * that turn out to be empty. 1.x reports the real duration, so it skips the
 * read, which on a wide measurement costs as much as a page; it only reads to
 * confirm the part of a group left over when the user edited the range.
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
const MAX_PROBES = 80;
const MAX_POINT_READS = 20;
/** Widest range, in groups, one point read covers while skipping groups the index wrongly reports. */
const MAX_POINT_READ_GROUPS = 16;
/** The earliest and latest times InfluxDB can store. */
const INFLUXDB_MIN_TIME_MS = Date.parse("1677-09-21T00:12:44Z");
const INFLUXDB_MAX_TIME_MS = Date.parse("2262-04-11T23:47:16Z");
/** Go's zero time (0001-01-01T00:00:00Z), which InfluxDB truncates shard group starts against. */
const GO_ZERO_TIME_MS = -62135596800000;

/** True when a shard overlapping [from, to) indexes the measurement (`to` open-ended when omitted). */
export type InfluxSeriesProbe = (from: Date, to?: Date) => Promise<boolean>;
/** Time of the newest (`desc`) or oldest (`asc`) point in [from, to), undefined when there is none. */
export type InfluxPointProbe = (from: Date, to: Date, order: "asc" | "desc") => Promise<Date | undefined>;

export interface InfluxProbes {
  series: InfluxSeriesProbe;
  point: InfluxPointProbe;
}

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
  /**
   * Confirm every located group with a one-row read. Needed when the real
   * shards may be longer than `shardGroupMs`, as on InfluxDB 2.x, which
   * reports 168h for every bucket.
   */
  confirmWithPoints?: boolean;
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

/** Reads the one newest or oldest point of a range; bounded, so it touches only the shards the range covers. */
export function influxDbPointProbeSql(measurement: string, from: Date, to: Date, order: "asc" | "desc"): string {
  return `SELECT * FROM ${influxDbQuoteIdentifier(measurement)} WHERE ${influxDbSegmentWhere(from, to)} ORDER BY time ${order.toUpperCase()} LIMIT 1`;
}

export function influxDbSegmentWhere(start: Date, end: Date): string {
  return `time >= ${influxDbTimeLiteral(start)} AND time < ${influxDbTimeLiteral(end)}`;
}

/** Index just past the parenthesis or quote opened at `open`, or -1 when it is never closed. */
function skipGroup(text: string, open: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return i + 1;
    if (depth === 0 && !quote) return i + 1;
  }
  return -1;
}

/** Drops parentheses around the whole condition, and a trailing semicolon. */
function unwrap(text: string): string {
  let current = text.trim().replace(/;\s*$/, "").trim();
  while (current.startsWith("(") && skipGroup(current, 0) === current.length) current = current.slice(1, -1).trim();
  return current;
}

/** Splits a condition at its top-level ANDs: null when it has a top-level OR, a single part when it can't be read. */
function splitAnd(text: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === "(" || char === "'" || char === '"') {
      const next = skipGroup(text, i);
      if (next < 0) return [text];
      i = next;
      continue;
    }
    const keyword = /^\s+(and|or)(?=[\s(])\s*/i.exec(text.slice(i));
    if (keyword) {
      if (keyword[1]!.toLowerCase() === "or") return null;
      parts.push(text.slice(start, i).trim());
      i += keyword[0].length;
      start = i;
      continue;
    }
    i++;
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/** The AND-ed terms of a condition, with parenthesized AND chains flattened. */
function conjuncts(where: string): string[] {
  const whole = unwrap(where);
  if (!whole) return [];
  const parts = splitAnd(whole) ?? [whole];
  if (parts.length === 1) return parts;
  return parts.flatMap((part) => {
    const inner = unwrap(part);
    if (inner === part) return [part];
    const nested = conjuncts(inner);
    return nested.length > 1 ? nested : [part];
  });
}

const SEGMENT_START = /^"?time"?\s*>=\s*'([^']+)'$/i;
const SEGMENT_END = /^"?time"?\s*<\s*'([^']+)'$/i;
const TIME_LOWER_BOUND = /^"?time"?\s*(>=|>|=)(?!=)/i;

/**
 * Reads a `time >= '…' AND time < '…'` condition back into its range, with
 * any other AND-ed terms as `filter`. Undefined for a condition that isn't
 * bounded by exactly one such range.
 */
export function parseInfluxDbSegmentWhere(where: string | undefined): { start: Date; end: Date; filter?: string } | undefined {
  if (!where) return undefined;
  const terms = conjuncts(where);
  const starts = terms.filter((term) => SEGMENT_START.test(term));
  const ends = terms.filter((term) => SEGMENT_END.test(term));
  if (starts.length !== 1 || ends.length !== 1) return undefined;
  const start = Date.parse(SEGMENT_START.exec(starts[0]!)![1]!);
  const end = Date.parse(SEGMENT_END.exec(ends[0]!)![1]!);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return undefined;
  const filter = terms.filter((term) => term !== starts[0] && term !== ends[0]).join(" AND ");
  return { start: new Date(start), end: new Date(end), ...(filter ? { filter } : {}) };
}

/** True when the condition sets a lower time bound, so a read doesn't plan every older shard. */
export function hasInfluxDbTimeLowerBound(where: string | undefined): boolean {
  // A term with a top-level OR is bounded only on one side of it: `time > x OR host = 'a'` still reads every shard.
  return !!where && conjuncts(where).some((term) => TIME_LOWER_BOUND.test(term) && splitAnd(unwrap(term)) !== null);
}

/** AND-s a time range onto a filter, keeping the filter's own terms at the top level so the range can be stepped. */
export function influxDbFilteredWhere(filter: string | undefined, range: string): string {
  const trimmed = filter ? unwrap(filter) : "";
  if (!trimmed) return range;
  return `${splitAnd(trimmed) === null ? `(${trimmed})` : trimmed} AND ${range}`;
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

/** A point search result: the point's time, or the group to resume the index search from when a range was empty. */
type PointSearch = { time: number } | { resume: number } | undefined;

/**
 * Shard groups numbered from Go's zero time, so group k covers
 * [start(k), start(k + 1)). Every probe and segment is kept inside
 * [floor, ceiling), so a search never returns time the current segment covers.
 */
class ShardGroups {
  private probes = 0;
  private pointReads = 0;
  private readonly min: number;
  private readonly max: number;

  constructor(
    private readonly measurement: InfluxProbes,
    private readonly durationMs: number,
    private readonly confirmWithPoints: boolean,
    private readonly floorMs = INFLUXDB_MIN_TIME_MS,
    private readonly ceilingMs = INFLUXDB_MAX_TIME_MS,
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

  /** The group's start, kept inside [floor, ceiling] so it can be written as a literal. */
  private bound(index: number): number {
    return Math.min(Math.max(GO_ZERO_TIME_MS + index * this.durationMs, this.floorMs), this.ceilingMs);
  }

  segment(index: number): InfluxSegment {
    const start = new Date(this.bound(index));
    const end = new Date(this.bound(index + 1));
    return { start, end, where: influxDbSegmentWhere(start, end) };
  }

  /** Whether the index alone can be trusted for this group: shards match groups and none of it is cut off. */
  private trustsIndex(index: number): boolean {
    return !this.confirmWithPoints && this.bound(index) === this.start(index).getTime() && this.bound(index + 1) === this.start(index + 1).getTime();
  }

  /** Whether any group in [from, to) holds the measurement; `to` open-ended when omitted. */
  private async holdsData(from: number, to?: number): Promise<boolean> {
    const start = this.bound(from);
    const end = to === undefined ? (this.ceilingMs < INFLUXDB_MAX_TIME_MS ? this.ceilingMs : undefined) : this.bound(to);
    if (end !== undefined && start >= end) return false;
    if (++this.probes > MAX_PROBES) throw new Error("too many probes");
    return this.measurement.series(new Date(start), end === undefined ? undefined : new Date(end));
  }

  /** Time of the newest or oldest point in groups [from, to). */
  private async point(from: number, to: number, order: "asc" | "desc"): Promise<number | undefined> {
    const start = this.bound(from);
    const end = this.bound(to);
    if (start >= end) return undefined;
    if (++this.pointReads > MAX_POINT_READS) throw new Error("too many point reads");
    return (await this.measurement.point(new Date(start), new Date(end), order))?.getTime();
  }

  /** Group indexes at growing distances from `timeMs` in the search direction, ending at InfluxDB's time bound. */
  private candidates(timeMs: number, direction: -1 | 1): number[] {
    return [...SEARCH_DISTANCES_MS.map((distance) => this.indexOf(timeMs + direction * distance)), direction < 0 ? this.min : this.max];
  }

  /**
   * The newest group before group `before` (exclusive) that the series index
   * reports, or the newest overall when `before` is omitted. Probes growing
   * distances back until a range holds data, then halves the gap to a single group.
   */
  private async newestIndexed(nowMs: number, before?: number): Promise<number | undefined> {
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

  /** The oldest group at or after group `from` that the series index reports. */
  private async oldestIndexed(from: number): Promise<number | undefined> {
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

  /**
   * Newest point at or before group `index`. A shard longer than a group
   * makes the index report groups it covers without points, so when `index`
   * is empty the read widens backwards while the index still reports series.
   */
  private async newestPointFrom(index: number): Promise<PointSearch> {
    let from = index;
    let to = index + 1;
    for (let span = 1; ;) {
      const time = await this.point(from, to, "desc");
      if (time !== undefined) return { time };
      if (from <= this.min) return undefined;
      // Shards match groups here: the index is right about every other group.
      if (!this.confirmWithPoints) return { resume: from };
      span = Math.min(span * 2, MAX_POINT_READ_GROUPS);
      to = from;
      from = Math.max(to - span, this.min);
      if (!(await this.holdsData(from, to))) return { resume: from };
    }
  }

  /** Oldest point at or after group `index`; the mirror of `newestPointFrom`. */
  private async oldestPointFrom(index: number): Promise<PointSearch> {
    let from = index;
    let to = index + 1;
    for (let span = 1; ;) {
      const time = await this.point(from, to, "asc");
      if (time !== undefined) return { time };
      if (to > this.max) return undefined;
      if (!this.confirmWithPoints) return { resume: to };
      span = Math.min(span * 2, MAX_POINT_READ_GROUPS);
      from = to;
      to = Math.min(from + span, this.max + 1);
      if (!(await this.holdsData(from, to))) return { resume: to };
    }
  }

  /** The newest group before group `before` (or overall) holding a point. */
  async newest(nowMs: number, before?: number): Promise<number | undefined> {
    for (let limit = before; ;) {
      const index = await this.newestIndexed(nowMs, limit);
      if (index === undefined || this.trustsIndex(index)) return index;
      const found = await this.newestPointFrom(index);
      if (!found) return undefined;
      if ("time" in found) return this.indexOf(found.time);
      limit = found.resume;
    }
  }

  /** The oldest group at or after group `from` holding a point. */
  async oldest(from: number): Promise<number | undefined> {
    for (let start = from; start <= this.max;) {
      const index = await this.oldestIndexed(start);
      if (index === undefined || this.trustsIndex(index)) return index;
      const found = await this.oldestPointFrom(index);
      if (!found) return undefined;
      if ("time" in found) return this.indexOf(found.time);
      start = found.resume;
    }
    return undefined;
  }
}

/** Finds the newest shard group that holds the measurement, the segment a table data view opens. */
export async function findInfluxDbOpenWindow(measurement: InfluxProbes, options: InfluxSegmentSearchOptions = {}): Promise<InfluxOpenWindow> {
  const groups = new ShardGroups(measurement, options.shardGroupMs ?? INFLUXDB_DEFAULT_SHARD_GROUP_MS, !!options.confirmWithPoints);
  try {
    const newest = await groups.newest((options.now ?? new Date()).getTime());
    return newest === undefined ? { kind: "empty" } : { kind: "found", ...groups.segment(newest) };
  } catch (error) {
    return { kind: "fallback", where: INFLUXDB_FALLBACK_OPEN_WHERE, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The shard group next to `current` that holds data: the newest one before
 * its start (`older`) or the oldest one from its end (`newer`), cut so it
 * never overlaps `current` even when `current` was edited off the group grid.
 * Undefined when there is none. Groups without data in between are skipped.
 */
export async function findInfluxDbAdjacentSegment(measurement: InfluxProbes, current: { start: Date; end: Date }, direction: "older" | "newer", options: InfluxSegmentSearchOptions = {}): Promise<InfluxSegment | undefined> {
  const startMs = current.start.getTime();
  const endMs = current.end.getTime();
  // A segment clipped to InfluxDB's time range has nothing beyond it.
  if (direction === "older" ? startMs <= INFLUXDB_MIN_TIME_MS : endMs >= INFLUXDB_MAX_TIME_MS) return undefined;
  const durationMs = options.shardGroupMs ?? INFLUXDB_DEFAULT_SHARD_GROUP_MS;
  const confirm = !!options.confirmWithPoints;
  const groups = direction === "older" ? new ShardGroups(measurement, durationMs, confirm, INFLUXDB_MIN_TIME_MS, startMs) : new ShardGroups(measurement, durationMs, confirm, endMs, INFLUXDB_MAX_TIME_MS);
  const index =
    direction === "older"
      ? // The group holding `start` stays a candidate when `start` is not on a group boundary; the ceiling cuts it at `start`.
        await groups.newest((options.now ?? new Date()).getTime(), groups.indexOf(startMs - 1) + 1)
      : await groups.oldest(groups.indexOf(endMs));
  return index === undefined ? undefined : groups.segment(index);
}
