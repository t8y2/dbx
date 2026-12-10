import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { gaussdbConnectionMode } from "@/lib/database/jdbcDialect";

export interface JdbcDriverPropertyRow {
  id: string;
  key: string;
  value: string;
}

/**
 * Database types whose runtime opens connections through either `plugins/jdbc`
 * (`DbxJdbcPlugin`) or a Java `AbstractJdbcAgent` subclass that accepts custom
 * `java.util.Properties` entries.
 */
const JDBC_DRIVER_PROPERTY_DB_TYPES = new Set<DatabaseType>([
  "jdbc",
  "prestosql",
  "access",
  "bigquery",
  "dameng",
  "databend",
  "databricks",
  "db2",
  "exasol",
  "firebird",
  "gbase",
  "gbase8s",
  "gbase8c",
  "goldendb",
  "h2",
  "highgo",
  "ignite",
  "ignite3",
  "informix",
  "iris",
  "kylin",
  "oceanbase-oracle",
  "oscar",
  "saphana",
  "snowflake",
  "spanner",
  "spark",
  "sundb",
  "teradata",
  "transwarp",
  "trino",
  "uxdb",
  "vertica",
  "yashandb",
]);

export type JdbcDriverPropertySupportConfig = Partial<Pick<ConnectionConfig, "db_type" | "driver_profile" | "external_config" | "connection_string" | "jdbc_driver_class" | "jdbc_driver_paths" | "driver_label" | "database_info">>;

export function supportsJdbcDriverProperties(config: JdbcDriverPropertySupportConfig | undefined): boolean {
  if (!config?.db_type) return false;
  if (JDBC_DRIVER_PROPERTY_DB_TYPES.has(config.db_type)) return true;
  if (config.db_type === "gaussdb") {
    return gaussdbConnectionMode({ ...config, db_type: "gaussdb" }) === "m-jdbc";
  }
  if (config.db_type === "sqlserver") {
    return config.driver_profile?.toLowerCase() === "sqlserver-legacy";
  }
  return false;
}

export function jdbcDriverPropertyRowsFromRecord(record: Record<string, string> | null | undefined, createId: (index: number) => string = (index) => `jdbc-prop-${index}`): JdbcDriverPropertyRow[] {
  if (!record || typeof record !== "object") return [];
  const entries = Object.entries(record)
    .map(([key, value]) => [key.trim(), value == null ? "" : String(value)] as const)
    .filter(([key]) => key.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.map(([key, value], index) => ({
    id: createId(index),
    key,
    value,
  }));
}

export function serializeJdbcDriverProperties(rows: readonly JdbcDriverPropertyRow[]): Record<string, string> {
  const entries = new Map<string, string>();
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    entries.set(key, row.value ?? "");
  }
  const sorted: Record<string, string> = {};
  for (const key of Array.from(entries.keys()).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = entries.get(key) ?? "";
  }
  return sorted;
}

export function duplicateJdbcDriverPropertyKeys(rows: readonly JdbcDriverPropertyRow[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (seen.has(key)) duplicates.add(key);
    else seen.add(key);
  }
  return duplicates;
}

export function hasBlankJdbcDriverPropertyKeyWithValue(rows: readonly JdbcDriverPropertyRow[]): boolean {
  return rows.some((row) => !row.key.trim() && row.value.length > 0);
}

export function countConfiguredJdbcDriverProperties(rows: readonly JdbcDriverPropertyRow[]): number {
  return Object.keys(serializeJdbcDriverProperties(rows)).length;
}
