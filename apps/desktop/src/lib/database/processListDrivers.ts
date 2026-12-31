import type { ConnectionConfig, DatabaseType, QueryResult } from "@/types/database";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import type { DiagnosticEngine } from "./sessionDiagnostics";
import { buildXuguKillTransactionSql, mapXuguTransactionRows, XUGU_OWN_SESSION_SQL, XUGU_TRANSACTION_LIST_SQL, xuguTransactionKey } from "./xuguProcessList";
import { buildCancelQuerySql as buildMysqlCancelQuerySql, buildTerminateSessionSql as buildMysqlTerminateSessionSql, mapProcessRows as mapMysqlProcessRows, PROCESS_LIST_SQL as MYSQL_PROCESS_LIST_SQL, supportsProcessList as supportsMysqlProcessList } from "./mysqlProcessList";
import {
  buildKingbaseCancelQuerySql,
  buildKingbasePgCancelQuerySql,
  buildKingbasePgTerminateSessionSql,
  buildKingbaseTerminateSessionSql,
  buildPgCancelQuerySql,
  buildPgTerminateSessionSql,
  isKingbaseOwnSessionCatalogCompatibilityError,
  isKingbaseProcessListCatalogCompatibilityError,
  isKingbaseCancelCatalogCompatibilityError,
  isKingbaseTerminateCatalogCompatibilityError,
  isPgProcessListCompatibilityError,
  kingbaseCancelQueryResultError,
  kingbasePgCancelQueryResultError,
  kingbasePgTerminateSessionResultError,
  kingbaseTerminateSessionResultError,
  KINGBASE_OWN_SESSION_SQL,
  KINGBASE_PG_OWN_SESSION_SQL,
  KINGBASE_PG_PROCESS_LIST_SQL,
  KINGBASE_PROCESS_LIST_SQL,
  mapPgProcessRows,
  OPENGAUSS_OWN_SESSION_SQL,
  OPENGAUSS_PROCESS_LIST_SQL,
  pgCancelQueryResultError,
  pgTerminateSessionResultError,
  PG_OWN_SESSION_SQL,
  PG_PROCESS_LIST_LEGACY_SQL,
  PG_PROCESS_LIST_SQL,
} from "./postgresProcessList";
import {
  buildOceanbaseKillConnectionBlock,
  canTerminateOceanbaseSession,
  buildOceanbaseLockDetailsSql,
  buildOceanbaseSessionListSql,
  buildOracleKillSessionBlock,
  buildOracleLockDetailsSql,
  buildOracleOwnSessionSql,
  buildOracleSessionListSql,
  canTerminateOracleSession,
  mapOceanbaseSessions,
  oceanbaseSessionRowKey,
  mapOracleSessions,
  oracleSessionRowKey,
  oracleTargetIsSelf,
  ORACLE_SESSION_DRIVER_COLUMNS,
  OCEANBASE_SESSION_DRIVER_COLUMNS,
  ORACLE_SESSION_VERSION_SQL,
  OCEANBASE_OWN_SESSION_SQL,
  type OracleSessionTarget,
} from "./oracleSessionManagement";

/**
 * Engine-agnostic operations model. Each supported engine contributes a driver
 * describing how to list sessions or transactions, identify the caller's own
 * session, render columns, and perform its explicitly named action.
 */

/** A displayable row. `id` is the session/process id; transaction drivers use a separate composite target. */
export type ProcessRow = { id: number | string } & Record<string, string | number | null>;

export interface ProcessColumn {
  /** Key into the mapped row. */
  key: string;
  /** i18n key for the header label. */
  labelKey: string;
  /** Render the cell in a monospace font. */
  mono?: boolean;
  /** Sort numerically and default to descending on first click. */
  numeric?: boolean;
  /** Long free text (SQL statement) — truncate with a hover title. */
  wide?: boolean;
}

