import { sqlServerUsesLegacyCompatibility } from "@/lib/connection/sqlServerLegacyCompatibility";
import type { DatabaseSearchResultItem, DatabaseSourceFilter, DatabaseSourceKind, DatabaseType } from "@/types/database";

export function supportsSqlServerSourceSearch(dbType?: DatabaseType, driverProfile?: string | null): boolean {
  return dbType === "sqlserver" && !sqlServerUsesLegacyCompatibility({ db_type: dbType, driver_profile: driverProfile?.trim().toLowerCase() });
}

const moduleTypes = {
  PROCEDURE: ["P"],
  VIEW: ["V"],
  FUNCTION: ["FN", "IF", "TF"],
} as const;

export function isSourceKind(value: unknown): value is DatabaseSourceKind {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(moduleTypes, value);
}

function unicodeLiteral(value: string): string {
  if (value.includes("\0")) throw new Error("SQL Server CHARINDEX does not support U+0000");
  return `N'${value.replaceAll("'", "''")}'`;
}

/** One catalog query. Keep the full module definition on the server until the user opens a hit. */
export function buildSqlServerSourceSearchSql(term: string, kind: DatabaseSourceFilter, limit: number, schema?: string): string {
  const keyword = term.trim();
  if (!keyword || keyword.length > 8000) throw new Error("SQL Server CHARINDEX requires 1–8000 characters");
  if (kind !== "ALL" && !isSourceKind(kind)) throw new Error("Invalid SQL Server module type");
  const types = kind === "ALL" ? Object.values(moduleTypes).flat() : moduleTypes[kind];
  const top = Math.max(1, Math.min(500, Math.trunc(limit) || 20));
  return `SELECT TOP (${top}) s.name AS object_schema, o.name AS object_name,
       CASE o.type WHEN 'P' THEN 'PROCEDURE' WHEN 'V' THEN 'VIEW' ELSE 'FUNCTION' END AS object_type,
       SUBSTRING(m.definition, CASE WHEN hit.pos > 48 THEN hit.pos - 48 ELSE 1 END, 192) AS snippet
FROM sys.sql_modules AS m
JOIN sys.objects AS o ON o.object_id = m.object_id
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
CROSS APPLY (SELECT CHARINDEX(${unicodeLiteral(keyword)}, m.definition) AS pos) AS hit
WHERE o.is_ms_shipped = 0 AND o.type IN ('${types.join("','")}')${schema ? ` AND s.name = ${unicodeLiteral(schema)}` : ""}
  AND hit.pos > 0
ORDER BY s.name, o.name, o.object_id`;
}

export function mapSqlServerSourceRows(columns: string[], rows: unknown[][]): DatabaseSearchResultItem[] {
  const keys = columns.map((column) => column.toLowerCase());
  const results: DatabaseSearchResultItem[] = [];
  for (const row of rows) {
    const schema = row[keys.indexOf("object_schema")];
    const tableName = row[keys.indexOf("object_name")];
    const sourceKind = row[keys.indexOf("object_type")];
    const snippet = row[keys.indexOf("snippet")];
    if (typeof schema !== "string" || !schema || typeof tableName !== "string" || !tableName || !isSourceKind(sourceKind) || typeof snippet !== "string") continue;
    results.push({
      id: JSON.stringify([schema, tableName, sourceKind]),
      schema,
      tableName,
      sourceKind,
      searchScope: "source",
      preview: snippet.replace(/\s+/g, " ").trim(),
      matchedColumns: [],
      whereInput: "",
    });
  }
  return results;
}
