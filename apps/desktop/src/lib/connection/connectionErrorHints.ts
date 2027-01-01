import type { ConnectionConfig } from "@/types/database";
import { connectionTransportRouteHint } from "@/lib/connection/transportRoute";
import { mysqlTlsServerName } from "@/lib/connection/mysqlTlsCapabilities";

type Translate = {
  (key: string): string;
  (key: string, named: Record<string, unknown>): string;
};

function normalizeUrlParams(params: string | undefined): URLSearchParams {
  return new URLSearchParams((params || "").trim().replace(/^\?/, ""));
}

function normalizeUrlParamKey(key: string): string {
  return key.trim().toLowerCase().replace(/[-_]/g, "");
}

function urlParamValue(params: URLSearchParams, key: string): string {
  const normalizedKey = normalizeUrlParamKey(key);
  let result = "";
  for (const [paramKey, value] of params.entries()) {
    if (normalizeUrlParamKey(paramKey) === normalizedKey) result = value;
  }
  return result;
}

function jdbcUrlParamValue(params: URLSearchParams, key: string): string {
  const normalizedKey = key.trim().toLowerCase();
  let result = "";
  for (const [paramKey, value] of params.entries()) {
    if (paramKey.trim().toLowerCase() === normalizedKey) result = value;
  }
  return result;
}

function hasJdbcUrlParam(params: URLSearchParams, key: string): boolean {
  const normalizedKey = key.trim().toLowerCase();
  for (const paramKey of params.keys()) {
    if (paramKey.trim().toLowerCase() === normalizedKey) return true;
  }
  return false;
}

function mysqlTlsMode(config: ConnectionConfig): string {
  if (mysqlTlsServerName(config.url_params)) return "verify_identity";
  const parsed = normalizeUrlParams(config.url_params);
  // MySQL clients use ssl-mode, sslmode and sslMode spellings; keep hint behavior aligned with backend parsing.
  const mode = urlParamValue(parsed, "ssl-mode").trim().toLowerCase().replace("-", "_");
  if (["disabled", "disable"].includes(mode)) return "disabled";
  if (["preferred", "prefer"].includes(mode)) return "preferred";
  if (["required", "require", "verify_ca", "verify_identity"].includes(mode)) return mode;
  const isTrue = (value: string) => ["true", "1", "yes", "on"].includes(value);
  const isFalse = (value: string) => ["false", "0", "no", "off"].includes(value);
  const nativeRequireSsl = jdbcUrlParamValue(parsed, "require_ssl").trim().toLowerCase();
  if (isFalse(nativeRequireSsl)) return "disabled";
  if (isTrue(nativeRequireSsl)) return "required";
  const jdbcUseSsl = jdbcUrlParamValue(parsed, "useSSL").trim().toLowerCase();
  const jdbcRequireSsl = jdbcUrlParamValue(parsed, "requireSSL").trim().toLowerCase();
  const jdbcVerifyServerCertificate = jdbcUrlParamValue(parsed, "verifyServerCertificate").trim().toLowerCase();
  if (isFalse(jdbcUseSsl)) return "disabled";
  if (isTrue(jdbcVerifyServerCertificate)) return "verify_ca";
  if (isTrue(jdbcRequireSsl)) return "required";
  if (hasJdbcUrlParam(parsed, "useSSL") || hasJdbcUrlParam(parsed, "requireSSL") || hasJdbcUrlParam(parsed, "verifyServerCertificate")) return "preferred";
  if (config.ssl) return "required";
  return "disabled";
}

function isMysqlTlsLikeFailure(message: string): boolean {
  const text = message.toLowerCase();
  return (
    (text.includes("mysql") || text.includes("mariadb") || text.includes("tidb") || text.includes("tls") || text.includes("ssl")) &&
    (text.includes("tls") || text.includes("ssl") || text.includes("handshake") || text.includes("certificate") || text.includes("cert") || text.includes("unknown ca") || text.includes("self signed"))
  );
}

export function isMysqlMissingPasswordFailure(config: ConnectionConfig, message: string): boolean {
  if (config.db_type !== "mysql" || config.password) return false;
  return /access denied for user[\s\S]*using password:\s*no/i.test(message);
}

export function isMysqlPasswordExpiredFailure(config: ConnectionConfig | undefined, message: string): boolean {
  if (!config || config.db_type !== "mysql") return false;
  const lower = message.toLowerCase();
  return (
    lower.includes("error 1862") ||
    lower.includes("(1862)") ||
    lower.includes("er_must_change_password_login") ||
    lower.includes("your password has expired") ||
    lower.includes("error 1820") ||
    lower.includes("(1820)") ||
    lower.includes("er_must_change_password") ||
    lower.includes("you must reset your password using alter user") ||
    lower.includes("you must set password before executing this statement")
  );
}

export function isOraclePasswordExpiredFailure(config: ConnectionConfig | undefined, message: string): boolean {
  if (!config || config.db_type !== "oracle") return false;
  const lower = message.toLowerCase();
  return lower.includes("ora-28001") || lower.includes("the password has expired") || lower.includes("the account has expired");
}

export function isPasswordExpiredFailure(config: ConnectionConfig | undefined, message: string): boolean {
  return isMysqlPasswordExpiredFailure(config, message) || isOraclePasswordExpiredFailure(config, message);
}

export function isSqliteMissingEncryptionPasswordFailure(config: ConnectionConfig, message: string): boolean {
  if (config.db_type !== "sqlite" || config.password) return false;
  return /Selected file is not a valid SQLite database file/i.test(message);
}

