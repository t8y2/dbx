import type { ConnectionConfig } from "@/types/database";

export const SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY = "sqlserver-legacy";
export const SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_LABEL = "SQL Server legacy compatibility component";
export const SQLSERVER_NATIVE_DRIVER_PROFILE = "sqlserver";
export const SQLSERVER_NATIVE_DRIVER_LABEL = "SQL Server";

const SQLSERVER_ENCRYPTION_DISABLED_VALUES = new Set(["disabled", "disable", "false", "0", "off", "no"]);
const SQLSERVER_ENCRYPTION_REQUIRED_VALUES = new Set(["required", "require", "true", "1", "on", "yes"]);

export type SqlServerEncryption = "automatic" | "required" | "notRequired";

function decodeSqlServerEncryptionParameter(value: string): string {
  try {
    return decodeURIComponent(value).trim().toLowerCase();
  } catch {
    return value.trim().toLowerCase();
  }
}

function sqlServerEncryptionParamValue(part: string): string | undefined {
  const separator = part.indexOf("=");
  const key = decodeSqlServerEncryptionParameter(separator < 0 ? part : part.slice(0, separator));
  if (key !== "sqlserverencryption" && key !== "encrypt") return undefined;
  const rawValue = separator < 0 ? "" : part.slice(separator + 1).trim();
  const value = rawValue.startsWith("{") && rawValue.endsWith("}") ? rawValue.slice(1, -1) : rawValue;
  return decodeSqlServerEncryptionParameter(value);
}

export function readSqlServerEncryption(params: string | undefined): SqlServerEncryption | "invalid" {
  const { parts, unterminatedValue } = parseSqlServerJdbcParams(params);
  if (unterminatedValue) return "invalid";
  let selected: SqlServerEncryption | undefined;
  for (const part of parts) {
    const value = sqlServerEncryptionParamValue(part.value);
    if (value === undefined) continue;
    let mode: SqlServerEncryption;
    if (SQLSERVER_ENCRYPTION_REQUIRED_VALUES.has(value)) {
      mode = "required";
    } else if (SQLSERVER_ENCRYPTION_DISABLED_VALUES.has(value)) {
      mode = "notRequired";
    } else {
      return "invalid";
    }
    if (selected && selected !== mode) return "invalid";
    selected = mode;
  }
  return selected ?? "automatic";
}

export function setSqlServerEncryption(params: string | undefined, mode: SqlServerEncryption): string {
  const parts = splitSqlServerJdbcParams(params);
  const retained = parts.filter((part) => part.value.trim() && sqlServerEncryptionParamValue(part.value) === undefined);
  const prefix = params?.trim().startsWith("?") ? "?" : "";
  const result = retained.map((part, index) => `${index === 0 ? "" : part.separator}${part.value}`).join("");
  if (mode === "automatic") return result ? `${prefix}${result}` : "";
  const separator = parts.find((part) => part.separator)?.separator ?? "&";
  return `${prefix}${result}${result ? separator : ""}encrypt=${mode === "required"}`;
}

interface SqlServerJdbcParamPart {
  separator: "" | "&" | ";";
  value: string;
}

export function splitSqlServerJdbcParams(params: string | undefined): SqlServerJdbcParamPart[] {
  return parseSqlServerJdbcParams(params).parts;
}

export function parseSqlServerJdbcParams(params: string | undefined): { parts: SqlServerJdbcParamPart[]; unterminatedValue: boolean } {
  const source = (params || "").trim().replace(/^\?/, "");
  const parts: SqlServerJdbcParamPart[] = [];
  let separator: SqlServerJdbcParamPart["separator"] = "";
  let start = 0;
  let inBraces = false;

  // SQL Server JDBC values use braces to contain separators and `}}` to escape a closing brace.
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inBraces) {
      if (char === "}" && source[index + 1] === "}") {
        index += 1;
      } else if (char === "}") {
        inBraces = false;
      }
    } else if (char === "{") {
      inBraces = true;
    } else if (char === "&" || char === ";") {
      parts.push({ separator, value: source.slice(start, index) });
      separator = char;
      start = index + 1;
    }
  }

  parts.push({ separator, value: source.slice(start) });
  return { parts, unterminatedValue: inBraces };
}

function isSqlServerLegacyCompatibilityPart(part: string): boolean {
  const separatorIndex = part.indexOf("=");
  if (separatorIndex < 0) return false;
  const key = part.slice(0, separatorIndex).trim().toLowerCase();
  const value = part
    .slice(separatorIndex + 1)
    .trim()
    .toLowerCase();
  return key === "sqlserverencryption" && SQLSERVER_ENCRYPTION_DISABLED_VALUES.has(value);
}

function isSqlServerLegacyCompatibilitySetting(params: string | undefined): boolean {
  return splitSqlServerJdbcParams(params).some((part) => isSqlServerLegacyCompatibilityPart(part.value));
}

function removeSqlServerLegacyCompatibilitySetting(params: string | undefined): string {
  return splitSqlServerJdbcParams(params)
    .filter((part) => part.value.trim() && !isSqlServerLegacyCompatibilityPart(part.value))
    .map((part, index) => `${index === 0 ? "" : part.separator}${part.value}`)
    .join("");
}

export function sqlServerUsesLegacyCompatibility(config: Pick<ConnectionConfig, "db_type" | "driver_profile">): boolean {
  return config.db_type === "sqlserver" && config.driver_profile?.toLowerCase() === SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY;
}

export function setSqlServerLegacyCompatibilityConfig(config: Pick<ConnectionConfig, "driver_label" | "driver_profile">, enabled: boolean): void {
  config.driver_profile = enabled ? SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY : SQLSERVER_NATIVE_DRIVER_PROFILE;
  config.driver_label = enabled ? SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_LABEL : SQLSERVER_NATIVE_DRIVER_LABEL;
}

export function migrateSqlServerLegacyCompatibilityConfig(config: Pick<ConnectionConfig, "db_type" | "driver_label" | "driver_profile" | "url_params">): void {
  if (config.db_type !== "sqlserver" || !isSqlServerLegacyCompatibilitySetting(config.url_params) || readSqlServerEncryption(config.url_params) !== "notRequired") return;
  setSqlServerLegacyCompatibilityConfig(config, true);
  config.url_params = removeSqlServerLegacyCompatibilitySetting(config.url_params);
}

export function requiresSqlServerLegacyCompatibilityComponent(config: ConnectionConfig): boolean {
  return sqlServerUsesLegacyCompatibility(config);
}
