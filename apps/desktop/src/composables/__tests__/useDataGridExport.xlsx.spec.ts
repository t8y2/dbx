// @vitest-environment happy-dom

import { computed, ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridExport, type UseDataGridExportOptions } from "@/composables/useDataGridExport";
import type { QueryResult } from "@/types/database";
import { useExportTracker } from "@/composables/useExportTracker";

const mocks = vi.hoisted(() => ({
  native: false,
  dialogProps: null as Record<string, unknown> | null,
  dialogResult: { headerMode: "name-comment", autoFilter: false } as { headerMode: string; autoFilter: boolean; exportScope?: "all" | "loaded" },
  exportQueryResultXlsx: vi.fn().mockResolvedValue(undefined),
  exportQueryResultsXlsx: vi.fn(),
  startQueryResultExport: vi.fn().mockResolvedValue({ exportId: "export-1", tableName: "Query Result", rowsExported: 1, totalRows: 1, status: "Done" }),
  startTableExport: vi.fn().mockResolvedValue({ exportId: "export-2", tableName: "users", rowsExported: 1, totalRows: 1, status: "Done" }),
  toast: vi.fn(),
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => mocks.native }));

vi.mock("@/components/export/XlsxHeaderDialog.vue", () => ({
  default: {
    props: ["open", "showExecutionMode", "initialExecutionMode", "showExportScope", "loadedRowCount", "showHeaderOptions", "defaultBatchSize"],
    emits: ["confirm"],
    mounted(this: { $props: Record<string, unknown>; $emit: (event: string, value: { headerMode: string; autoFilter: boolean; exportScope?: "all" | "loaded" }) => void }) {
      mocks.dialogProps = { ...this.$props };
      queueMicrotask(() => this.$emit("confirm", { ...mocks.dialogResult }));
    },
    render() {
      return null;
    },
  },
}));

vi.mock("@/i18n", () => ({
  default: { install() {} },
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("@/composables/useDataGridExtractor", () => ({
  useDataGridExtractor: () => ({
    copyWithExtractor: vi.fn(),
    copyWithPreference: vi.fn(),
    previewWithExtractor: vi.fn(),
    previewWithPreference: vi.fn(),
    canCopyWithExtractor: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      globalDateTimeExportFormat: "",
      numericColumnRightAlign: true,
    },
  }),
}));

vi.mock("@/lib/backend/api", () => ({
  exportQueryResultXlsx: mocks.exportQueryResultXlsx,
  exportQueryResultsXlsx: mocks.exportQueryResultsXlsx,
  startQueryResultExport: mocks.startQueryResultExport,
  cancelQueryResultExport: vi.fn(),
  startTableExport: mocks.startTableExport,
  cancelTableExport: vi.fn(),
}));

function queryResult(columns: string[], rows: QueryResult["rows"]): QueryResult {
  return {
    columns,
    column_types: columns.map(() => "varchar"),
    rows,
    affected_rows: 0,
    execution_time_ms: 0,
  };
}

function createOptions(overrides: Partial<UseDataGridExportOptions> = {}): UseDataGridExportOptions {
  return {
    columns: computed(() => ["id"]),
    displayItems: computed(() => []),
    sql: computed(() => undefined),
    tableMeta: computed(() => ({
      tableName: "users",
      primaryKeys: [],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, comment: "Identifier" },
        { name: "name", data_type: "varchar", is_nullable: false, comment: "Display name" },
      ],
    })),
    databaseType: computed(() => "mysql"),
    connectionId: computed(() => "connection-1"),
    database: computed(() => "dbx"),
    context: computed(() => "results"),
    sourceColumns: computed(() => ["id"]),
    columnTypes: computed(() => ["int"]),
    whereInput: computed(() => undefined),
    orderBy: computed(() => undefined),
    exportBatchSize: computed(() => 1000),
    hasCellSelection: computed(() => false),
    selectedCells: computed(() => ({ columns: [], rows: [] })),
    selectedCellMatrix: computed(() => null),
    selectedRange: computed(() => null),
    contextCell: ref(null),
    contextSelectionIsSynthetic: ref(false),
    getRowItem: () => undefined,
    selectedRowIds: ref(new Set()),
    hasRowSelection: computed(() => false),
    allExportResults: computed(() => [
      { sheetName: "Ids", result: queryResult(["id"], [[1]]) },
      { sheetName: "Names", result: queryResult(["name"], [["Ada"]]) },
    ]),
    ...overrides,
  };
}

