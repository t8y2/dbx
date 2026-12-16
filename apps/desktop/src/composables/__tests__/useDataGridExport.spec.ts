import { computed, effectScope, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataGridExport, type UseDataGridExportOptions } from "@/composables/useDataGridExport";
import type { DatabaseType, QueryResult } from "@/types/database";
import { buildDataGridCopyUpdateStatements } from "@/lib/dataGrid/dataGridSql";
import { copyRichTextToClipboard, copyToClipboard } from "@/lib/common/clipboard";
import type { DataGridTableMeta } from "@/lib/dataGrid/dataGridSql";
import type { CellSelectionMatrix, SelectionData } from "@/lib/dataGrid/gridSelection";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import { cancelQuery, extractDataGridSelection, exportQueryResultCsv, exportQueryResultJson, exportQueryResultMarkdown, exportQueryResultXlsx, exportQueryResultsXlsx, exportSnapshotResult, readLargeValueChunk } from "@/lib/backend/api";
import { DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS } from "@/lib/dataGrid/dataGridCopyExtractor";
import { clearDataGridClipboardCopy, parseDataGridClipboard } from "@/lib/dataGrid/dataGridClipboard";
import { MONGO_DOCUMENT_GRID_NULL, mongoDocumentGridExternalValue } from "@/lib/mongo/mongoDocumentValues";
import { saveTextFile } from "@/lib/export/saveTextFile";
import { useSettingsStore } from "@/stores/settingsStore";

const toast = vi.fn();

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string, params?: { message?: string }) => (params?.message ? `${key}: ${params.message}` : key) }),
}));

vi.mock("@/i18n", () => ({
  default: { install() {} },
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast }),
}));

vi.mock("@/lib/common/clipboard", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/common/clipboard")>();
  return {
    ...original,
    copyToClipboard: vi.fn(),
    copyRichTextToClipboard: vi.fn(),
  };
});

vi.mock("@/lib/dataGrid/dataGridSql", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/dataGrid/dataGridSql")>();
  return {
    ...original,
    buildDataGridCopyUpdateStatements: vi.fn(),
  };
});

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...original,
    extractDataGridSelection: vi.fn(),
    exportQueryResultCsv: vi.fn(),
    exportQueryResultJson: vi.fn(),
    exportQueryResultMarkdown: vi.fn(),
    exportQueryResultXlsx: vi.fn(),
    exportQueryResultsXlsx: vi.fn(),
    exportSnapshotResult: vi.fn(),
    readLargeValueChunk: vi.fn(),
    cancelQuery: vi.fn(),
  };
});

vi.mock("@/lib/export/saveTextFile", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/export/saveTextFile")>();
  return {
    ...original,
    saveTextFile: vi.fn(),
  };
});

function row(data: unknown[]) {
  return {
    id: 1,
    data,
    isNew: false,
    isDeleted: false,
    isDirtyCol: data.map(() => false),
    status: "",
  };
}

function createMongoExportState(options: {
  columns: string[];
  item: ReturnType<typeof row> & { sourceIndex: number };
  items?: Array<ReturnType<typeof row> & { sourceIndex: number }>;
  mongoDocuments: unknown[];
  selectedCellMatrix?: CellSelectionMatrix;
  selectedRowIds?: Set<number>;
  mongoUpdateTarget?: false;
  contextColumn?: number;
  syntheticContext?: boolean;
  hasColumnSelection?: boolean;
  fullExportResult?: UseDataGridExportOptions["fullExportResult"];
  hasCompleteLocalResult?: UseDataGridExportOptions["hasCompleteLocalResult"];
  completeLocalResult?: UseDataGridExportOptions["completeLocalResult"];
  externalCellValue?: UseDataGridExportOptions["externalCellValue"];
  visibleColumnIndexes?: number[];
}) {
  const items = options.items ?? [options.item];
  const selectedRowIds = options.selectedRowIds ?? new Set<number>();
  const contextCell = ref({ rowId: options.item.id, rowIndex: 0, col: options.contextColumn ?? -1 });
  const state: UseDataGridExportOptions = {
    columns: computed(() => options.columns),
    displayItems: computed(() => items),
    sql: computed(() => undefined),
    tableMeta: computed(() => undefined),
    copyInsertTargetLabel: computed(() => "documents"),
    mongoUpdateTarget: computed(() => (options.mongoUpdateTarget === false ? undefined : { collection: "documents", idColumn: "_id" })),
    databaseType: computed(() => "mongodb"),
    connectionId: computed(() => "connection-1"),
    database: computed(() => "dbx"),
    context: computed(() => "results"),
    sourceColumns: computed(() => options.columns),
    mongoDocuments: computed(() => options.mongoDocuments),
    columnTypes: computed(() => undefined),
    whereInput: computed(() => undefined),
    orderBy: computed(() => undefined),
    exportBatchSize: computed(() => 1000),
    hasCellSelection: computed(() => !!options.selectedCellMatrix),
    selectedCells: computed(() => options.selectedCellMatrix ?? { columns: [], rows: [] }),
    selectedCellMatrix: computed(() => options.selectedCellMatrix ?? null),
    selectedRange: computed(() => null),
    contextCell,
    contextSelectionIsSynthetic: ref(options.syntheticContext ?? false),
    getRowItem: (rowId) => items.find((item) => item.id === rowId),
    selectedRowIds: ref(selectedRowIds),
    hasRowSelection: computed(() => selectedRowIds.size > 0),
    hasColumnSelection: computed(() => options.hasColumnSelection ?? false),
    fullExportResult: options.fullExportResult,
    hasCompleteLocalResult: options.hasCompleteLocalResult,
    completeLocalResult: options.completeLocalResult,
    externalCellValue: options.externalCellValue,
    visibleColumnIndexes: options.visibleColumnIndexes ? computed(() => options.visibleColumnIndexes) : undefined,
  };
  return Object.assign(useDataGridExport(state), { contextCell });
}

function createExportState(
  tableMeta: DataGridTableMeta,
  columns = tableMeta.columns?.map((column) => column.name) ?? ["id", "name"],
  selectedCellMatrix?: CellSelectionMatrix,
  rowData?: unknown[],
  selectedCellsOverride?: SelectionData,
  rowDataList?: unknown[][],
  selectedRowIdValues: number[] = [],
  extractorOptions = DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
  hasColumnSelection = false,
  visibleColumnIndexes?: number[],
  isSyntheticContext = false,
  contextRowId?: number | null,
  contextColumn?: number,
  databaseType: DatabaseType = "mysql",
  displayValue?: (value: CellValue, columnIndex: number) => string,
  overrides: Partial<UseDataGridExportOptions> = {},
) {
  const rows = (rowDataList ?? [rowData ?? columns.map((column, index) => (column === "id" ? 1 : `value-${index}`))]).map((data, index) => ({ ...row(data), id: index + 1 }));
  const resolvedContextRowId = contextRowId === undefined ? (rows[0]?.id ?? null) : contextRowId;
  const selectedRowIds = ref(new Set(selectedRowIdValues));
  const options: UseDataGridExportOptions = {
    columns: computed(() => columns),
    displayItems: computed(() => rows),
    sql: computed(() => undefined),
    tableMeta: computed(() => tableMeta),
    databaseType: computed(() => databaseType),
    displayValue,
    connectionId: computed(() => "connection-1"),
    database: computed(() => "dbx"),
    context: computed(() => "table-data"),
    sourceColumns: computed(() => columns),
    visibleColumnIndexes: computed(() => visibleColumnIndexes ?? columns.map((_, index) => index)),
    columnTypes: computed(() => columns.map((column) => tableMeta.columns?.find((item) => item.name === column)?.data_type ?? "varchar")),
    extractorOptions: computed(() => extractorOptions),
    whereInput: computed(() => undefined),
    orderBy: computed(() => undefined),
    exportBatchSize: computed(() => 1000),
    hasCellSelection: computed(() => !!selectedCellMatrix || !!selectedCellsOverride),
    hasColumnSelection: computed(() => hasColumnSelection),
    selectedCells: computed(() => selectedCellMatrix ?? selectedCellsOverride ?? { columns: [], rows: [] }),
    selectedCellMatrix: computed(() => selectedCellMatrix ?? null),
    selectedRange: computed(() => null),
    contextCell: ref(resolvedContextRowId === null ? null : { rowId: resolvedContextRowId, rowIndex: 0, col: contextColumn ?? (isSyntheticContext ? 0 : -1) }),
    contextSelectionIsSynthetic: ref(isSyntheticContext),
    getRowItem: (rowId) => rows.find((candidate) => candidate.id === rowId),
    selectedRowIds,
    hasRowSelection: computed(() => selectedRowIds.value.size > 0),
  };
  return { ...useDataGridExport({ ...options, ...overrides }), contextCell: options.contextCell };
}