export interface ProcessListDriver {
  diagnosticEngine?: DiagnosticEngine;
  /** Xugu displays active transactions rather than a full session list. */
  mode?: "transaction";
  /** Execution database for a system-wide administrative view. */
  database?: string;
  /** Probe a verified engine version before choosing version-dependent SQL. */
  versionSql?: string;
  listSqlForVersion?(major: number): string;
  ownSessionSqlForVersion?(major: number): string;
  /** Keep session-manager reads and writes off the editor's client transaction. */
  useClientSession?: boolean;
  /** Prevent a manager-wide termination from inheriting schema-scoped confirmation. */
  productionGuardScope?: "connection";
  /** Some session identities are strings or composite and must be matched by the driver. */
  ownSessionMatches?(row: ProcessRow, ownSessionRow: unknown[] | null): boolean;
  /** Stable identity for selections and post-action readback. */
  rowKey?(row: ProcessRow): string;
  /** Whether the panel offers multi-selection and batch query cancellation. */
  supportsBatchCancel?: boolean;
  /** SQL that lists sessions or, for transaction mode, active transactions. */
  listSql: string;
  /** Compatibility query used when the primary list SQL references newer columns. */
  fallbackListSql?: string;
  /** Restrict fallback attempts to known version-compatibility failures. */
  shouldUseFallbackListSql?(error: unknown): boolean;
  /** Scalar SQL returning the caller's own session id (nullable path tolerated). */
  ownSessionSql: string;
  /** Compatibility query used when the primary own-session function is unavailable. */
  fallbackOwnSessionSql?: string;
  /** Restrict own-session fallback attempts to known compatibility failures. */
  shouldUseFallbackOwnSessionSql?(error: unknown): boolean;
  /** Columns to render, in display order. */
  columns: ProcessColumn[];
  /** Column key used for the initial sort. */
  defaultSortKey: string;
  /** Upper bound on rows fetched per refresh. */
  maxRows: number;
  /** Map a raw list result into typed rows. */
  mapRows(result: QueryResult | null | undefined): ProcessRow[];
  /** Build the validated statement that cancels the selected session's running query. */
  buildCancelQuerySql?(id: number): string;
  /** Xugu-only action: end the selected transaction without disconnecting its session. */
  buildKillTransactionSql?(row: ProcessRow): string;
  /** Build the compatibility statement used when the primary cancellation function is unavailable. */
  buildFallbackCancelQuerySql?(id: number): string;
  /** Restrict cancellation fallback attempts to known compatibility failures. */
  shouldUseFallbackCancelQuerySql?(error: unknown): boolean;
  /** Validate any engine-specific success value returned by the cancellation statement. */
  cancelQueryResultError?(results: QueryResult[]): string | null;
  /** Validate the success value returned by the compatibility cancellation statement. */
  fallbackCancelQueryResultError?(results: QueryResult[]): string | null;
  /**
   * Build the validated statement that disconnects the session. Engines that omit it
   * only offer query cancellation, because they cannot close a session over the wire.
   */
  buildTerminateSessionSql?(id: number): string;
  /** Build a safe action from the full selected-row snapshot. */
  buildTerminateSessionSqlForRow?(row: ProcessRow, versionMajor?: number): string;
  /** Disable unsafe/unsupported per-row termination targets before confirmation. */
  canTerminateSessionRow?(row: ProcessRow): boolean;
  terminateRowUnavailableReason?(row: ProcessRow): string | undefined;
  /** Build a lock/holder detail query for the selected row. */
  buildLockDetailsSql?(row: ProcessRow, versionMajor?: number): string;
  /** These drivers expose only per-row management, not multi-selection. */
  supportsBatchTerminate?: boolean;
  /** Build the compatibility statement used when the primary terminate function is unavailable. */
  buildFallbackTerminateSessionSql?(id: number): string;
  /** Restrict terminate fallback attempts to known compatibility failures. */
  shouldUseFallbackTerminateSessionSql?(error: unknown): boolean;
  /** Validate any engine-specific success value returned by the terminate statement. */
  terminateSessionResultError?(results: QueryResult[]): string | null;
  /** Validate the success value returned by the compatibility terminate statement. */
  fallbackTerminateSessionResultError?(results: QueryResult[]): string | null;
}

