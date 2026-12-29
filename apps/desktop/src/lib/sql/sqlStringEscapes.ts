import type { SqlParameterOptions } from "./sqlParameters";
import type { DatabaseType } from "@/types/database";

// Backslash escaping inside '...'/"..." strings is a MySQL-family extension; in standard SQL '\'
// is a complete one-char string and quotes are escaped by doubling (''). Treating backslash as an
// escape unconditionally makes ESCAPE '\' swallow its closing quote and the following statement
// boundary, so the next statement loses its run button (#8189). Gate it by dialect, matching the
// tokenizer/completion side.
export const BACKSLASH_ESCAPE_STRING_DIALECTS: ReadonlySet<DatabaseType> = new Set(["mysql", "goldendb", "doris", "starrocks", "clickhouse", "hive", "argo", "transwarp", "impala", "spark", "databend"]);

export function statementParsingDatabaseType(databaseType?: DatabaseType, options?: SqlParameterOptions): DatabaseType | undefined {
  if (options?.rangeDialect) return options.rangeDialect;
  if (databaseType === "jdbc") {
    switch (options?.syntaxDialect) {
      case "mysql":
        return "mysql";
      case "postgres":
        return "postgres";
      case "sqlserver":
        return "sqlserver";
      case "oracle":
        return "oracle";
      case "clickhouse":
        return "clickhouse";
      default:
        return databaseType;
    }
  }
  if (databaseType !== "kingbase") return databaseType;
  switch (options?.compatibilityMode?.trim().toLowerCase()) {
    case "oracle":
      return "gaussdb";
    case "mysql":
      return "mysql";
    case "sqlserver":
      return "sqlserver";
    case "pg":
    case "postgres":
    case "postgresql":
      return "postgres";
    default:
      return "kingbase";
  }
}
