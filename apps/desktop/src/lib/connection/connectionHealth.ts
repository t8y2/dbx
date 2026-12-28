import { LEGACY_BACKEND_ERROR_CODE, manualTransactionStatementFailureCause, normalizeBackendError, sanitizeBackendErrorMessage } from "@/lib/backend/errorUtils";

const CONNECTION_ERROR_PATTERNS = [
  "connection reset",
  "connection refused",
  "connection closed",
  "connection lost",
  "connection not found",
  "connection config not found",
  "not connected",
  "closed the connection",
  "broken pipe",
  "reset by peer",
  "socket closed",
  "unexpected eof",
  "end-of-file",
  "end-of-file on communication channel",
  "server closed session",
  "communicating with the server",
  "exceeded maximum idle time",
  "agent stdin not available",
  "agent stdout not available",
  "failed to write to agent stdin",
  "failed to flush agent stdin",
  "input/output error",
  "关闭的连接",
  "连接已关闭",
  "连接已断开",
  "网络通信异常",
  "通信异常",
  "communications link failure",
  "sqlrecoverableexception",
  "sqlnontransientconnectionexception",
  "sqltransientconnectionexception",
  "i/o error",
  "no route to host",
  "etcd_connection_unavailable",
  "statusruntimeexception: unavailable",
];

const CONNECTION_TIMEOUT_PATTERNS = ["connection timed out", "etcd_connection_timeout", "deadline_exceeded"];
const ORACLE_DATABASE_LINK_ERROR = /\bora-(?:02063|02068)\b/;
const ORACLE_LOCAL_DISCONNECT = /^(?:(?:agent rpc error \(-?\d+\)|[\w.$]+exception):\s*)*ora-(?:03113|03114)\b/;

export function staleConnectionMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function shouldMarkDisconnected(error: unknown, { includeTimeoutSignals = true }: { includeTimeoutSignals?: boolean } = {}): boolean {
  const backendError = normalizeBackendError(error);
  const category = backendError?.diagnostics?.category;
  const vendorCode = backendError?.diagnostics?.vendorCode;
  const detail = sanitizeBackendErrorMessage(backendError?.detail ?? staleConnectionMessage(error));
  const message = (manualTransactionStatementFailureCause(detail) ?? detail).trim().toLowerCase();
  // A DB link error can carry the same Oracle code as a local disconnect.
  if (vendorCode === 2063 || vendorCode === 2068 || ORACLE_DATABASE_LINK_ERROR.test(message)) return false;
  if (!includeTimeoutSignals && category && category !== "connection" && category !== "protocol" && category !== "sql") return false;
  if ((category === "connection" && (vendorCode === 3113 || vendorCode === 3114)) || ORACLE_LOCAL_DISCONNECT.test(message)) return true;
  if (!includeTimeoutSignals && ((category && category !== "connection") || /\b(?:timed out|timeout|deadline_exceeded)\b/.test(message))) return false;
  return (
    CONNECTION_ERROR_PATTERNS.some((pattern) => message.includes(pattern)) ||
    /\bconnection (?:was|has been|is) (?:closed|lost|reset)\b/.test(message) ||
    (includeTimeoutSignals && CONNECTION_TIMEOUT_PATTERNS.some((pattern) => message.includes(pattern))) ||
    hasConnectionOsError(message, includeTimeoutSignals)
  );
}

// Losing the reply to one query does not necessarily invalidate the whole connection.
const NATIVE_QUERY_INTERRUPTION_PATTERNS = ["duckdb worker process exited", "duckdb worker process was killed", "lost connection to mysql server during query", "mysql server has gone away"];

export function isQueryConnectionInterruption(error: unknown, backendError = normalizeBackendError(error)): boolean {
  if (shouldMarkDisconnected(error)) return true;
  if (backendError && backendError.code !== LEGACY_BACKEND_ERROR_CODE) return false;
  const detail = (backendError?.detail ?? staleConnectionMessage(error)).toLowerCase();
  const code = backendError?.diagnostics?.adapterCode ?? detail;
  if (code === "duckdb_worker_exited" || code === "duckdb_worker_killed") return true;
  return NATIVE_QUERY_INTERRUPTION_PATTERNS.some((pattern) => detail.includes(pattern));
}

function hasConnectionOsError(message: string, includeTimeoutSignals: boolean): boolean {
  const osErrorCodes = new Set(["65", "10053", "10054", "10057", "10058", "10060", "10061"]);
  const match = message.match(/os error\s+(\d+)/);
  return !!match && (includeTimeoutSignals || match[1] !== "10060") && osErrorCodes.has(match[1]);
}
