import * as api from "@/lib/backend/api";
import i18n from "@/i18n";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import type { DatabaseType, QueryResult } from "@/types/database";
import { findInfluxDbAdjacentSegment, findInfluxDbOpenWindow, hasInfluxDbTimeLowerBound, influxDbFilteredWhere, influxDbPointProbeSql, influxDbQuoteIdentifier, influxDbSeriesProbeSql, parseInfluxDbDuration, type InfluxOpenWindow, type InfluxProbes, type InfluxSegment } from "./influxDbOpenWindow";

export interface InfluxDbOpenWhereTarget {
  connectionId: string;
  database: string;
  tableName: string;
}

/** InfluxQL engines (1.x, and 2.x through its v1 API). InfluxDB 3 speaks SQL and is not covered here. */
export function needsInfluxDbOpenWindow(databaseType: DatabaseType | undefined): boolean {
  return databaseType === "influxdb";
}

/** Shard group duration of the database's default retention policy, the one table data is read from. */
export function defaultRetentionShardGroupMs(result: Pick<QueryResult, "columns" | "rows">): number | undefined {
  const durationColumn = result.columns.indexOf("shardGroupDuration");
  const defaultColumn = result.columns.indexOf("default");
  if (durationColumn < 0) return undefined;
  const row = result.rows.find((candidate) => defaultColumn < 0 || candidate[defaultColumn] === true || candidate[defaultColumn] === "true") ?? result.rows[0];
  const duration = row?.[durationColumn];
  return typeof duration === "string" ? parseInfluxDbDuration(duration) : undefined;
}

async function query(target: InfluxDbOpenWhereTarget, sql: string): Promise<QueryResult> {
  const result = await api.executeQuery(target.connectionId, target.database, sql);
  if (result.execution_error) throw new Error(`InfluxQL failed: ${sql}`);
  return result;
}

async function shardGroupMs(target: InfluxDbOpenWhereTarget): Promise<number | undefined> {
  return query(target, `SHOW RETENTION POLICIES ON ${influxDbQuoteIdentifier(target.database)}`)
    .then(defaultRetentionShardGroupMs)
    .catch(() => undefined);
}

/** Time of the first row of a result's `time` column, as InfluxDB returns it (RFC 3339). */
export function firstRowTime(result: Pick<QueryResult, "columns" | "rows">): Date | undefined {
  const value = result.rows[0]?.[result.columns.indexOf("time")];
  if (value === undefined || value === null) return undefined;
  const time = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(time)) throw new Error(`Unreadable InfluxDB time: ${String(value)}`);
  return new Date(time);
}

function probes(target: InfluxDbOpenWhereTarget): InfluxProbes {
  return {
    series: async (from, to) => (await query(target, influxDbSeriesProbeSql(target.tableName, from, to))).rows.length > 0,
    point: async (from, to, order) => firstRowTime(await query(target, influxDbPointProbeSql(target.tableName, from, to, order))),
  };
}

/** InfluxDB 2.x (its API selected on the connection) reports 168h shard groups whatever the bucket uses. */
function confirmWithPoints(target: InfluxDbOpenWhereTarget): boolean {
  const version = (useConnectionStore().getConfig(target.connectionId)?.external_config as { version?: unknown } | undefined)?.version;
  return (
    String(version ?? "")
      .trim()
      .replace(/^v/i, "") === "2"
  );
}

/** Locates the newest shard group of a measurement with series-index probes before the table data view opens it. */
export async function resolveInfluxDbOpenWindow(target: InfluxDbOpenWhereTarget): Promise<InfluxOpenWindow> {
  return findInfluxDbOpenWindow(probes(target), { shardGroupMs: await shardGroupMs(target), confirmWithPoints: confirmWithPoints(target) });
}

/** The next older or newer shard group of a measurement that holds data, for stepping through it segment by segment. */
export async function resolveInfluxDbAdjacentSegment(target: InfluxDbOpenWhereTarget, current: { start: Date; end: Date }, direction: "older" | "newer"): Promise<InfluxSegment | undefined> {
  return findInfluxDbAdjacentSegment(probes(target), current, direction, { shardGroupMs: await shardGroupMs(target), confirmWithPoints: confirmWithPoints(target) });
}

/**
 * The WHERE condition a table data view opens an InfluxQL measurement with:
 * the newest shard group that holds it, or the last hour when that can't be
 * found. Undefined for an empty measurement, which is cheap to read whole.
 */
export async function influxDbOpenWhere(target: InfluxDbOpenWhereTarget): Promise<string | undefined> {
  const window = await resolveInfluxDbOpenWindow(target);
  if (window.kind === "empty") return undefined;
  if (window.kind === "fallback") useToast().toast(i18n.global.t("influxdb.openWindowFallback", { table: target.tableName }), 6000);
  return window.where;
}

/**
 * Bounds a table data condition in time so it can't scan every shard: a
 * condition with a lower time bound is kept as is; any other gets the open
 * window AND-ed on, which the grid can then step through.
 */
export async function influxDbBoundedWhere(target: InfluxDbOpenWhereTarget, where: string | undefined): Promise<string | undefined> {
  if (hasInfluxDbTimeLowerBound(where)) return where;
  const window = await influxDbOpenWhere(target);
  return window ? influxDbFilteredWhere(where, window) : where;
}
