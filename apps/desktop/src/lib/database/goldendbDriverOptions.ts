import type { ConnectionConfig } from "@/types/database";

export const GOLDENDB_BUILTIN_DRIVER_PROFILE = "goldendb";
export const GOLDENDB_CUSTOM_DRIVER_PROFILE = "goldendb-custom";
export const GOLDENDB_DEFAULT_JDBC_DRIVER_CLASS = "com.goldendb.jdbc.Driver";

export type GoldendbDriverMode = "builtin" | "custom";

type GoldendbDriverConfig = Partial<Pick<ConnectionConfig, "driver_profile" | "host" | "port" | "database" | "connection_string" | "url_params" | "jdbc_driver_paths">>;

export function goldendbDriverModeForConfig(config: GoldendbDriverConfig): GoldendbDriverMode {
  if (config.driver_profile === GOLDENDB_CUSTOM_DRIVER_PROFILE || config.jdbc_driver_paths?.some((path) => path.trim())) {
    return "custom";
  }
  return "builtin";
}

export function defaultGoldendbJdbcUrl(config: Pick<GoldendbDriverConfig, "host" | "port" | "database">): string {
  const host = config.host?.trim() || "127.0.0.1";
  const port = Number(config.port) > 0 ? Number(config.port) : 3306;
  const database = config.database?.trim();
  const suffix = database ? `/${database}` : "";
  if (host.includes(",")) {
    return `jdbc:goldendb:masterslave://${host}${suffix}`;
  }
  return `jdbc:goldendb://${host}:${port}${suffix}`;
}

export function appendMissingGoldendbUrlParams(url: string, rawUrlParams?: string): string {
  const cleaned = (rawUrlParams ?? "")
    .trim()
    .replace(/^[?&]+/, "")
    .trim();
  if (!cleaned) return url;

  const existingKeys = new Set<string>();
  const queryIdx = url.indexOf("?");
  if (queryIdx >= 0 && queryIdx + 1 < url.length) {
    for (const part of url.slice(queryIdx + 1).split("&")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      const key = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim().toLowerCase();
      if (key) existingKeys.add(key);
    }
  }

  const additions: string[] = [];
  for (const part of cleaned.split("&")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const key = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim().toLowerCase();
    if (key) {
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
    }
    additions.push(trimmed);
  }
  if (additions.length === 0) return url;
  const separator = queryIdx < 0 ? "?" : url.endsWith("?") || url.endsWith("&") ? "" : "&";
  return `${url}${separator}${additions.join("&")}`;
}

export function goldendbCustomJdbcUrl(config: GoldendbDriverConfig): string {
  const baseUrl = config.connection_string?.trim() || defaultGoldendbJdbcUrl(config);
  return appendMissingGoldendbUrlParams(baseUrl, config.url_params);
}
