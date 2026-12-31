import type { ConnectionConfig } from "@/types/database";

export const GOLDENDB_BUILTIN_DRIVER_PROFILE = "goldendb";
export const GOLDENDB_CUSTOM_DRIVER_PROFILE = "goldendb-custom";
export const GOLDENDB_DEFAULT_JDBC_DRIVER_CLASS = "com.goldendb.jdbc.Driver";

export type GoldendbDriverMode = "builtin" | "custom";

type GoldendbDriverConfig = Partial<Pick<ConnectionConfig, "driver_profile" | "host" | "port" | "database" | "connection_string" | "jdbc_driver_paths">>;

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

export function goldendbCustomJdbcUrl(config: GoldendbDriverConfig): string {
  return config.connection_string?.trim() || defaultGoldendbJdbcUrl(config);
}
