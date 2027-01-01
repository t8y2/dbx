import type { ConnectionConfig } from "@/types/database";
import { parseSqlServerJdbcParams, splitSqlServerJdbcParams } from "@/lib/connection/sqlServerLegacyCompatibility";

export type SqlServerAuthentication = "sql" | "windows" | "windows-credentials";
export type SqlServerTrustServerCertificateState = "verify" | "trust" | "invalid";

function unbraceSqlServerValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed.slice(1, -1).replace(/}}/g, "}");
  }
  return trimmed;
}

function formatSqlServerParamValue(value: string): string {
  const trimmed = value.trim();
  // The native SQL Server URL parser preserves brace-quoted content as written.
  if (trimmed.includes("}")) return encodeURIComponent(trimmed);
  if (/[;&{%]/.test(trimmed)) return `{${trimmed}}`;
  return trimmed;
}

function sqlServerPartKeyValue(part: string): { key: string; rawValue: string; hasEquals: boolean } {
  const equals = part.indexOf("=");
  const key = (equals < 0 ? part : part.slice(0, equals)).trim().toLowerCase();
  const rawValue = equals < 0 ? "" : part.slice(equals + 1);
  return { key, rawValue, hasEquals: equals >= 0 };
}

// The native TLS options accept percent-encoded keys. The auth mode key stays literal.
function decodeSqlServerTlsParamKey(key: string): string {
  try {
    return decodeURIComponent(key).toLowerCase();
  } catch {
    return key;
  }
}

function authenticationValue(part: string): string | undefined {
  const { key, rawValue } = sqlServerPartKeyValue(part);
  if (key !== "sqlserverauth") return undefined;
  return unbraceSqlServerValue(rawValue).trim().toLowerCase();
}

function setSqlServerJdbcParam(params: string | undefined, key: string, value: string | undefined): string {
  const normalizedKey = key.trim().toLowerCase();
  const parts = splitSqlServerJdbcParams(params);
  const retained = parts.filter((part) => part.value.trim() && decodeSqlServerTlsParamKey(sqlServerPartKeyValue(part.value).key) !== normalizedKey);
  const prefix = params?.trim().startsWith("?") ? "?" : "";
  const result = retained.map((part, index) => `${index === 0 ? "" : part.separator}${part.value}`).join("");
  if (value === undefined || !value.trim()) return result ? `${prefix}${result}` : "";
  const separator = parts.find((part) => part.separator)?.separator ?? "&";
  return `${prefix}${result}${result ? separator : ""}${key}=${formatSqlServerParamValue(value)}`;
}

function readLastSqlServerJdbcParam(params: string | undefined, key: string): string | undefined {
  const normalizedKey = key.trim().toLowerCase();
  const parsed = parseSqlServerJdbcParams(params);
  let found: string | undefined;
  for (const part of parsed.parts) {
    const parsedPart = sqlServerPartKeyValue(part.value);
    if (!parsedPart.hasEquals || decodeSqlServerTlsParamKey(parsedPart.key) !== normalizedKey) continue;
    const raw = parsedPart.rawValue.trim();
    if (raw.startsWith("{") && raw.endsWith("}")) {
      found = raw.slice(1, -1).replace(/}}/g, "}");
    } else {
      try {
        found = decodeURIComponent(raw);
      } catch {
        found = raw;
      }
    }
  }
  return found;
}

/** Only DBX's auth setting selects the native mode; JDBC integratedSecurity is independent. */
export function sqlServerAuthentication(params: string | undefined): SqlServerAuthentication | "invalid" {
  const parsed = parseSqlServerJdbcParams(params);
  if (parsed.unterminatedValue) return "invalid";
  let mode: SqlServerAuthentication | undefined;
  for (const part of parsed.parts) {
    const value = authenticationValue(part.value);
    if (value === undefined) continue;
    if ((value !== "sql" && value !== "windows" && value !== "windows-credentials") || (mode !== undefined && mode !== value)) return "invalid";
    mode = value;
  }
  return mode ?? "sql";
}

/** Preserve unrelated JDBC/query values, including braced delimiters and literal percent signs. */
export function setSqlServerAuthentication(params: string | undefined, mode: SqlServerAuthentication): string {
  const parts = splitSqlServerJdbcParams(params);
  const retained = parts.filter((part) => part.value.trim() && authenticationValue(part.value) === undefined);
  const prefix = params?.trim().startsWith("?") ? "?" : "";
  const result = retained.map((part, index) => `${index === 0 ? "" : part.separator}${part.value}`).join("");
  if (mode === "sql") return result ? `${prefix}${result}` : "";
  const separator = parts.find((part) => part.separator)?.separator ?? "&";
  return `${prefix}${result}${result ? separator : ""}sqlserverAuth=${mode}`;
}

export function sqlServerUsesWindowsAuthentication(config: Pick<ConnectionConfig, "db_type" | "url_params">): boolean {
  return config.db_type === "sqlserver" && sqlServerAuthentication(config.url_params) === "windows";
}

export function sqlServerWindowsTlsEncryptionDisabled(params: string | undefined): boolean {
  const parsed = parseSqlServerJdbcParams(params);
  for (const part of parsed.parts) {
    const { key, rawValue, hasEquals } = sqlServerPartKeyValue(part.value);
    if (!hasEquals || (key !== "encrypt" && key !== "sqlserverencryption")) continue;
    const value = unbraceSqlServerValue(rawValue).trim().toLowerCase();
    if (["disabled", "disable", "false", "0", "off", "no"].includes(value)) return true;
  }
  return false;
}

export function sqlServerTrustServerCertificate(params: string | undefined): SqlServerTrustServerCertificateState {
  const value = readLastSqlServerJdbcParam(params, "trustServerCertificate");
  if (value === undefined) return "verify";
  const normalized = value.trim().toLowerCase();
  if (["false", "no", "0"].includes(normalized)) return "verify";
  if (["true", "yes", "1"].includes(normalized)) return "trust";
  return "invalid";
}

export function setSqlServerTrustServerCertificate(params: string | undefined, trust: boolean): string {
  return setSqlServerJdbcParam(params, "trustServerCertificate", trust ? "true" : undefined);
}

export function sqlServerCaCertPath(params: string | undefined): string {
  return readLastSqlServerJdbcParam(params, "sslrootcert")?.trim() ?? "";
}

export function setSqlServerCaCertPath(params: string | undefined, path: string): string {
  return setSqlServerJdbcParam(params, "sslrootcert", path.trim() || undefined);
}

export function sqlServerCertificateHostName(params: string | undefined): string {
  return readLastSqlServerJdbcParam(params, "hostNameInCertificate")?.trim() ?? "";
}

export function setSqlServerCertificateHostName(params: string | undefined, hostName: string): string {
  return setSqlServerJdbcParam(params, "hostNameInCertificate", hostName.trim() || undefined);
}

export function isValidSqlServerCertificateHostName(hostName: string): boolean {
  const trimmed = hostName.trim();
  return !trimmed || /^[A-Za-z0-9._-]+$/.test(trimmed);
}