describe("original LOB result exports", () => {
  it("rejects unresolved legacy text in multi-sheet XLSX before writing any sheet", async () => {
    const { original, state } = snapshotState({ mysqlDataCharsetReadOnly: computed(() => true), context: computed(() => "results") });
    original.large_value_cells = [{ row_index: 0, column_index: 1, original_bytes: 20000, pending_decode: true }];
    await state.exportResultSheetsXlsx([{ sheetName: "pending", result: original }]);
    expect(exportQueryResultsXlsx).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("grid.largeValuePendingDecodeExport"), 5000);
  });

  it.each(["csv", "json"] as const)("rejects unresolved legacy text in complete-local %s instead of exporting a carrier prefix", async (format) => {
    const { original, state } = snapshotState({ mysqlDataCharsetReadOnly: computed(() => true), context: computed(() => "results") });
    original.large_value_cells = [{ row_index: 0, column_index: 1, original_bytes: 20000, pending_decode: true }];
    await (format === "csv" ? state.exportCsv() : state.exportJson());
    expect(exportSnapshotResult).not.toHaveBeenCalled();
    expect(exportQueryResultCsv).not.toHaveBeenCalled();
    expect(exportQueryResultJson).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("grid.largeValuePendingDecodeExport"), 5000);
  });

  it("exports selected legacy text only after full-value resolution", async () => {
    const resolveSourceValues = vi.fn(async () => new Map([[1, new Map([[1, "缤纷彩虹完整值"]])]]));
    const { original, state } = snapshotState({ mysqlDataCharsetReadOnly: computed(() => true), resolveSourceValues });
    original.large_value_cells = [{ row_index: 0, column_index: 1, original_bytes: 20000, pending_decode: true }];
    await state.exportCurrentPageCsv();
    expect(resolveSourceValues).toHaveBeenCalledWith([1], [0, 1]);
    expect(exportQueryResultCsv).toHaveBeenCalledWith(expect.any(String), ["id", "name"], [[1, "缤纷彩虹完整值"]], expect.anything(), expect.anything(), false);
  });

  it("blocks compatibility SQL and unsupported local exports before extraction or saving", async () => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    const { state } = snapshotState({ mysqlDataCharsetReadOnly: computed(() => true), hasCellSelection: computed(() => true), selectedCellMatrix: computed(() => ({ columns: ["name"], rows: [["缤纷彩虹"]], rowIds: [1], columnIndexes: [1] })) });
    await state.exportSql();
    await state.exportCurrentPageSql();
    await state.exportMarkdown();
    await state.exportCurrentPageMarkdown();
    await state.exportHtml();
    await state.exportCurrentPageHtml();
    await state.exportTxt();
    await state.exportCurrentPageTxt();
    expect(await state.exportWithExtractor("sql-inserts")).toBe(false);
    expect(await state.copyWithExtractor("sql-inserts")).toBe(false);
    expect(await state.copyWithExtractor("where-clause")).toBe(false);
    expect(state.canCopyWithExtractor("sql-updates")).toBe(false);
    expect(state.canCopyWithExtractor("csv")).toBe(true);
    expect(saveTextFile).not.toHaveBeenCalled();
    expect(extractDataGridSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.mocked(exportSnapshotResult).mockResolvedValue(undefined);
  });
  function snapshotState(overrides: Partial<UseDataGridExportOptions> = {}) {
    const original = {
      columns: ["id", "name"],
      rows: [[1, "preview"]],
      column_types: ["NUMBER", "CLOB"],
      large_value_context: { connectionId: "original-connection", database: "original-database", clientSessionId: "original-session" },
      large_value_cells: [{ row_index: 0, column_index: 1, value_ref: "original-locator", value_kind: "text" }],
    } as QueryResult;
    return {
      original,
      state: createExportState(editableTable, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "oracle", undefined, {
        snapshotResult: computed(() => original),
        hasCompleteLocalResult: computed(() => true),
        completeLocalResult: computed(() => original),
        displayItems: computed(() => original.rows.map((data, sourceIndex) => ({ ...row(data), id: sourceIndex + 1, sourceIndex }))),
        ...overrides,
      }),
    };
  }
  it.each(["csv", "json"] as const)("streams export-all %s from captured locators without frontend hydration or requery", async (format) => {
    const { state } = snapshotState();
    await (format === "csv" ? state.exportCsv() : state.exportJson());
    expect(exportSnapshotResult).toHaveBeenCalledWith(
      expect.objectContaining({
        format,
        context: expect.objectContaining({ connectionId: "original-connection", clientSessionId: "original-session" }),
        cells: [{ rowIndex: 0, columnIndex: 1, valueRef: "original-locator" }],
      }),
      expect.any(String),
      expect.any(AbortSignal),
    );
    expect(readLargeValueChunk).not.toHaveBeenCalled();
    expect(exportQueryResultCsv).not.toHaveBeenCalled();
    expect(exportQueryResultJson).not.toHaveBeenCalled();
  });
  it.each(["csv", "json"] as const)("formats the complete LOB before exporting %s", async (format) => {
    const displayValue = vi.fn((value: CellValue) => `formatted:${value}`);
    const { state } = snapshotState({
      displayValue,
      hasColumnFormatter: (index) => index === 1,
      applyColumnFormattersOnExport: computed(() => true),
    });
    vi.mocked(readLargeValueChunk).mockResolvedValue({ status: "ok", data: "complete original text", next_offset: 22, eof: true, value_kind: "text" });
    await (format === "csv" ? state.exportCsv() : state.exportJson());
    expect(displayValue).toHaveBeenCalledWith("complete original text", 1);
    expect(exportSnapshotResult).toHaveBeenCalledWith(expect.objectContaining({ format, rows: [[1, "formatted:complete original text"]], cells: [] }), expect.any(String), expect.any(AbortSignal));
  });
  it.each([
    ["csv", "all"],
    ["csv", "selected"],
    ["csv", "page"],
    ["json", "all"],
    ["json", "selected"],
    ["json", "page"],
  ] as const)("preserves mixed formatted and streaming LOBs in %s %s export", async (format, scope) => {
    const { original, state } = snapshotState({
      columns: computed(() => ["id", "name", "binary"]),
      columnTypes: computed(() => ["NUMBER", "CLOB", "BLOB"]),
      displayValue: (value) => `formatted:${value}`,
      hasColumnFormatter: (index) => index === 1,
      applyColumnFormattersOnExport: computed(() => true),
    });
    original.columns.push("binary");
    original.rows = [
      [1, "preview", "0x00"],
      [2, null, null],
      [3, "", "0x"],
    ];
    original.large_value_cells!.push({ row_index: 0, column_index: 2, original_bytes: 1000, value_ref: "binary-locator" });
    vi.mocked(readLargeValueChunk).mockResolvedValue({ status: "ok", data: "complete original text", next_offset: 22, eof: true, value_kind: "text" });
    if (scope === "page") await (format === "csv" ? state.exportCurrentPageCsv() : state.exportCurrentPageJson());
    else await (format === "csv" ? state.exportCsv(scope === "selected" ? [1, 2, 3] : undefined) : state.exportJson(scope === "selected" ? [1, 2, 3] : undefined));
    expect(readLargeValueChunk).toHaveBeenCalledOnce();
    expect(readLargeValueChunk).toHaveBeenCalledWith(expect.objectContaining({ valueRef: "original-locator" }));
    expect(exportSnapshotResult).toHaveBeenCalledWith(
      expect.objectContaining({
        rows: [
          [1, "formatted:complete original text", "0x00"],
          [2, null, null],
          [3, "formatted:", "0x"],
        ],
        cells: [{ rowIndex: 0, columnIndex: 2, valueRef: "binary-locator" }],
      }),
      expect.any(String),
      expect.any(AbortSignal),
    );
  });
  it.each([false, true])("keeps unformatted snapshot LOBs streaming when formatter enabled=%s", async (enabled) => {
    const { state } = snapshotState({
      displayValue: (value) => `formatted:${value}`,
      hasColumnFormatter: (index) => index === (enabled ? 9 : 1),
      applyColumnFormattersOnExport: computed(() => enabled),
    });
    await state.exportJson();
    expect(readLargeValueChunk).not.toHaveBeenCalled();
    expect(exportSnapshotResult).toHaveBeenCalledWith(expect.objectContaining({ rows: [[1, "preview"]], cells: [{ rowIndex: 0, columnIndex: 1, valueRef: "original-locator" }] }), expect.any(String), expect.any(AbortSignal));
  });
  it("formats complete binary values using source indexes after column projection", async () => {
    const displayValue = vi.fn((value: CellValue, index: number) => `${index}:${value}`);
    const { original, state } = snapshotState({
      columns: computed(() => ["binary", "id"]),
      columnTypes: computed(() => ["BLOB", "NUMBER"]),
      visibleColumnIndexes: computed(() => [2, 0]),
      displayValue,
      hasColumnFormatter: (index) => index === 2,
      applyColumnFormattersOnExport: computed(() => true),
    });
    original.columns = ["id", "__DBX_PK_0", "binary"];
    original.rows = [[1, "hidden", "0x00"]];
    original.hidden_column_indexes = [1];
    original.large_value_cells = [{ row_index: 0, column_index: 2, original_bytes: 4, value_ref: "binary-locator" }];
    vi.mocked(readLargeValueChunk).mockResolvedValue({ status: "ok", data: "00ff0102", next_offset: 4, eof: true, value_kind: "binary" });
    await state.exportCsv({ columnIndexes: [0] });
    expect(displayValue).toHaveBeenCalledWith("0x00ff0102", 2);
    expect(exportSnapshotResult).toHaveBeenCalledWith(expect.objectContaining({ columns: ["binary"], rows: [["2:0x00ff0102"]], cells: [] }), expect.any(String), expect.any(AbortSignal));
  });
  it.each(["cancel", "replacement", "disposal"] as const)("blocks formatted snapshot output after %s while a chunk is pending", async (change) => {
    const scope = effectScope();
    const cancelHandler = ref<(() => Promise<void>) | null>(null);
    const current = ref<QueryResult>();
    const { original, state } = scope.run(() =>
      snapshotState({
        snapshotResult: computed(() => current.value!),
        displayValue: (value) => `formatted:${value}`,
        hasColumnFormatter: (index) => index === 1,
        applyColumnFormattersOnExport: computed(() => true),
        exportCancelHandler: cancelHandler,
      }),
    )!;
    current.value = original;
    let deliver!: (chunk: Awaited<ReturnType<typeof readLargeValueChunk>>) => void;
    vi.mocked(readLargeValueChunk).mockImplementation(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
    vi.mocked(cancelQuery).mockRejectedValue(new Error("cancel unavailable"));
    let settled = false;
    const pending = state.exportJson().finally(() => {
      settled = true;
    });
    try {
      await vi.waitFor(() => expect(readLargeValueChunk).toHaveBeenCalledOnce());
      if (change === "cancel") await cancelHandler.value!().catch(() => undefined);
      else if (change === "replacement") current.value = { ...original, rows: [[2, "new result"]] };
      else scope.stop();
      await vi.waitFor(() => expect(settled).toBe(true));
      deliver({ status: "ok", data: "late", next_offset: 4, eof: true, value_kind: "text" });
      await pending;
      expect(exportSnapshotResult).not.toHaveBeenCalled();
      expect(original.rows).toEqual([[1, "preview"]]);
    } finally {
      scope.stop();
    }
  });
  it.each(["csv", "json"] as const)("preserves hidden-key filtering and the row limit for snapshot %s", async (format) => {
    const { state, original } = snapshotState();
    original.columns.push("__DBX_PK_0");
    original.rows = [
      [1, "preview", "rowid-1"],
      [2, "second preview", "rowid-2"],
    ];
    original.hidden_column_indexes = [2];
    original.large_value_cells!.push({ row_index: 1, column_index: 1, value_ref: "second-locator", value_kind: "text" });
    useSettingsStore().editorSettings.exportRowLimitEnabled = true;
    useSettingsStore().editorSettings.exportRowLimit = 1;
    await (format === "csv" ? state.exportCsv() : state.exportJson());
    expect(vi.mocked(exportSnapshotResult).mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        columns: ["id", "name"],
        rows: [[1, "preview"]],
        cells: [{ rowIndex: 0, columnIndex: 1, valueRef: "original-locator" }],
      }),
    );
  });
  it("settles snapshot export on scope disposal even when backend cancellation fails", async () => {
    const scope = effectScope();
    const { state } = scope.run(snapshotState)!;
    vi.mocked(exportSnapshotResult).mockImplementation(() => new Promise(() => {}));
    vi.mocked(cancelQuery).mockRejectedValueOnce(new Error("backend unavailable"));
    let settled = false;
    const pending = state.exportJson().finally(() => {
      settled = true;
    });
    try {
      await vi.waitFor(() => expect(exportSnapshotResult).toHaveBeenCalledOnce());
      scope.stop();
      await vi.waitFor(() => expect(settled).toBe(true));
      await pending;
      expect(vi.mocked(exportSnapshotResult).mock.calls[0]?.[2]?.aborted).toBe(true);
      expect(cancelQuery).toHaveBeenCalledOnce();
      expect(exportQueryResultJson).not.toHaveBeenCalled();
    } finally {
      scope.stop();
    }
  });
  it("does not publish a legacy preview export when the snapshot backend fails", async () => {
    const { state, original } = snapshotState();
    vi.mocked(exportSnapshotResult).mockRejectedValue(new Error("LOB snapshot expired"));
    await state.exportJson();
    expect(exportQueryResultJson).not.toHaveBeenCalled();
    expect(original.rows[0]![1]).toBe("preview");
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("LOB snapshot expired"), 5000);
  });
  it.each(["unselected column", "hidden column", "row beyond limit"])("does not read an expired LOB in an %s during bounded export", async (excluded) => {
    const { original } = snapshotState();
    if (excluded === "hidden column") original.hidden_column_indexes = [1];
    if (excluded === "row beyond limit") {
      original.rows = [
        [1, "plain text"],
        [2, "preview"],
      ];
      original.large_value_cells![0]!.row_index = 1;
      useSettingsStore().editorSettings.exportRowLimitEnabled = true;
      useSettingsStore().editorSettings.exportRowLimit = 1;
    }
    const state = createExportState(editableTable, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "oracle", undefined, {
      context: computed(() => "results"),
      snapshotResult: computed(() => original),
      hasCompleteLocalResult: computed(() => true),
      completeLocalResult: computed(() => original),
    });
    vi.mocked(readLargeValueChunk).mockRejectedValue(new Error("excluded LOB expired"));
    await state.exportMarkdown(excluded === "unselected column" ? { columnIndexes: [0] } : undefined);
    expect(exportQueryResultMarkdown).toHaveBeenCalledWith(expect.any(String), excluded === "row beyond limit" ? ["id", "name"] : ["id"], excluded === "row beyond limit" ? [[1, "plain text"]] : [[1]]);
    expect(readLargeValueChunk).not.toHaveBeenCalled();
  });
  it("fails bounded export when the selected LOB snapshot has expired", async () => {
    const { original } = snapshotState();
    const state = createExportState(editableTable, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "oracle", undefined, {
      context: computed(() => "results"),
      snapshotResult: computed(() => original),
      hasCompleteLocalResult: computed(() => true),
      completeLocalResult: computed(() => original),
    });
    vi.mocked(readLargeValueChunk).mockRejectedValue(new Error("selected LOB expired"));
    await state.exportMarkdown({ columnIndexes: [1] });
    expect(readLargeValueChunk).toHaveBeenCalledWith(expect.objectContaining({ valueRef: "original-locator" }));
    expect(exportQueryResultMarkdown).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("selected LOB expired"), 5000);
  });
  it.each(["replacement", "disposal"])("settles pending XLSX snapshot reads on %s even if server cancellation fails", async (change) => {
    const scope = effectScope();
    const { original } = snapshotState();
    const current = ref(original);
    const state = scope.run(() =>
      createExportState(editableTable, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "oracle", undefined, {
        context: computed(() => "results"),
        snapshotResult: computed(() => current.value),
        hasCompleteLocalResult: computed(() => true),
        completeLocalResult: computed(() => current.value),
      }),
    )!;
    let deliver!: (chunk: Awaited<ReturnType<typeof readLargeValueChunk>>) => void;
    vi.mocked(readLargeValueChunk).mockImplementation(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
    vi.mocked(cancelQuery).mockRejectedValueOnce(new Error("cancel unavailable"));
    let settled = false;
    const pending = state.exportXlsx().finally(() => {
      settled = true;
    });
    try {
      await vi.waitFor(() => expect(readLargeValueChunk).toHaveBeenCalledOnce());
      if (change === "replacement") current.value = { ...original, rows: [[2, "new result"]] };
      else scope.stop();
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(cancelQuery).toHaveBeenCalledWith(expect.any(String));
      expect(vi.mocked(readLargeValueChunk).mock.calls[0]?.[0].executionId).toBe(vi.mocked(cancelQuery).mock.calls[0]?.[0]);
    } finally {
      deliver({ status: "ok", data: "late", next_offset: 4, eof: true, value_kind: "text" });
      await pending;
      scope.stop();
    }
    expect(exportQueryResultXlsx).not.toHaveBeenCalled();
  });
  it("materializes export-all for bounded formats rather than passing preview rows", async () => {
    const { original } = snapshotState();
    const localState = createExportState(editableTable, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "oracle", undefined, {
      context: computed(() => "results"),
      snapshotResult: computed(() => original),
      hasCompleteLocalResult: computed(() => true),
      completeLocalResult: computed(() => original),
    });
    vi.mocked(readLargeValueChunk).mockResolvedValue({ status: "ok", data: "complete original text", next_offset: 22, eof: true, value_kind: "text" });
    await localState.exportMarkdown();
    expect(exportQueryResultMarkdown).toHaveBeenCalledWith(expect.any(String), original.columns, [[1, "complete original text"]]);
    expect(original.rows[0]![1]).toBe("preview");
  });
});

