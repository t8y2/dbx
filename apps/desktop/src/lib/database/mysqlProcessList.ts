import type { DatabaseType, QueryResult } from "@/types/database";

/**
 * Engines that speak the MySQL protocol and support `SHOW FULL PROCESSLIST` /
 * `KILL QUERY`. MariaDB, TiDB, and OceanBase ride the `mysql` dbType via a
 * driver profile, so they are covered by the `"mysql"` entry.
 */
const PROCESS_LIST_DB_TYPES = new Set<DatabaseType>(["mysql"]);

/**
 * MySQL "current connections / process list" helpers. Pure and framework-free so
 * they can be unit-tested in isolation; the panel component wires them to the
 * generic SQL bridge and the production-safety guard.
 */

/**
 * `SHOW FULL PROCESSLIST` is available on every MySQL-family server without extra
 * privileges (it only reveals the caller's own sessions when PROCESS is missing),
 * and the backend already forces the correct text protocol for it. `FULL` keeps
 * the `Info` column from being truncated at 100 chars.
 */
export const PROCESS_LIST_SQL = "SHOW FULL PROCESSLIST";

// 使用当前进程编号同时查等待方和持锁方。元数据锁视图按对象配对，持锁方只是候选。
export function buildMysqlLockDetailsSql(id: number | string): string {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid session id");
  return `SELECT 'InnoDB' AS wait_kind, w.waiting_pid, w.blocking_pid, w.locked_table AS locked_object,
       w.waiting_lock_mode AS waiting_mode, w.blocking_lock_mode AS holding_mode,
       w.waiting_query AS waiting_sql, w.blocking_query AS holder_current_sql
FROM sys.innodb_lock_waits w
WHERE w.waiting_pid = ${id} OR w.blocking_pid = ${id}
UNION ALL
SELECT 'Metadata', m.waiting_pid, m.blocking_pid, CONCAT(m.object_schema, '.', m.object_name),
       m.waiting_lock_type, m.blocking_lock_type, m.waiting_query, t.PROCESSLIST_INFO
FROM sys.schema_table_lock_waits m
LEFT JOIN performance_schema.threads t ON t.THREAD_ID = m.blocking_thread_id
WHERE (m.waiting_pid = ${id} OR m.blocking_pid = ${id})
  AND m.waiting_thread_id <> m.blocking_thread_id
LIMIT 1001`;
}

/** Bounds for the auto-refresh interval, in seconds. */
export const MIN_REFRESH_SECONDS = 1;
export const MAX_REFRESH_SECONDS = 3600;
export const DEFAULT_REFRESH_SECONDS = 5;

export interface ProcessListLoadCoordinator {
  tryStart(): boolean;
  finish(): void;
}

export interface ProcessRow {
  id: number;
  user: string;
  host: string;
  db: string | null;
  command: string;
  time: number;
  state: string | null;
  info: string | null;
}

/**
 * Keep manual and timer-driven refreshes on the same single-flight guard. Slow
 * servers must not accumulate process-list queries faster than they complete.
 */
export function createProcessListLoadCoordinator(): ProcessListLoadCoordinator {
  let inFlight = false;
  return {
    tryStart() {
      if (inFlight) return false;
      inFlight = true;
      return true;
    },
    finish() {
      inFlight = false;
    },
  };
}

/** Return the server-provided message for the first failed batch statement. */
export function processListExecutionError(results: QueryResult[]): string | null {
  const failed = results.find((result) => result.execution_error === true);
  if (!failed) return null;
  const message = failed.rows?.[0]?.[0];
  return message === null || message === undefined || String(message).length === 0 ? "Query execution failed" : String(message);
}

/** A truncated result only establishes a lower bound for the session count. */
export function processListSessionCount(count: number, truncated: boolean): number | string {
  return truncated ? `${count}+` : count;
}

function columnIndex(columns: string[], name: string): number {
  const target = name.toLowerCase();
  return columns.findIndex((column) => column.toLowerCase() === target);
}

function asString(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length === 0 ? null : text;
}

function asNumber(value: unknown): number {
  if (typeof value === "number") return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Map a generic `SHOW FULL PROCESSLIST` result into typed rows. Column names are
 * matched case-insensitively because forks differ (e.g. `Id` vs `ID`), and any
 * missing column degrades to a sensible empty value rather than throwing.
 */
export function mapProcessRows(result: QueryResult | null | undefined): ProcessRow[] {
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) return [];
  const columns = result.columns;
  const idIdx = columnIndex(columns, "Id");
  const userIdx = columnIndex(columns, "User");
  const hostIdx = columnIndex(columns, "Host");
  const dbIdx = columnIndex(columns, "db");
  const commandIdx = columnIndex(columns, "Command");
  const timeIdx = columnIndex(columns, "Time");
  const stateIdx = columnIndex(columns, "State");
  const infoIdx = columnIndex(columns, "Info");

  const cell = (row: (string | number | boolean | null)[], idx: number) => (idx >= 0 ? row[idx] : null);

  return result.rows.map((row) => ({
    id: asNumber(cell(row, idIdx)),
    user: asString(cell(row, userIdx)),
    host: asString(cell(row, hostIdx)),
    db: asNullableString(cell(row, dbIdx)),
    command: asString(cell(row, commandIdx)),
    time: asNumber(cell(row, timeIdx)),
    state: asNullableString(cell(row, stateIdx)),
    info: asNullableString(cell(row, infoIdx)),
  }));
}

/**
 * Build the `KILL QUERY <id>` statement. `id` must be a finite positive integer; it
 * is validated (never interpolated as free text) so there is no injection path.
 */
export function buildCancelQuerySql(id: number): string {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid session id: ${id}`);
  }
  return `KILL QUERY ${id}`;
}

/**
 * Build the `KILL <id>` statement that disconnects the session itself.
 *
 * `KILL QUERY` only interrupts the statement running at that instant, so an idle
 * (`Sleep`) session survives it and keeps showing up in the process list. When the
 * user asks to close a session, only this statement actually removes it (and rolls
 * back the session's uncommitted transaction, the same as the server-side `KILL`).
 */
export function buildTerminateSessionSql(id: number): string {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid session id: ${id}`);
  }
  return `KILL ${id}`;
}

/** Clamp a user-entered refresh interval to a safe integer range of seconds. */
export function clampInterval(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_REFRESH_SECONDS;
  const floored = Math.floor(seconds);
  if (floored < MIN_REFRESH_SECONDS) return MIN_REFRESH_SECONDS;
  if (floored > MAX_REFRESH_SECONDS) return MAX_REFRESH_SECONDS;
  return floored;
}

/** Whether the given database type exposes a process-list viewer (MySQL family). */
export function supportsProcessList(dbType: DatabaseType | undefined): boolean {
  return !!dbType && PROCESS_LIST_DB_TYPES.has(dbType);
}