describe("useDataGridExport XLSX headers", () => {
  beforeEach(() => {
    mocks.native = false;
    mocks.dialogProps = null;
    mocks.dialogResult = { headerMode: "name-comment", autoFilter: false };
    vi.clearAllMocks();
    const tracker = useExportTracker();
    for (const task of tracker.tasks.value) tracker.removeTask(task.exportId);
  });

  it("projects a grid column subset onto the backend table export with aligned header comments (issue #14732)", async () => {
    const state = useDataGridExport(
      createOptions({
        context: computed(() => "table-data"),
        columns: computed(() => ["id", "name"]),
        sourceColumns: computed(() => ["id", "name"]),
        columnTypes: computed(() => ["int", "varchar"]),
      }),
    );

    await state.exportXlsx({ columnIndexes: [1] });

    expect(mocks.startTableExport).toHaveBeenCalledWith(expect.objectContaining({ format: "xlsx", tableName: "users", columns: ["name"], columnTypes: ["varchar"], columnComments: ["name (Display name)"] }), expect.any(Function));
  });

  it("maps combined headers independently for every result sheet", async () => {
    const state = useDataGridExport(createOptions());

    await state.exportAllResultsXlsx();

    expect(mocks.exportQueryResultsXlsx).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([expect.objectContaining({ sheetName: "Ids", columnComments: ["id (Identifier)"], autoFilter: false }), expect.objectContaining({ sheetName: "Names", columnComments: ["name (Display name)"], autoFilter: false })]),
      false,
      undefined,
    );
  });

  it.each([
    { databaseType: "mysql", batchSize: 1000 },
    { databaseType: "victoriametrics", batchSize: undefined },
  ] as const)("only offers a read batch for supported table XLSX sources ($databaseType)", async ({ databaseType, batchSize }) => {
    await useDataGridExport(createOptions({ databaseType: computed(() => databaseType), context: computed(() => "table-data") })).exportXlsx();
    expect(mocks.dialogProps).toMatchObject({ defaultBatchSize: batchSize });
    expect(mocks.startTableExport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ format: "xlsx", tableName: "users" }), expect.any(Function));
  });

  it("uses ordinal result comments when single-table metadata is unavailable", async () => {
    const options = createOptions();
    options.tableMeta = computed(() => undefined);
    options.columnComments = computed(() => ["Joined identifier"]);
    options.allColumnComments = computed(() => ["Joined identifier"]);
    const state = useDataGridExport(options);

    await state.exportAllResultsXlsx();

    expect(mocks.exportQueryResultsXlsx).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining([expect.objectContaining({ sheetName: "Ids", columnComments: ["id (Joined identifier)"], autoFilter: false })]), false, undefined);
  });

  it.each([
    ["name-comment", ["id (订单ID)", "id_1 (用户ID)"], false],
    ["name-comment-rows", ["订单ID", "用户ID"], true],
  ] as const)("waits for JOIN result comments before showing the XLSX header options (%s)", async (headerMode, expectedComments, headerCommentRows) => {
    const comments = ref<Array<string | undefined>>([undefined, undefined]);
    const metadata = Promise.withResolvers<void>();
    const result = queryResult(["id", "id_1"], [[1, 7]]);
    const tableMeta = ref<NonNullable<UseDataGridExportOptions["tableMeta"]["value"]>>();
    const options = createOptions({
      columns: computed(() => result.columns),
      columnTypes: computed(() => result.column_types),
      displayItems: computed(() => [{ id: 1, sourceIndex: 0, isNew: false, isDeleted: false, isDirtyCol: [false, false], data: [1, 7] }]),
      columnComments: computed(() => comments.value),
      allColumnComments: computed(() => comments.value),
      tableMeta: computed(() => tableMeta.value),
      snapshotResult: computed(() => result),
      hasCompleteLocalResult: computed(() => true),
      completeLocalResult: computed(() => result),
      waitForColumnMetadata: () => metadata.promise,
    });
    mocks.dialogResult = { headerMode, autoFilter: false };
    const exporting = useDataGridExport(options).exportCurrentPageXlsx();
    await Promise.resolve();
    const beforeMetadata = mocks.dialogProps;
    comments.value = ["订单ID", "用户ID"];
    tableMeta.value = { tableName: "orders", primaryKeys: ["id"] };
    metadata.resolve();
    await exporting;

    expect(beforeMetadata).toBeNull();
    expect(mocks.dialogProps).toEqual(expect.objectContaining({ showHeaderOptions: true }));
    expect(mocks.exportQueryResultXlsx).toHaveBeenCalledWith(expect.any(String), expect.any(String), ["id", "id_1"], ["varchar", "varchar"], expectedComments, [[1, 7]], true, false, undefined, headerCommentRows);
  });

  it("cancels a delayed XLSX dialog when the displayed query result changes", async () => {
    const metadata = Promise.withResolvers<void>();
    const result = ref(queryResult(["id"], [[1]]));
    const options = createOptions({
      tableMeta: computed(() => undefined),
      columnComments: computed(() => [undefined]),
      allColumnComments: computed(() => [undefined]),
      snapshotResult: computed(() => result.value),
      waitForColumnMetadata: () => metadata.promise,
    });
    const exporting = useDataGridExport(options).exportCurrentPageXlsx();
    result.value = queryResult(["id"], [[2]]);
    metadata.resolve();
    await exporting;

    expect(mocks.dialogProps).toBeNull();
    expect(mocks.exportQueryResultXlsx).not.toHaveBeenCalled();
  });

  it("passes exportColumnTypes for backend full xlsx query result export", async () => {
    const options = createOptions();
    options.allColumns = computed(() => ["id", "amount"]);
    options.allColumnTypes = computed(() => ["int", "decimal(18, 3)"]);
    options.queryResultExportRequest = vi.fn(async (request) => ({
      ...request,
      connectionId: "conn",
      database: "dbx",
      databaseType: "duckdb",
      sql: "SELECT id, amount FROM tab1",
      queryBaseSql: "SELECT id, amount FROM tab1",
      useAgentCursor: false,
      pageSize: 1000,
      keysetOptimizationEnabled: true,
    }));
    const state = useDataGridExport(options);

    await state.exportXlsx();

    expect(mocks.startQueryResultExport).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "xlsx",
        exportColumnTypes: ["int", "decimal(18, 3)"],
      }),
      expect.any(Function),
    );
  });

  it("passes DuckDB computed column types for backend full xlsx query result export (#12364)", async () => {
    const options = createOptions();
    options.allColumns = computed(() => ["金额"]);
    options.allColumnTypes = computed(() => ["DECIMAL(18, 2)"]);
    options.queryResultExportRequest = vi.fn(async (request) => ({
      ...request,
      connectionId: "conn",
      database: "dbx",
      databaseType: "duckdb",
      sql: "SELECT (val + 1.10) AS 金额 FROM tab",
      queryBaseSql: "SELECT (val + 1.10) AS 金额 FROM tab",
      useAgentCursor: false,
      pageSize: 1000,
      keysetOptimizationEnabled: true,
    }));
    const state = useDataGridExport(options);

    await state.exportXlsx();

    expect(mocks.startQueryResultExport).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "xlsx",
        exportColumnTypes: ["DECIMAL(18, 2)"],
      }),
      expect.any(Function),
    );
  });
});

