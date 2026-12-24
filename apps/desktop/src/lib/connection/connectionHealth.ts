import { LEGACY_BACKEND_ERROR_CODE, normalizeBackendError } from "@/lib/backend/errorUtils";

const CONNECTION_ERROR_PATTERNS = [
  "connection reset",
  "connection refused",
  "connection timed out",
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
  "网络通信异常",
  "通信异常",
  "communications link failure",
  "sqlrecoverableexception",
  "sqlnontransientconnectionexception",
  "sqltransientconnectionexception",
  "i/o error",
  "no route to host",
  "etcd_connection_unavailable",
  "etcd_connection_timeout",
  "statusruntimeexception: unavailable",
  "deadline_exceeded",
];

export function staleConnectionMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function shouldMarkDisconnected(error: unknown): boolean {
  const message = staleConnectionMessage(error).toLowerCase();
  return CONNECTION_ERROR_PATTERNS.some((pattern) => message.includes(pattern)) || hasConnectionOsError(message);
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

function hasConnectionOsError(message: string): boolean {
  const osErrorCodes = new Set(["65", "10053", "10054", "10057", "10058", "10060", "10061"]);
  const match = message.match(/os error\s+(\d+)/);
  return !!match && osErrorCodes.has(match[1]);
}
