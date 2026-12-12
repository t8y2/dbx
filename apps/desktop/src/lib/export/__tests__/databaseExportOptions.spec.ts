import { describe, expect, it } from "vitest";
import { databaseExportFileStem, DEFAULT_DATABASE_EXPORT_OPTIONS, DATABASE_EXPORT_OPTIONS_STORAGE_KEY, loadSavedDatabaseExportOptions, saveDatabaseExportOptions, sortDatabaseTableNames } from "../databaseExportOptions";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  };
}

describe("databaseExportOptions", () => {
  it("uses the selected table as the filename stem for a single-table export", () => {
    expect(databaseExportFileStem("app", ["orders"])).toBe("orders");
    expect(databaseExportFileStem("app", ["orders", "users"])).toBe("app");
    expect(databaseExportFileStem("app", [])).toBe("app");
  });
  it("returns default options when storage is empty or contains invalid json", () => {
    const emptyStorage = createMemoryStorage();
    expect(loadSavedDatabaseExportOptions(emptyStorage)).toEqual(DEFAULT_DATABASE_EXPORT_OPTIONS);

    const corruptStorage = createMemoryStorage({
      [DATABASE_EXPORT_OPTIONS_STORAGE_KEY]: "{ invalid json",
    });
    expect(loadSavedDatabaseExportOptions(corruptStorage)).toEqual(DEFAULT_DATABASE_EXPORT_OPTIONS);
  });

  it("saves and loads export options accurately", () => {
    const storage = createMemoryStorage();
    saveDatabaseExportOptions(
      {
        includeStructure: false,
        includeData: true,
        insertDialect: "standard",
        insertMode: "single",
        includeObjects: false,
        includeCreateDatabase: true,
        dropTableIfExists: true,
        omitAutoIncrement: true,
        omitDatabaseQualifier: true,
        preserveOriginalLanguage: true,
        splitSqlOutput: true,
        splitSqlPartMaxMb: 250,
      },
      storage,
    );

    const loaded = loadSavedDatabaseExportOptions(storage);
    expect(loaded).toEqual({
      ...DEFAULT_DATABASE_EXPORT_OPTIONS,
      includeStructure: false,
      includeData: true,
      insertDialect: "standard",
      insertMode: "single",
      includeObjects: false,
      includeCreateDatabase: true,
      dropTableIfExists: true,
      omitAutoIncrement: true,
      omitDatabaseQualifier: true,
      preserveOriginalLanguage: true,
      splitSqlOutput: true,
      splitSqlPartMaxMb: 250,
      limitRowsPerTable: false,
      rowsPerTableLimit: 1,
      rowLimitSortColumn: "",
      rowLimitSortDescending: false,
      outputOrganization: "split",
    });
  });

  it("migrates stored split settings and persists the independent object output choices", () => {
    const storage = createMemoryStorage({
      [DATABASE_EXPORT_OPTIONS_STORAGE_KEY]: JSON.stringify({ splitSqlOutput: true, splitSqlPartMaxMb: 48, includeGrants: true, includeStorage: true }),
    });
    expect(loadSavedDatabaseExportOptions(storage)).toMatchObject({ outputOrganization: "split", splitSqlPartMaxMb: 48 });
    saveDatabaseExportOptions({ outputOrganization: "objects", objectDestination: "zip", mergePackageBody: true, omitSourceSchema: true }, storage);
    const loaded = loadSavedDatabaseExportOptions(storage);
    expect(loaded).toMatchObject({
      outputOrganization: "objects",
      splitSqlOutput: false,
      splitSqlPartMaxMb: 48,
      objectDestination: "zip",
      mergePackageBody: true,
      omitSourceSchema: true,
    });
    expect(loaded).not.toHaveProperty("includeGrants");
    expect(loaded).not.toHaveProperty("includeStorage");
  });

  it("preserves unmodified fields when saving partial options", () => {
    const storage = createMemoryStorage();
    saveDatabaseExportOptions({ dropTableIfExists: true }, storage);

    const loaded = loadSavedDatabaseExportOptions(storage);
    expect(loaded.dropTableIfExists).toBe(true);
    expect(loaded.includeStructure).toBe(DEFAULT_DATABASE_EXPORT_OPTIONS.includeStructure);
    expect(loaded.insertMode).toBe(DEFAULT_DATABASE_EXPORT_OPTIONS.insertMode);
  });

  it("clamps splitSqlPartMaxMb within valid bounds", () => {
    const storage = createMemoryStorage();
    saveDatabaseExportOptions({ splitSqlPartMaxMb: 99999 }, storage);
    expect(loadSavedDatabaseExportOptions(storage).splitSqlPartMaxMb).toBe(4096);

    saveDatabaseExportOptions({ splitSqlPartMaxMb: -10 }, storage);
    expect(loadSavedDatabaseExportOptions(storage).splitSqlPartMaxMb).toBe(1);
  });

  it("defaults to unlimited rows and keeps legacy stored options unlimited (#14750)", () => {
    expect(DEFAULT_DATABASE_EXPORT_OPTIONS.limitRowsPerTable).toBe(false);
    expect(DEFAULT_DATABASE_EXPORT_OPTIONS.rowsPerTableLimit).toBe(1);

    // A preference written before the row limit existed must load as unlimited.
    const legacyStorage = createMemoryStorage({
      [DATABASE_EXPORT_OPTIONS_STORAGE_KEY]: JSON.stringify({ includeData: true, splitSqlPartMaxMb: 250 }),
    });
    const legacy = loadSavedDatabaseExportOptions(legacyStorage);
    expect(legacy.limitRowsPerTable).toBe(false);
    expect(legacy.rowsPerTableLimit).toBe(1);
    // Review on #14799: an unknown sort column keeps the default read order.
    expect(legacy.rowLimitSortColumn).toBe("");
    expect(legacy.rowLimitSortDescending).toBe(false);
    expect(legacy.splitSqlPartMaxMb).toBe(250);
  });

  it("clamps rowsPerTableLimit to a positive safe integer (#14750)", () => {
    const storage = createMemoryStorage();
    saveDatabaseExportOptions({ rowsPerTableLimit: 500 }, storage);
    expect(loadSavedDatabaseExportOptions(storage).rowsPerTableLimit).toBe(500);

    saveDatabaseExportOptions({ rowsPerTableLimit: 0 }, storage);
    expect(loadSavedDatabaseExportOptions(storage).rowsPerTableLimit).toBe(1);

    saveDatabaseExportOptions({ rowsPerTableLimit: -3 }, storage);
    expect(loadSavedDatabaseExportOptions(storage).rowsPerTableLimit).toBe(1);

    saveDatabaseExportOptions({ rowsPerTableLimit: 12.9 }, storage);
    expect(loadSavedDatabaseExportOptions(storage).rowsPerTableLimit).toBe(12);

    saveDatabaseExportOptions({ rowsPerTableLimit: "x" as unknown as number }, storage);
    expect(loadSavedDatabaseExportOptions(storage).rowsPerTableLimit).toBe(1);
  });

  it("keeps limitRowsPerTable independent of rowsPerTableLimit when saving partial options", () => {
    const storage = createMemoryStorage();
    saveDatabaseExportOptions({ limitRowsPerTable: true, rowsPerTableLimit: 25 }, storage);
    saveDatabaseExportOptions({ includeData: false }, storage);

    const loaded = loadSavedDatabaseExportOptions(storage);
    expect(loaded.limitRowsPerTable).toBe(true);
    expect(loaded.rowsPerTableLimit).toBe(25);
    expect(loaded.includeData).toBe(false);
  });

  it("persists the row-limit sort column and direction (review on #14799)", () => {
    const storage = createMemoryStorage();
    saveDatabaseExportOptions({ rowLimitSortColumn: "  created_at  ", rowLimitSortDescending: true }, storage);

    const loaded = loadSavedDatabaseExportOptions(storage);
    expect(loaded.rowLimitSortColumn).toBe("created_at");
    expect(loaded.rowLimitSortDescending).toBe(true);

    // A non-string value falls back to the default read order, not to garbage.
    saveDatabaseExportOptions({ rowLimitSortColumn: 7 as unknown as string, rowLimitSortDescending: false }, storage);
    expect(loadSavedDatabaseExportOptions(storage).rowLimitSortColumn).toBe("");
    expect(loadSavedDatabaseExportOptions(storage).rowLimitSortDescending).toBe(false);
  });

  it("sorts table names alphabetically", () => {
    const unsorted = ["zoo", "alpha", "orders", "bravo", "mango", "order_items"];
    expect(sortDatabaseTableNames(unsorted)).toEqual(["alpha", "bravo", "mango", "order_items", "orders", "zoo"]);
  });
});