describe("useDataGridExport paged multi-result full export completion", () => {
  beforeEach(() => {
    mocks.native = false;
    mocks.dialogProps = null;
    mocks.dialogResult = { headerMode: "name-comment", autoFilter: false };
    vi.clearAllMocks();
    const tracker = useExportTracker();
    for (const task of tracker.tasks.value) tracker.removeTask(task.exportId);
  });

  function pagedOptions() {
    const options = createOptions();
    const active = queryResult(["id"], [[1]]);
    options.allExportResults = computed(() => [
      { sheetName: "Ids", result: active },
      { sheetName: "Names", result: queryResult(["name"], [["Ada"]]) },
    ]);
    options.snapshotResult = computed(() => active);
    options.hasCompleteLocalResult = computed(() => false);
    options.fullExportResult = vi.fn(async () => {
      throw new Error("full result fetch failed");
    });
    return options;
  }

  it("aborts the workbook export when the completion fetch fails instead of writing the current page (memory path)", async () => {
    mocks.native = true;
    const options = pagedOptions();
    const state = useDataGridExport(options);

    await state.exportAllResultsXlsx();

    expect(options.fullExportResult).toHaveBeenCalledOnce();
    expect(mocks.startQueryResultExport).not.toHaveBeenCalled();
    expect(mocks.exportQueryResultsXlsx).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("grid.exportFailed", 5000);
  });

  it("aborts the export when the completion fetch fails instead of writing the current page (web fallback)", async () => {
    mocks.native = false;
    const options = pagedOptions();
    const state = useDataGridExport(options);

    await state.exportAllResultsXlsx();

    expect(options.fullExportResult).toHaveBeenCalledOnce();
    expect(mocks.exportQueryResultsXlsx).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("grid.exportFailed", 5000);
  });
});

