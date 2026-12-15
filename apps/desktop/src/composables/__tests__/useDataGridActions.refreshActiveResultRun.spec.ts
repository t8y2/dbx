import { computed } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resultSqlForGrid, tabularResultItems } from "@/lib/tabs/tabPresentation";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  getConfig: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveOpenTabsState: vi.fn(),
  clearDataGridPendingSnapshot: vi.fn(),
  clearDataGridPendingSnapshotsForTab: vi.fn(),
  toast: vi.fn(),
  tabResultSnapshots: new Map<string, unknown>(),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
  createI18n: () => ({ install: () => {}, global: { t: (key: string) => key, locale: { value: "en" } } }),
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  buildSortedQuerySql: vi.fn(),
  cancelQuery: mocks.cancelQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  executeMulti: mocks.executeMulti,
  executeMultiWithProgress: mocks.executeMultiWithProgress,
  executeQuery: mocks.executeQuery,
  getColumns: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  listIndexes: vi.fn(),
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: mocks.getConfig,
    recordConnectionLostError: vi.fn(),
    metadataGenerationFor: () => 0,
    lookupLocalCompletionTables: () => [],
    connectionIdentifierQuote: undefined,
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      autoCalculateTotalRows: false,
      pageSize: 100,
      continueOnErrorOnBatch: false,
      defaultAutoKeepResults: false,
      infiniteScroll: false,
      queryResultMaxRowsEnabled: false,
      queryResultMaxRows: 10_000,
      tableOpenPageSize: 100,
      generateSqlIncludeDatabaseName: false,
    },
  }),
}));

vi.mock("@/composables/useDataGridEditor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridEditor")>();
  return {
    ...actual,
    clearDataGridPendingSnapshot: vi.fn((cacheKey: string) => {
      mocks.clearDataGridPendingSnapshot(cacheKey);
      actual.clearDataGridPendingSnapshot(cacheKey);
    }),
    clearDataGridPendingSnapshotsForTab: vi.fn((tabId: string) => {
      mocks.clearDataGridPendingSnapshotsForTab(tabId);
      actual.clearDataGridPendingSnapshotsForTab(tabId);
    }),
  };
});

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tabs/tabResultCache")>();
  return {
    ...actual,
    writeTabResultSnapshot: vi.fn(async (key: string, snapshot: unknown) => {
      mocks.tabResultSnapshots.set(key, actual.decodeTabResultSnapshot(actual.encodeTabResultSnapshot(snapshot as Parameters<typeof actual.encodeTabResultSnapshot>[0])));
      return true;
    }),
    readTabResultSnapshot: vi.fn(async (key: string) => mocks.tabResultSnapshots.get(key)),
    deleteTabResultSnapshot: vi.fn(async (key: string) => {
      mocks.tabResultSnapshots.delete(key);
    }),
  };
});

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function resultOf(rows: unknown[][]) {
  return { columns: ["value"], rows, affected_rows: rows.length, execution_time_ms: 1 };
}

async function createAutoKeepTab() {
  const { useQueryStore } = await import("@/stores/queryStore");
  const store = useQueryStore();
  const tabId = store.createTab("mysql-1", "app", "Query");
  store.toggleResultAutoSave(tabId);
  const tab = () => store.tabs.find((item) => item.id === tabId)!;
  return { store, tabId, tab };
}

