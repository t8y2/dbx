import { DEFAULT_SQL_INSERT_DIALECT, DEFAULT_SQL_INSERT_MODE, type SqlInsertDialect, type SqlInsertMode } from "./sqlInsertMode";

export type DatabaseExportOrganization = "single" | "objects" | "split" | "table";

export interface DatabaseExportSavedOptions {
  includeStructure: boolean;
  includeData: boolean;
  insertDialect: SqlInsertDialect;
  insertMode: SqlInsertMode;
  includeObjects: boolean;
  includeCreateDatabase: boolean;
  dropTableIfExists: boolean;
  omitAutoIncrement: boolean;
  omitDatabaseQualifier: boolean;
  preserveOriginalLanguage: boolean;
  splitSqlOutput: boolean | "table";
  splitSqlPartMaxMb: number;
  outputOrganization: DatabaseExportOrganization;
  objectDestination: "directory" | "zip";
  mergePackageBody: boolean;
  omitSourceSchema: boolean;
  limitRowsPerTable: boolean;
  rowsPerTableLimit: number;
  rowLimitSortColumn: string;
  rowLimitSortDescending: boolean;
}

export const MIN_SPLIT_SQL_PART_MB = 1;
export const MAX_SPLIT_SQL_PART_MB = 4096;

export const MIN_ROWS_PER_TABLE_LIMIT = 1;

/** Largest row cap accepted in the dialog; exports stream per table and keep counting in u64. */
export const MAX_ROWS_PER_TABLE_LIMIT = Number.MAX_SAFE_INTEGER;

/**
 * Normalizes the dialog's rows-per-table input. Anything that is not a positive,
 * safe integer (blank, zero, negative, fractional, non-numeric) falls back to the
 * smallest valid cap, so a stale or hand-edited value can never silently disable
 * a limit the user enabled.
 */
export function normalizeRowsPerTableLimit(value?: number | null): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return MIN_ROWS_PER_TABLE_LIMIT;
  return Math.min(MAX_ROWS_PER_TABLE_LIMIT, Math.max(MIN_ROWS_PER_TABLE_LIMIT, Math.floor(parsed)));
}

export const DEFAULT_DATABASE_EXPORT_OPTIONS: DatabaseExportSavedOptions = {
  includeStructure: true,
  includeData: true,
  insertDialect: DEFAULT_SQL_INSERT_DIALECT,
  insertMode: DEFAULT_SQL_INSERT_MODE,
  includeObjects: true,
  includeCreateDatabase: false,
  dropTableIfExists: false,
  omitAutoIncrement: false,
  omitDatabaseQualifier: false,
  preserveOriginalLanguage: false,
  splitSqlOutput: false,
  splitSqlPartMaxMb: 100,
  outputOrganization: "single",
  objectDestination: "directory",
  mergePackageBody: false,
  omitSourceSchema: false,
  limitRowsPerTable: false,
  rowsPerTableLimit: MIN_ROWS_PER_TABLE_LIMIT,
  rowLimitSortColumn: "",
  rowLimitSortDescending: false,
};

export const DATABASE_EXPORT_OPTIONS_STORAGE_KEY = "dbx-database-export-last-options-v1";