describe("useDataGridExport query result export scope and progress (#16058)", () => {
  beforeEach(() => {
    mocks.native = false;
    mocks.dialogProps = null;
    mocks.dialogResult = { headerMode: "name", autoFilter: false };
    vi.clearAllMocks();
    const tracker = useExportTracker();
    for (const task of tracker.tasks.value) tracker.removeTask(task.exportId);
  });

  function partialQueryOptions() {
    const progressDialog = ref(false);
    const progressState = ref({
      title: "",
      tableName: "",
      format: "",
      rowsExported: 0,
      totalRows: null as number | null,
      status: "",
      runningMessage: undefined as string | undefined,
      errorMessage: null as string | null,
      filePath: null as string | null,
      startedAt: undefined as number | undefined,
      finishedAt: undefined as number | undefined,
    });
    const fullExportResult = vi.fn();
    const queryResultExportRequest = vi.fn(async (request) => ({
      ...request,
      connectionId: "connection-1",
      database: "dbx",
      databaseType: "mysql" as const,
      sql: "SELECT id FROM users",
      queryBaseSql: "SELECT id FROM users",
      executionId: "exec-1",
      useAgentCursor: false,
      pageSize: 1000,
      keysetOptimizationEnabled: true,
    }));
    const options = createOptions({
      context: computed(() => "results"),
      hasCompleteLocalResult: computed(() => false),
      displayItems: computed(() => [
        { id: 1, sourceIndex: 0, isNew: false, isDeleted: false, isDirtyCol: [false], data: [101] },
        { id: 2, sourceIndex: 1, isNew: false, isDeleted: false, isDirtyCol: [false], data: [102] },
      ]),
      fullExportResult,
      queryResultExportRequest,
      exportProgressDialog: progressDialog,
      exportProgressState: progressState,
    });
    return { options, progressDialog, progressState, fullExportResult, queryResultExportRequest };
  }

  it("exports loaded rows directly without re-executing SQL when the user switches scope to loaded", async () => {
    mocks.dialogResult = { headerMode: "name", autoFilter: false, exportScope: "loaded" };
    const { options, fullExportResult, queryResultExportRequest } = partialQueryOptions();

    await useDataGridExport(options).exportXlsx();

    expect(mocks.dialogProps).toEqual(expect.objectContaining({ showExportScope: true, loadedRowCount: 2 }));
    expect(queryResultExportRequest).not.toHaveBeenCalled();
    expect(mocks.startQueryResultExport).not.toHaveBeenCalled();
    expect(fullExportResult).not.toHaveBeenCalled();
    expect(mocks.exportQueryResultXlsx).toHaveBeenCalledWith(expect.any(String), "users", ["id"], ["int"], undefined, [[101], [102]], true, false, undefined, false);
  });

  it("sets query-result title and re-executing message when exporting all rows through the backend", async () => {
    mocks.dialogResult = { headerMode: "name", autoFilter: false, exportScope: "all" };
    const { options, progressDialog, progressState } = partialQueryOptions();

    await useDataGridExport(options).exportXlsx();

    expect(mocks.dialogProps).toEqual(expect.objectContaining({ showExportScope: true, loadedRowCount: 2 }));
    expect(mocks.startQueryResultExport).toHaveBeenCalledOnce();
    expect(progressDialog.value).toBe(true);
    expect(progressState.value.title).toBe("exportProgress.queryResultTitle");
    expect(progressState.value.runningMessage).toBe("exportProgress.executingQuery");
  });

  it("does not show the scope switch when the full result is already loaded locally", async () => {
    const { options } = partialQueryOptions();
    options.hasCompleteLocalResult = computed(() => true);
    options.completeLocalResult = computed(() => queryResult(["id"], [[101], [102]]));

    await useDataGridExport(options).exportXlsx();

    expect(mocks.dialogProps).toEqual(expect.objectContaining({ showExportScope: false }));
    expect(mocks.startQueryResultExport).not.toHaveBeenCalled();
    expect(mocks.exportQueryResultXlsx).toHaveBeenCalledOnce();
  });
});
