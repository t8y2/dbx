import type { ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { computeRate, formatBytes, formatBytesPerSec, formatNumber, formatRate, formatUptime, statusEntries, statusNumber, type StatusEntry, type StatusMap, type StatusSample } from "@/lib/database/serverMetrics";

/**
 * MySQL server-monitoring helpers. Pure and framework-free so the rate math and
 * formatting can be unit-tested; the dashboard component owns the polling loop
 * and ring buffer, and feeds samples through these functions.
 *
 * Data comes from `SHOW GLOBAL STATUS` (cumulative counters, two columns
 * Variable_name/Value) and a one-shot `SHOW GLOBAL VARIABLES` (config such as
 * max_connections/version), both run through the generic query bridge.
 *
 * Sample/rate math and formatting are engine-agnostic and live in
 * `./serverMetrics`; re-exported here so existing callers keep one import path.
 */
export { computeRate, formatBytes, formatBytesPerSec, formatNumber, formatRate, formatUptime, statusEntries, statusNumber, type StatusEntry, type StatusMap, type StatusSample };

export const GLOBAL_STATUS_SQL = "SHOW GLOBAL STATUS";
export const GLOBAL_VARIABLES_SQL = "SHOW GLOBAL VARIABLES";

/** Max samples retained for the live charts (~ a few minutes at 5s cadence). */
export const MAX_SAMPLES = 60;

/**
 * Engines with meaningful MySQL server-status counters (`SHOW GLOBAL STATUS`:
 * QPS, Com_*, Bytes_*, InnoDB). MariaDB, TiDB, and OceanBase ride the `mysql`
 * dbType via a driver profile, so they are covered by the `"mysql"` entry.
 *
 * Deliberately excludes the OLAP MySQL-protocol forks (Doris, StarRocks) — they
 * have no InnoDB and do not expose these status counters, so the dashboard would
 * be empty there. GoldenDB is excluded pending confirmation its proxy passes the
 * counters through.
 */
const SERVER_DASHBOARD_DB_TYPES = new Set<DatabaseType>(["mysql"]);

/** Parse a two-column `SHOW GLOBAL STATUS` / `SHOW GLOBAL VARIABLES` result. */
export function parseStatusResult(result: QueryResult | null | undefined): StatusMap {
  const map: StatusMap = {};
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) return map;
  const nameIdx = result.columns.findIndex((c) => c.toLowerCase() === "variable_name");
  const valueIdx = result.columns.findIndex((c) => c.toLowerCase() === "value");
  const nameCol = nameIdx >= 0 ? nameIdx : 0;
  const valueCol = valueIdx >= 0 ? valueIdx : 1;
  for (const row of result.rows) {
    const name = row[nameCol];
    if (name === null || name === undefined) continue;
    map[String(name)] = row[valueCol] === null || row[valueCol] === undefined ? "" : String(row[valueCol]);
  }
  return map;
}

export function parseInnodbStatus(result: QueryResult) {
  const raw = result.rows[0]?.[result.columns.findIndex((column) => column.toLowerCase() === "status")];
  if (result.execution_error || result.truncated || result.has_more || result.large_value_cells?.length || typeof raw !== "string" || !raw.trim()) return null;
  const text = raw.replace(/\r\n?/g, "\n");
  // 只解析全局缓冲池段，避免把死锁中的 SQL 或单个缓冲池的数值当成全局指标。
  const sections = text.split(/^-{3,}\n([A-Z][A-Z /]+)\n-{3,}$/m);
  const buffer = sections.indexOf("BUFFER POOL AND MEMORY");
  const pool = buffer >= 0 ? sections[buffer + 1] : "";
  const metric = (pattern: RegExp) => {
    const match = pattern.exec(pool);
    return match ? Number(match[1]) : undefined;
  };
  // MariaDB 仅报告前两项，MySQL 还会单列单页写入数。
  const writes = /^Pending writes:\s*LRU (\d+), flush list (\d+)(?:, single page (\d+))?[ \t]*$/m.exec(pool);
  const hit = /^Buffer pool hit rate\s+(\d+)\s*\/\s*(\d+)/m.exec(pool);
  const deadlock = sections.indexOf("LATEST DETECTED DEADLOCK");
  return {
    raw,
    deadlock: deadlock >= 0 ? sections[deadlock + 1]?.trim() : undefined,
    pages: metric(/^Buffer pool size\s+(\d+)/m),
    free: metric(/^Free buffers\s+(\d+)/m),
    dirty: metric(/^Modified db pages\s+(\d+)/m),
    reads: metric(/^Pending reads\s+(\d+)/m),
    writes: writes ? Number(writes[1]) + Number(writes[2]) + Number(writes[3] ?? 0) : undefined,
    hit: hit && Number(hit[2]) > 0 ? (100 * Number(hit[1])) / Number(hit[2]) : undefined,
  };
}

/** QPS between two samples, preferring `Queries` and falling back to `Questions`. */
export function computeQps(prev: StatusSample, curr: StatusSample): number {
  const hasQueries = curr.status.Queries !== undefined;
  return computeRate(prev, curr, hasQueries ? "Queries" : "Questions");
}

/**
 * InnoDB buffer pool hit ratio (0-100) from cumulative reads vs read requests.
 * Returns null when the counters are unavailable (non-InnoDB / forks).
 */
export function innodbBufferHitRatio(status: StatusMap): number | null {
  const requests = statusNumber(status, "Innodb_buffer_pool_read_requests");
  if (requests <= 0) return null;
  const reads = statusNumber(status, "Innodb_buffer_pool_reads");
  const ratio = (1 - reads / requests) * 100;
  if (!Number.isFinite(ratio)) return null;
  return Math.max(0, Math.min(100, ratio));
}

/** Whether the given database type exposes the server dashboard (MySQL family). */
export function supportsServerDashboard(dbType: DatabaseType | undefined): boolean {
  return !!dbType && SERVER_DASHBOARD_DB_TYPES.has(dbType);
}

/** Prevent JDBC profiles that only borrow MySQL SQL syntax from exposing MySQL server administration queries. */
export function connectionSupportsServerDashboard(connection: ConnectionConfig | undefined): boolean {
  if (!connection || !supportsServerDashboard(effectiveDatabaseTypeForConnection(connection))) return false;
  if (connection.db_type !== "jdbc") return true;
  const profile = [connection.driver_profile, connection.connection_string, connection.jdbc_driver_class, ...(connection.jdbc_driver_paths ?? [])].filter(Boolean).join("\n");
  return !/(?:kyuubi|hive2|org\.apache\.hive\.jdbc\.HiveDriver|hive-jdbc)/i.test(profile);
}

export function connectionSupportsInnodbStatus(connection: ConnectionConfig | undefined): boolean {
  if (!connection || !connectionSupportsServerDashboard(connection)) return false;
  const profile = connection.driver_profile?.trim().toLowerCase();
  if (profile && profile !== "mysql" && profile !== "mariadb" && !(connection.db_type === "jdbc" && profile === "jdbc")) return false;
  if (connection.db_type === "mysql") return true;
  return connection.db_type === "jdbc" && /^jdbc:(?:mysql|mariadb):/i.test(connection.connection_string?.trim() ?? "");
}
