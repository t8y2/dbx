import type { DatabaseType } from "@/types/database";
import { sqlKeywordCaseText, type SqlFormatterCase } from "@/lib/sql/sqlFormatterConfig";

/** Default row limit for built-in `sel` snippets. */
export const DEFAULT_SELECT_ROW_LIMIT = 100;

/** Default row limit for SQL quick-action "select first N" kind. */
export const DEFAULT_SQL_SHORTCUT_SELECT_LIMIT = 10;

export type SelectLimitStyle = "limit" | "top" | "first" | "fetch-first" | "rows" | "rownum";

const SELECT_LIMIT_STYLE_BY_DATABASE: Partial<Record<DatabaseType, SelectLimitStyle>> = {
  oracle: "rownum",
  "oceanbase-oracle": "rownum",
  oscar: "rownum",
  dameng: "rownum",
  db2: "fetch-first",
  // H2 rejects LIMIT in its Oracle, MSSQLServer, Derby and STRICT modes.
  h2: "fetch-first",
  sqlserver: "top",
  access: "top",
  iris: "top",
  teradata: "top",
  informix: "first",
  firebird: "rows",
  // Unknown JDBC dialects fall through to LIMIT (most common / safest default).
  // Known JDBC profiles are converted to their effective database type before
  // reaching the editor.
};

export function selectLimitStyleForDatabase(databaseType?: DatabaseType): SelectLimitStyle {
  return databaseType ? (SELECT_LIMIT_STYLE_BY_DATABASE[databaseType] ?? "limit") : "limit";
}

/**
 * Build a dialect-aware `SELECT * FROM <table>` with a row limit.
 * `table` is inserted as-is (caller supplies quoting / `${table}` token).
 * `keywordCase` only re-cases the keyword literals of this generated statement,
 * so a quick action agrees with the formatter (#17301).
 */
export function buildSelectStarWithLimitSql(table: string, limit: number, databaseType?: DatabaseType, keywordCase?: SqlFormatterCase): string {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_SELECT_ROW_LIMIT;
  const style = selectLimitStyleForDatabase(databaseType);
  const keyword = (value: string) => sqlKeywordCaseText(value, keywordCase);
  switch (style) {
    case "top":
      return `${keyword("SELECT")} ${keyword("TOP")} ${safeLimit} *\n${keyword("FROM")} ${table}`;
    case "first":
      return `${keyword("SELECT")} ${keyword("FIRST")} ${safeLimit} *\n${keyword("FROM")} ${table}`;
    case "fetch-first":
      return `${keyword("SELECT")} *\n${keyword("FROM")} ${table}\n${keyword("FETCH FIRST")} ${safeLimit} ${keyword("ROWS ONLY")}`;
    case "rows":
      return `${keyword("SELECT")} *\n${keyword("FROM")} ${table}\n${keyword("ROWS")} ${safeLimit}`;
    case "rownum":
      return `${keyword("SELECT")} *\n${keyword("FROM")} ${table}\n${keyword("WHERE")} ROWNUM <= ${safeLimit}`;
    case "limit":
      return `${keyword("SELECT")} *\n${keyword("FROM")} ${table}\n${keyword("LIMIT")} ${safeLimit}`;
  }
}

/**
 * Snippet bodies keep a trailing semicolon for insert-at-cursor UX.
 * An unknown JDBC driver may expose any SQL dialect, so the snippet stays
 * unbounded instead of guessing LIMIT; quick actions remain bounded via
 * `buildSelectStarWithLimitSql` regardless.
 */
export function buildSelectSnippetBody(databaseType?: DatabaseType, limit = DEFAULT_SELECT_ROW_LIMIT): string {
  if (databaseType === "jdbc") return "SELECT *\nFROM table;";
  return `${buildSelectStarWithLimitSql("table", limit, databaseType)};`;
}
