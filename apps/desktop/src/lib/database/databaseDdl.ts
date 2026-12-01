import * as api from "@/lib/backend/api";
import type { DatabaseType } from "@/types/database";

// Engines with a dedicated database type whose server answers SHOW CREATE DATABASE.
const SHOW_CREATE_DATABASE_TYPES = new Set<DatabaseType>(["doris", "starrocks", "goldendb"]);

// `mysql` connections cover many MySQL-protocol servers through their driver profile, and not every
// one of them has the statement (Manticore Search and OceanBase's Oracle mode do not, Dolt and
// custom MySQL endpoints are unverified). Only these profiles are known to support it; a connection
// without a profile is plain MySQL.
const SHOW_CREATE_DATABASE_MYSQL_PROFILES = new Set(["mysql", "mariadb", "tidb", "oceanbase", "doris", "selectdb", "starrocks", "goldendb"]);

/**
 * Whether the connection's server supports `SHOW CREATE DATABASE`. `databaseType` is the effective type
 * (Doris/StarRocks profiles on a `mysql` connection already resolve to their own type).
 */
export function supportsShowCreateDatabase(databaseType: DatabaseType | undefined, driverProfile?: string | null): boolean {
  if (!databaseType) return false;
  if (SHOW_CREATE_DATABASE_TYPES.has(databaseType)) return true;
  if (databaseType !== "mysql") return false;
  const profile = driverProfile?.trim().toLowerCase();
  return !profile || SHOW_CREATE_DATABASE_MYSQL_PROFILES.has(profile);
}

/** SQL that returns the CREATE statement of a whole database, or null when the engine does not support it. */
export function buildShowCreateDatabaseSql(databaseType: DatabaseType | undefined, database: string, driverProfile?: string | null): string | null {
  if (!supportsShowCreateDatabase(databaseType, driverProfile)) return null;
  return `SHOW CREATE DATABASE \`${database.replaceAll("`", "``")}\`;`;
}

export interface DatabaseDdlTarget {
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
  databaseType: DatabaseType | undefined;
  driverProfile?: string | null;
}

/** Runs SHOW CREATE DATABASE and returns the statement text the server reports. */
export async function loadDatabaseDdl(target: DatabaseDdlTarget): Promise<string> {
  const sql = buildShowCreateDatabaseSql(target.databaseType, target.database, target.driverProfile);
  if (!sql) throw new Error("Database DDL is not available for this connection.");
  const result = await api.executeQuery(target.connectionId, target.database, sql.replace(/;\s*$/, ""), target.schema, undefined, { catalog: target.catalog, maxRows: 10 });
  const row = result.rows[0];
  if (!row) throw new Error("The server returned no CREATE DATABASE statement.");
  const column = result.columns.findIndex((name) => name.trim().toLowerCase() === "create database");
  const value = row[column >= 0 ? column : row.length - 1];
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!text.trim()) throw new Error("The server returned no CREATE DATABASE statement.");
  return text.endsWith(";") ? text : `${text};`;
}