const editableTable: DataGridTableMeta = {
  tableName: "users",
  primaryKeys: ["id"],
  columns: [
    { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
    { name: "name", data_type: "varchar", is_nullable: false },
  ],
};

describe("useDataGridExport prepared row statements", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearDataGridClipboardCopy();
    vi.mocked(saveTextFile).mockResolvedValue(true);
  });

  it.each(["closed", "retargeted"] as const)("copies the clicked cell when the context menu is %s before its async callback finishes", async (menuState) => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [1, "clicked cell"]);
    state.contextCell.value = { rowId: 1, rowIndex: 0, col: 1 };

    const pendingCopy = state.copyCell();
    // The menu starts the action, then clears or replaces its target on close.
    state.contextCell.value = menuState === "closed" ? null : { rowId: 1, rowIndex: 0, col: 0 };

    await expect(pendingCopy).resolves.toBeUndefined();
    expect(copyToClipboard).toHaveBeenCalledWith("clicked cell");
    expect(parseDataGridClipboard("clicked cell")).toEqual([["clicked cell"]]);
  });

  it("disables row copy when the result has no rows", () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, undefined, undefined, [], [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, null);

    expect(state.canCopyRow.value).toBe(false);
  });

  it("disables row copy when rows exist but none is selected or targeted", () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [1, "Ada"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, null);

    expect(state.canCopyRow.value).toBe(false);
  });

  it("enables row copy for a valid context row without a prior selection", () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [1, "Ada"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1);

    expect(state.canCopyRow.value).toBe(true);
  });

  it("counts only visible non-draft rows selected for copying", () => {
    const first = { ...row([1, "Ada"]), sourceIndex: 0 };
    const draft = { ...row([2, "Draft"]), id: 2, sourceIndex: 1, isDraft: true };
    const state = createMongoExportState({
      columns: ["id", "name"],
      item: first,
      items: [first, draft],
      mongoDocuments: [
        { id: 1, name: "Ada" },
        { id: 2, name: "Draft" },
      ],
      selectedRowIds: new Set([1, 2, 999]),
    });

    expect(state.copyRowCount.value).toBe(1);
    expect(state.canCopyRow.value).toBe(true);
  });

  it("builds SQL UPDATE using the full row when right-clicking a selected cell", async () => {
    const item = row([7, "Ada", true]);
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["active"],
      rows: [[true]],
    };
    const options: UseDataGridExportOptions = {
      columns: computed(() => ["display_name", "active"]),
      displayItems: computed(() => [{ ...item, data: ["Ada", true], isDirtyCol: [false, false] }]),
      allColumns: computed(() => ["id", "display_name", "active"]),
      allDisplayItems: computed(() => [item]),
      allSourceColumns: computed(() => ["id", "name", "active"]),
      visibleColumnIndexes: computed(() => [1, 2]),
      sql: computed(() => undefined),
      tableMeta: computed(() => ({
        tableName: "users",
        primaryKeys: ["id"],
        columns: [
          { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
          { name: "name", data_type: "varchar", is_nullable: false },
          { name: "active", data_type: "boolean", is_nullable: false },
        ],
      })),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["name", "active"]),
      columnTypes: computed(() => ["varchar", "boolean"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => true),
      selectedCells: computed(() => matrix),
      selectedCellMatrix: computed(() => matrix),
      selectedRange: computed(() => ({ startRow: 0, endRow: 0, startCol: 1, endCol: 1 })),
      contextCell: ref({ rowId: item.id, rowIndex: 0, col: 1 }),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: (rowId) => (rowId === item.id ? item : undefined),
      selectedRowIds: ref(new Set<number>()),
      hasRowSelection: computed(() => false),
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "UPDATE users SET `name` = 'Ada', `active` = TRUE WHERE `id` = 7;",
      mimeType: "application/sql",
      fileExtension: "sql",
      rowCount: 1,
      columnCount: 2,
    });
    const state = useDataGridExport(options);

    expect(state.canCopyWithExtractor("sql-updates")).toBe(true);
    await state.copyWithExtractor("sql-updates");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-updates",
        selectedColumnIndexes: [0, 1],
        rows: [["Ada", true, 7]],
        selectionKind: "rows",
      }),
    );
    expect(copyToClipboard).toHaveBeenCalledWith("UPDATE users SET `name` = 'Ada', `active` = TRUE WHERE `id` = 7;");
  });

  it("builds a SQL DELETEs/INSERTs request when primary keys and rows are present", async () => {
    const item = { ...row([7, "Ada", true]), sourceIndex: 0 };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["display_name", "active"],
      rows: [["Ada", true]],
    };
    const options: UseDataGridExportOptions = {
      columns: computed(() => ["display_name", "active"]),
      displayItems: computed(() => [{ ...item, data: ["Ada", true], isDirtyCol: [false, false] }]),
      allColumns: computed(() => ["id", "display_name", "active"]),
      allDisplayItems: computed(() => [item]),
      allSourceColumns: computed(() => ["id", "name", "active"]),
      visibleColumnIndexes: computed(() => [1, 2]),
      sql: computed(() => undefined),
      tableMeta: computed(() => ({
        tableName: "users",
        primaryKeys: ["id"],
        columns: [
          { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
          { name: "name", data_type: "varchar", is_nullable: false },
          { name: "active", data_type: "boolean", is_nullable: false },
        ],
      })),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["name", "active"]),
      columnTypes: computed(() => ["varchar", "boolean"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => true),
      selectedCells: computed(() => matrix),
      selectedCellMatrix: computed(() => matrix),
      selectedRange: computed(() => ({ startRow: 0, endRow: 0, startCol: 1, endCol: 1 })),
      contextCell: ref({ rowId: item.id, rowIndex: 0, col: 1 }),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: (rowId) => (rowId === item.id ? item : undefined),
      selectedRowIds: ref(new Set<number>()),
      hasRowSelection: computed(() => false),
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "DELETE FROM users WHERE `id` = 7;\nINSERT INTO users (`name`, `active`) VALUES ('Ada', TRUE);",
      mimeType: "application/sql",
      fileExtension: "sql",
      rowCount: 1,
      columnCount: 2,
    });
    const state = useDataGridExport(options);

    expect(state.canCopyWithExtractor("sql-deletes-inserts")).toBe(true);
    await state.copyWithExtractor("sql-deletes-inserts");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-deletes-inserts",
        selectedColumnIndexes: [0, 1],
        rows: [["Ada", true, 7]],
        selectionKind: "cells",
      }),
    );
    expect(copyToClipboard).toHaveBeenCalledWith("DELETE FROM users WHERE `id` = 7;\nINSERT INTO users (`name`, `active`) VALUES ('Ada', TRUE);");
  });

  it("builds a SELECT request for exactly one explicitly selected cell", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["name"],
      rows: [["Ada"]],
    };
    const state = createExportState(editableTable, ["id", "name"], matrix, [7, "Ada"]);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM users WHERE name = 'Ada';", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        columns: [expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0],
        rows: [["Ada"]],
        selectionKind: "cells",
      }),
    );
  });

  it("uses the right-clicked cell for SQL SELECT even when its row is selected", async () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [7, "Ada"], undefined, undefined, [1], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM users WHERE name = 'Ada';", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        columns: [expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0],
        rows: [["Ada"]],
        selectionKind: "cells",
      }),
    );
  });

  it("uses only the right-clicked cell for a WHERE clause", async () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [7, "Ada"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, true, 1, 1);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "name = 'Ada'", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    expect(state.canCopyWithExtractor("where-clause")).toBe(true);
    await state.copyWithExtractor("where-clause");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "where-clause",
        columns: [expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0],
        rows: [["Ada"]],
        selectionKind: "cells",
      }),
    );
  });

  // Regression test for https://github.com/t8y2/dbx/issues/6519
  it("uses every selected cell for a WHERE clause when right-clicking inside an existing multi-cell selection", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: [[7, "Ada"]],
    };
    // isSyntheticContext=false mirrors onCellContext(): right-clicking a cell that is
    // already part of the current multi-cell selection leaves the selection intact.
    const state = createExportState(editableTable, ["id", "name"], matrix, [7, "Ada"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "id = 7 AND name = 'Ada'", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 2 });

    expect(state.canCopyWithExtractor("where-clause")).toBe(true);
    await state.copyWithExtractor("where-clause");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "where-clause",
        columns: [expect.objectContaining({ sourceName: "id" }), expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0, 1],
        rows: [[7, "Ada"]],
        selectionKind: "cells",
      }),
    );
  });

  // Regression test: a whole-column selection (via the column header) fills
  // the matrix with every loaded row, which is a different affordance from a
  // genuine multi-cell range selection. Right-clicking inside it must not
  // silently OR a WHERE predicate across every loaded row.
  it("disables WHERE copy when right-clicking inside a whole-column selection", () => {
    const rowDataList = [
      [7, "Ada"],
      [8, "Grace"],
    ];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [1],
      columns: ["name"],
      rows: [["Ada"], ["Grace"]],
    };
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, rowDataList, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, true, undefined, false, 1, 1);

    expect(state.canCopyWithExtractor("where-clause")).toBe(false);
  });

  // Regression test for https://github.com/t8y2/dbx/issues/6519
  it("uses every selected cell for a SELECT when right-clicking inside an existing multi-cell selection", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: [[7, "Ada"]],
    };
    const state = createExportState(editableTable, ["id", "name"], matrix, [7, "Ada"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM users WHERE id = 7 AND name = 'Ada';", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 2 });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        columns: [expect.objectContaining({ sourceName: "id" }), expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0, 1],
        rows: [[7, "Ada"]],
        selectionKind: "cells",
      }),
    );
  });

  // Regression test for https://github.com/t8y2/dbx/issues/6519
  it("joins a same-column multi-row SELECT selection with OR", async () => {
    const selectedRows = [
      [7, "Ada"],
      [8, "Grace"],
    ];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: selectedRows,
    };
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, selectedRows);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "SELECT * FROM users WHERE (id = 7 AND name = 'Ada') OR (id = 8 AND name = 'Grace');",
      mimeType: "application/sql",
      fileExtension: "sql",
      rowCount: 2,
      columnCount: 2,
    });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        selectedColumnIndexes: [0, 1],
        rows: selectedRows,
        selectionKind: "cells",
      }),
    );
  });

  it("includes hidden identity support columns in a selected-row SELECT request", async () => {
    const item = row([7, "Ada"]);
    const options: UseDataGridExportOptions = {
      columns: computed(() => ["name"]),
      displayItems: computed(() => [{ ...item, data: ["Ada"] }]),
      allColumns: computed(() => ["id", "name"]),
      allDisplayItems: computed(() => [item]),
      allSourceColumns: computed(() => ["id", "name"]),
      visibleColumnIndexes: computed(() => [1]),
      sql: computed(() => undefined),
      tableMeta: computed(() => editableTable),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["name"]),
      columnTypes: computed(() => ["varchar"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => false),
      selectedCells: computed(() => ({ columns: [], rows: [] })),
      selectedCellMatrix: computed(() => null),
      selectedRange: computed(() => null),
      contextCell: ref(null),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: (rowId) => (rowId === item.id ? item : undefined),
      selectedRowIds: ref(new Set([item.id])),
      hasRowSelection: computed(() => true),
    };
    const state = useDataGridExport(options);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM users WHERE id = 7;", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        columns: [expect.objectContaining({ sourceName: "id" })],
        selectedColumnIndexes: [0],
        rows: [[7]],
        selectionKind: "rows",
      }),
    );
  });

  it("falls back to every source column when a selected-row identity is NULL", async () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [null, "Ada"], undefined, undefined, [1]);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM users WHERE id IS NULL AND name = 'Ada';", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 2 });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        columns: [expect.objectContaining({ sourceName: "id" }), expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0, 1],
        rows: [[null, "Ada"]],
        selectionKind: "rows",
      }),
    );
  });

  it("disables SELECT copy for a missing table target", () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["name"],
      rows: [["Ada"]],
    };
    expect(createExportState({ ...editableTable, tableName: "" }, ["id", "name"], matrix, [7, "Ada"]).canCopyWithExtractor("sql-select")).toBe(false);
  });

  // Regression tests for https://github.com/t8y2/dbx/issues/6272
  it("enables SELECT copy when sourceColumns is undefined by falling back to display names", () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["id"],
      rows: [[7]],
    };
    const item = row([7, "Ada"]);
    const state = useDataGridExport({
      columns: computed(() => ["id", "name"]),
      displayItems: computed(() => [item]),
      sql: computed(() => undefined),
      tableMeta: computed(() => editableTable),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["id", "name"]),
      allColumns: computed(() => ["id", "name"]),
      allDisplayItems: computed(() => [item]),
      allSourceColumns: computed(() => undefined),
      visibleColumnIndexes: computed(() => [0, 1]),
      columnTypes: computed(() => ["int", "varchar"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => true),
      selectedCells: computed(() => matrix),
      selectedCellMatrix: computed(() => matrix),
      selectedRange: computed(() => ({ startRow: 0, endRow: 0, startCol: 0, endCol: 0 })),
      contextCell: ref(null),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: (rowId) => (rowId === item.id ? item : undefined),
      selectedRowIds: ref(new Set<number>()),
      hasRowSelection: computed(() => false),
    });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM users WHERE id = 7;", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    return state.copyWithExtractor("sql-select").then(() => {
      expect(extractDataGridSelection).toHaveBeenCalledWith(
        expect.objectContaining({
          columns: [expect.objectContaining({ displayName: "id", sourceName: "id" })],
          selectedColumnIndexes: [0],
          rows: [[7]],
        }),
      );
    });
  });

  it("enables INSERT/UPDATE when right-clicking a previously selected primary-key cell", () => {
    const item = row([7, "Ada"]);
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["id"],
      rows: [[7]],
    };
    const state = useDataGridExport({
      columns: computed(() => ["id", "name"]),
      displayItems: computed(() => [item]),
      sql: computed(() => undefined),
      tableMeta: computed(() => editableTable),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["id", "name"]),
      allColumns: computed(() => ["id", "name"]),
      allDisplayItems: computed(() => [item]),
      allSourceColumns: computed(() => ["id", "name"]),
      visibleColumnIndexes: computed(() => [0, 1]),
      columnTypes: computed(() => ["int", "varchar"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => true),
      selectedCells: computed(() => matrix),
      selectedCellMatrix: computed(() => matrix),
      selectedRange: computed(() => ({ startRow: 0, endRow: 0, startCol: 0, endCol: 0 })),
      contextCell: ref({ rowId: item.id, rowIndex: 0, col: 0 }),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: (rowId) => (rowId === item.id ? item : undefined),
      selectedRowIds: ref(new Set<number>()),
      hasRowSelection: computed(() => false),
    });

    expect(state.canCopyWithExtractor("sql-updates")).toBe(true);
    expect(state.canCopyWithExtractor("sql-deletes-inserts")).toBe(true);
    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("preserves drag-reordered visible column order when copying", async () => {
    vi.mocked(extractDataGridSelection).mockResolvedValue({ text: "x", mimeType: "text/csv", fileExtension: "csv", rowCount: 1, columnCount: 3 });
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1, 2],
      columns: ["id", "name", "note"],
      rows: [[1, "Ada", "x"]],
    };
    // User dragged columns into note, id, name order (source indexes 2, 0, 1).
    const state = createExportState(editableTable, ["id", "name", "note"], matrix, undefined, undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, [2, 0, 1]);
    await state.copyWithExtractor("csv");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: [expect.objectContaining({ displayName: "note" }), expect.objectContaining({ displayName: "id" }), expect.objectContaining({ displayName: "name" })],
      }),
    );
  });

  it("excludes hidden columns and keeps visible order when copying", async () => {
    vi.mocked(extractDataGridSelection).mockResolvedValue({ text: "x", mimeType: "text/csv", fileExtension: "csv", rowCount: 1, columnCount: 2 });
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["note", "id"],
      rows: [["x", 1]],
    };
    // Columns id/name/note; "name" is hidden, so visible order is note, id (source 2, 0).
    const state = createExportState(editableTable, ["id", "name", "note"], matrix, undefined, undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, [2, 0]);
    await state.copyWithExtractor("csv");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: [expect.objectContaining({ displayName: "note" }), expect.objectContaining({ displayName: "id" })],
      }),
    );
  });

  it("copies only the clicked cell as TSV when right-clicking with a synthetic single-cell selection", async () => {
    vi.mocked(extractDataGridSelection).mockResolvedValue({ text: "x", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 1, columnCount: 1 });
    // A synthetic 1×1 selection (what right-click creates) — only column 0 of row 0.
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["id"],
      rows: [[1]],
    };
    const state = createExportState(editableTable, ["id", "name", "note"], matrix, undefined, undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, [0, 1, 2], true);
    await state.copyWithExtractor("tsv");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: [expect.objectContaining({ displayName: "id" })],
        selectedColumnIndexes: [0],
        rows: [[1]],
        selectionKind: "cells",
      }),
    );
  });

  it("copies only the selected cell for a genuine 1×1 selection (not synthetic)", async () => {
    vi.mocked(extractDataGridSelection).mockResolvedValue({ text: "x", mimeType: "text/csv", fileExtension: "csv", rowCount: 1, columnCount: 1 });
    // A genuine 1×1 selection (user Ctrl+click) — column 1 of row 0.
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["name"],
      rows: [["Ada"]],
    };
    // isSyntheticContext = false → should NOT use the context-cell full-row fallback.
    const state = createExportState(editableTable, ["id", "name", "note"], matrix, undefined, undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, [0, 1, 2], false);
    await state.copyWithExtractor("csv");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        columns: [expect.objectContaining({ displayName: "name" })],
      }),
    );
  });

  it("preserves the effective row-header TSV matrix across copy and paste", async () => {
    const rows = [
      [1, null],
      [2, "inside\ttab\nnext line"],
    ];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows,
    };
    const extractorOptions = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      dsv: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.dsv, includeColumnHeader: true, includeRowHeader: true },
    };
    const text = '#\tid\tname\n1\t1\tNULL\n2\t2\t"inside\ttab\nnext line"';
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text, mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 2, columnCount: 3 });
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, rows, [], extractorOptions);

    await expect(state.copyWithExtractor("tsv-with-headers")).resolves.toBe(true);

    expect(parseDataGridClipboard(text)).toEqual([
      ["#", "id", "name"],
      ["1", "1", null],
      ["2", "2", "inside\ttab\nnext line"],
    ]);
  });

  it("copies a selected row as whole-row TSV across all visible columns on smart copy", async () => {
    // Row selection only (no cell matrix): the Cmd+C smart path must copy the
    // full row (#10573), not just a single cell.
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "1\tAda", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 1, columnCount: 2 });
    const state = createExportState(editableTable, ["id", "name"], undefined, undefined, undefined, [[1, "Ada"]], [1]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "tsv",
        selectionKind: "rows",
        rows: [[1, "Ada"]],
        selectedColumnIndexes: [0, 1],
      }),
    );
    expect(copyToClipboard).toHaveBeenCalledWith("1\tAda");
    // The internal clipboard matrix keeps the row paste-able back into a new row.
    expect(parseDataGridClipboard("1\tAda")).toEqual([["1", "Ada"]]);
  });

  it("uses the configured extractor for Smart Copy with a multi-row single-column selection", async () => {
    const rows = [[1], [2]];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0],
      columns: ["id"],
      rows,
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "1,2", mimeType: "application/sql", fileExtension: "sql", rowCount: 2, columnCount: 1 });
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, rows, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "mysql", undefined, {
      smartSingleColumnFormat: computed(() => "sql-in-list"),
    });

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-in-list",
        selectedColumnIndexes: [0],
        rows,
      }),
    );
  });

  it("keeps the default TSV Smart Copy for multi-column selections", async () => {
    const rows = [
      [1, "Ada"],
      [2, "Linus"],
    ];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows,
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "1\tAda\n2\tLinus", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 2, columnCount: 2 });
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, rows, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "mysql", undefined, {
      smartSingleColumnFormat: computed(() => "json"),
    });

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "tsv" }));
  });

  it("uses TSV (quotes only for separator/newline) for a multi-cell smart copy without relying on clipboard metadata", async () => {
    const rows = [
      [1, '{"msg":"success"}'],
      [2, "inside\ttab\nnext line"],
    ];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows,
    };
    // A value containing only double quotes is copied verbatim (#10087); a value
    // containing a tab/newline is still quoted so the TSV shape survives.
    const text = '1\t{"msg":"success"}\n2\t"inside\ttab\nnext line"';
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text, mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 2, columnCount: 2 });
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, rows);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "tsv" }));
    expect(copyToClipboard).toHaveBeenCalledWith(text);
  });

  it("copies a NULL cell as an empty clipboard value", async () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, [1, null], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);

    await state.copyCell();

    expect(copyToClipboard).toHaveBeenCalledWith("");
  });

  it("copies Oracle temporal cells using the displayed value", async () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      columns: [{ name: "created_at", data_type: "timestamp", is_nullable: true }],
      primaryKeys: [],
    };
    const state = createExportState(table, ["created_at"], undefined, ["2020-12-02T15:18:29"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 0, "oracle", () => "2020-12-02 15:18:29");

    await state.copyCell();

    expect(copyToClipboard).toHaveBeenCalledWith("2020-12-02 15:18:29");
  });

  it("copies Oracle temporal cells using the displayed value via copyWithPreference", async () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      columns: [{ name: "created_at", data_type: "timestamp", is_nullable: true }],
      primaryKeys: [],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["created_at"],
      rows: [["2020-12-02T15:18:29"]],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "2020-12-02 15:18:29",
      mimeType: "text/plain",
      fileExtension: "txt",
      rowCount: 1,
      columnCount: 1,
    });
    const state = createExportState(table, ["created_at"], matrix, ["2020-12-02T15:18:29"], undefined, [["2020-12-02T15:18:29"]], [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 0, "oracle", () => "2020-12-02 15:18:29");

    await state.copyWithPreference("smart");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        rows: [["2020-12-02 15:18:29"]],
      }),
    );
    expect(copyToClipboard).toHaveBeenCalledWith("2020-12-02 15:18:29");
  });

  it("copies OceanBase-Oracle temporal cells using the displayed value", async () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      columns: [{ name: "created_at", data_type: "date", is_nullable: true }],
      primaryKeys: [],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["created_at"],
      rows: [["2020-12-02T15:18:29"]],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "2020-12-02 15:18:29",
      mimeType: "text/plain",
      fileExtension: "txt",
      rowCount: 1,
      columnCount: 1,
    });
    const state = createExportState(table, ["created_at"], matrix, ["2020-12-02T15:18:29"], undefined, [["2020-12-02T15:18:29"]], [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 0, "oceanbase-oracle", () => "2020-12-02 15:18:29");

    await state.copyCell();
    expect(copyToClipboard).toHaveBeenCalledWith("2020-12-02 15:18:29");

    await state.copyWithPreference("smart");
    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        rows: [["2020-12-02 15:18:29"]],
      }),
    );
  });

  it("copies all rows with Oracle temporal cells formatted using the displayed value", async () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      columns: [{ name: "created_at", data_type: "timestamp", is_nullable: true }],
      primaryKeys: [],
    };
    const state = createExportState(table, ["created_at"], undefined, undefined, undefined, [["2020-12-02T15:18:29"]], [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 0, "oracle", () => "2020-12-02 15:18:29");

    await state.copyAll();

    expect(copyToClipboard).toHaveBeenCalledWith("created_at\n2020-12-02 15:18:29");
  });

  it("copies rows as JSON with Oracle temporal cells formatted using the displayed value", async () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      columns: [{ name: "created_at", data_type: "timestamp", is_nullable: true }],
      primaryKeys: [],
    };
    const state = createExportState(table, ["created_at"], undefined, undefined, undefined, [["2020-12-02T15:18:29"]], [1], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 0, "oracle", () => "2020-12-02 15:18:29");

    await state.copyRow();

    expect(copyToClipboard).toHaveBeenCalledWith(JSON.stringify({ created_at: "2020-12-02 15:18:29" }, null, 2));
  });

  it("keeps the raw Oracle temporal value for SQL extractors even with a display formatter", async () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      columns: [{ name: "created_at", data_type: "timestamp", is_nullable: true }],
      primaryKeys: [],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["created_at"],
      rows: [["2020-12-02T15:18:29"]],
    };
    const state = createExportState(table, ["created_at"], matrix, ["2020-12-02T15:18:29"], undefined, [["2020-12-02T15:18:29"]], [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 0, "oracle", () => "2020-12-02 15:18:29");
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "SELECT * FROM events WHERE created_at = ...", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    expect(state.canCopyWithExtractor("sql-select")).toBe(true);
    await state.copyWithExtractor("sql-select");

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-select",
        rows: [["2020-12-02T15:18:29"]],
      }),
    );
  });

  it("copies all rows with the null literal for NULL cells", async () => {
    const text = "id\tname\n1\t\\N\n2\tAda";
    const state = createExportState(editableTable, ["id", "name"], undefined, undefined, undefined, [
      [1, null],
      [2, "Ada"],
    ]);

    await state.copyAll();

    expect(copyToClipboard).toHaveBeenCalledWith(text);
    // 内部剪贴板按文本全等匹配保留逻辑矩阵：粘贴回网格时 NULL 语义无损还原
    expect(parseDataGridClipboard(text)).toEqual([
      ["id", "name"],
      ["1", null],
      ["2", "Ada"],
    ]);
  });

  it("copies a NULL smart single-cell selection as an empty value", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["name"],
      rows: [[null]],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(editableTable, ["id", "name"], matrix, [1, null]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(copyToClipboard).toHaveBeenCalledWith("");
  });

  it("uses an empty default NULL text for TSV clipboard output", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: [[1, null]],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "1\t", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 1, columnCount: 2 });
    const state = createExportState(editableTable, ["id", "name"], matrix, [1, null]);

    await expect(state.copyWithExtractor("tsv")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ dsv: expect.objectContaining({ nullText: "" }) }),
      }),
    );
    expect(copyToClipboard).toHaveBeenCalledWith("1\t");
  });

  it("preserves JSON-column text in a single-cell smart copy", async () => {
    const tableMeta: DataGridTableMeta = {
      tableName: "events",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "payload", data_type: "json", is_nullable: true },
      ],
    };
    const payload = '{ "id": 9007199254740993, "items": [ 1, 2 ] }';
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["payload"],
      rows: [[payload]],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: payload, mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(tableMeta, ["id", "payload"], matrix, [7, payload]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [[payload]] }));
    expect(copyToClipboard).toHaveBeenCalledWith(payload);
  });

  it("copies and previews a single-column view definition as original text", async () => {
    const lines = ["CREATE view v_Test as", "\tselect 'quoted' as value", '-- "keep quotes"'];
    const rows = lines.map((line) => [line]);
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1, 2],
      columnIndexes: [0],
      columns: ["Text"],
      rows,
    };
    const result = { text: lines.join("\n"), mimeType: "text/plain", fileExtension: "txt", rowCount: 3, columnCount: 1 };
    vi.mocked(extractDataGridSelection).mockResolvedValue(result);
    const state = createExportState(editableTable, ["Text"], matrix, undefined, undefined, rows);

    expect(state.canCopyWithExtractor("raw")).toBe(true);
    await expect(state.copyWithPreference("raw")).resolves.toBe(true);
    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows }));
    expect(copyToClipboard).toHaveBeenCalledWith(result.text);
    expect(parseDataGridClipboard(result.text)).toEqual(rows);
    await expect(state.previewWithPreference("raw", DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS)).resolves.toMatchObject({ text: result.text, sourceRowCount: 3, truncated: false });
  });

  it("does not allow raw output for a multi-column selection", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: [
        [1, "Ada"],
        [2, "Linus"],
      ],
    };
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, [
      [1, "Ada"],
      [2, "Linus"],
    ]);

    expect(state.canCopyWithExtractor("raw")).toBe(false);
    await expect(state.copyWithExtractor("raw")).resolves.toBe(false);
    expect(extractDataGridSelection).not.toHaveBeenCalled();
  });

  it("uses the same TSV extractor for smart copy previews of multiple cells", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0],
      columns: ["id"],
      rows: [[1], [2]],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "1\n2", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 2, columnCount: 1 });
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, [
      [1, "Ada"],
      [2, "Linus"],
    ]);

    await expect(state.previewWithPreference("smart", DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS)).resolves.toEqual(expect.objectContaining({ text: "1\n2" }));

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "tsv" }));
  });

  it("rejects SQL UPDATE when the selection contains no writable non-key column", () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["id"],
      rows: [[1]],
    };
    const state = createExportState(editableTable, ["id", "name"], matrix);

    expect(state.canCopyWithExtractor("sql-updates")).toBe(false);
  });

  it("rejects SQL UPDATE when the only selected value is generated", () => {
    const tableMeta: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "search_text", data_type: "text", is_nullable: true, extra: "GENERATED ALWAYS AS" },
      ],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["search_text"],
      rows: [["generated"]],
    };
    const state = createExportState(tableMeta, ["id", "search_text"], matrix, [1, "generated"]);

    expect(state.canCopyWithExtractor("sql-updates")).toBe(false);
  });

  it("allows a computed SQL UPDATE only after the user disables computed-column skipping", () => {
    const tableMeta: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "search_text", data_type: "text", is_nullable: true, extra: "GENERATED ALWAYS AS" },
      ],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["search_text"],
      rows: [["generated"]],
    };
    const extractorOptions = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, skipComputedColumns: false },
    };
    const state = createExportState(tableMeta, ["id", "search_text"], matrix, [1, "generated"], undefined, undefined, [], extractorOptions);

    expect(state.canCopyWithExtractor("sql-updates")).toBe(true);
  });

  it("uses current SQL options when deciding whether INSERT is available", () => {
    const computedTable: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: [],
      columns: [{ name: "search_text", data_type: "text", is_nullable: true, extra: "GENERATED ALWAYS AS" }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["search_text"], rows: [["generated"]] };
    const includeComputed = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, skipComputedColumns: false },
    };

    expect(createExportState(computedTable, ["search_text"], matrix).canCopyWithExtractor("sql-inserts")).toBe(false);
    expect(createExportState(computedTable, ["search_text"], matrix, undefined, undefined, undefined, [], includeComputed).canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("disables INSERT when primary-key exclusion removes every selected column", () => {
    const autoIncrementTable: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [{ name: "id", data_type: "int", is_nullable: false, is_primary_key: true, extra: "auto_increment" }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };
    const excludePrimaryKeys = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, skipGeneratedColumns: false, primaryKeyMode: "exclude-generated" },
    };

    const state = createExportState(autoIncrementTable, ["id"], matrix, [1], undefined, undefined, [], excludePrimaryKeys);

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(false);
  });

  it("recognizes PostgreSQL serial primary keys when excluding primary keys", () => {
    const serialTable: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        {
          name: "id",
          data_type: "integer",
          is_nullable: false,
          is_primary_key: true,
          extra: "serial",
        },
        { name: "name", data_type: "text", is_nullable: false },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };
    const excludePrimaryKeys = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-generated" },
    };

    const state = createExportState(serialTable, ["id"], matrix, [1], undefined, undefined, [], excludePrimaryKeys);

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(false);
  });

  it("omits SQL Server rowversion columns from INSERT copies", () => {
    const table: DataGridTableMeta = {
      tableName: "sync_state",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "row_version", data_type: "timestamp", is_nullable: false },
      ],
    };
    const rowVersion = "0x00000000000007D1";
    const onlyRowVersion: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["row_version"], rows: [[rowVersion]] };
    const withPrimaryKey: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0, 1], columns: ["id", "row_version"], rows: [[1, rowVersion]] };

    expect(createExportState(table, ["id", "row_version"], onlyRowVersion, [1, rowVersion], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "sqlserver").canCopyWithExtractor("sql-inserts")).toBe(false);
    expect(createExportState(table, ["id", "row_version"], withPrimaryKey, [1, rowVersion], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "sqlserver").canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("omits SQL Server computed columns from INSERT copies unless skipping is disabled", () => {
    const table: DataGridTableMeta = {
      tableName: "orders",
      primaryKeys: [],
      columns: [
        { name: "note", data_type: "nvarchar(50)", is_nullable: true },
        { name: "total", data_type: "int", is_nullable: true, extra: "computed" },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["total"], rows: [[42]] };
    const includeComputed = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, skipComputedColumns: false },
    };

    expect(createExportState(table, ["note", "total"], matrix, ["ok", 42], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "sqlserver").canCopyWithExtractor("sql-inserts")).toBe(false);
    expect(createExportState(table, ["note", "total"], matrix, ["ok", 42], undefined, undefined, [], includeComputed, false, undefined, false, undefined, undefined, "sqlserver").canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("keeps MySQL timestamp columns insertable in INSERT copies", () => {
    const table: DataGridTableMeta = {
      tableName: "events",
      primaryKeys: [],
      columns: [{ name: "created_at", data_type: "timestamp", is_nullable: false }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["created_at"], rows: [["2026-09-30 10:00:00"]] };

    expect(createExportState(table, ["created_at"], matrix, ["2026-09-30 10:00:00"]).canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("keeps INSERT enabled when generated-key exclusion preserves the only selected manual key", () => {
    const compositeKeyTable: DataGridTableMeta = {
      tableName: "daily_stats",
      primaryKeys: ["id", "stat_date"],
      columns: [
        { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: true, extra: "auto_increment" },
        { name: "stat_date", data_type: "date", is_nullable: false, is_primary_key: true },
        { name: "name", data_type: "varchar", is_nullable: false },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["stat_date"], rows: [["2026-08-18"]] };
    const excludePrimaryKeys = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, skipGeneratedColumns: false, primaryKeyMode: "exclude-generated" },
    };

    const state = createExportState(compositeKeyTable, ["id", "stat_date", "name"], matrix, [1, "2026-08-18", "Ada"], undefined, undefined, [], excludePrimaryKeys);

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("disables INSERT when the all-primary-keys mode removes the only selected manual key", () => {
    const table: DataGridTableMeta = {
      tableName: "countries",
      primaryKeys: ["code"],
      columns: [{ name: "code", data_type: "varchar(2)", is_nullable: false, is_primary_key: true }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["code"], rows: [["US"]] };
    const options = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-all" },
    };

    const state = createExportState(table, ["code"], matrix, ["US"], undefined, undefined, [], options);

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(false);
  });

  it("keeps a case-distinct PostgreSQL column insertable when excluding a primary key", () => {
    const table: DataGridTableMeta = {
      tableName: "quoted_ids",
      primaryKeys: ["ID"],
      columns: [
        { name: "ID", data_type: "text", is_nullable: false, is_primary_key: true },
        { name: "id", data_type: "text", is_nullable: false },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["id"], rows: [["lowercase"]] };
    const excludePrimaryKeys = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-all" },
    };

    const state = createExportState(table, ["ID", "id"], matrix, ["key", "lowercase"], undefined, undefined, [], excludePrimaryKeys, false, undefined, false, undefined, undefined, "postgres");

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("uses exact PostgreSQL primary-key names when column metadata is incomplete", () => {
    const table: DataGridTableMeta = {
      tableName: "quoted_ids",
      primaryKeys: ["ID"],
      columns: [{ name: "ID", data_type: "integer", is_nullable: false, is_primary_key: true, extra: "identity" }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [["lowercase"]] };
    const excludePrimaryKeys = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-generated" },
    };

    const state = createExportState(table, ["id"], matrix, ["lowercase"], undefined, undefined, [], excludePrimaryKeys, false, undefined, false, undefined, undefined, "postgres");

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("uses the exact column metadata for a case-distinct PostgreSQL identity primary key", () => {
    const table: DataGridTableMeta = {
      tableName: "quoted_ids",
      primaryKeys: ["ID"],
      columns: [
        { name: "ID", data_type: "integer", is_nullable: false, is_primary_key: true, extra: "identity" },
        { name: "id", data_type: "text", is_nullable: false },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["id"], rows: [["lowercase"]] };

    const state = createExportState(table, ["ID", "id"], matrix, ["key", "lowercase"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "postgres");

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("excludes a MySQL primary key when its listed name differs only by case", () => {
    const table: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["ID"],
      columns: [{ name: "id", data_type: "int", is_nullable: false, is_primary_key: false }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };
    const excludePrimaryKeys = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-all" },
    };

    const state = createExportState(table, ["id"], matrix, [1], undefined, undefined, [], excludePrimaryKeys, false, undefined, false, undefined, undefined, "mysql");

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(false);
  });

  it("keeps a MySQL identity primary key when its listed name differs only by case", () => {
    const table: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["ID"],
      columns: [{ name: "id", data_type: "int", is_nullable: false, is_primary_key: false, extra: "auto_increment" }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };

    const state = createExportState(table, ["id"], matrix, [1], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "mysql");

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("keeps an auto-increment primary key when copying only the primary key column as INSERT", () => {
    const autoIncrementTable: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true, extra: "auto_increment" },
        { name: "name", data_type: "varchar", is_nullable: false },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };

    const state = createExportState(autoIncrementTable, ["id", "name"], matrix);

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(true);
  });

  it("supports a one-off INSERT primary-key override without changing saved options", async () => {
    const autoIncrementTable: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [{ name: "id", data_type: "int", is_nullable: false, is_primary_key: true, extra: "auto_increment" }],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[7]] };
    const savedOptions = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, primaryKeyMode: "exclude-generated" },
    };
    const includePrimaryKeys = {
      ...savedOptions,
      sql: { ...savedOptions.sql, primaryKeyMode: "include" },
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "INSERT INTO `users` (`id`) VALUES (7);",
      mimeType: "text/sql",
      fileExtension: "sql",
      rowCount: 1,
      columnCount: 1,
    });
    const state = createExportState(autoIncrementTable, ["id"], matrix, [7], undefined, undefined, [], savedOptions);

    expect(state.canCopyWithExtractor("sql-inserts")).toBe(false);
    expect(state.canCopyWithExtractor("sql-inserts", includePrimaryKeys)).toBe(true);
    await expect(state.copyWithExtractor("sql-inserts", includePrimaryKeys)).resolves.toBe(true);
    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ options: expect.objectContaining({ sql: expect.objectContaining({ primaryKeyMode: "include" }) }) }));
    expect(savedOptions.sql.primaryKeyMode).toBe("exclude-generated");
  });

  it("sends only selected values for non-SQL extraction and marks column selections", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["Ada"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: '[{"name":"Ada"}]',
      mimeType: "application/json",
      fileExtension: "json",
      rowCount: 1,
      columnCount: 1,
    });
    const state = createExportState(editableTable, ["id", "name"], matrix, [7, "Ada"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, true);

    await state.copyWithExtractor("json");

    const request = vi.mocked(extractDataGridSelection).mock.calls[0]?.[0];
    expect(request).toEqual(
      expect.objectContaining({
        columns: [{ displayName: "name", sourceName: "name", sourceIndex: 0, dataType: "varchar" }],
        selectedColumnIndexes: [0],
        rows: [["Ada"]],
        selectionKind: "columns",
      }),
    );
    expect(request?.databaseType).toBeUndefined();
    expect(request?.tableMeta).toBeUndefined();
  });

  it("surfaces extractor warnings after copying", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "1",
      mimeType: "text/plain",
      fileExtension: "txt",
      rowCount: 1,
      columnCount: 1,
      warnings: [{ code: "omitted-columns", message: "backend text" }],
    });
    const state = createExportState(editableTable, ["id"], matrix, [1]);

    await state.copyWithExtractor("pretty");

    expect(toast).toHaveBeenCalledWith("grid.copyExtractorWarningOmittedColumns", 5000);
  });

  it("localizes PHP date ISO warnings after copying", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["created_at"], rows: [["not a date"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "not a date",
      mimeType: "text/x-php",
      fileExtension: "php",
      rowCount: 1,
      columnCount: 1,
      warnings: [{ code: "php-date-not-iso", message: "backend text" }],
    });
    const state = createExportState(editableTable, ["created_at"], matrix, ["not a date"]);

    await state.copyWithExtractor("php");

    expect(toast).toHaveBeenCalledWith("grid.copyExtractorWarningPhpDateNotIso", 5000);
  });

  it("reports extractor copy failure without presenting post-copy warnings", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "1",
      mimeType: "text/plain",
      fileExtension: "txt",
      rowCount: 1,
      columnCount: 1,
      warnings: [{ code: "omitted-columns", message: "backend text" }],
    });
    vi.mocked(copyToClipboard).mockRejectedValueOnce(new Error("clipboard unavailable"));
    const state = createExportState(editableTable, ["id"], matrix, [1]);

    await expect(state.copyWithExtractor("pretty")).resolves.toBe(false);

    expect(toast).toHaveBeenCalledWith("grid.copyFailed: clipboard unavailable", 5000);
    expect(toast).not.toHaveBeenCalledWith("grid.copyExtractorWarningOmittedColumns", 5000);
  });

  it.each([
    ["output limit", { code: "output-too-large", message: "Extracted clipboard output exceeds 32 MiB; export the data to a file instead." }, "Extracted clipboard output exceeds 32 MiB; export the data to a file instead."],
    ["input limit", { code: "input-too-large", message: "Selected data is too large for clipboard extraction; export the data to a file instead." }, "Selected data is too large for clipboard extraction; export the data to a file instead."],
    ["Error", new Error("extractor failed"), "extractor failed"],
    ["string", "extractor failed", "extractor failed"],
    ["null", null, "Unknown error occurred"],
  ])("formats %s extractor failures", async (_label, rejection, expectedMessage) => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["id"], rows: [[1]] };
    vi.mocked(extractDataGridSelection).mockRejectedValueOnce(rejection);
    const state = createExportState(editableTable, ["id"], matrix, [1]);

    await expect(state.copyWithExtractor("csv")).resolves.toBe(false);

    expect(toast).toHaveBeenCalledWith(`grid.copyFailed: ${expectedMessage}`, 5000);
  });

  it("rejects irregular discrete cell selections before building an extractor request", async () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, undefined, {
      columns: ["id", "name"],
      rows: [[1], ["Grace"]],
    });

    expect(state.canCopyWithExtractor("json")).toBe(false);
    await expect(state.copyWithExtractor("json")).resolves.toBe(false);
    expect(extractDataGridSelection).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("grid.copyExtractorUnsupportedSelection", 5000);
  });

  it("saves exactly the same configured extractor output used by copy and preview", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: [
        [1, "Ada"],
        [2, "Grace"],
      ],
    };
    const extractorOptions = {
      ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      dsv: {
        ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.dsv,
        columnSeparator: "::",
        rowSeparator: "\r\n",
        includeColumnHeader: true,
      },
    };
    const text = "id::name\r\n1::Ada\r\n2::Grace";
    vi.mocked(extractDataGridSelection).mockImplementation(async (request) => ({
      text,
      mimeType: "text/plain",
      fileExtension: "txt",
      rowCount: request.rows.length,
      columnCount: request.selectedColumnIndexes.length,
    }));
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, matrix.rows, [], extractorOptions);

    await expect(state.copyWithExtractor("dsv", extractorOptions)).resolves.toBe(true);
    const preview = await state.previewWithExtractor("dsv", extractorOptions);
    await expect(state.exportWithExtractor("dsv", extractorOptions)).resolves.toBe(true);

    expect(copyToClipboard).toHaveBeenCalledWith(text);
    expect(preview.text).toBe(text);
    expect(saveTextFile).toHaveBeenCalledWith(text, expect.stringMatching(/^users_selected_\d{12}\.txt$/), "TXT", "txt", { operation: "selection-extractor-dsv" });
    expect(vi.mocked(extractDataGridSelection).mock.calls.map(([request]) => request.options)).toEqual([extractorOptions, extractorOptions, extractorOptions]);
  });

  it("sends unsaved INSERT policies to preview without changing the saved copy options", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0, 1], columns: ["id", "name"], rows: [[1, "Ada"]] };
    const saved = structuredClone(DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS);
    const draft = { ...saved, sql: { ...saved.sql, quoteIdentifiers: false, temporalFormat: "string" as const } };
    const state = createExportState(editableTable, ["id", "name"], matrix, [1, "Ada"], undefined, matrix.rows, [], saved);

    await state.previewWithPreference("sql-inserts", draft);
    expect(vi.mocked(extractDataGridSelection).mock.lastCall?.[0].options.sql).toEqual(draft.sql);
    expect(copyToClipboard).not.toHaveBeenCalled();
    await state.copyWithExtractor("sql-inserts");
    expect(vi.mocked(extractDataGridSelection).mock.lastCall?.[0].options.sql).toEqual(saved.sql);
  });

  it("follows the extractor option for the copied SQL table qualifier (#11195, #12146)", async () => {
    const tableMeta: DataGridTableMeta = { ...editableTable, schema: "SYSDBA" };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0, 1], columns: ["id", "name"], rows: [[1, "Ada"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValue({ text: "copied", mimeType: "text/plain", fileExtension: "sql", rowCount: 1, columnCount: 2 });

    // 默认开启 includeDatabaseName：保留模式名
    const defaultEnabled = createExportState(tableMeta, ["id", "name"], matrix, [1, "Ada"], undefined, matrix.rows, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, undefined, undefined, "dameng");
    await defaultEnabled.copyWithExtractor("sql-inserts");
    expect(vi.mocked(extractDataGridSelection).mock.lastCall?.[0].tableMeta).toMatchObject({ schema: "SYSDBA", tableName: "users" });

    // 显式未勾选时把可选的库名/模式名前缀交给后端省略
    const withoutDatabaseName = { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, sql: { ...DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS.sql, includeDatabaseName: false } };
    const disabled = createExportState(tableMeta, ["id", "name"], matrix, [1, "Ada"], undefined, matrix.rows, [], withoutDatabaseName, false, undefined, false, undefined, undefined, "dameng");
    await disabled.copyWithExtractor("sql-inserts");
    expect(vi.mocked(extractDataGridSelection).mock.lastCall?.[0].tableMeta?.schema).toBeUndefined();
  });

  it("does not report success when an extractor export save is cancelled", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["Ada"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: '[{"name":"Ada"}]', mimeType: "application/json", fileExtension: "json", rowCount: 1, columnCount: 1 });
    vi.mocked(saveTextFile).mockResolvedValueOnce(false);
    const state = createExportState(editableTable, ["id", "name"], matrix, [1, "Ada"]);

    await expect(state.exportWithExtractor("json")).resolves.toBe(false);

    expect(saveTextFile).toHaveBeenCalledOnce();
    expect(toast).not.toHaveBeenCalledWith("grid.exported");
  });

  it("does not save extractor output for an unsupported discrete selection", async () => {
    const state = createExportState(editableTable, ["id", "name"], undefined, undefined, {
      columns: ["id", "name"],
      rows: [[1], ["Grace"]],
    });

    expect(state.canCopyWithExtractor("json")).toBe(false);
    await expect(state.exportWithExtractor("json")).resolves.toBe(false);

    expect(extractDataGridSelection).not.toHaveBeenCalled();
    expect(saveTextFile).not.toHaveBeenCalled();
  });

  it("reports extractor save failures through the existing export error path", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["Ada"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "Ada", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    vi.mocked(saveTextFile).mockRejectedValueOnce(new Error("disk full"));
    const state = createExportState(editableTable, ["id", "name"], matrix, [1, "Ada"]);

    await expect(state.exportWithExtractor("pretty")).resolves.toBe(false);

    expect(toast).toHaveBeenCalledWith("grid.exportFailed: disk full", 5000);
  });

  it("uses the right-clicked cell for SQL predicates despite an irregular discrete selection", async () => {
    const state = createExportState(
      editableTable,
      ["id", "name"],
      undefined,
      undefined,
      { columns: ["id", "name"], rows: [[1], ["Grace"]] },
      [
        [1, "Ada"],
        [2, "Grace"],
      ],
      [],
      DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      false,
      undefined,
      false,
      2,
      1,
    );
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "name = 'Grace'", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });

    expect(state.canCopyWithExtractor("where-clause")).toBe(true);
    await expect(state.copyWithExtractor("where-clause")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "where-clause",
        columns: [expect.objectContaining({ sourceName: "name" })],
        selectedColumnIndexes: [0],
        rows: [["Grace"]],
      }),
    );
  });

  it("limits live extractor previews to the first 100 selected rows", async () => {
    const rows = Array.from({ length: 101 }, (_, index) => [index + 1, `name-${index + 1}`]);
    const matrix: CellSelectionMatrix = {
      rowIndexes: rows.map((_, index) => index),
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows,
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "preview",
      mimeType: "text/csv",
      fileExtension: "csv",
      rowCount: 100,
      columnCount: 2,
    });
    const state = createExportState(editableTable, ["id", "name"], matrix, undefined, undefined, rows);

    const preview = await state.previewWithExtractor("csv", DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS);

    expect(vi.mocked(extractDataGridSelection).mock.calls[0]?.[0].rows).toHaveLength(100);
    expect(preview).toEqual(expect.objectContaining({ sourceRowCount: 101, truncated: true }));
  });

  it("builds row extractor requests from selected row ids in display order", async () => {
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: '[{"id":1,"name":"Ada"},{"id":3,"name":"Linus"}]',
      mimeType: "application/json",
      fileExtension: "json",
      rowCount: 2,
      columnCount: 2,
    });
    const state = createExportState(
      editableTable,
      ["id", "name"],
      undefined,
      undefined,
      undefined,
      [
        [1, "Ada"],
        [2, "Grace"],
        [3, "Linus"],
      ],
      [3, 1],
    );

    await expect(state.copyWithExtractor("json")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "json",
        selectedColumnIndexes: [0, 1],
        rows: [
          [1, "Ada"],
          [3, "Linus"],
        ],
        selectionKind: "rows",
      }),
    );
  });

  it("keeps JSON cells structured in JSON and SQL extractor requests", async () => {
    const tableMeta: DataGridTableMeta = {
      tableName: "events",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "payload", data_type: "json", is_nullable: true },
      ],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["id", "payload"],
      rows: [[7, '{"name":"Ada","tags":["admin"]}']],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValue({
      text: "copied",
      mimeType: "application/json",
      fileExtension: "json",
      rowCount: 1,
      columnCount: 2,
    });
    const state = createExportState(tableMeta, ["id", "payload"], matrix, [7, '{"name":"Ada","tags":["admin"]}']);

    await expect(state.copyWithExtractor("json")).resolves.toBe(true);
    await expect(state.copyWithExtractor("sql-inserts")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenNthCalledWith(1, expect.objectContaining({ rows: [[7, { name: "Ada", tags: ["admin"] }]] }));
    expect(extractDataGridSelection).toHaveBeenNthCalledWith(2, expect.objectContaining({ rows: [[7, { name: "Ada", tags: ["admin"] }]] }));
  });

  it("keeps JSON cell text in SQL requests when parsing would round large numbers", async () => {
    const tableMeta: DataGridTableMeta = {
      tableName: "events",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "payload", data_type: "json", is_nullable: true },
      ],
    };
    const payload = '{"gameCategoryId":1968549762545291267,"name":"Ada"}';
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0, 1], columns: ["id", "payload"], rows: [[7, payload]] };
    vi.mocked(extractDataGridSelection).mockResolvedValue({ text: "copied", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 2 });
    const state = createExportState(tableMeta, ["id", "payload"], matrix, [7, payload]);

    await expect(state.copyWithExtractor("sql-inserts")).resolves.toBe(true);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenNthCalledWith(1, expect.objectContaining({ rows: [[7, payload]] }));
    expect(extractDataGridSelection).toHaveBeenNthCalledWith(2, expect.objectContaining({ rows: [[7, payload]] }));
  });

  it("resolves large-value previews before building an extractor request", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0, 1],
      columns: ["id", "name"],
      rows: [[7, "preview..."]],
    };
    const item = row([7, "preview..."]);
    const resolveSourceValues = vi.fn(async () => new Map([[item.id, new Map([[1, "full payload"]])]]));
    const options: UseDataGridExportOptions = {
      columns: computed(() => ["id", "name"]),
      displayItems: computed(() => [item]),
      allColumns: computed(() => ["id", "name"]),
      allDisplayItems: computed(() => [item]),
      visibleColumnIndexes: computed(() => [0, 1]),
      sql: computed(() => undefined),
      tableMeta: computed(() => editableTable),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["id", "name"]),
      columnTypes: computed(() => ["int", "varchar"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => true),
      selectedCells: computed(() => matrix),
      selectedCellMatrix: computed(() => matrix),
      selectedRange: computed(() => ({ startRow: 0, endRow: 0, startCol: 0, endCol: 1 })),
      contextCell: ref({ rowId: item.id, rowIndex: 0, col: 1 }),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: () => item,
      selectedRowIds: ref(new Set<number>()),
      hasRowSelection: computed(() => false),
      resolveSourceValues,
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "copied",
      mimeType: "text/tab-separated-values",
      fileExtension: "tsv",
      rowCount: 1,
      columnCount: 2,
    });

    await expect(useDataGridExport(options).copyWithExtractor("tsv")).resolves.toBe(true);

    expect(resolveSourceValues).toHaveBeenCalledWith([item.id], [0, 1]);
    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ rows: [[7, "full payload"]] }));
  });

  it("does not copy a preview when full-value resolution fails", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [0],
      columns: ["name"],
      rows: [["preview..."]],
    };
    const item = row(["preview..."]);
    const state = useDataGridExport({
      columns: computed(() => ["name"]),
      displayItems: computed(() => [item]),
      allColumns: computed(() => ["name"]),
      allDisplayItems: computed(() => [item]),
      visibleColumnIndexes: computed(() => [0]),
      sql: computed(() => undefined),
      tableMeta: computed(() => editableTable),
      databaseType: computed(() => "mysql"),
      connectionId: computed(() => "connection-1"),
      database: computed(() => "dbx"),
      context: computed(() => "table-data"),
      sourceColumns: computed(() => ["name"]),
      columnTypes: computed(() => ["varchar"]),
      whereInput: computed(() => undefined),
      orderBy: computed(() => undefined),
      exportBatchSize: computed(() => 1000),
      hasCellSelection: computed(() => true),
      selectedCells: computed(() => matrix),
      selectedCellMatrix: computed(() => matrix),
      selectedRange: computed(() => ({ startRow: 0, endRow: 0, startCol: 0, endCol: 0 })),
      contextCell: ref({ rowId: item.id, rowIndex: 0, col: 0 }),
      contextSelectionIsSynthetic: ref(false),
      getRowItem: () => item,
      selectedRowIds: ref(new Set<number>()),
      hasRowSelection: computed(() => false),
      resolveSourceValues: async () => {
        throw new Error("stable key required");
      },
    });

    await expect(state.copyWithExtractor("tsv")).resolves.toBe(false);

    expect(extractDataGridSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("grid.copyFailed: stable key required", 5000);
  });

  it("rejects SQL UPDATE instead of silently skipping a row with a null primary key", async () => {
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0],
      columnIndexes: [1],
      columns: ["name"],
      rows: [["Ada"]],
    };
    const state = createExportState(editableTable, ["id", "name"], matrix, [null, "Ada"]);

    expect(state.canCopyWithExtractor("sql-updates")).toBe(false);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(false);
    expect(buildDataGridCopyUpdateStatements).not.toHaveBeenCalled();
  });

  it("copies Mongo JSON from the original document using the sorted source index and visible columns", async () => {
    const item = { ...row(["true", '{"role":"admin"}']), sourceIndex: 1 };
    const state = createMongoExportState({
      columns: ["booleanText", "profile"],
      item,
      mongoDocuments: [
        { booleanText: "wrong row", profile: { role: "viewer" } },
        { booleanText: "true", profile: { role: "admin" }, hidden: "not selected" },
      ],
    });

    await state.copyRow();

    expect(copyToClipboard).toHaveBeenCalledWith(JSON.stringify({ booleanText: "true", profile: { role: "admin" } }, null, 2));
  });

  it("uses the Mongo insert formatter for extractor copy and preview", async () => {
    const item = { ...row(["123", "true"]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["numericText", "booleanText"],
      item,
      mongoDocuments: [{ numericText: "123", booleanText: "true" }],
      selectedCellMatrix: {
        rowIndexes: [0],
        columnIndexes: [1],
        columns: ["booleanText"],
        rows: [["true"]],
      },
    });

    await expect(state.copyWithExtractor("sql-inserts")).resolves.toBe(true);
    const preview = await state.previewWithExtractor("sql-inserts", DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS);

    expect(copyToClipboard).toHaveBeenCalledWith(`db.getCollection("documents").insert({
  "booleanText": "true"
});`);
    expect(preview).toEqual(
      expect.objectContaining({
        text: `db.getCollection("documents").insert({
  "booleanText": "true"
});`,
        rowCount: 1,
        sourceRowCount: 1,
        truncated: false,
      }),
    );
    expect(extractDataGridSelection).not.toHaveBeenCalled();
  });

  it("uses the Mongo update formatter for SQL Updates", async () => {
    const item = { ...row(['ObjectId("507f1f77bcf86cd799439011")', "Alice"]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["_id", "name"],
      item,
      mongoDocuments: [{ _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice" }],
      selectedCellMatrix: {
        rowIndexes: [0],
        columnIndexes: [0, 1],
        columns: ["_id", "name"],
        rows: [[item.data[0], item.data[1]]],
      },
    });

    expect(state.canCopyWithExtractor("sql-updates")).toBe(true);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(true);

    const copied = vi.mocked(copyToClipboard).mock.calls[0]?.[0] ?? "";
    expect(copied).toContain('db.getCollection("documents")');
    expect(copied).toContain(".updateOne(");
    expect(copied).toContain('"_id": ObjectId("507f1f77bcf86cd799439011")');
    expect(copied).toContain('"name": "Alice"');
    expect(extractDataGridSelection).not.toHaveBeenCalled();
  });

  it("updates only explicitly selected Mongo fields while keeping _id as the filter", async () => {
    const item = { ...row(['ObjectId("507f1f77bcf86cd799439011")', "Alice", "active"]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["_id", "name", "status"],
      item,
      mongoDocuments: [{ _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice", status: "active" }],
      selectedCellMatrix: {
        rowIndexes: [0],
        columnIndexes: [1],
        columns: ["name"],
        rows: [[item.data[1]]],
      },
      contextColumn: 1,
      syntheticContext: true,
    });

    expect(state.canCopyWithExtractor("sql-updates")).toBe(true);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(true);

    const copied = vi.mocked(copyToClipboard).mock.calls[0]?.[0] ?? "";
    expect(copied).toContain('"_id": ObjectId("507f1f77bcf86cd799439011")');
    expect(copied).toContain('"name": "Alice"');
    expect(copied).not.toContain('"status"');
  });

  it("uses the Mongo UPDATE selection captured before the context menu clears", async () => {
    const item = { ...row(['ObjectId("507f1f77bcf86cd799439011")', "Alice"]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["_id", "name"],
      item,
      mongoDocuments: [{ _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice" }],
      selectedCellMatrix: {
        rowIndexes: [0],
        columnIndexes: [1],
        columns: ["name"],
        rows: [[item.data[1]]],
      },
      contextColumn: 1,
      syntheticContext: false,
    });
    vi.mocked(copyToClipboard).mockClear();

    const copying = state.copyWithExtractor("sql-updates");
    // CustomContextMenu closes before its action's async work continues.
    state.contextCell!.value = null;
    await expect(copying).resolves.toBe(true);

    const copied = vi.mocked(copyToClipboard).mock.calls[0]?.[0] ?? "";
    expect(copied).toContain('db.getCollection("documents")');
    expect(copied).toContain('"name": "Alice"');
    const setSection = copied.slice(copied.indexOf("$set"));
    expect(setSection).toContain('"name": "Alice"');
    expect(setSection).not.toContain('"_id"');
  });

  it("generates Mongo UPDATE statements for every row in a selected column before context cleanup", async () => {
    const first = { ...row(['ObjectId("507f1f77bcf86cd799439011")', "Alice"]), id: 1, sourceIndex: 0 };
    const second = { ...row(['ObjectId("507f1f77bcf86cd799439012")', "Bob"]), id: 2, sourceIndex: 1 };
    const state = createMongoExportState({
      columns: ["_id", "name"],
      item: first,
      items: [first, second],
      mongoDocuments: [
        { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice" },
        { _id: { $oid: "507f1f77bcf86cd799439012" }, name: "Bob" },
      ],
      selectedCellMatrix: {
        rowIndexes: [0, 1],
        columnIndexes: [1],
        columns: ["name"],
        rows: [[first.data[1]], [second.data[1]]],
      },
      hasColumnSelection: true,
      contextColumn: 1,
      syntheticContext: false,
    });
    vi.mocked(copyToClipboard).mockClear();

    const copying = state.copyWithExtractor("sql-updates");
    state.contextCell!.value = null;
    await expect(copying).resolves.toBe(true);

    const copied = vi.mocked(copyToClipboard).mock.calls[0]?.[0] ?? "";
    expect(copied.match(/\.updateOne\(/g)).toHaveLength(2);
    expect(copied).toContain('"name": "Alice"');
    expect(copied).toContain('"name": "Bob"');
  });

  it("does not expose Mongo SQL Updates for an _id-only selection", async () => {
    const item = { ...row(['ObjectId("507f1f77bcf86cd799439011")', "Alice"]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["_id", "name"],
      item,
      mongoDocuments: [{ _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice" }],
      selectedCellMatrix: {
        rowIndexes: [0],
        columnIndexes: [0],
        columns: ["_id"],
        rows: [[item.data[0]]],
      },
    });

    expect(state.canCopyWithExtractor("sql-updates")).toBe(false);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(false);
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  it("filters new and deleted Mongo rows from SQL Updates", async () => {
    const current = { ...row(['ObjectId("507f1f77bcf86cd799439011")', "Alice"]), id: 1, sourceIndex: 0 };
    const added = { ...row(['ObjectId("507f1f77bcf86cd799439012")', "New"]), id: 2, sourceIndex: 1, isNew: true };
    const deleted = { ...row(['ObjectId("507f1f77bcf86cd799439013")', "Deleted"]), id: 3, sourceIndex: 2, isDeleted: true };
    const state = createMongoExportState({
      columns: ["_id", "name"],
      item: current,
      items: [current, added, deleted],
      mongoDocuments: [
        { _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice" },
        { _id: { $oid: "507f1f77bcf86cd799439012" }, name: "New" },
        { _id: { $oid: "507f1f77bcf86cd799439013" }, name: "Deleted" },
      ],
      selectedRowIds: new Set([1, 2, 3]),
    });

    expect(state.canCopyWithExtractor("sql-updates")).toBe(true);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(true);

    const copied = vi.mocked(copyToClipboard).mock.calls[0]?.[0] ?? "";
    expect(copied.match(/\.updateOne\(/g)).toHaveLength(1);
    expect(copied).toContain('"name": "Alice"');
    expect(copied).not.toContain('"name": "New"');
    expect(copied).not.toContain('"name": "Deleted"');
  });

  it("does not expose Mongo SQL Updates without an explicit update target", async () => {
    const item = { ...row(["507f1f77bcf86cd799439011", "Alice"]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["_id", "name"],
      item,
      mongoDocuments: [{ _id: { $oid: "507f1f77bcf86cd799439011" }, name: "Alice" }],
      mongoUpdateTarget: false,
    });

    expect(state.canCopyWithExtractor("sql-updates")).toBe(false);
    await expect(state.copyWithExtractor("sql-updates")).resolves.toBe(false);
    expect(extractDataGridSelection).not.toHaveBeenCalled();
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  it("restores Mongo collection-grid values before bulk copy, extractors, and CSV export", async () => {
    const item = { ...row(["1", MONGO_DOCUMENT_GRID_NULL]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns: ["_id", "nullable"],
      item,
      mongoDocuments: [{ _id: "1", nullable: null }],
      externalCellValue: (value) => mongoDocumentGridExternalValue(value) as CellValue,
      selectedCellMatrix: {
        rowIndexes: [0],
        columnIndexes: [1],
        columns: ["nullable"],
        rows: [[MONGO_DOCUMENT_GRID_NULL]],
      },
    });

    await state.copyAll();
    expect(copyToClipboard).toHaveBeenCalledWith("_id\tnullable\n1\t\\N");

    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 1, columnCount: 1 });
    await expect(state.copyWithExtractor("tsv")).resolves.toBe(true);
    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ rows: [[null]] }));

    setActivePinia(createPinia());
    await state.exportCurrentPageCsv();
    expect(exportQueryResultCsv).toHaveBeenCalledWith(expect.any(String), ["_id", "nullable"], [["1", null]], expect.anything(), expect.anything(), false);

    const reservedString = MONGO_DOCUMENT_GRID_NULL;
    const fullExportState = createMongoExportState({
      columns: ["_id", "value"],
      item: { ...row(["1", mongoDocumentGridExternalValue(reservedString)]), sourceIndex: 0 },
      mongoDocuments: [{ _id: "1", value: reservedString }],
      externalCellValue: (value) => mongoDocumentGridExternalValue(value) as CellValue,
      fullExportResult: async () => ({
        columns: ["_id", "value"],
        column_types: ["", ""],
        rows: [["1", reservedString]],
        mongo_documents: [{ _id: "1", value: reservedString }],
        affected_rows: 1,
        execution_time_ms: 1,
      }),
    });

    await fullExportState.exportCsv();
    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["_id", "value"], [["1", reservedString]], expect.anything(), expect.anything(), false);
  });

  it("exports temporal CSV values without an Excel formula wrapper (#10694)", async () => {
    setActivePinia(createPinia());
    const timestamp = "2026-09-30 12:34:56.789";
    const table: DataGridTableMeta = {
      tableName: "events",
      primaryKeys: [],
      columns: [{ name: "created_at", data_type: "timestamp" }],
    };
    const state = createExportState(table, ["created_at"], undefined, [timestamp]);

    await state.exportCurrentPageCsv();

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["created_at"], [[timestamp]], expect.anything(), expect.anything(), false);
  });

  it("exports only visible Mongo columns from the full result set", async () => {
    setActivePinia(createPinia());
    const state = createMongoExportState({
      columns: ["name"],
      item: { ...row(["Visible"]), sourceIndex: 0 },
      mongoDocuments: [{ _id: "1", name: "Visible", secret: "hidden" }],
      fullExportResult: async () => ({
        columns: ["_id", "name", "secret"],
        column_types: ["", "varchar", "varchar"],
        rows: [
          ["1", "Visible", "hidden"],
          ["2", "Other", "hidden-too"],
        ],
        affected_rows: 2,
        execution_time_ms: 1,
      }),
    });

    await state.exportCsv();

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["name"], [["Visible"], ["Other"]], expect.anything(), expect.anything(), false);
  });

  it("applies visible Mongo columns when the complete result is already local", async () => {
    setActivePinia(createPinia());
    const completeLocalResult = {
      columns: ["_id", "name", "secret"],
      column_types: ["", "varchar", "varchar"],
      rows: [
        ["1", "Visible", "hidden"],
        ["2", "Other", "hidden-too"],
      ],
      mongo_copy_documents: [
        { _id: "1", name: "Visible", secret: "hidden" },
        { _id: "2", name: "Other", secret: "hidden-too" },
      ],
      affected_rows: 2,
      execution_time_ms: 1,
    };
    const state = createMongoExportState({
      columns: ["name"],
      item: { ...row(["Visible"]), sourceIndex: 0 },
      mongoDocuments: [completeLocalResult.mongo_copy_documents[0]],
      hasCompleteLocalResult: computed(() => true),
      completeLocalResult: computed(() => completeLocalResult),
    });

    await state.exportCsv();

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["name"], [["Visible"], ["Other"]], expect.anything(), expect.anything(), false);
  });

  it("exports duplicate-named columns by source position from the full result", async () => {
    setActivePinia(createPinia());
    const state = createMongoExportState({
      columns: ["id", "id"],
      item: { ...row(["1", "one"]), sourceIndex: 0 },
      mongoDocuments: [{ id: 1 }],
      visibleColumnIndexes: [0, 1],
      fullExportResult: async () => ({
        columns: ["id", "id"],
        column_types: ["int", "varchar"],
        rows: [
          ["1", "one"],
          ["2", "two"],
        ],
        affected_rows: 2,
        execution_time_ms: 1,
      }),
    });

    await state.exportCsv();

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(
      expect.any(String),
      ["id", "id"],
      [
        ["1", "one"],
        ["2", "two"],
      ],
      expect.anything(),
      expect.anything(),
      false,
    );
  });

  it("exports duplicate-named columns by source position when the complete result is local", async () => {
    setActivePinia(createPinia());
    const completeLocalResult = {
      columns: ["id", "id"],
      column_types: ["int", "varchar"],
      rows: [
        ["1", "one"],
        ["2", "two"],
      ],
      affected_rows: 2,
      execution_time_ms: 1,
    };
    const state = createMongoExportState({
      columns: ["id", "id"],
      item: { ...row(["1", "one"]), sourceIndex: 0 },
      mongoDocuments: [{ id: 1 }],
      visibleColumnIndexes: [0, 1],
      hasCompleteLocalResult: computed(() => true),
      completeLocalResult: computed(() => completeLocalResult),
    });

    await state.exportCsv();

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(
      expect.any(String),
      ["id", "id"],
      [
        ["1", "one"],
        ["2", "two"],
      ],
      expect.anything(),
      expect.anything(),
      false,
    );
  });

  it("keeps the CSV NULL marker out of query result exports", async () => {
    setActivePinia(createPinia());
    const state = createMongoExportState({
      columns: ["name"],
      item: { ...row(["Visible"]), sourceIndex: 0 },
      mongoDocuments: [{ name: "Visible" }],
    });

    // #16284：查询结果导出不参与「导出再导入」的往返，NULL 一律写空字段。
    await state.exportCsv();
    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["name"], [["Visible"]], expect.anything(), "", false);

    useSettingsStore().editorSettings.csvNullMode = "empty";
    useSettingsStore().editorSettings.csvWithoutBom = true;
    await state.exportCsv();
    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["name"], [["Visible"]], expect.anything(), "", true);
  });

  it("exports missing Mongo fields as null while retaining explicit empty strings", async () => {
    const columns = ["_id", "missing", "nullable", "empty"];
    const document = { _id: "1", nullable: null, empty: "" };
    const item = { ...row(["1", "", MONGO_DOCUMENT_GRID_NULL, ""]), sourceIndex: 0 };
    const state = createMongoExportState({
      columns,
      item,
      mongoDocuments: [document],
      externalCellValue: mongoDocumentGridExternalValue,
      fullExportResult: async () => ({
        columns,
        column_types: ["", "", "", ""],
        rows: [item.data],
        mongo_copy_documents: [document],
        affected_rows: 1,
        execution_time_ms: 1,
      }),
    });
    await state.exportJson();
    expect(exportQueryResultJson).toHaveBeenCalledWith(expect.any(String), columns, [["1", null, null, ""]]);
  });

  it("preserves Mongo Extended JSON objects and dates in JSON exports", async () => {
    const columns = ["_id", "valueMap", "createdTime"];
    const mongoCopyDocument = {
      _id: { $oid: "6a9fb51db2f0c46b94002f26" },
      valueMap: { field1: "10147E", field2: "0" },
      createdTime: { $date: "2026-09-08T07:11:25.458Z" },
    };
    const item = { ...row(["6a9fb51db2f0c46b94002f26", JSON.stringify(mongoCopyDocument.valueMap), 'ISODate("2026-09-08T07:11:25.458Z")']), sourceIndex: 0 };
    const state = createMongoExportState({
      columns,
      item,
      mongoDocuments: [mongoCopyDocument],
      fullExportResult: async () => ({
        columns,
        column_types: ["", "", "datetime"],
        rows: [item.data as [string, string, string]],
        mongo_copy_documents: [mongoCopyDocument],
        affected_rows: 1,
        execution_time_ms: 1,
      }),
    });

    await state.exportJson();

    expect(exportQueryResultJson).toHaveBeenCalledWith(expect.any(String), columns, [[mongoCopyDocument._id, mongoCopyDocument.valueMap, mongoCopyDocument.createdTime]]);
  });

  it("preserves Mongo Extended JSON when exporting a single selected row", async () => {
    const columns = ["_id", "valueMap", "createdTime"];
    const doc1 = {
      _id: { $oid: "6a9fb51db2f0c46b94002f26" },
      valueMap: { field1: "A", count: { $numberLong: "1234567890123" } },
      createdTime: { $date: "2026-09-08T07:11:25.458Z" },
    };
    const doc2 = {
      _id: { $oid: "6a9fb51db2f0c46b94002f27" },
      valueMap: { field1: "B", count: { $numberLong: "9876543210987" } },
      createdTime: { $date: "2026-09-09T08:00:00.000Z" },
    };
    const item1 = { ...row(["6a9fb51db2f0c46b94002f26", JSON.stringify(doc1.valueMap), 'ISODate("2026-09-08T07:11:25.458Z")']), id: 101, sourceIndex: 0 };
    const item2 = { ...row(["6a9fb51db2f0c46b94002f27", JSON.stringify(doc2.valueMap), 'ISODate("2026-09-09T08:00:00.000Z")']), id: 102, sourceIndex: 1 };
    const state = createMongoExportState({
      columns,
      item: item1,
      items: [item1, item2],
      mongoDocuments: [doc1, doc2],
      selectedRowIds: new Set([102]),
    });

    await state.exportJson([102]);

    expect(exportQueryResultJson).toHaveBeenCalledWith(expect.any(String), columns, [[doc2._id, doc2.valueMap, doc2.createdTime]]);
  });

  it("preserves Mongo Extended JSON when exporting selected columns", async () => {
    const columns = ["_id", "valueMap", "createdTime"];
    const doc1 = {
      _id: { $oid: "6a9fb51db2f0c46b94002f26" },
      valueMap: { field1: "A" },
      createdTime: { $date: "2026-09-08T07:11:25.458Z" },
    };
    const item1 = { ...row(["6a9fb51db2f0c46b94002f26", JSON.stringify(doc1.valueMap), 'ISODate("2026-09-08T07:11:25.458Z")']), id: 101, sourceIndex: 0 };
    const state = createMongoExportState({
      columns,
      item: item1,
      items: [item1],
      mongoDocuments: [doc1],
    });

    await state.exportJson({ columnIndexes: [1, 2] });

    expect(exportQueryResultJson).toHaveBeenCalledWith(expect.any(String), ["valueMap", "createdTime"], [[doc1.valueMap, doc1.createdTime]]);
  });

  it("preserves Mongo Extended JSON when exporting selected row and column intersection", async () => {
    const columns = ["_id", "valueMap", "createdTime"];
    const doc1 = {
      _id: { $oid: "6a9fb51db2f0c46b94002f26" },
      valueMap: { field1: "A" },
      createdTime: { $date: "2026-09-08T07:11:25.458Z" },
    };
    const doc2 = {
      _id: { $oid: "6a9fb51db2f0c46b94002f27" },
      valueMap: { field1: "B" },
      createdTime: { $date: "2026-09-09T08:00:00.000Z" },
    };
    const item1 = { ...row(["6a9fb51db2f0c46b94002f26", JSON.stringify(doc1.valueMap), 'ISODate("2026-09-08T07:11:25.458Z")']), id: 101, sourceIndex: 0 };
    const item2 = { ...row(["6a9fb51db2f0c46b94002f27", JSON.stringify(doc2.valueMap), 'ISODate("2026-09-09T08:00:00.000Z")']), id: 102, sourceIndex: 1 };
    const state = createMongoExportState({
      columns,
      item: item1,
      items: [item1, item2],
      mongoDocuments: [doc1, doc2],
    });

    await state.exportJson({ rowIds: [102], columnIndexes: [0, 2] });

    expect(exportQueryResultJson).toHaveBeenCalledWith(expect.any(String), ["_id", "createdTime"], [[doc2._id, doc2.createdTime]]);
  });

  it("exports non-Mongo CSV with selected columns and rows", async () => {
    setActivePinia(createPinia());
    const table: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int" },
        { name: "name", data_type: "varchar" },
        { name: "email", data_type: "varchar" },
      ],
    };
    const rowDataList = [
      [1, "Alice", "alice@example.com"],
      [2, "Bob", "bob@example.com"],
      [3, "Charlie", "charlie@example.com"],
    ];
    const state = createExportState(table, ["id", "name", "email"], undefined, undefined, undefined, rowDataList, [2]);

    await state.exportCsv({ rowIds: [2], columnIndexes: [1, 2] });

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(expect.any(String), ["name", "email"], [["Bob", "bob@example.com"]], expect.anything(), expect.anything(), false);
  });

  it("exports non-Mongo JSON with selected columns and rows", async () => {
    setActivePinia(createPinia());
    const table: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int" },
        { name: "name", data_type: "varchar" },
        { name: "email", data_type: "varchar" },
      ],
    };
    const rowDataList = [
      [1, "Alice", "alice@example.com"],
      [2, "Bob", "bob@example.com"],
      [3, "Charlie", "charlie@example.com"],
    ];
    const state = createExportState(table, ["id", "name", "email"], undefined, undefined, undefined, rowDataList, [1, 3]);

    await state.exportJson({ rowIds: [1, 3], columnIndexes: [1] });

    expect(exportQueryResultJson).toHaveBeenLastCalledWith(expect.any(String), ["name"], [["Alice"], ["Charlie"]]);
  });

  it("exports rectangular cell selection matrix with correct rows and columns", async () => {
    setActivePinia(createPinia());
    const table: DataGridTableMeta = {
      tableName: "users",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int" },
        { name: "name", data_type: "varchar" },
        { name: "email", data_type: "varchar" },
      ],
    };
    const rowDataList = [
      [1, "Alice", "alice@example.com"],
      [2, "Bob", "bob@example.com"],
      [3, "Charlie", "charlie@example.com"],
    ];
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [1, 2],
      columns: ["name", "email"],
      rows: [
        ["Alice", "alice@example.com"],
        ["Bob", "bob@example.com"],
      ],
    };
    const state = createExportState(table, ["id", "name", "email"], matrix, undefined, undefined, rowDataList);

    await state.exportCsv({ rowIds: [1, 2], columnIndexes: [1, 2] });

    expect(exportQueryResultCsv).toHaveBeenLastCalledWith(
      expect.any(String),
      ["name", "email"],
      [
        ["Alice", "alice@example.com"],
        ["Bob", "bob@example.com"],
      ],
      expect.anything(),
      expect.anything(),
      false,
    );
  });
});