describe("useDataGridActions refreshActiveResultRun integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.executeMulti.mockReset();
    vi.unstubAllGlobals();
    mocks.tabResultSnapshots.clear();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.cancelQuery.mockResolvedValue(true);
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.getConfig.mockReturnValue({ id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", query_timeout_secs: 30 });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options: { sql: string }) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "multiple-statements" });
    mocks.executeMultiWithProgress.mockImplementation(async (connectionId: string, database: string, sql: string, onProgress: (progress: Record<string, unknown>) => void, schema: string | undefined, options: { executionId?: string } = {}) => {
      const results = await mocks.executeMulti(connectionId, database, sql, schema, options.executionId, options);
      const total = results.length;
      results.forEach((result: { statement_index?: number; execution_error?: boolean; execution_time_ms?: number; affected_rows?: number; error?: unknown }, index: number) => {
        const success = result.execution_error !== true;
        onProgress({
          executionId: options.executionId,
          statementIndex: result.statement_index ?? index,
          completed: index + 1,
          total,
          success,
          executionTimeMs: result.execution_time_ms,
          affectedRows: result.affected_rows,
          error: success ? undefined : result.error,
        });
      });
      return results;
    });
  });

  it.each([false, true])("keeps a MySQL comment as the result label on refresh (auto-keep: %s)", async (autoKeep) => {
    mocks.executeMulti
      .mockResolvedValueOnce([resultOf([[1]])])
      .mockResolvedValueOnce([resultOf([[2]])])
      .mockResolvedValueOnce([resultOf([[3]])])
      .mockResolvedValueOnce([resultOf([[4]])]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    if (autoKeep) store.toggleResultAutoSave(tabId);
    const tab = store.tabs.find((item) => item.id === tabId)!;
    const actions = useDataGridActions(computed(() => tab));
    const statement = "SELECT * FROM `source_rows`";
    const label = () => tabularResultItems(tab.result ? [tab.result] : undefined)[0]?.label;

    store.updateSql(tabId, `#测试\n${statement}`);
    await store.executeTabSql(tabId, statement, { sourceOffset: "#测试\n".length });
    expect(label()).toBe("测试");
    const runId = tab.activeResultRunId;

    store.updateSql(tabId, `#新名称\n${statement}`);
    await actions.onReloadData(tabId, resultSqlForGrid(tab), "", "", "", undefined, undefined, "refresh");
    expect(tab.result?.rows).toEqual([[2]]);
    expect(label()).toBe("测试");
    expect(tab.result).toMatchObject({ sourceLabelKind: "comment", sourceName: "source_rows", sourceQualifier: "app" });
    expect(tab.activeResultRunId).toBe(runId);

    await actions.onReloadData(tabId, resultSqlForGrid(tab), "", "", "", undefined, undefined, "auto-refresh");
    expect(tab.result?.rows).toEqual([[3]]);
    expect(label()).toBe("测试");

    await actions.onExecuteSql(tabId, tab.sql);
    expect(label()).toBe("新名称");
  });

  it("keeps each comment with its statement when refreshing a result group", async () => {
    const first = { ...resultOf([[1]]), statement_index: 0 };
    const second = { ...resultOf([[2]]), statement_index: 1 };
    mocks.executeMulti.mockResolvedValueOnce([first, second]).mockResolvedValueOnce([
      { ...second, rows: [[4]] },
      { ...first, rows: [[3]] },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    const actions = useDataGridActions(computed(() => tab));
    const statement = "SELECT * FROM `source_rows`";
    const selection = `${statement};\n#第二组\n${statement}`;
    store.updateSql(tabId, `#第一组\n${selection}`);
    await store.executeTabSql(tabId, selection, { sourceOffset: "#第一组\n".length });
    expect(tabularResultItems(tab.results).map(({ label }) => label)).toEqual(["第一组", "第二组"]);

    await actions.onReloadData(tabId, resultSqlForGrid(tab), "", "", "", undefined, undefined, "refresh");
    expect(tabularResultItems(tab.results).map(({ label, result }) => [label, result.rows])).toEqual([
      ["第二组", [[4]]],
      ["第一组", [[3]]],
    ]);
  });

  it("refreshes and auto-refreshes the active result run in place, while executions still add a run", async () => {
    mocks.executeMulti
      .mockResolvedValueOnce([resultOf([[1]])])
      .mockResolvedValueOnce([resultOf([[2]])])
      .mockResolvedValueOnce([resultOf([[3]])])
      .mockResolvedValueOnce([resultOf([[4]])])
      .mockResolvedValueOnce([resultOf([[5]])])
      .mockResolvedValueOnce([resultOf([[6]])])
      .mockResolvedValueOnce([resultOf([[7]])]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const { tabId, tab } = await createAutoKeepTab();
    const store = useQueryStore();
    const actions = useDataGridActions(computed(() => tab()));

    // Two explicit executions: two result runs (auto-keep semantics).
    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "#Values\nSELECT value FROM t");
    expect(tab().resultRuns).toHaveLength(2);
    const activeRunId = tab().activeResultRunId!;

    // Toolbar refresh goes through the same onReloadData path as DataGrid.
    await actions.onReloadData(tabId, "SELECT value FROM t", "", "", "", undefined, undefined, "refresh");
    expect(tab().resultRuns).toHaveLength(2);
    expect(tab().activeResultRunId).toBe(activeRunId);
    expect(tab().result?.rows).toEqual([[3]]);
    const manualRefreshRevision = tab().resultColumnWidthRevision;
    expect(manualRefreshRevision).toEqual(expect.any(String));

    // Auto-refresh reuses the same in-place path.
    await actions.onReloadData(tabId, "SELECT value FROM t", "", "", "", undefined, undefined, "auto-refresh");
    expect(tab().resultRuns).toHaveLength(2);
    expect(tab().activeResultRunId).toBe(activeRunId);
    expect(tab().result?.rows).toEqual([[4]]);
    const autoRefreshRevision = tab().resultColumnWidthRevision;
    expect(autoRefreshRevision).toEqual(expect.any(String));
    expect(autoRefreshRevision).not.toBe(manualRefreshRevision);

    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ sql, pagination }) => ({
      sqlToExecute: sql,
      pageSql: sql,
      pageLimit: pagination.limit,
      pageOffset: pagination.offset,
      useAgentResultSession: false,
    }));
    await actions.onPaginate(tabId, 1, 1, undefined, undefined, true);
    expect(tab().result?.rows).toEqual([[4], [5]]);
    expect(tab().result?.sourceLabel).toBe("Values");
    expect(tab().resultColumnWidthRevision).toBe(autoRefreshRevision);
    await actions.onPaginate(tabId, 2, 1);
    expect(tab().result?.rows).toEqual([[6]]);
    expect(tab().result?.sourceLabel).toBe("Values");
    expect(tab().resultColumnWidthRevision).toBe(autoRefreshRevision);
    expect(tab().activeResultRunId).toBe(activeRunId);

    // Run / Cmd+Enter is still an execution and adds a result run.
    await actions.onExecuteSql(tabId, "SELECT value FROM t");
    expect(tab().resultRuns).toHaveLength(3);
    expect(tab().result?.rows).toEqual([[7]]);
    expect(tab().result?.sourceLabel).toBe("app.t");
  });

  it("clears cached pending snapshots for every replaced result set when refreshing a multi-result query (#16677)", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]]), resultOf([[2]])]).mockResolvedValueOnce([resultOf([[10]]), resultOf([[20]])]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const { resultGridInstanceKey } = await import("@/lib/tabs/tabPresentation");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const tab = () => store.tabs.find((item) => item.id === tabId)!;
    const actions = useDataGridActions(computed(() => tab()));

    await store.executeCurrentSql("SELECT 1; SELECT 2");
    expect(tab().results).toHaveLength(2);
    store.setActiveResultIndex(tabId, 1);
    const firstResultKey = resultGridInstanceKey({ ...tab(), activeResultIndex: 0 });
    const secondResultKey = resultGridInstanceKey({ ...tab(), activeResultIndex: 1 });
    mocks.clearDataGridPendingSnapshot.mockClear();

    await actions.onReloadData(tabId, "SELECT 2", "", "", "", undefined, undefined, "refresh");

    expect(mocks.clearDataGridPendingSnapshot).toHaveBeenCalledWith(firstResultKey);
    expect(mocks.clearDataGridPendingSnapshot).toHaveBeenCalledWith(secondResultKey);
  });

  it("guards whole-group manual refresh and skips auto-refresh when a non-active result carries a real cached draft", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]]), resultOf([[2]])]).mockResolvedValueOnce([resultOf([[10]]), resultOf([[20]])]);
    const { ref } = await import("vue");
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useDataGridActions } = await import("@/composables/useDataGridActions");
    const { clearDataGridPendingSnapshotsForTab, dataGridPendingChangesState, useDataGridEditor } = await import("@/composables/useDataGridEditor");
    const { resultGridInstanceKey } = await import("@/lib/tabs/tabPresentation");
    const { tabResultGroupPendingChangesState } = await import("@/lib/dataGrid/dataGridPendingChanges");
    const store = useQueryStore();
    const tabId = store.createTab("mysql-1", "app", "Query");
    const tab = () => store.tabs.find((item) => item.id === tabId)!;

    let decision: "proceed" | "cancelled" | "busy" = "cancelled";
    const confirmReplacePendingResultChanges = vi.fn(async (candidateTab, options?: { allowPrompt?: boolean }) => {
      const state = tabResultGroupPendingChangesState(candidateTab);
      if (options?.allowPrompt === false) return state ? "busy" : "proceed";
      return state === "pending" ? decision : state === "saving" ? "busy" : "proceed";
    });
    const actions = useDataGridActions(
      computed(() => tab()),
      { confirmReplacePendingResultChanges },
    );

    try {
      await store.executeCurrentSql("SELECT 1; SELECT 2");
      expect(tab().results).toHaveLength(2);
      const firstResultKey = resultGridInstanceKey({ ...tab(), activeResultIndex: 0 });
      const secondResultKey = resultGridInstanceKey({ ...tab(), activeResultIndex: 1 });

      // Stage a genuine uncommitted edit in Result 0 and cache it as if switching away to Result 1.
      const firstResultEditor = useDataGridEditor({
        result: computed(() => tab().results![0]!),
        editable: computed(() => true),
        tableMeta: computed(() => ({
          tableName: "t1",
          columns: [{ name: "value", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }],
          primaryKeys: ["value"],
        })),
        connectionId: computed(() => "mysql-1"),
        database: computed(() => "app"),
        databaseType: computed(() => "mysql"),
        context: computed(() => "results" as const),
        cacheKey: computed(() => firstResultKey),
        tabId: computed(() => tabId),
        resultViewGeneration: computed(() => tab().resultViewGeneration),
        sql: computed(() => "SELECT 1"),
        searchText: ref(""),
        whereFilterInput: ref(""),
        orderByInput: ref(""),
        pageSize: ref(100),
        currentPage: ref(1),
        scrollerRef: ref(null),
        getRowItem: (rowId: number) => ({
          id: rowId,
          sourceIndex: rowId,
          data: tab().results![0]!.rows[rowId] ?? [],
          isNew: false,
          isDeleted: false,
          isDirtyCol: [false],
          status: "clean",
        }),
        onExecuteSql: computed(() => undefined),
        emit: vi.fn(),
      });
      firstResultEditor.startEdit(0, 0);
      firstResultEditor.editValue.value = "99";
      firstResultEditor.commitEdit();
      firstResultEditor.savePendingSnapshot(true, true);

      store.setActiveResultIndex(tabId, 1);
      expect(dataGridPendingChangesState(firstResultKey, tabId, tab().resultViewGeneration)).toBe("pending");
      mocks.executeMulti.mockClear();
      mocks.clearDataGridPendingSnapshot.mockClear();

      // Auto-refresh must skip without prompting or clearing the cached draft in Result 0.
      await actions.onReloadData(tabId, "SELECT 2", "", "", "", undefined, undefined, "auto-refresh");
      expect(confirmReplacePendingResultChanges).toHaveBeenLastCalledWith(tab(), { allowPrompt: false });
      expect(mocks.executeMulti).not.toHaveBeenCalled();
      expect(mocks.clearDataGridPendingSnapshot).not.toHaveBeenCalled();
      expect(dataGridPendingChangesState(firstResultKey, tabId, tab().resultViewGeneration)).toBe("pending");

      // Cancelling manual refresh must also preserve Result 0's cached draft.
      decision = "cancelled";
      await actions.onReloadData(tabId, "SELECT 2", "", "", "", undefined, undefined, "refresh");
      expect(confirmReplacePendingResultChanges).toHaveBeenLastCalledWith(tab(), { allowPrompt: true });
      expect(mocks.executeMulti).not.toHaveBeenCalled();
      expect(mocks.clearDataGridPendingSnapshot).not.toHaveBeenCalled();
      expect(dataGridPendingChangesState(firstResultKey, tabId, tab().resultViewGeneration)).toBe("pending");

      // Confirming manual refresh replaces the whole result group and clears both snapshots.
      decision = "proceed";
      await actions.onReloadData(tabId, "SELECT 2", "", "", "", undefined, undefined, "refresh");
      expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
      expect(mocks.clearDataGridPendingSnapshot).toHaveBeenCalledWith(firstResultKey);
      expect(mocks.clearDataGridPendingSnapshot).toHaveBeenCalledWith(secondResultKey);
      expect(dataGridPendingChangesState(firstResultKey, tabId, tab().resultViewGeneration)).toBeUndefined();
      expect(tab().results?.map((item) => item.rows)).toEqual([[[10]], [[20]]]);
    } finally {
      clearDataGridPendingSnapshotsForTab(tabId);
    }
  });
});
