import { isNativePostgresProfile } from "@/lib/connection/postgresProfile";
import type { ConnectionConfig } from "@/types/database";

export function supportsPostgresForeignTree(config?: Pick<ConnectionConfig, "db_type" | "driver_profile">) {
  return isNativePostgresProfile(config?.db_type, config?.driver_profile?.trim().toLowerCase());
}

// Names only. Never select FDW options or user mappings.
export const postgresForeignNamesSql = `SELECT w.fdwname, s.srvname, n.nspname, c.relname
FROM pg_catalog.pg_foreign_data_wrapper w
LEFT JOIN pg_catalog.pg_foreign_server s ON s.srvfdw = w.oid
LEFT JOIN pg_catalog.pg_foreign_table f ON f.ftserver = s.oid
LEFT JOIN pg_catalog.pg_class c ON c.oid = f.ftrelid
 AND pg_catalog.has_schema_privilege(c.relnamespace, 'USAGE')
 AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
ORDER BY 1,2,3,4 LIMIT 5001`;

export function postgresForeignTree(rows: readonly (readonly unknown[])[], filter: string) {
  const byWrapper = new Map<string, Map<string, Map<string, string[]>>>();
  const term = filter.trim().toLowerCase();
  for (const [wrapper, server, schema, table] of rows) {
    if (typeof wrapper !== "string") continue;
    if (term && ![wrapper, server, schema, table].some((part) => typeof part === "string" && part.toLowerCase().includes(term))) continue;
    const servers = byWrapper.get(wrapper) ?? new Map<string, Map<string, string[]>>();
    byWrapper.set(wrapper, servers);
    if (typeof server !== "string") continue;
    const schemas = servers.get(server) ?? new Map<string, string[]>();
    servers.set(server, schemas);
    if (typeof schema !== "string" || typeof table !== "string") continue;
    const tables = schemas.get(schema) ?? [];
    tables.push(table);
    schemas.set(schema, tables);
  }
  return byWrapper;
}