// issue #7471：文本型 MySQL VARBINARY 复制单元格/多选/整行时，外部剪贴板应呈现原始字符串；
// SQL 路径与 DBX 内部网格回粘仍保留 hex 以保证 byte-for-byte round-trip，非文本二进制也始终保持 hex。
describe("useDataGridExport VARBINARY 文本复制 (#7471)", () => {
  const varbinTable: DataGridTableMeta = {
    tableName: "test_varbin",
    primaryKeys: ["id"],
    columns: [
      { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
      { name: "name", data_type: "varbinary(128)", is_nullable: false },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearDataGridClipboardCopy();
  });

  it("复制文本型 VARBINARY 单元格时把 0x<hex> 还原为原始字符串", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "abc", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(varbinTable, ["id", "name"], matrix, [1, "0x616263"]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [["abc"]] }));
    expect(copyToClipboard).toHaveBeenCalledWith("abc");
    // OS 剪贴板是文本，DBX 内部剪贴板仍保留原 hex，粘回 VARBINARY 时不会重编码或丢字节。
    expect(parseDataGridClipboard("abc")).toEqual([["0x616263"]]);
  });

  it("恰好构成合法 GBK 序列的 VARBINARY 按解码文本复制（与网格显示一致）", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["0xdeadbeef"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "蕲撅", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(varbinTable, ["id", "name"], matrix, [1, "0xdeadbeef"]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [["蕲撅"]] }));
  });

  it("多选 TSV 复制同样对文本型 VARBINARY 解码", async () => {
    const rows = [["0x616263"], ["0x31"]];
    const matrix: CellSelectionMatrix = { rowIndexes: [0, 1], columnIndexes: [1], columns: ["name"], rows };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "abc\n1", mimeType: "text/tab-separated-values", fileExtension: "tsv", rowCount: 2, columnCount: 1 });
    const state = createExportState(varbinTable, ["id", "name"], matrix, undefined, undefined, [
      [1, "0x616263"],
      [2, "0x31"],
    ]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "tsv", rows: [["abc"], ["1"]] }));
    expect(parseDataGridClipboard("abc\n1")).toEqual([["0x616263"], ["0x31"]]);
  });

  it("JSON 复制格式同样呈现文本型 VARBINARY", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["0x616263"]] };
    const text = JSON.stringify({ name: "abc" }, null, 2);
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text, mimeType: "application/json", fileExtension: "json", rowCount: 1, columnCount: 1 });
    const state = createExportState(varbinTable, ["id", "name"], matrix, [1, "0x616263"]);

    await expect(state.copyWithExtractor("json")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "json", rows: [["abc"]] }));
    expect(copyToClipboard).toHaveBeenCalledWith(text);
  });

  it("SQL 提取器保持 hex 字面量以保证 round-trip", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["name"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "INSERT INTO `test_varbin` (`name`) VALUES (0x616263);", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });
    const state = createExportState(varbinTable, ["id", "name"], matrix, [1, "0x616263"]);

    await expect(state.copyWithExtractor("sql-inserts")).resolves.toBe(true);

    // SQL 路径不解码：请求里仍是 0x<hex>，交由后端 data_grid_sql 生成安全的 hex 字面量。
    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "sql-inserts", rows: [["0x616263"]] }));
  });

  it("右键「复制单元格」对文本型 VARBINARY 直接写入原始字符串", async () => {
    const state = createExportState(varbinTable, ["id", "name"], undefined, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);

    await state.copyCell();

    expect(copyToClipboard).toHaveBeenCalledWith("abc");
    // 剪贴板走本地 copyCell 路径，不应呼叫后端提取器。
    expect(extractDataGridSelection).not.toHaveBeenCalled();
  });

  it("右键「复制单元格」对 GBK 可解码 VARBINARY 复制解码文本", async () => {
    const state = createExportState(varbinTable, ["id", "name"], undefined, [1, "0xdeadbeef"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);

    await state.copyCell();

    expect(copyToClipboard).toHaveBeenCalledWith("蕲撅");
  });

  it("复制整行 JSON 时呈现文本型 VARBINARY", async () => {
    const state = createExportState(varbinTable, ["id", "name"], undefined, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);

    await state.copyRow();

    const copied = vi.mocked(copyToClipboard).mock.calls[0]?.[0] ?? "";
    expect(JSON.parse(copied)).toEqual({ id: 1, name: "abc" });
  });

  it("复制全部时外部文本呈现 VARBINARY，内部网格副本保留 hex", async () => {
    const state = createExportState(varbinTable, ["id", "name"], undefined, [1, "0x616263"]);

    await state.copyAll();

    const text = "id\tname\n1\tabc";
    expect(copyToClipboard).toHaveBeenCalledWith(text);
    expect(parseDataGridClipboard(text)).toEqual([
      ["id", "name"],
      ["1", "0x616263"],
    ]);
  });
});

