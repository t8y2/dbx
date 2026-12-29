import { quoteMySqlIdentifier } from "@/lib/database/databaseUserAdmin";
import type { DatabaseInfo } from "@/types/database";

export function createTransferDatabaseSql(name: string, source?: DatabaseInfo): string {
  const charset = source?.default_charset;
  const collation = source?.default_collation;
  const sql = "CREATE DATABASE IF NOT EXISTS " + quoteMySqlIdentifier(name);
  if (!charset || !/^[a-zA-Z0-9_]+$/.test(charset)) return sql;
  const defaults = " DEFAULT CHARACTER SET " + charset;
  return sql + defaults + (collation && /^[a-zA-Z0-9_]+$/.test(collation) ? " COLLATE " + collation : "");
}
