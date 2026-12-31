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

const NON_RETRYABLE_MYSQL_AUTH_ACCESS_CODES = [1043, 1045, 1129, 1130, 1251, 1524, 1698, 1820, 1862, 3118, 3159] as const;
const CONNECTION_CAPACITY_PATTERNS = ["too many connections", "more than 'max_user_connections' active connections", "has exceeded the 'max_connections_per_hour'", "has exceeded the 'max_user_connections'", "too many clients already"];

const NON_RETRYABLE_AUTH_ACCESS_PATTERNS = [
  "access denied for user",
  "access denied",
  "is blocked because of many connection errors",
  "is not allowed to connect to this mysql server",
  "host is blocked",
  "client does not support authentication protocol",
  "your password has expired",
  "you must reset your password using alter user",
  "you must set password before executing this statement",
  "account is locked",
  "connections using insecure transport are prohibited",
  "bad handshake",
  "password authentication failed",
  "28p01",
  "no pg_hba.conf entry",
  "ora-01017",
  "ora-28000",
  "ora-28001",
  "invalid username/password",
  "login failed for user",
  "authentication failed",
  "invalid credentials",
  "wrongpass",
  "certificate verify failed",
  "invalid peer certificate",
  "self signed certificate",
  "self-signed certificate",
  "unknown ca",
  "bad certificate",
  "certificate has expired",
  "unknown issuer",
];

function hasMysqlErrorCode(message: string, code: number): boolean {
  return new RegExp(`(?:error\\s+|errno\\s+|\\()${code}(?!\\d)`, "i").test(message);
}

export function reconnectFailureKind(error: unknown): "database" | "capacity" | "auth" | "transient" {
  const backendError = normalizeBackendError(error);
  const message = (backendError?.detail ?? staleConnectionMessage(error)).toLowerCase();
  const matches = (code: number) => backendError?.diagnostics?.vendorCode === code || hasMysqlErrorCode(message, code);
  // TDS 的登录错误正文随服务端语言变化，按驱动附带的编号区分登录拒绝与默认库不可用。
  const sqlServerCode = /sql server connection(?: on routed address `[^`\r\n]+`)? failed:/.test(message) ? /\(code:\s*(\d+),\s*state:\s*\d+,\s*class:\s*\d+\)/.exec(message)?.[1] : undefined;
  if (sqlServerCode === "4060") return "database";
  if (sqlServerCode && [18452, 18456, 18470, 18486, 18487, 18488, 18489].includes(Number(sqlServerCode))) return "auth";
  if (matches(1044) || (message.includes("access denied for user") && message.includes(" to database "))) return "database";
  if ([1040, 1203, 1226].some(matches) || CONNECTION_CAPACITY_PATTERNS.some((pattern) => message.includes(pattern))) return "capacity";
  if (NON_RETRYABLE_MYSQL_AUTH_ACCESS_CODES.some(matches)) return "auth";
  if (message.includes("plugin") && message.includes("is not loaded")) return "auth";
  if (message.includes("role ") && message.includes("is not permitted to log in")) return "auth";
  return NON_RETRYABLE_AUTH_ACCESS_PATTERNS.some((pattern) => message.includes(pattern)) ? "auth" : "transient";
}

/**
 * Returns true when an error reports an authentication, account, access-denied,
 * host-blocked, connection-limit, or TLS certificate rejection that must trip
 * the background reconnect circuit breaker immediately instead of auto-retrying
 * (to avoid IDS/IPS brute-force false positives and MySQL host blocking, #14824).
 */
export function isNonRetryableAuthOrAccessError(error: unknown): boolean {
  return reconnectFailureKind(error) !== "transient";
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
