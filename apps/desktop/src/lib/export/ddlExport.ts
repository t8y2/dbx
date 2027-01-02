import type { DatabaseType } from "@/types/database";

export function ensureSqlStatementTerminator(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed) return "";
  return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
}

export function buildSingleDdlExportFileContent(sql: string): string {
  const statement = ensureSqlStatementTerminator(sql);
  return statement ? `${statement}\n` : "";
}

export function joinExportedDdls(ddls: readonly string[]): string {
  const statements = ddls.map(ensureSqlStatementTerminator).filter(Boolean);
  return statements.length ? `${statements.join("\n\n")}\n` : "";
}

/**
 * MySQL refuses a default such as '0000-00-00 00:00:00' under its own default sql_mode. This gives
 * such a statement the same wrapper as the database export (`wrap_mysql_export_sql_mode`).
 */
export function allowMysqlZeroDateDefaults(ddl: string, databaseType?: DatabaseType): string {
  if (databaseType !== "mysql" || !/'\d{4}-(?:00-\d{2}|\d{2}-00)\b/.test(ddl)) return ddl;
  return ["SET @dbx_export_sql_mode = @@SESSION.sql_mode;", "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',NO_ZERO_IN_DATE,', ','), ',NO_ZERO_DATE,', ','));", ensureSqlStatementTerminator(ddl), "SET SESSION sql_mode = @dbx_export_sql_mode;"].join(
    "\n",
  );
}
