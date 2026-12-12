import * as api from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";

export type DatabaseDdlConnection = Pick<ConnectionConfig, "db_type" | "driver_profile">;

/**
 * Whether View DDL is offered for a database of this connection: plain MySQL only for now.
 *
 * The raw `db_type` is checked on purpose. The effective type also reports "mysql" for GBase and for
 * some JDBC connections (Kyuubi, Hive, ...), and the other MySQL-protocol profiles have not been
 * run against a live server.
 */
export function supportsShowCreateDatabase(connection: DatabaseDdlConnection | undefined): boolean {
  if (connection?.db_type !== "mysql") return false;
  const profile = connection.driver_profile?.trim().toLowerCase();
  return !profile || profile === "mysql";
}

/** SQL that returns the CREATE statement of a whole MySQL database. */
export function buildShowCreateDatabaseSql(database: string): string {
  return `SHOW CREATE DATABASE \`${database.replaceAll("`", "``")}\`;`;
}

export interface DatabaseDdlTarget {
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
  connection: DatabaseDdlConnection | undefined;
}

/** Runs SHOW CREATE DATABASE and returns the statement text the server reports. */
export async function loadDatabaseDdl(target: DatabaseDdlTarget): Promise<string> {
  if (!supportsShowCreateDatabase(target.connection)) throw new Error("Database DDL is not available for this connection.");
  const sql = buildShowCreateDatabaseSql(target.database);
  const result = await api.executeQuery(target.connectionId, target.database, sql.replace(/;\s*$/, ""), target.schema, undefined, { catalog: target.catalog, maxRows: 10 });
  const row = result.rows[0];
  if (!row) throw new Error("The server returned no CREATE DATABASE statement.");
  const column = result.columns.findIndex((name) => name.trim().toLowerCase() === "create database");
  const value = row[column >= 0 ? column : row.length - 1];
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!text.trim()) throw new Error("The server returned no CREATE DATABASE statement.");
  return text.endsWith(";") ? text : `${text};`;
}
