import type { ColumnInfo, DatabaseType } from "@/types/database.ts";
import * as api from "@/lib/backend/api.ts";
import { canonicalDecimal } from "@/lib/database/numericComparison.ts";

export interface DatabaseSearchSqlOptions {
  databaseType?: DatabaseType;
  driverProfile?: string;
  schema?: string;
  tableName: string;
  columns: ColumnInfo[];
  term: string;
  limit?: number;
}

export interface DatabaseSearchSql {
  sql: string;
  searchableColumns: string[];
}

export interface SearchResultWhereOptions {
  databaseType?: DatabaseType;
  columns: ColumnInfo[];
  resultColumns: string[];
  row: unknown[];
  matchedColumns?: string[];
}

const TEXT_TYPES = ["char", "text", "clob", "varchar", "nvarchar", "nchar", "uuid", "uniqueidentifier", "enum"];

const NUMBER_TYPES = ["int", "serial", "number", "numeric", "decimal", "float", "double", "real", "money"];

const SKIPPED_TYPES = ["blob", "binary", "bytea", "image", "geometry", "geography"];

// Keep in step with crates/dbx-sql-data/src/database_search_sql.rs.
const NOT_NUMBER_TYPES = ["interval", "range", "array", "[", "<", "map(", "tuple(", "struct", "row(", "nested", "set(", "list(", "enum"];

/** 文本/数值列判定只读 data_type,兼容批量取列的最小列结构。 */
type SearchableColumn = Pick<ColumnInfo, "data_type">;

function normalizedType(column: SearchableColumn): string {
  return column.data_type.toLowerCase();
}

export function isTextSearchColumn(column: SearchableColumn): boolean {
  const type = normalizedType(column);
  if (SKIPPED_TYPES.some((skipped) => type.includes(skipped))) return false;
  return TEXT_TYPES.some((textType) => type.includes(textType));
}

export function isNumericSearchColumn(column: SearchableColumn): boolean {
  const type = normalizedType(column);
  if (SKIPPED_TYPES.some((skipped) => type.includes(skipped))) return false;
  if (type.startsWith("_") || NOT_NUMBER_TYPES.some((other) => type.includes(other)) || (type.includes("point") && !type.includes("float"))) return false;
  return NUMBER_TYPES.some((numberType) => type.includes(numberType));
}

// Match PostgreSQL's typed equality in database_search_sql.rs. An inferred
// user-defined type keeps textual instead of decimal equality for its labels.
const POSTGRES_SEARCH_TYPES = new Set<DatabaseType>(["postgres", "redshift", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "gbase8c", "opengauss"]);
const POSTGRES_NUMERIC_TYPES = new Set(["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "int1", "int2", "int4", "int8", "int16", "smallserial", "serial", "bigserial", "numeric", "decimal", "number", "real", "float", "float4", "float8", "double", "money"]);

function cleanTerm(term: string): string {
  return term.trim();
}

export function parseNumericTerm(term: string): string | null {
  const trimmed = cleanTerm(term);
  if (!/^[+-]?(?:\d+|\d+\.\d+|\.\d+)$/.test(trimmed)) return null;
  return trimmed;
}

export async function buildDatabaseSearchSql(options: DatabaseSearchSqlOptions): Promise<DatabaseSearchSql | null> {
  return api.buildDatabaseSearchSql(options);
}

function columnByName(columns: ColumnInfo[], name: string): ColumnInfo | undefined {
  return columns.find((column) => column.name.toLowerCase() === name.toLowerCase());
}

export function findMatchedSearchColumns(resultColumns: string[], row: unknown[], columns: ColumnInfo[], term: string, databaseType?: DatabaseType): string[] {
  const query = cleanTerm(term).toLowerCase();
  const numericTerm = parseNumericTerm(term);
  const decimalTerm = numericTerm === null ? undefined : canonicalDecimal(numericTerm);
  if (!query) return [];

  const matches: string[] = [];
  resultColumns.forEach((columnName, index) => {
    const value = row[index];
    if (value === null || value === undefined) return;
    const column = columnByName(columns, columnName);
    if (!column || (!isTextSearchColumn(column) && !isNumericSearchColumn(column))) return;

    if (isNumericSearchColumn(column) && numericTerm && (typeof value === "string" || typeof value === "number")) {
      const typeName = normalizedType(column).split("(")[0]!.trim().split(/\s+/)[0]!;
      const compareAsText = databaseType && POSTGRES_SEARCH_TYPES.has(databaseType) && !POSTGRES_NUMERIC_TYPES.has(typeName);
      const equal = compareAsText ? String(value) === numericTerm : decimalTerm !== undefined && canonicalDecimal(value) === decimalTerm;
      if (equal) {
        matches.push(columnName);
        return;
      }
    }

    if (isTextSearchColumn(column) && String(value).toLowerCase().includes(query)) {
      matches.push(columnName);
    }
  });
  return matches;
}

export async function buildSearchResultWhere(options: SearchResultWhereOptions): Promise<string> {
  return api.buildSearchResultWhere(options);
}