const MYSQL_COLUMNS: ProcessColumn[] = [
  { key: "id", labelKey: "processList.colId", mono: true, numeric: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "host", labelKey: "processList.colHost" },
  { key: "db", labelKey: "processList.colDb" },
  { key: "command", labelKey: "processList.colCommand" },
  { key: "time", labelKey: "processList.colTime", mono: true, numeric: true },
  { key: "state", labelKey: "processList.colState" },
  { key: "info", labelKey: "processList.colInfo", mono: true, wide: true },
];

const POSTGRES_COLUMNS: ProcessColumn[] = [
  { key: "id", labelKey: "processList.colPid", mono: true, numeric: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "db", labelKey: "processList.colDb" },
  { key: "client", labelKey: "processList.colClient" },
  { key: "app", labelKey: "processList.colApp" },
  { key: "state", labelKey: "processList.colState" },
  { key: "wait", labelKey: "processList.colWait" },
  { key: "time", labelKey: "processList.colTime", mono: true, numeric: true },
  { key: "query", labelKey: "processList.colQuery", mono: true, wide: true },
];

const MYSQL_DRIVER: ProcessListDriver = {
  supportsBatchCancel: true,
  listSql: MYSQL_PROCESS_LIST_SQL,
  ownSessionSql: "SELECT CONNECTION_ID()",
  columns: MYSQL_COLUMNS,
  defaultSortKey: "time",
  maxRows: 5000,
  // Typed structs carry no index signature; they are plain string-keyed objects at runtime.
  mapRows: (result) => mapMysqlProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildMysqlCancelQuerySql,
  buildTerminateSessionSql: buildMysqlTerminateSessionSql,
};

function sqlServerProcessListSql(major: number) {
  // SQL Server 2012 起可从会话补齐空闲连接的数据库。
  const databaseId = major >= 11 ? "COALESCE(r.database_id, s.database_id)" : "r.database_id";
  // 连接池可能分配另一条连接，以本次查询的会话号为准。并行请求只展示运行最久的一条。
  return `SELECT s.session_id AS pid, s.login_name AS [user], DB_NAME(${databaseId}) AS db,
    s.host_name AS client, s.program_name AS app, COALESCE(r.status, s.status) AS state,
    r.wait_type AS [wait], r.blocking_session_id AS blocker,
    COALESCE(r.total_elapsed_time / 1000, 0) AS [time], @@SPID AS own_id,
    SUBSTRING(t.text, r.statement_start_offset / 2 + 1,
      ((CASE WHEN r.statement_end_offset = -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END)
        - r.statement_start_offset) / 2 + 1) AS [query]
  FROM sys.dm_exec_sessions AS s
  OUTER APPLY (SELECT TOP (1) req.database_id, req.status, req.wait_type, req.blocking_session_id, req.total_elapsed_time,
      req.statement_start_offset, req.statement_end_offset, req.sql_handle FROM sys.dm_exec_requests AS req
    WHERE req.session_id = s.session_id ORDER BY req.total_elapsed_time DESC, req.request_id) AS r
  OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) AS t
  WHERE s.is_user_process = 1
  ORDER BY r.total_elapsed_time DESC, s.session_id`;
}