export function loadSavedDatabaseExportOptions(storage?: Pick<Storage, "getItem">): DatabaseExportSavedOptions {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (!store) return { ...DEFAULT_DATABASE_EXPORT_OPTIONS };

    const raw = store.getItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DATABASE_EXPORT_OPTIONS };

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_DATABASE_EXPORT_OPTIONS };

    const outputOrganization =
      parsed.outputOrganization === "single" || parsed.outputOrganization === "objects" || parsed.outputOrganization === "split" || parsed.outputOrganization === "table" ? parsed.outputOrganization : parsed.splitSqlOutput === "table" ? "table" : parsed.splitSqlOutput === true ? "split" : "single";
    return {
      includeStructure: typeof parsed.includeStructure === "boolean" ? parsed.includeStructure : DEFAULT_DATABASE_EXPORT_OPTIONS.includeStructure,
      includeData: typeof parsed.includeData === "boolean" ? parsed.includeData : DEFAULT_DATABASE_EXPORT_OPTIONS.includeData,
      insertDialect: parsed.insertDialect === "standard" ? "standard" : DEFAULT_DATABASE_EXPORT_OPTIONS.insertDialect,
      insertMode: parsed.insertMode === "single" ? "single" : DEFAULT_DATABASE_EXPORT_OPTIONS.insertMode,
      includeObjects: typeof parsed.includeObjects === "boolean" ? parsed.includeObjects : DEFAULT_DATABASE_EXPORT_OPTIONS.includeObjects,
      includeCreateDatabase: typeof parsed.includeCreateDatabase === "boolean" ? parsed.includeCreateDatabase : DEFAULT_DATABASE_EXPORT_OPTIONS.includeCreateDatabase,
      dropTableIfExists: typeof parsed.dropTableIfExists === "boolean" ? parsed.dropTableIfExists : DEFAULT_DATABASE_EXPORT_OPTIONS.dropTableIfExists,
      omitAutoIncrement: typeof parsed.omitAutoIncrement === "boolean" ? parsed.omitAutoIncrement : DEFAULT_DATABASE_EXPORT_OPTIONS.omitAutoIncrement,
      omitDatabaseQualifier: typeof parsed.omitDatabaseQualifier === "boolean" ? parsed.omitDatabaseQualifier : DEFAULT_DATABASE_EXPORT_OPTIONS.omitDatabaseQualifier,
      preserveOriginalLanguage: typeof parsed.preserveOriginalLanguage === "boolean" ? parsed.preserveOriginalLanguage : DEFAULT_DATABASE_EXPORT_OPTIONS.preserveOriginalLanguage,
      splitSqlOutput: outputOrganization === "table" ? "table" : outputOrganization === "split",
      splitSqlPartMaxMb: typeof parsed.splitSqlPartMaxMb === "number" && Number.isFinite(parsed.splitSqlPartMaxMb) ? Math.min(MAX_SPLIT_SQL_PART_MB, Math.max(MIN_SPLIT_SQL_PART_MB, Math.round(parsed.splitSqlPartMaxMb))) : DEFAULT_DATABASE_EXPORT_OPTIONS.splitSqlPartMaxMb,
      outputOrganization,
      objectDestination: parsed.objectDestination === "zip" ? "zip" : DEFAULT_DATABASE_EXPORT_OPTIONS.objectDestination,
      mergePackageBody: parsed.mergePackageBody === true,
      omitSourceSchema: parsed.omitSourceSchema === true,
      limitRowsPerTable: typeof parsed.limitRowsPerTable === "boolean" ? parsed.limitRowsPerTable : DEFAULT_DATABASE_EXPORT_OPTIONS.limitRowsPerTable,
      rowsPerTableLimit: parsed.rowsPerTableLimit === undefined ? DEFAULT_DATABASE_EXPORT_OPTIONS.rowsPerTableLimit : normalizeRowsPerTableLimit(parsed.rowsPerTableLimit),
      // An empty sort column keeps the existing read order (review on #14799).
      rowLimitSortColumn: typeof parsed.rowLimitSortColumn === "string" ? parsed.rowLimitSortColumn.trim() : DEFAULT_DATABASE_EXPORT_OPTIONS.rowLimitSortColumn,
      rowLimitSortDescending: typeof parsed.rowLimitSortDescending === "boolean" ? parsed.rowLimitSortDescending : DEFAULT_DATABASE_EXPORT_OPTIONS.rowLimitSortDescending,
    };
  } catch {
    return { ...DEFAULT_DATABASE_EXPORT_OPTIONS };
  }
}

export function saveDatabaseExportOptions(options: Partial<DatabaseExportSavedOptions>, storage?: Pick<Storage, "setItem" | "getItem">): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    if (!store) return;

    const current = loadSavedDatabaseExportOptions(store);
    const outputOrganization = options.outputOrganization ?? (options.splitSqlOutput === undefined ? current.outputOrganization : options.splitSqlOutput === "table" ? "table" : options.splitSqlOutput ? "split" : "single");
    const updated: DatabaseExportSavedOptions = {
      ...current,
      ...options,
      outputOrganization,
      splitSqlOutput: outputOrganization === "table" ? "table" : outputOrganization === "split",
    };
    store.setItem(DATABASE_EXPORT_OPTIONS_STORAGE_KEY, JSON.stringify(updated));
  } catch {
    // Ignore storage write failures (quota exceeded, private browsing, etc.)
  }
}

export function sortDatabaseTableNames(names: string[]): string[] {
  // Pin the collation so the order does not shift with the OS locale.
  return [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
}

/** Use the selected table as the suggested filename when exporting one table. */
export function databaseExportFileStem(database: string, selectedTables: readonly string[]): string {
  return selectedTables.length === 1 ? selectedTables[0]! : database;
}
