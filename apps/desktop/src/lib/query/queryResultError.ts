import { shallowReactive } from "vue";
import type { DatabaseType, QueryResult } from "@/types/database";
import { BackendErrorException, isManualTransactionSessionDiscarded, isManualTransactionSessionExpired, manualTransactionStatementFailureCause, normalizeBackendError, sanitizeBackendErrorMessage } from "@/lib/backend/errorUtils";
import { shouldMarkDisconnected } from "@/lib/connection/connectionHealth";

interface ResultPaginationFailure {
  kind: "session-lost" | "disconnected" | "failed";
  errorResult: QueryResult;
}

// A failure belongs to the displayed result, including when switching tabs or
// statement results. New results and persisted snapshots start without it.
export const resultPaginationFailures = shallowReactive(new WeakMap<QueryResult, ResultPaginationFailure>());

export function isQueryResultSessionLost(error: unknown, fetching: boolean): boolean {
  const backendError = normalizeBackendError(error);
  const detail = sanitizeBackendErrorMessage(backendError?.detail ?? (error instanceof Error ? error.message : typeof error === "string" ? error : ""));
  if (fetching && (isManualTransactionSessionExpired(error) || isManualTransactionSessionExpired(detail))) return true;
  const stage = backendError?.diagnostics?.stage ?? backendError?.messageParams.stage;
  if (stage ? stage !== "fetch" : !fetching) return false;
  if (manualTransactionStatementFailureCause(detail) || isManualTransactionSessionDiscarded(detail)) return true;
  return /^(?:Agent RPC error \(-?\d+\):\s*)?(?:(?:TDengine )?query session not found|table read session not found|DuckDB result session expired(?:; rerun the query)?)(?:\s*:\s*[^\r\n]+)?$/i.test(detail.trim());
}

export function queryResultFailure(result: QueryResult): Error {
  return result.error ? new BackendErrorException(result.error) : new Error(String(result.rows[0]?.[0] ?? ""));
}

export function isQueryPaginationConnectionLost(error: unknown): boolean {
  return shouldMarkDisconnected(error, { includeTimeoutSignals: false });
}

export function isLegacyOracleMissingCursorPage(result: QueryResult, databaseType?: DatabaseType): boolean {
  // Older Oracle Agents returned a columnless success for a missing cursor.
  // A normal last page still carries the result's columns.
  return databaseType === "oracle" && result.columns.length === 0 && result.rows.length === 0 && result.has_more === false && !result.session_id;
}

// Lake/external tables (e.g. Paimon in StarRocks) return this error on a data
// read when no snapshot exists yet, while metadata reads (DESC/SHOW CREATE)
// still succeed. executeTabSql surfaces query failures as an "Error" result, so
// callers can detect this case and fall back to a structure-only (LIMIT 0)
// preview instead of showing a cryptic server error.
const NO_SNAPSHOT_ERROR_PATTERN = /there is currently no snapshot/i;
const MYSQL_PROTOCOL_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "doris", "starrocks", "manticoresearch"]);

export function usesMysqlProtocolDatabaseType(databaseType: DatabaseType | undefined): boolean {
  return databaseType !== undefined && MYSQL_PROTOCOL_DATABASE_TYPES.has(databaseType);
}

// The batch executor marks synthesized MySQL-protocol errors explicitly so a
// successful result column named Error is never mistaken for a failure.
export function isMysqlExecutionErrorResult(result: QueryResult, databaseType: DatabaseType | undefined): boolean {
  return usesMysqlProtocolDatabaseType(databaseType) && result.execution_error === true;
}

export function isQueryExecutionErrorResult(result: QueryResult): boolean {
  // Multi-database batch responses use this explicit marker so a successful
  // query column named Error is never promoted as the failed statement.
  return result.execution_error === true;
}

export function isQueryCancellationResult(result: QueryResult): boolean {
  if (!isQueryExecutionErrorResult(result)) return false;
  // The desktop cancel-ack fallback predates the structured backend cancellation error.
  return result.error?.code === "DBX-JDBC-2003" || (!result.error && result.rows[0]?.[0] === "Query canceled");
}

export function isNoSnapshotErrorResult(result: QueryResult | undefined | null): boolean {
  if (!result || !isQueryExecutionErrorResult(result) || result.rows.length === 0) return false;
  return NO_SNAPSHOT_ERROR_PATTERN.test(String(result.rows[0]?.[0] ?? ""));
}