export function isJdbcMissingRuntimeDependencyError(message: string): boolean {
  return /Missing Java class|NoClassDefFoundError|ClassNotFoundException/i.test(message);
}

export function isH2FileVersionMismatchFailure(config: ConnectionConfig | undefined, message: string): boolean {
  if (!config || config.db_type !== "h2") return false;
  return /Unsupported database file version|UnsupportedFileFormatException|\[90048(?:-\d+)?\]/i.test(message);
}

function appendHint(message: string, hint: string): string {
  return message.includes(hint) ? message : `${message}\n\n${hint}`;
}

const AGENT_STARTUP_TRUST_DIR_PATTERN = /\r?\nDBX_AGENT_STARTUP_TRUST_DIR:([^\r\n]*)\r?\n?$/;

/**
 * The backend tags agent startup failures that security software may cause with
 * the agent store directory. Strip the internal marker and let the caller render
 * a localized trust-list hint next to the original error.
 */
export function takeAgentStartupTrustDirHint(message: string): { message: string; agentDir: string | null } {
  const match = message.match(AGENT_STARTUP_TRUST_DIR_PATTERN);
  if (!match) return { message, agentDir: null };
  const withoutMarker = message.slice(0, match.index).replace(/\r?\n$/, "");
  const agentDir = match[1].trim();
  return { message: withoutMarker, agentDir: agentDir || null };
}

function appendAgentStartupTrustDirHint(message: string, agentDir: string | null, t: Translate): string {
  return agentDir ? appendHint(message, t("connection.agentStartupTrustDirHint", { dir: agentDir })) : message;
}

/**
 * Advice to add to a failed connection's message: driver-specific hints first,
 * then one line naming the route the attempt actually took.
 */
export function appendConnectionErrorHints(config: ConnectionConfig | undefined, message: string, t: Translate): string {
  const startupHint = takeAgentStartupTrustDirHint(message);
  const original = startupHint.message;
  if (!config) return appendAgentStartupTrustDirHint(original, startupHint.agentDir, t);
  let result = appendAgentStartupTrustDirHint(appendDriverErrorHints(config, original, t), startupHint.agentDir, t);
  if (config.db_type === "mysql" && config.driver_profile === "oceanbase" && /\bERROR (?:1045\b|\d{5} \(1045\))/i.test(original)) {
    const account = /access denied for user '([^']+)'\s*@\s*'/i.exec(original)?.[1];
    if (account && config.username.startsWith(`${account}@`) && config.username.length > account.length + 1) {
      // The server may display only the account, without the OceanBase routing suffix.
      result = appendHint(result, t("connection.oceanbaseLoginUsernameHint", { username: config.username }));
    }
  }
  return appendTransportRouteHint(config, result, t);
}

/**
 * A driver reports the address it dialled and nothing else, so a connection
 * whose transport layers are all disabled fails exactly like one that never
 * declared any — the message cannot distinguish a tunnel that died from a
 * tunnel that was never in the path (#16101).
 */
function appendTransportRouteHint(config: ConnectionConfig, message: string, t: Translate): string {
  const hint = connectionTransportRouteHint(config, t);
  return hint ? appendHint(message, hint) : message;
}

function appendDriverErrorHints(config: ConnectionConfig, message: string, t: Translate): string {
  let result = message;
  if (config.db_type === "jdbc" && isJdbcMissingRuntimeDependencyError(message)) {
    result = appendHint(result, t("connection.jdbcMissingRuntimeDependencyHint"));
  }
  if (isH2FileVersionMismatchFailure(config, result)) {
    result = appendHint(result, t("connection.h2DriverVersionMismatchHint"));
  }
  if (config.db_type === "oracle" && isOraclePasswordExpiredFailure(config, result)) {
    return appendHint(result, t("connection.oraclePasswordExpiredHint"));
  }
  if (config.db_type !== "mysql") return result;
  if (isMysqlPasswordExpiredFailure(config, result)) {
    return appendHint(result, t("connection.mysqlPasswordExpiredHint"));
  }
  // MySQL includes the client's source IP in this error, which is easy to
  // mistake for a host rewritten by sync. When no password was sent, lead
  // with the actionable fix and reserve the native grant error for attempts
  // that actually supplied credentials.
  if (isMysqlMissingPasswordFailure(config, message)) {
    return t("connection.mysqlMissingPasswordHint");
  }
  if (mysqlTlsMode(config) === "disabled") {
    // 1045 does not distinguish bad credentials from an account requiring SSL.
    const usedPassword = Boolean(config.password) || /using password:\s*yes\b/i.test(message);
    if (usedPassword && /\b1045\b/.test(message) && /\b28000\b/.test(message) && /access denied for user/i.test(message)) {
      return appendHint(message, t("connection.mysqlDisabledTlsAccessDeniedHint"));
    }
    return message;
  }
  if (!isMysqlTlsLikeFailure(message)) return message;
  if (/ServerDoesNotSupportTls12Or13/i.test(message)) {
    return appendHint(message, t("connection.mysqlUnsupportedTlsVersionHint"));
  }
  if (/UnsupportedCertVersion/i.test(message)) {
    return appendHint(message, t("connection.mysqlUnsupportedCertVersionHint"));
  }
  const hint = t("connection.mysqlTlsConnectionFailureHint");
  return appendHint(message, hint);
}
