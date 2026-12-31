import type { ConnectionConfig } from "@/types/database";

export function isUnsupportedMysqlProxy(databaseInfo: ConnectionConfig["database_info"]): boolean {
  const version = databaseInfo?.productVersion?.toLowerCase() ?? "";
  const comment = databaseInfo?.serverComment?.toLowerCase() ?? "";
  return version.includes("mycat") || comment.includes("mycat") || version.includes("shardingsphere-proxy");
}

/** Keep in sync with schema::is_native_mysql_browser_config; proxies keep their existing metadata contracts. */
export function usesLightweightMysqlBrowser(connection: Pick<ConnectionConfig, "db_type" | "driver_profile" | "database_info">): boolean {
  const profile = connection.driver_profile?.trim().toLowerCase();
  if (connection.db_type !== "mysql" || (profile && profile !== "mysql")) return false;
  return !isUnsupportedMysqlProxy(connection.database_info);
}

/** Keep in sync with schema::supports_mysql_table_partitions; TDSQL exposes MySQL-compatible information_schema.PARTITIONS metadata. */
export function supportsMysqlTablePartitions(connection?: Pick<ConnectionConfig, "db_type" | "driver_profile" | "database_info">): boolean {
  if (connection?.db_type !== "mysql") return false;
  const profile = connection.driver_profile?.trim().toLowerCase();
  if (profile && profile !== "mysql" && profile !== "tdsql" && profile !== "mariadb") return false;
  return !isUnsupportedMysqlProxy(connection.database_info);
}