// issue #12413：MySQL BLOB 列在网格里已经以文本预览显示（AES_DECRYPT 这类表达式的
// 结果列常被报成 BLOB），复制单元格/复制行/复制全部必须还原成同一份文本，否则用户看到
// `secret` 却粘贴出 hex。不可严格解码的 bytes 仍保持 hex，非 MySQL 的二进制列不受影响。
describe("useDataGridExport MySQL BLOB 文本复制 (#12413)", () => {
  const blobTable: DataGridTableMeta = {
    tableName: "test_blob",
    primaryKeys: ["id"],
    columns: [
      { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
      { name: "secret", data_type: "blob", is_nullable: false },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearDataGridClipboardCopy();
  });

  it("复制文本型 BLOB 单元格时把 0x<hex> 还原为原始字符串", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["secret"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "abc", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(blobTable, ["id", "secret"], matrix, [1, "0x616263"]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [["abc"]] }));
    expect(copyToClipboard).toHaveBeenCalledWith("abc");
    // OS 剪贴板是文本，DBX 内部剪贴板仍保留原 hex，粘回 BLOB 时不重编码、不丢字节。
    expect(parseDataGridClipboard("abc")).toEqual([["0x616263"]]);
  });

  it("右键「复制单元格」对文本型 BLOB 直接写入原始字符串", async () => {
    const state = createExportState(blobTable, ["id", "secret"], undefined, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1);

    await state.copyCell();

    expect(copyToClipboard).toHaveBeenCalledWith("abc");
  });

  it("不可解码的 BLOB 保持 hex，非 MySQL 的二进制列不受影响", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["secret"], rows: [["0x00fffe"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "0x00fffe", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(blobTable, ["id", "secret"], matrix, [1, "0x00fffe"]);

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [["0x00fffe"]] }));

    const textMatrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["secret"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "0x616263", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const sqliteState = createExportState(blobTable, ["id", "secret"], textMatrix, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1, "sqlite");

    await expect(sqliteState.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenLastCalledWith(expect.objectContaining({ extractor: "raw", rows: [["0x616263"]] }));
  });

  it("copies text-like Oracle-family blobs as text, matching the grid preview", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["secret"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "abc", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(blobTable, ["id", "secret"], matrix, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1, "oracle");

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [["abc"]] }));
    expect(copyToClipboard).toHaveBeenCalledWith("abc");

    // The SQL extractor keeps the canonical hex even for a text-like blob, mirroring
    // the MySQL #12413 case: copy-as-INSERT must not decode bytes (#12679 review).
    const sqlMatrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["secret"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "INSERT INTO `test_blob` (`secret`) VALUES (0x616263);", mimeType: "application/sql", fileExtension: "sql", rowCount: 1, columnCount: 1 });
    const sqlState = createExportState(blobTable, ["id", "secret"], sqlMatrix, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1, "oracle");

    await expect(sqlState.copyWithExtractor("sql-inserts")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenLastCalledWith(expect.objectContaining({ extractor: "sql-inserts", rows: [[1, "0x616263"]] }));
  });

  it("copies text-like PostgreSQL bytea as text, matching the grid preview (#11987)", async () => {
    const byteaTable: DataGridTableMeta = {
      tableName: "test_bytea",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int4", is_nullable: false, is_primary_key: true },
        { name: "payload", data_type: "bytea", is_nullable: false },
      ],
    };
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [1], columns: ["payload"], rows: [["0x616263"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "abc", mimeType: "text/plain", fileExtension: "txt", rowCount: 1, columnCount: 1 });
    const state = createExportState(byteaTable, ["id", "payload"], matrix, [1, "0x616263"], undefined, undefined, [], DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS, false, undefined, false, 1, 1, "postgres");

    await expect(state.copyWithPreference("smart")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ extractor: "raw", rows: [["abc"]] }));
    expect(copyToClipboard).toHaveBeenCalledWith("abc");
  });

  it("copies HTML with both rich and plain clipboard flavors", async () => {
    const matrix: CellSelectionMatrix = { rowIndexes: [0], columnIndexes: [0], columns: ["name"], rows: [["Ada"]] };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({ text: "<table><tr><td>Ada</td></tr></table>", mimeType: "text/html", fileExtension: "html", rowCount: 1, columnCount: 1 });
    const state = createExportState(editableTable, ["name"], matrix, ["Ada"]);

    await expect(state.copyWithExtractor("html")).resolves.toBe(true);

    expect(copyRichTextToClipboard).toHaveBeenCalledWith("<table><tr><td>Ada</td></tr></table>", "<table><tr><td>Ada</td></tr></table>");
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  it("preserves per-cell spatialValues and spatialColumns when copying sql-inserts for SQL Server", async () => {
    const spatialTable: DataGridTableMeta = {
      tableName: "places",
      primaryKeys: ["id"],
      columns: [
        { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
        { name: "geo", data_type: "geometry", is_nullable: true },
      ],
    };
    const matrix: CellSelectionMatrix = {
      rowIndexes: [0, 1],
      columnIndexes: [0, 1],
      columns: ["id", "geo"],
      rows: [
        [1, "POINT (30 10)"],
        [2, "POINT (40 20)"],
      ],
    };
    vi.mocked(extractDataGridSelection).mockResolvedValueOnce({
      text: "INSERT INTO [places] ([id], [geo]) VALUES (1, geometry::STGeomFromText('POINT (30 10)', 3857)), (2, geometry::STGeomFromText('POINT (40 20)', 4326));",
      mimeType: "application/sql",
      fileExtension: "sql",
      rowCount: 2,
      columnCount: 2,
    });
    const state = createExportState(
      spatialTable,
      ["id", "geo"],
      matrix,
      undefined,
      undefined,
      [
        [1, "POINT (30 10)"],
        [2, "POINT (40 20)"],
      ],
      [],
      DEFAULT_DATA_GRID_EXTRACTOR_OPTIONS,
      false,
      undefined,
      false,
      undefined,
      undefined,
      "sqlserver",
      undefined,
      {
        spatialColumns: computed(() => [{ column_index: 1, srid: 0 }]),
        spatialValues: computed(() => [
          [null, 3857],
          [null, 4326],
        ]),
      },
    );

    await expect(state.copyWithExtractor("sql-inserts")).resolves.toBe(true);

    expect(extractDataGridSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        extractor: "sql-inserts",
        databaseType: "sqlserver",
        spatialColumns: [{ column_index: 1, srid: 0 }],
        spatialValues: [
          [null, 3857],
          [null, 4326],
        ],
      }),
    );
  });
});
