import { computed, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/stores/settingsStore";
import type { DatabaseType, QueryResult } from "@/types/database";
import { useDataGridExport, type DataGridExportSheet } from "@/composables/useDataGridExport";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  prompt: vi.fn(),
  notify: vi.fn(),
  exportXlsx: vi.fn(),
  writeText: vi.fn(),
  buildInsert: vi.fn(),
}));

vi.mock("vue-i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-i18n")>()),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/export/exportPath", () => ({ promptExportSavePath: mocks.prompt }));
vi.mock("@/lib/export/exportReveal", () => ({ notifyExportComplete: mocks.notify }));
vi.mock("@/composables/useExportTracker", () => ({
  useExportTracker: () => ({
    addTask: () => ({ totalRows: null, status: "Running", removed: false, startedAt: Date.now(), canCancel: true }),
    registerTaskCancelHandler: () => {},
    updateTableExportTask: () => {},
    unregisterTaskCancelHandler: () => {},
    submitExportTask: (_task: unknown, _mode: unknown, run: () => Promise<unknown>) => {
      void run();
    },
    cancelTask: () => {},
  }),
}));
vi.mock("@/composables/useDataGridExtractor", () => ({
  useDataGridExtractor: () => ({
    extractWithExtractor: vi.fn(),
    copyWithExtractor: vi.fn(),
    copyWithPreference: vi.fn(),
    previewWithExtractor: vi.fn(),
    previewWithPreference: vi.fn(),
    canCopyWithExtractor: vi.fn(),
  }),
}));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  exportQueryResultsXlsx: mocks.exportXlsx,
  buildExportSqlInsert: mocks.buildInsert,
}));

vi.mock("@/lib/export/saveTextFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/export/saveTextFile")>()),
  writeExportText: mocks.writeText,
}));

function makeResult(overrides: Partial<QueryResult> = {}): QueryResult {
  return { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, has_more: false, page_has_more: false, ...overrides };
}

function setupSheets(results: QueryResult[], databaseType: DatabaseType = "sqlserver", includeDatabaseName = false) {
  const sheets = ref<DataGridExportSheet[]>(results.map((result, index) => ({ sheetName: `Result ${index + 1}`, result })));
  const activeResult = ref<QueryResult>(results[0]!);
  const fullExportResult = vi.fn(async () => activeResult.value);
  const options = {
    columns: computed(() => ["id"]),
    displayItems: computed(() => []),
    sql: computed(() => ""),
    tableMeta: computed(() => undefined),
    databaseType: computed(() => databaseType),
    connectionId: computed(() => "original"),
    database: computed(() => "db"),
    includeDatabaseName: computed(() => includeDatabaseName),
    context: computed(() => "results" as const),
    sourceColumns: computed(() => ["id"]),
    columnTypes: computed(() => ["int"]),
    whereInput: computed(() => undefined),
    orderBy: computed(() => undefined),
    exportBatchSize: computed(() => 1000),
    hasCellSelection: computed(() => false),
    selectedCells: computed(() => new Set<number>()),
    selectedCellMatrix: computed(() => ({})),
    selectedRange: computed(() => undefined),
    getRowItem: () => undefined,
    selectedRowIds: computed(() => new Set<number>()),
    allExportResults: computed(() => sheets.value),
    snapshotResult: computed(() => activeResult.value),
    fullExportResult,
    hasCompleteLocalResult: computed(() => true),
  } as unknown as Parameters<typeof useDataGridExport>[0];
  return { exportApi: useDataGridExport(options), sheets, activeResult, fullExportResult };
}

const completeResult = makeResult({ sourceStatementAmbiguous: true });
const truncatedAmbiguous = makeResult({ rows: [[1]], truncated: true, sourceStatementAmbiguous: true });

