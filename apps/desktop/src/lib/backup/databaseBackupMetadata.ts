import * as api from "@/lib/backend/api";
import { isSystemSchemaName } from "@/lib/database/visibleDatabases";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { resolveScheduledDatabaseBackupTargets, supportsScheduledDatabaseBackup, type DatabaseBackupTableTarget } from "./scheduledDatabaseBackup";

/** Backups enumerate the whole connection independently of sidebar visibility preferences. */
export async function listDatabaseBackupTargets(connectionId: string, config?: Pick<ConnectionConfig, "db_type" | "database">): Promise<string[]> {
  const databaseType = config?.db_type;
  // A Dameng connection has one database. Each user schema is a separate backup target.
  const names = config?.db_type === "dameng" ? await api.listSchemas(connectionId, config.database || "") : (await api.listDatabases(connectionId)).map((database) => database.name);
  return databaseType === "kingbase" || databaseType === "dameng" ? resolveScheduledDatabaseBackupTargets([], names, databaseType) : names;
}

async function listBackupSchemas(connectionId: string, databaseType: DatabaseType | undefined, database: string): Promise<string[]> {
  if (databaseType === "mysql" || databaseType === "dameng") return [database];
  const schemas = await api.listSchemas(connectionId, database);
  if (databaseType !== "kingbase") return schemas.filter((schema) => schema !== "information_schema" && !schema.startsWith("pg_"));

  const userSchemas = schemas.filter((schema) => schema.trim() && !isSystemSchemaName(databaseType, schema));
  // The Kingbase agent's effectiveSchema trims its argument. Never request
  // metadata for a different schema when an identifier contains outer spaces.
  if (userSchemas.some((schema) => schema.trim() !== schema)) throw new Error("Kingbase cannot resolve a schema with leading or trailing whitespace");
  return [...new Set(userSchemas)];
}

export async function listDatabaseBackupTables(connectionId: string, databaseType: DatabaseType | undefined, databases: string[]): Promise<DatabaseBackupTableTarget[]> {
  if (!supportsScheduledDatabaseBackup(databaseType)) throw new Error("Unsupported backup connection");
  // Reject stale explicit system targets before issuing any table metadata request.
  if (databaseType === "kingbase" || databaseType === "dameng") resolveScheduledDatabaseBackupTargets(databases, databases, databaseType);
  const result = await Promise.all(
    databases.map(async (database) => {
      const schemas = await listBackupSchemas(connectionId, databaseType, database);
      const groups = await Promise.all(schemas.map(async (schema) => (await api.listTables(connectionId, database, schema)).map((table) => ({ database, schema, table: table.name }))));
      return groups.flat();
    }),
  );
  return result.flat();
}