const SQLSERVER_DRIVER: ProcessListDriver = {
  ownSessionSql: "SELECT @@SPID",
  listSql: sqlServerProcessListSql(0),
  columns: [...POSTGRES_COLUMNS.slice(0, -2), { key: "blocker", labelKey: "processList.sqlServerBlocker", mono: true, numeric: true }, ...POSTGRES_COLUMNS.slice(-2)],
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows(result) {
    if (!result) return [];
    const keys = result.columns.map((column) => column.toLowerCase());
    const blocker = keys.indexOf("blocker");
    const own = keys.indexOf("own_id");
    return mapPgProcessRows(result).map((row, i) => {
      // 负值表示恢复或锁存器等特殊状态，不能作为阻塞会话号。
      const blockerId = Number(result.rows[i][blocker]);
      return { ...row, blocker: blockerId > 0 ? blockerId : null, ownId: Number(result.rows[i][own]) || null };
    });
  },
  ownSessionMatches: (row) => row.id === row.ownId,
  buildLockDetailsSql({ id }) {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 32767) throw new Error("Invalid SQL Server session ID");
    return `SELECT DB_NAME(resource_database_id) AS database_name, resource_type, resource_description,
        resource_associated_entity_id, request_mode, request_status, request_owner_type
      FROM sys.dm_tran_locks WHERE request_session_id = ${id}
      ORDER BY request_status DESC, resource_database_id, resource_type`;
  },
};

const POSTGRES_DRIVER: ProcessListDriver = {
  listSql: PG_PROCESS_LIST_SQL,
  fallbackListSql: PG_PROCESS_LIST_LEGACY_SQL,
  shouldUseFallbackListSql: isPgProcessListCompatibilityError,
  ownSessionSql: PG_OWN_SESSION_SQL,
  columns: POSTGRES_COLUMNS,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: (result) => mapPgProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildPgCancelQuerySql,
  cancelQueryResultError: pgCancelQueryResultError,
  buildTerminateSessionSql: buildPgTerminateSessionSql,
  terminateSessionResultError: pgTerminateSessionResultError,
};

const OPENGAUSS_DRIVER: ProcessListDriver = {
  listSql: OPENGAUSS_PROCESS_LIST_SQL,
  ownSessionSql: OPENGAUSS_OWN_SESSION_SQL,
  columns: POSTGRES_COLUMNS,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: (result) => mapPgProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildPgCancelQuerySql,
  cancelQueryResultError: pgCancelQueryResultError,
  buildTerminateSessionSql: buildPgTerminateSessionSql,
  terminateSessionResultError: pgTerminateSessionResultError,
};

const KINGBASE_DRIVER: ProcessListDriver = {
  listSql: KINGBASE_PROCESS_LIST_SQL,
  fallbackListSql: KINGBASE_PG_PROCESS_LIST_SQL,
  shouldUseFallbackListSql: isKingbaseProcessListCatalogCompatibilityError,
  ownSessionSql: KINGBASE_OWN_SESSION_SQL,
  fallbackOwnSessionSql: KINGBASE_PG_OWN_SESSION_SQL,
  shouldUseFallbackOwnSessionSql: isKingbaseOwnSessionCatalogCompatibilityError,
  columns: POSTGRES_COLUMNS,
  defaultSortKey: "time",
  maxRows: 5000,
  mapRows: (result) => mapPgProcessRows(result) as unknown as ProcessRow[],
  buildCancelQuerySql: buildKingbaseCancelQuerySql,
  buildFallbackCancelQuerySql: buildKingbasePgCancelQuerySql,
  shouldUseFallbackCancelQuerySql: isKingbaseCancelCatalogCompatibilityError,
  cancelQueryResultError: kingbaseCancelQueryResultError,
  fallbackCancelQueryResultError: kingbasePgCancelQueryResultError,
  buildTerminateSessionSql: buildKingbaseTerminateSessionSql,
  buildFallbackTerminateSessionSql: buildKingbasePgTerminateSessionSql,
  shouldUseFallbackTerminateSessionSql: isKingbaseTerminateCatalogCompatibilityError,
  terminateSessionResultError: kingbaseTerminateSessionResultError,
  fallbackTerminateSessionResultError: kingbasePgTerminateSessionResultError,
};

