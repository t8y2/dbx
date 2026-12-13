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

const NON_RETRYABLE_MYSQL_AUTH_ACCESS_CODES = [1040, 1043, 1044, 1045, 1129, 1130, 1203, 1226, 1251, 1524, 1698, 1820, 1862, 3118, 3159] as const;

const NON_RETRYABLE_AUTH_ACCESS_PATTERNS = [
  "access denied for user",
  "access denied",
  "is blocked because of many connection errors",
  "is not allowed to connect to this mysql server",
  "host is blocked",
  "too many connections",
  "more than 'max_user_connections' active connections",
  "has exceeded the 'max_connections_per_hour'",
  "has exceeded the 'max_user_connections'",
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
  "too many clients already",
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

/**
 * Returns true when an error reports an authentication, account, access-denied,
 * host-blocked, connection-limit, or TLS certificate rejection that must trip
 * the background reconnect circuit breaker immediately instead of auto-retrying
 * (to avoid IDS/IPS brute-force false positives and MySQL host blocking, #14824).
 */
export function isNonRetryableAuthOrAccessError(error: unknown): boolean {
  const message = staleConnectionMessage(error).toLowerCase();
  if (!message) return false;
  if (NON_RETRYABLE_MYSQL_AUTH_ACCESS_CODES.some((code) => hasMysqlErrorCode(message, code))) return true;
  if (message.includes("plugin") && message.includes("is not loaded")) return true;
  if (message.includes("role ") && message.includes("is not permitted to log in")) return true;
  return NON_RETRYABLE_AUTH_ACCESS_PATTERNS.some((pattern) => message.includes(pattern));
}

export function shouldMarkDisconnected(error: unknown): boolean {
  const message = staleConnectionMessage(error).toLowerCase();
  return CONNECTION_ERROR_PATTERNS.some((pattern) => message.includes(pattern)) || hasConnectionOsError(message);
}

function hasConnectionOsError(message: string): boolean {
  const osErrorCodes = new Set(["65", "10053", "10054", "10057", "10058", "10060", "10061"]);
  const match = message.match(/os error\s+(\d+)/);
  return !!match && osErrorCodes.has(match[1]);
}
