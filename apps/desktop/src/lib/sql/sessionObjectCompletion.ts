import type { DatabaseType } from "@/types/database";

const SESSION_OBJECT_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "postgres", "sqlite", "sqlserver"]);

export interface SqlCompletionColumnContext {
  clientSessionId?: string;
  version?: number;
  tableQuoted?: boolean;
  schemaQuoted?: boolean;
  currentSchema?: string;
  unqualified?: boolean;
  sessionObject?: boolean;
}

export function supportsSessionObjectColumns(databaseType?: DatabaseType | string | null): boolean {
  return !!databaseType && SESSION_OBJECT_DATABASE_TYPES.has(databaseType as DatabaseType);
}

export function isSqlServerTempTableName(table?: string | null): boolean {
  const name = table?.trim() ?? "";
  return name.startsWith("#") || name.startsWith("[#");
}

export function sessionObjectCacheSuffix(context?: Pick<SqlCompletionColumnContext, "clientSessionId" | "sessionObject">): string {
  const sessionId = context?.clientSessionId?.trim();
  return context?.sessionObject && sessionId ? `:session:${sessionId}` : "";
}

export function sessionObjectQuerySchema(databaseType: DatabaseType | string | undefined, schema: string | undefined, unqualified?: boolean): string {
  if ((databaseType === "postgres" || databaseType === "opengauss" || databaseType === "kingbase" || databaseType === "gaussdb") && unqualified !== false) {
    // Unqualified PostgreSQL names resolve through search_path, which includes pg_temp.
    return "";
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
  const suffix = `:session:${sessionId}`;
  let overlay: Map<string, T> | undefined;
  for (const [key, columns] of columnsByTable) {
    if (!key.endsWith(suffix)) continue;
    overlay ??= new Map(columnsByTable);
    overlay.set(key.slice(0, -suffix.length), columns);
  }
  return overlay ?? columnsByTable;
}