const XUGU_COLUMNS: ProcessColumn[] = [
  { key: "nodeId", labelKey: "processList.transactionNode", mono: true, numeric: true },
  { key: "transactionId", labelKey: "processList.transactionId", mono: true },
  { key: "id", labelKey: "processList.transactionSession", mono: true, numeric: true },
  { key: "user", labelKey: "processList.colUser" },
  { key: "db", labelKey: "processList.colDb" },
  { key: "host", labelKey: "processList.colClient" },
  { key: "startTime", labelKey: "processList.transactionStart" },
];

const XUGU_DRIVER: ProcessListDriver = {
  mode: "transaction",
  database: "SYSTEM",
  listSql: XUGU_TRANSACTION_LIST_SQL,
  ownSessionSql: XUGU_OWN_SESSION_SQL,
  columns: XUGU_COLUMNS,
  defaultSortKey: "startTime",
  maxRows: 5000,
  mapRows: (result) => mapXuguTransactionRows(result) as unknown as ProcessRow[],
  rowKey: (row) => xuguTransactionKey(row as unknown as ReturnType<typeof mapXuguTransactionRows>[number]),
  buildKillTransactionSql: (row) => buildXuguKillTransactionSql(row as unknown as ReturnType<typeof mapXuguTransactionRows>[number]),
};

const ORACLE_DRIVER: ProcessListDriver = {
  diagnosticEngine: "oracle",
  versionSql: ORACLE_SESSION_VERSION_SQL,
  listSql: buildOracleSessionListSql(false),
  listSqlForVersion: (major) => buildOracleSessionListSql(major < 12),
  ownSessionSql: buildOracleOwnSessionSql(false),
  ownSessionSqlForVersion: (major) => buildOracleOwnSessionSql(major < 12),
  useClientSession: true,
  productionGuardScope: "connection",
  ownSessionMatches: oracleTargetIsSelf,
  rowKey: oracleSessionRowKey,
  columns: ORACLE_SESSION_DRIVER_COLUMNS,
  defaultSortKey: "id",
  maxRows: 5001,
  mapRows: mapOracleSessions,
  buildTerminateSessionSqlForRow: (row, major) => buildOracleKillSessionBlock(row as OracleSessionTarget, (major ?? 12) < 12),
  canTerminateSessionRow: canTerminateOracleSession,
  terminateRowUnavailableReason: (row) => (canTerminateOracleSession(row) ? undefined : "processList.oracleIdentityUnavailable"),
  buildLockDetailsSql: (row, major) => buildOracleLockDetailsSql(row as OracleSessionTarget, (major ?? 12) < 12),
  supportsBatchTerminate: false,
};

const OCEANBASE_ORACLE_DRIVER: ProcessListDriver = {
  diagnosticEngine: "oceanbase-oracle",
  listSql: buildOceanbaseSessionListSql(),
  ownSessionSql: OCEANBASE_OWN_SESSION_SQL,
  useClientSession: true,
  productionGuardScope: "connection",
  ownSessionMatches: (row, own) => !!own && String(row.id) === String(own[0] ?? "") && String(row.user) === String(own[1] ?? "") && String(row.tenant) === String(own[2] ?? ""),
  rowKey: oceanbaseSessionRowKey,
  columns: OCEANBASE_SESSION_DRIVER_COLUMNS,
  defaultSortKey: "time",
  maxRows: 5001,
  mapRows: mapOceanbaseSessions,
  buildTerminateSessionSqlForRow: buildOceanbaseKillConnectionBlock,
  canTerminateSessionRow: canTerminateOceanbaseSession,
  terminateRowUnavailableReason: (row) => {
    if (row.proxySessionId !== null && row.proxySessionId !== undefined && String(row.proxySessionId) !== "") return "processList.oracleProxyUnsupported";
    return canTerminateOceanbaseSession(row) ? undefined : "processList.oracleIdentityUnavailable";
  },
  buildLockDetailsSql: buildOceanbaseLockDetailsSql,
  supportsBatchTerminate: false,
};