describe("ambiguous SQL Server full export guards", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mocks.toast.mockReset();
    mocks.prompt.mockReset().mockResolvedValue("/tmp/out.xlsx");
    mocks.notify.mockReset();
    mocks.exportXlsx.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ["merged xlsx", (api: ReturnType<typeof setupSheets>["exportApi"]) => api.exportAllResultsMergedXlsx()],
    ["merged xlsx with sql", (api: ReturnType<typeof setupSheets>["exportApi"]) => api.exportAllResultsMergedXlsxWithSql()],
  ] as const)("blocks %s for an incomplete ambiguous sheet in either position", async (_label, run) => {
    for (const ordered of [
      [completeResult, truncatedAmbiguous],
      [truncatedAmbiguous, completeResult],
    ]) {
      mocks.toast.mockClear();
      mocks.prompt.mockClear();
      mocks.notify.mockClear();
      mocks.exportXlsx.mockClear();
      const { exportApi, fullExportResult } = setupSheets(ordered);
      await run(exportApi);
      expect(fullExportResult).not.toHaveBeenCalled();
      expect(mocks.prompt).not.toHaveBeenCalled();
      expect(mocks.exportXlsx).not.toHaveBeenCalled();
      expect(mocks.notify).not.toHaveBeenCalled();
      const message = String(mocks.toast.mock.calls[0]?.[0] ?? "");
      expect(message).toContain("grid.resultSourceAmbiguous");
    }
  });

  it.each([
    ["all results SQL", (api: ReturnType<typeof setupSheets>["exportApi"]) => api.exportAllResultsSql()],
    ["all results xlsx", (api: ReturnType<typeof setupSheets>["exportApi"]) => api.exportAllResultsXlsx()],
    ["all results xlsx with sql", (api: ReturnType<typeof setupSheets>["exportApi"]) => api.exportAllResultsXlsxWithSql()],
  ] as const)("blocks %s when an inactive ambiguous sheet is truncated", async (_label, run) => {
    const { exportApi, fullExportResult } = setupSheets([completeResult, truncatedAmbiguous]);
    await run(exportApi);
    expect(fullExportResult).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
    expect(mocks.exportXlsx).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(String(mocks.toast.mock.calls[0]?.[0] ?? "")).toContain("grid.resultSourceAmbiguous");
  });

  it("still exports complete ambiguous results from cached rows", async () => {
    const { exportApi } = setupSheets([completeResult, completeResult]);
    await exportApi.exportAllResultsMergedXlsx();
    expect(mocks.prompt).toHaveBeenCalledOnce();
    expect(mocks.exportXlsx).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("keeps explicit displayed-row sheet exports available", async () => {
    const { exportApi } = setupSheets([truncatedAmbiguous]);
    await exportApi.exportResultSheetsXlsx([{ sheetName: "Result 1", result: truncatedAmbiguous }]);
    expect(mocks.prompt).toHaveBeenCalledOnce();
    expect(mocks.exportXlsx).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});

describe("all result SQL export", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    mocks.prompt.mockReset().mockResolvedValue("/tmp/results.sql");
    mocks.toast.mockReset();
    mocks.notify.mockReset();
    mocks.writeText.mockReset();
    mocks.buildInsert.mockReset().mockResolvedValueOnce("INSERT 1;").mockResolvedValueOnce("INSERT 2;");
  });

  it("keeps each result's own target, types and visible columns and saves only once", async () => {
    const { exportApi, sheets, fullExportResult } = setupSheets([
      makeResult({ sourceStatement: "SELECT id AS code FROM orders", columns: ["code"], column_types: ["int"] }),
      makeResult({ columns: ["helper", "label"], column_types: ["int", "varchar"], hidden_column_indexes: [0], rows: [[21, "parcel"]], sourceStatementAmbiguous: true }),
    ]);
    sheets.value[0]!.resolveInsertMetadata = async () => ({ tableMeta: { tableName: "orders", primaryKeys: ["id"], columns: [{ name: "id", data_type: "int", is_nullable: false }] }, querySourceColumns: ["id"] });
    await exportApi.exportAllResultsSql();
    expect(fullExportResult).not.toHaveBeenCalled();
    expect(mocks.buildInsert.mock.calls[0]![0]).toMatchObject({ tableName: "orders", columns: ["id"], columnTypes: ["int"], rows: [[1]] });
    expect(mocks.buildInsert.mock.calls[1]![0]).toMatchObject({ tableName: "query_result_2", columns: ["label"], columnTypes: ["varchar"], rows: [["parcel"]] });
    expect(mocks.writeText).toHaveBeenCalledExactlyOnceWith("/tmp/results.sql", "INSERT 1;\n\nINSERT 2;");
    expect(mocks.notify).toHaveBeenCalledOnce();
  });

  it.each([
    { databaseType: "sqlserver", schema: "dbo", names: ["[sales].[dbo].[orders]", "[ops]]west].[dbo].[orders]"] },
    { databaseType: "mysql", schema: undefined, names: ["`sales`.`orders`", "`ops]west`.`orders`"] },
  ] as const)("qualifies each $databaseType database when both contain the same table", async ({ databaseType, schema, names }) => {
    const results = ["sales", "ops]west"].map((database) => makeResult({ sourceStatement: schema ? "SELECT id FROM dbo.orders" : "SELECT id FROM orders", sourceExecutionTarget: { connectionId: "original", database } }));
    const { exportApi, sheets } = setupSheets(results, databaseType);
    sheets.value.forEach((sheet) => {
      sheet.resolveInsertMetadata = async () => ({ tableMeta: { schema, tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    });

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert.mock.calls.map(([options]) => options.qualifiedTableName)).toEqual(names);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it.each([
    { databaseType: "doris", internalCatalog: "internal" },
    { databaseType: "starrocks", internalCatalog: "default_catalog" },
  ] as const)("qualifies both $databaseType catalogs when the database names match", async ({ databaseType, internalCatalog }) => {
    const sourceExecutionTarget = { connectionId: "original", database: "sales" };
    const { exportApi, sheets } = setupSheets([makeResult({ sourceStatement: "SELECT id FROM orders", sourceExecutionTarget }), makeResult({ sourceStatement: "SELECT id FROM external_ref.sales.orders", sourceExecutionTarget })], databaseType);
    sheets.value[0]!.resolveInsertMetadata = async () => ({ tableMeta: { database: "sales", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    sheets.value[1]!.resolveInsertMetadata = async () => ({ tableMeta: { catalog: "external_ref", database: "sales", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert.mock.calls.map(([options]) => options.qualifiedTableName)).toEqual([`\`${internalCatalog}\`.\`sales\`.\`orders\``, "`external_ref`.`sales`.`orders`"]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it.each([
    { databaseType: "postgres", includeDatabaseName: true },
    { databaseType: "sqlserver", includeDatabaseName: false },
  ] as const)("keeps each $databaseType schema for same-named tables in one database", async ({ databaseType, includeDatabaseName }) => {
    const schemas = ["sales", "archive"];
    const { exportApi, sheets } = setupSheets(
      schemas.map((schema) => makeResult({ sourceStatement: `SELECT id FROM ${schema}.orders` })),
      databaseType,
      includeDatabaseName,
    );
    sheets.value.forEach((sheet, index) => {
      sheet.resolveInsertMetadata = async () => ({ tableMeta: { database: "db", schema: schemas[index], tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    });

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert.mock.calls.map(([target]) => [target.schema, target.tableName, target.qualifiedTableName])).toEqual([
      ["sales", "orders", undefined],
      ["archive", "orders", undefined],
    ]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it.each([false, true])("honors includeDatabaseName=%s without leaking a schema to an unmapped sheet", async (includeDatabaseName) => {
    const { exportApi, sheets } = setupSheets([makeResult({ sourceStatement: "SELECT id FROM public.orders" }), makeResult()], "postgres", includeDatabaseName);
    sheets.value[0]!.resolveInsertMetadata = async () => ({ tableMeta: { schema: "public", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert.mock.calls.map(([target]) => [target.schema, target.tableName])).toEqual([
      [includeDatabaseName ? "public" : undefined, "orders"],
      [undefined, "query_result_2"],
    ]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it("keeps the qualifier setting for results whose targets all use the same database", async () => {
    const result = () => makeResult({ sourceStatement: "SELECT id FROM dbo.orders", sourceExecutionTarget: { connectionId: "original", database: "db" } });
    const { exportApi, sheets } = setupSheets([result(), result()]);
    for (const sheet of sheets.value) {
      sheet.resolveInsertMetadata = async () => ({ tableMeta: { database: "db", schema: "dbo", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    }

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert.mock.calls.map(([target]) => [target.tableName, target.schema, target.qualifiedTableName])).toEqual([
      ["orders", "dbo", undefined],
      ["orders", "dbo", undefined],
    ]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it.each([true, false])("honors optional schema qualification for PostgreSQL (%s)", async (includeDatabaseName) => {
    const result = () => makeResult({ sourceStatement: "SELECT id FROM sales.orders" });
    const { exportApi, sheets } = setupSheets([result(), result()], "postgres", includeDatabaseName);
    for (const sheet of sheets.value) {
      sheet.resolveInsertMetadata = async () => ({ tableMeta: { schema: "sales", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    }

    await exportApi.exportAllResultsSql();

    const schema = includeDatabaseName ? "sales" : undefined;
    expect(mocks.buildInsert.mock.calls.map(([target]) => target.schema)).toEqual([schema, schema]);
  });

  it("uses the resolved SQL Server table's database when the SELECT names a database other than the execution database", async () => {
    const sourceExecutionTarget = { connectionId: "original", database: "sales" };
    const { exportApi, sheets } = setupSheets([makeResult({ sourceStatement: "SELECT id FROM dbo.orders", sourceExecutionTarget }), makeResult({ sourceStatement: "SELECT id FROM operations.dbo.orders", sourceExecutionTarget })]);
    sheets.value[0]!.resolveInsertMetadata = async () => ({ tableMeta: { database: "sales", schema: "dbo", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    sheets.value[1]!.resolveInsertMetadata = async () => ({ tableMeta: { database: "operations", schema: "dbo", tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert.mock.calls.map(([options]) => options.qualifiedTableName)).toEqual(["[sales].[dbo].[orders]", "[operations].[dbo].[orders]"]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it.each([
    { databaseType: "postgres", schema: "public" },
    { databaseType: "sqlserver", schema: undefined },
  ] as const)("refuses to save when a $databaseType target cannot be qualified across databases", async ({ databaseType, schema }) => {
    const results = ["sales", "operations"].map((database) => makeResult({ sourceStatement: "SELECT id FROM orders", sourceExecutionTarget: { connectionId: "original", database } }));
    const { exportApi, sheets } = setupSheets(results, databaseType);
    for (const sheet of sheets.value) {
      sheet.resolveInsertMetadata = async () => ({ tableMeta: { schema, tableName: "orders", primaryKeys: ["id"] }, querySourceColumns: ["id"] });
    }

    await exportApi.exportAllResultsSql();

    expect(mocks.buildInsert).not.toHaveBeenCalled();
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.toast.mock.calls[0]?.[0]).toContain("grid.exportSqlDatabaseTargetUnavailable");
  });

  it("uses the inactive sheet's own full reader, never the active SQL", async () => {
    const { exportApi, sheets, fullExportResult } = setupSheets([makeResult(), makeResult({ page_has_more: true })]);
    const read = vi.fn(async () => makeResult({ rows: [[2], [3]] }));
    sheets.value[1]!.captureSqlReader = () => read;
    await exportApi.exportAllResultsSql();
    expect(fullExportResult).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(mocks.buildInsert.mock.calls[1]![0].rows).toEqual([[2], [3]]);
    expect(mocks.writeText).toHaveBeenCalledOnce();
  });

  it.each([
    [makeResult({ columns: ["id", "id"], rows: [[1, 2]] }), "grid.exportSqlInvalidResult"],
    [makeResult({ columns: ["id", ""], rows: [[1, 2]] }), "grid.exportSqlInvalidResult"],
    [makeResult({ execution_error: true }), "grid.exportSqlInvalidResult"],
    [makeResult({ sourceExecutionTarget: { connectionId: "other", database: "db" } }), "exportProgress.connectionChanged"],
    [makeResult({ large_value_cells: [{ row_index: 0, column_index: 0, original_bytes: 1000 }] }), "tabs.batchExportUnavailable"],
  ] as const)("reports the failing source without saving a partial file (%s)", async (result, message) => {
    const { exportApi } = setupSheets([makeResult(), result]);
    await exportApi.exportAllResultsSql();
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledOnce();
    expect(mocks.toast.mock.calls[0]?.[0]).toContain(message);
  });

  it("reports an empty batch without referring to copy or writing a file", async () => {
    const { exportApi } = setupSheets([makeResult({ rows: [] }), makeResult({ rows: [] })]);
    await exportApi.exportAllResultsSql();
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.toast.mock.calls[0]?.[0]).toContain("grid.noRows");
  });

  it.each(["blocked", "truncated", "columns", "changed", "limit", "cancel"] as const)("writes nothing when the batch is %s", async (reason) => {
    const { exportApi, sheets, fullExportResult } = setupSheets([makeResult(), makeResult({ page_has_more: true })]);
    if (reason === "limit") Object.assign(useSettingsStore().editorSettings, { exportRowLimitEnabled: true, exportRowLimit: 1 });
    if (reason === "cancel") mocks.prompt.mockResolvedValueOnce(null);
    const read = vi.fn(async () => {
      if (reason === "changed") sheets.value[0]!.result = makeResult();
      return makeResult({ truncated: reason === "truncated", columns: [reason === "columns" ? "different" : "id"] });
    });
    sheets.value[1]!.captureSqlReader = () => (reason === "blocked" ? undefined : read);
    await exportApi.exportAllResultsSql();
    expect(fullExportResult).not.toHaveBeenCalled();
    expect(mocks.writeText).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    if (reason === "changed") expect(mocks.toast.mock.calls[0]?.[0]).toContain("grid.exportSqlResultsChanged");
    if (reason === "cancel") expect(read).not.toHaveBeenCalled();
    else expect(mocks.toast).toHaveBeenCalledOnce();
  });
});
