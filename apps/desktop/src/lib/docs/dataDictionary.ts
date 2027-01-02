import type { ColumnInfo, DocTable, TableKind } from "@/docs/types";
import type { DatabaseType } from "@/types/database";
import { isSystemDatabaseName, isSystemSchemaName } from "@/lib/database/visibleDatabases";
import { isSchemaAware } from "@/lib/database/databaseFeatureSupport";
import { effectiveDatabaseTypeForConnection, type JdbcDialectConnection } from "@/lib/database/jdbcDialect";
import { isPostgresDisplayTypeDatabase, postgresUdtTypeName } from "@/lib/database/postgresTypeDisplay";

export type DictionaryPaper = "A4" | "A3" | "Letter" | "Legal";
export type DictionaryOrientation = "portrait" | "landscape";
export type DictionaryTemplateId = "standard" | "detailed" | "compact" | "catalog" | "reference";

export const DICTIONARY_EXPORT_FORMATS = {
  pdf: { label: "PDF", mimeType: "application/pdf" },
  docx: { label: "Word (.docx)", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  md: { label: "Markdown", mimeType: "text/markdown;charset=utf-8" },
  xlsx: { label: "Excel (.xlsx)", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  chm: { label: "CHM (.chm · chmcmd)", mimeType: "application/vnd.ms-htmlhelp" },
  html: { label: "HTML (.html)", mimeType: "text/html;charset=utf-8" },
} as const;
export type DictionaryExportFormat = keyof typeof DICTIONARY_EXPORT_FORMATS;

// The format picker and imported profiles must use the same capabilities.
export function availableDictionaryFormats(desktop: boolean) {
  return Object.entries(DICTIONARY_EXPORT_FORMATS).filter(([key]) => key !== "chm" || desktop);
}

export interface DataDictionaryLabels {
  column: string;
  type: string;
  length: string;
  precision: string;
  scale: string;
  primaryKey: string;
  nullable: string;
  unique: string;
  defaultValue: string;
  extra: string;
  comment: string;
  indexName: string;
  indexColumns: string;
  indexType: string;
  constraintName: string;
  refSchema: string;
  refTable: string;
  refColumn: string;
  onUpdate: string;
  onDelete: string;
  yes: string;
  no: string;
  indexesHeading: string;
  foreignKeysHeading: string;
  contentsHeading: string;
  kindTable: string;
  kindView: string;
  kindMaterializedView: string;
}

export interface DictionaryLayout {
  includeCover: boolean;
  header: string;
  title: string;
  subtitle: string;
  remarks: string;
  coverFooter: string;
  includeToc: boolean;
  includeBreadcrumbs: boolean;
  includeLeftFooter: boolean;
  leftFooter: string;
  includePageNumber: boolean;
  includeIntroduction: boolean;
  introduction: string;
  paper: DictionaryPaper;
  orientation: DictionaryOrientation;
  marginCm: number;
  headingSize: number;
  bodySize: number;
  includeIndexesAndForeignKeys: boolean;
}

export interface DictionaryObjectRef {
  database: string;
  schema: string;
  name: string;
  kind: TableKind;
}

export interface DictionaryProfile {
  version: 1;
  databases: string[];
  schemas: Array<{ database: string; name: string }>;
  objects: Array<{ database: string; schema: string; name: string }>;
  layout: DictionaryLayout;
  appendTimestamp: boolean;
  overwrite: boolean;
  continueOnError: boolean;
  fileName: string;
  format?: DictionaryExportFormat;
}

export interface DictionaryTable extends DocTable {
  database: string;
}

const TEMPLATES: Record<DictionaryTemplateId, Omit<DictionaryLayout, "header" | "title" | "subtitle" | "remarks" | "coverFooter" | "leftFooter" | "introduction">> = {
  standard: { includeCover: true, includeToc: true, includeBreadcrumbs: true, includeLeftFooter: true, includePageNumber: true, includeIntroduction: true, paper: "A4", orientation: "portrait", marginCm: 1.5, headingSize: 16, bodySize: 9, includeIndexesAndForeignKeys: true },
  detailed: { includeCover: true, includeToc: true, includeBreadcrumbs: true, includeLeftFooter: true, includePageNumber: true, includeIntroduction: true, paper: "A4", orientation: "landscape", marginCm: 1.5, headingSize: 18, bodySize: 9, includeIndexesAndForeignKeys: true },
  compact: { includeCover: false, includeToc: false, includeBreadcrumbs: true, includeLeftFooter: false, includePageNumber: true, includeIntroduction: false, paper: "A4", orientation: "landscape", marginCm: 1, headingSize: 14, bodySize: 8, includeIndexesAndForeignKeys: false },
  catalog: { includeCover: true, includeToc: true, includeBreadcrumbs: false, includeLeftFooter: true, includePageNumber: true, includeIntroduction: false, paper: "A4", orientation: "portrait", marginCm: 1.5, headingSize: 16, bodySize: 9, includeIndexesAndForeignKeys: false },
  reference: { includeCover: false, includeToc: true, includeBreadcrumbs: true, includeLeftFooter: true, includePageNumber: true, includeIntroduction: false, paper: "A3", orientation: "landscape", marginCm: 1.2, headingSize: 14, bodySize: 8, includeIndexesAndForeignKeys: true },
};

const INTERNAL_DICTIONARY_NAMES = new Set(["information_schema", "performance_schema", "mysql", "sys", "pg_catalog", "pg_toast"]);

export function isInternalDictionaryName(databaseType: DatabaseType | undefined, name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  if (INTERNAL_DICTIONARY_NAMES.has(normalized) || normalized.startsWith("pg_toast") || normalized.startsWith("pg_temp_")) return true;
  return isSystemDatabaseName(databaseType, name) || isSystemSchemaName(databaseType, name);
}

/** Native engines retain their catalog traits even when they share another engine's SQL dialect. */
export function dictionaryCatalogDatabaseType(connection?: JdbcDialectConnection): DatabaseType | undefined {
  return connection?.db_type === "jdbc" ? effectiveDatabaseTypeForConnection(connection) : connection?.db_type;
}

export function dictionaryCatalogScopes(databaseType: DatabaseType | undefined, databases: readonly string[], schemas: ReadonlyArray<{ database: string; name: string }>) {
  // An empty schema can mean "all schemas" to a driver. Only flat catalogs need that fallback.
  if (!isSchemaAware(databaseType)) return databases.map((database) => ({ database, schema: "" }));
  return schemas.filter(({ database }) => databases.includes(database)).map(({ database, name }) => ({ database, schema: name }));
}

export function dictionaryCatalogNames(names: string[], databaseType: DatabaseType | undefined, pinned?: string): string[] {
  return names.filter((name) => name === pinned || !isInternalDictionaryName(databaseType, name));
}

export function objectKey(ref: { database: string; schema: string; name: string }): string {
  return `${ref.database}\u0000${ref.schema}\u0000${ref.name}`;
}

export function tableKindFrom(tableType: string): TableKind {
  const normalized = tableType.trim().toUpperCase().replaceAll("_", " ");
  if (normalized.includes("MATERIALIZED")) return "MATERIALIZED_VIEW";
  if (normalized.includes("VIEW")) return "VIEW";
  return "TABLE";
}

export function applyTemplate(id: DictionaryTemplateId, context: { title: string; introduction: string; detailedIntroduction: string; leftFooter: string }): DictionaryLayout {
  const preset = TEMPLATES[id];
  return {
    ...preset,
    header: context.title,
    title: context.title,
    subtitle: "",
    remarks: "",
    coverFooter: "",
    leftFooter: context.leftFooter,
    introduction: id === "detailed" ? context.detailedIntroduction : context.introduction,
  };
}

export function toggleOrderedKey(order: string[], key: string, checked: boolean): string[] {
  const without = order.filter((item) => item !== key);
  return checked ? [...without, key] : without;
}

export function moveOrderedKey(order: string[], key: string, direction: -1 | 1): string[] {
  const index = order.indexOf(key);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= order.length) return order;
  const copy = order.slice();
  const [item] = copy.splice(index, 1);
  copy.splice(next, 0, item!);
  return copy;
}

export function orderDictionaryTables(tables: DictionaryTable[], keys: string[]): DictionaryTable[] {
  const byKey = new Map(tables.map((table) => [objectKey({ database: table.database, schema: table.schema ?? "", name: table.name }), table]));
  return keys.flatMap((key) => {
    const table = byKey.get(key);
    return table ? [table] : [];
  });
}

export function dictionaryTimestamp(now = new Date()): string {
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
}

export function appendTimestampToFileName(path: string, now = new Date()): string {
  const stamp = dictionaryTimestamp(now);
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const extensionStart = base.lastIndexOf(".");
  const extension = extensionStart >= 0 && Object.prototype.hasOwnProperty.call(DICTIONARY_EXPORT_FORMATS, base.slice(extensionStart + 1).toLowerCase()) ? base.slice(extensionStart) : "";
  const stem = extension ? base.slice(0, extensionStart) : base;
  const ext = extension || ".pdf";
  if (/_\d{14}$/.test(stem)) return `${dir}${stem}${ext}`;
  return `${dir}${stem}_${stamp}${ext}`;
}

export function dataDictionaryFileName(database: string, appendTimestamp: boolean, now = new Date()): string {
  const safe = database.replace(/[\\/:*?"<>|]/g, "_").trim() || "DataDictionary";
  const name = `${safe}-data-dictionary.pdf`;
  return appendTimestamp ? appendTimestampToFileName(name, now) : name;
}

export function withDictionaryFileFormat(path: string, format: DictionaryExportFormat): string {
  const name = path.trim();
  if (!name) return "";
  const separator = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const extension = name.lastIndexOf(".");
  const stem = extension > separator + 1 ? name.slice(0, extension) : name;
  return `${stem}.${format}`;
}

/** Apply the timestamp choice to either a typed/browsed path or the fallback name. */
export function resolveDictionaryExportPath(existingPath: string, fallbackName: string, appendTimestamp: boolean, now = new Date()): string {
  const chosen = existingPath.trim();
  const name = chosen || fallbackName;
  return appendTimestamp ? appendTimestampToFileName(name, now) : name;
}

export function exportBlockedBySkippedTables(warnings: Array<{ kind: string }>, continueOnError: boolean): boolean {
  return !continueOnError && warnings.some((warning) => warning.kind === "tableSkipped");
}

function warningNamesSelectedTable(table: string, schema: string, name: string): boolean {
  if (table === name) return true;
  // Collector formats skips as `{schema}.{table}`, so an empty schema is `.orders`.
  return table === `${schema}.${name}`;
}

function schemaWideSkipMatches(table: string, selected: ReadonlyArray<{ schema?: string | null }>): boolean {
  if (table === "*") return true;
  if (!table.endsWith(".*")) return false;
  const schema = table.slice(0, -2);
  return selected.some((item) => (item.schema ?? "") === schema);
}

/** Drop skip warnings that do not name a selected object or that object's schema. */
export function warningsForSelection<T extends { kind: string; table?: string }>(warnings: T[], selected: ReadonlyArray<{ schema?: string | null; name: string }>): T[] {
  return warnings.filter((warning) => {
    const table = warning.table;
    if (!table) return true;
    if (table === "*" || table.endsWith(".*")) return schemaWideSkipMatches(table, selected);
    return selected.some((item) => warningNamesSelectedTable(table, item.schema ?? "", item.name));
  });
}

export function isDictionaryProfile(value: unknown, supportedFormats: ReturnType<typeof availableDictionaryFormats>): value is DictionaryProfile {
  if (!value || typeof value !== "object") return false;
  const profile = value as Partial<DictionaryProfile>;
  return profile.version === 1 && Array.isArray(profile.databases) && Array.isArray(profile.objects) && !!profile.layout && typeof profile.fileName === "string" && (profile.format === undefined || supportedFormats.some(([key]) => key === profile.format));
}

export function columnComment(table: DocTable, column: ColumnInfo): string {
  const note = table.columnNotes[column.name]?.note;
  if (note && note.trim() !== "") return note;
  return column.comment ?? "";
}

export function typeLabel(column: ColumnInfo): string {
  const base = column.data_type.trim();
  if (base.includes("(")) return base;
  if (column.character_maximum_length !== null) return `${base}(${column.character_maximum_length})`;
  if (column.numeric_precision !== null) {
    const scale = column.numeric_scale === null ? "" : `,${column.numeric_scale}`;
    return `${base}(${column.numeric_precision}${scale})`;
  }
  return base;
}

export function qualifiedObjectName(table: Pick<DictionaryTable, "database" | "schema" | "name">): string {
  const schema = table.schema ? `${table.schema}.` : "";
  return table.database ? `${table.database}.${schema}${table.name}` : `${schema}${table.name}`;
}

/**
 * Display-only metadata for the dictionary. PostgreSQL type spellings are
 * normalized to `pg_type.typname` (`int8`, `varchar`, ...) so the dictionary
 * agrees with query-result column headers (#15861). Never feed the result back
 * into editing or SQL generation — the driver's canonical `data_type` stays the
 * source of truth there.
 */
export function displayDictionaryTables(tables: DictionaryTable[], databaseType: DatabaseType | string | null | undefined): DictionaryTable[] {
  if (databaseType === "mysql") {
    // Ignore storage precision and text/blob capacity. typeLabel preserves explicit parameters in COLUMN_TYPE.
    return tables.map((table) => {
      const columns = table.columns.map((column) => {
        const type = column.data_type.trim();
        if (/^(tinyint|smallint|mediumint|int|integer|bigint|float|double)\b/i.test(type) && column.numeric_precision != null) {
          return { ...column, numeric_precision: null, numeric_scale: null };
        }
        if (/^(tiny|medium|long)?(text|blob)\b/i.test(type) && column.character_maximum_length != null) {
          return { ...column, character_maximum_length: null };
        }
        return column;
      });
      return columns.every((column, index) => column === table.columns[index]) ? table : { ...table, columns };
    });
  }
  if (!isPostgresDisplayTypeDatabase(databaseType)) return tables;
  return tables.map((table) => ({
    ...table,
    columns: table.columns.map((column) => ({ ...column, data_type: postgresUdtTypeName(column.data_type) })),
  }));
}