/** Resolve the process-list driver for a connection, or null if unsupported. */
export function resolveProcessListDriver(dbType: DatabaseType | undefined): ProcessListDriver | null {
  if (supportsMysqlProcessList(dbType)) return MYSQL_DRIVER;
  if (dbType === "sqlserver") return SQLSERVER_DRIVER;
  if (dbType === "postgres") return POSTGRES_DRIVER;
  if (dbType === "opengauss") return OPENGAUSS_DRIVER;
  if (dbType === "kingbase") return KINGBASE_DRIVER;
  if (dbType === "xugu") return XUGU_DRIVER;
  if (dbType === "oracle") return ORACLE_DRIVER;
  if (dbType === "oceanbase-oracle") return OCEANBASE_ORACLE_DRIVER;
  return null;
}

/** Whether the shared operations panel covers this engine. */
export function supportsProcessList(dbType: DatabaseType | undefined): boolean {
  return resolveProcessListDriver(dbType) !== null;
}

/**
 * JDBC profiles that only borrow MySQL SQL syntax (Kyuubi / HiveServer2) infer as
 * `mysql` but are Spark/Hive engines that cannot serve `SHOW FULL PROCESSLIST`.
 */
const MYSQL_LOOKALIKE_JDBC = /(?:kyuubi|hive2|org\.apache\.hive\.jdbc\.HiveDriver|hive-jdbc)/i;

/**
 * Resolve the process-list driver from the real connection profile. Uses the
 * effective engine (so JDBC connections that resolve to MySQL/Postgres work) and
 * excludes MySQL-lookalike JDBC engines that cannot serve the process list.
 */
export function resolveProcessListDriverForConnection(connection: ConnectionConfig | undefined): ProcessListDriver | null {
  if (!connection) return null;
  if (connection.db_type === "jdbc") {
    const profile = [connection.driver_profile, connection.connection_string, connection.jdbc_driver_class, ...(connection.jdbc_driver_paths ?? [])].filter(Boolean).join("\n");
    if (MYSQL_LOOKALIKE_JDBC.test(profile)) return null;
  }
  const dbType = effectiveDatabaseTypeForConnection(connection);
  if (dbType === "sqlserver") {
    const major = Number.parseInt(connection.database_info?.productVersion ?? "", 10);
    if (major > 0 && major < 9) return null;
    if (major >= 11) return { ...SQLSERVER_DRIVER, listSql: sqlServerProcessListSql(major) };
  }
  if (dbType === "gaussdb" && connection.driver_profile?.toLowerCase() === "opengauss") return OPENGAUSS_DRIVER;
  // Xugu's SYS_* transaction views and DBMS_DBA.KILL_TRANS are queried through
  // SYSTEM. A DBA grant in a business database does not make that login SYSDBA.
  if (dbType === "xugu" && connection.username?.trim().toUpperCase() !== "SYSDBA") return null;
  return resolveProcessListDriver(dbType);
}

/** Connection-aware process-list gate (mirrors the server-dashboard gate). */
export function connectionSupportsProcessList(connection: ConnectionConfig | undefined): boolean {
  return resolveProcessListDriverForConnection(connection) !== null;
}

export function matchesActiveProcess(row: ProcessRow, engine: "mysql" | "postgres", minSeconds: number, locksOnly: boolean): boolean {
  if (Number(row.time) < minSeconds) return false;
  if (engine === "mysql") {
    // SHOW FULL PROCESSLIST 的 Time 只统计当前状态，不能从 updating 等普通状态推断行锁。
    if ((row.command !== "Query" && row.command !== "Execute") || !String(row.info ?? "").trim()) return false;
    return !locksOnly || /^(?:waiting for .*\block|locked|user lock)$/i.test(String(row.state ?? "").trim());
  }
  const query = String(row.query ?? "").trim();
  if (row.state !== "active" || !query || query === "<insufficient privilege>") return false;
  return !locksOnly || /^Lock(?::|$)/.test(String(row.wait ?? ""));
}
