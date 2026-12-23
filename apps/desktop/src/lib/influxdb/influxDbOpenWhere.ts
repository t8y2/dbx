import * as api from "@/lib/backend/api";
import i18n from "@/i18n";
import { useToast } from "@/composables/useToast";
import type { DatabaseType, QueryResult } from "@/types/database";
import { findInfluxDbAdjacentSegment, findInfluxDbOpenWindow, influxDbQuoteIdentifier, influxDbSeriesProbeSql, parseInfluxDbDuration, type InfluxOpenWindow, type InfluxSegment, type InfluxSeriesProbe } from "./influxDbOpenWindow";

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

function seriesProbe(target: InfluxDbOpenWhereTarget): InfluxSeriesProbe {
  return async (from, to) => (await query(target, influxDbSeriesProbeSql(target.tableName, from, to))).rows.length > 0;
}

/** Locates the newest shard group of a measurement with series-index probes before the table data view opens it. */
export async function resolveInfluxDbOpenWindow(target: InfluxDbOpenWhereTarget): Promise<InfluxOpenWindow> {
  return findInfluxDbOpenWindow(seriesProbe(target), { shardGroupMs: await shardGroupMs(target) });
}

/** The next older or newer shard group of a measurement that holds data, for stepping through it segment by segment. */
export async function resolveInfluxDbAdjacentSegment(target: InfluxDbOpenWhereTarget, current: { start: Date; end: Date }, direction: "older" | "newer"): Promise<InfluxSegment | undefined> {
  return findInfluxDbAdjacentSegment(seriesProbe(target), current, direction, { shardGroupMs: await shardGroupMs(target) });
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
