import { computed, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryResult } from "@/types/database";
import { useDataGridExport, type DataGridExportSheet } from "@/composables/useDataGridExport";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  prompt: vi.fn(),
  notify: vi.fn(),
  exportXlsx: vi.fn(),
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
}));

function makeResult(overrides: Partial<QueryResult> = {}): QueryResult {
  return { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, has_more: false, page_has_more: false, ...overrides };
}

function setupSheets(results: QueryResult[], overrides: Partial<Parameters<typeof useDataGridExport>[0]> = {}) {
  const sheets = ref<DataGridExportSheet[]>(results.map((result, index) => ({ sheetName: `Result ${index + 1}`, result })));
  const activeResult = ref<QueryResult>(results[0]!);
  const fullExportResult = vi.fn(async () => activeResult.value);
  const options = {
    columns: computed(() => ["id"]),
    displayItems: computed(() => []),
    sql: computed(() => ""),
    tableMeta: computed(() => undefined),
    databaseType: computed(() => "sqlserver" as const),
    connectionId: computed(() => "original"),
    database: computed(() => "db"),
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
    ...overrides,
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

  it("explains why a truncated ambiguous result cannot be exported in full", async () => {
    const captureQueryResultExportRequest = vi.fn();
    const { exportApi, fullExportResult } = setupSheets([truncatedAmbiguous], {
      hasCompleteLocalResult: computed(() => false),
      queryResultExportRequest: vi.fn(),
      captureQueryResultExportRequest,
    });
    await exportApi.exportCsv();
    expect(captureQueryResultExportRequest).not.toHaveBeenCalled();
    expect(fullExportResult).not.toHaveBeenCalled();
    expect(mocks.prompt).not.toHaveBeenCalled();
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
