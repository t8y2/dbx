import type { DatabaseType } from "@/types/database";

const SESSION_OBJECT_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "postgres", "sqlite", "sqlserver"]);
const POSTGRES_FAMILY_DATABASE_TYPES = new Set(["postgres", "opengauss", "kingbase", "gaussdb"]);

export interface SqlCompletionColumnContext {
  clientSessionId?: string;
  version?: number;
  tableQuoted?: boolean;
  schemaQuoted?: boolean;
  currentSchema?: string;
  unqualified?: boolean;
  sessionObject?: boolean;
}

export type SessionTempResolution = "session-first" | "session-fallback" | "catalog";

export function supportsSessionObjectColumns(databaseType?: DatabaseType | string | null): boolean {
  return !!databaseType && SESSION_OBJECT_DATABASE_TYPES.has(databaseType as DatabaseType);
}

export function isSqlServerTempTableName(table?: string | null): boolean {
  const name = table?.trim() ?? "";
  return name.startsWith("#") || name.startsWith("[#");
}

export function isPostgresTempSchema(schema?: string | null): boolean {
  const value = schema?.trim().toLowerCase() ?? "";
  return value === "pg_temp" || /^pg_temp_\d+$/.test(value);
}

export function isSqliteTempSchema(schema?: string | null): boolean {
  return (schema?.trim().toLowerCase() ?? "") === "temp";
}

function isPostgresFamily(databaseType?: DatabaseType | string | null): boolean {
  return !!databaseType && POSTGRES_FAMILY_DATABASE_TYPES.has(databaseType);
}

/**
 * How a completion lookup should treat session temp tables.
 *
 * PostgreSQL and SQLite hide temp tables behind schema-qualified permanent
 * names. MySQL keeps the permanent table hidden for both qualified and
 * unqualified references until the temp table is dropped.
 */
export function sessionTempResolution(databaseType: DatabaseType | string | undefined, table: string, schema?: string | null, unqualified?: boolean): SessionTempResolution {
  if (!supportsSessionObjectColumns(databaseType)) return "catalog";
  if (databaseType === "sqlserver" && isSqlServerTempTableName(table)) return "session-first";
  if (databaseType === "mysql") return "session-first";
  if (isPostgresFamily(databaseType)) {
    if (unqualified === true || isPostgresTempSchema(schema) || !schema?.trim()) return "session-first";
    return "catalog";
  }
  if (databaseType === "sqlite") {
    // Qualified `main.events` must stay on the catalog even if a caller drops
    // the schema. Only an explicit unqualified name, `temp`, or a missing
    // schema without `unqualified: false` should prefer the session temp table.
    if (unqualified === true || isSqliteTempSchema(schema)) return "session-first";
    if (!schema?.trim() && unqualified !== false) return "session-first";
    return "catalog";
  }
  if (unqualified === true) return "session-first";
  return "session-fallback";
}

export function sessionTempLookupVisible(databaseType: DatabaseType | string | undefined, table: string, schema?: string | null, unqualified?: boolean): boolean {
  return sessionTempResolution(databaseType, table, schema, unqualified) !== "catalog";
}

export function sessionTempTableSchema(databaseType: DatabaseType | string | undefined): string | undefined {
  if (databaseType === "sqlite") return "temp";
  if (isPostgresFamily(databaseType)) return "pg_temp";
  return undefined;
}

export function sessionTempTableDetail(databaseType: DatabaseType | string | undefined, table: string): string {
  const schema = sessionTempTableSchema(databaseType);
  return schema ? `${schema}.${table}` : "temporary table";
}

export function completionColumnNamesMatch(left: readonly { name: string }[], right: readonly { name: string }[]): boolean {
  if (left.length !== right.length) return false;
  const names = new Set(left.map((column) => column.name.toLowerCase()));
  return right.every((column) => names.has(column.name.toLowerCase()));
}

export function sessionObjectCacheSuffix(context?: Pick<SqlCompletionColumnContext, "clientSessionId" | "sessionObject" | "unqualified">): string {
  const sessionId = context?.clientSessionId?.trim();
  if (!context?.sessionObject || !sessionId) return "";
  return `:session:${sessionId}:${context.unqualified === false ? "qualified" : "unqualified"}`;
}

export function sessionObjectQuerySchema(databaseType: DatabaseType | string | undefined, schema: string | undefined, unqualified?: boolean): string {
  if (isPostgresFamily(databaseType)) {
    if (isPostgresTempSchema(schema) && unqualified !== true) return "pg_temp";
    if (unqualified === true || !schema?.trim()) return "";
    return schema ?? "";
  }
  if (databaseType === "sqlite") {
    if (isSqliteTempSchema(schema) && unqualified !== true) return "temp";
    if (unqualified === true || !schema?.trim()) return "";
    return schema ?? "";
  }
  return schema ?? "";
}

export function isMissingTableMetadataError(error: unknown): boolean {
  const message = String(error instanceof Error ? error.message : error).toLowerCase();
  return message.includes("42s02") || message.includes("1146") || message.includes("doesn't exist") || message.includes("does not exist") || message.includes("unknown table");
}

export function overlaySessionCompletionColumns<T>(columnsByTable: Map<string, T>, clientSessionId?: string): Map<string, T> {
  const sessionId = clientSessionId?.trim();
  if (!sessionId) return columnsByTable;
  const suffixes = [`:session:${sessionId}:unqualified`, `:session:${sessionId}:qualified`, `:session:${sessionId}`];
  let overlay: Map<string, T> | undefined;
  for (const [key, columns] of columnsByTable) {
    const suffix = suffixes.find((candidate) => key.endsWith(candidate));
    if (!suffix) continue;
    overlay ??= new Map(columnsByTable);
    overlay.set(
      key
        .slice(0, -suffix.length)
        .replace(/:unqualified(?::quoted:s=[^:]+:t=[^:]+)?$/, "")
        .replace(/:quoted:s=[^:]+:t=[^:]+$/, ""),
      columns,
    );
  }
  return overlay ?? columnsByTable;
}
