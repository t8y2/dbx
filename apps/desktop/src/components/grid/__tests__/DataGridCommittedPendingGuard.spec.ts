// @vitest-environment happy-dom

import { computed, createApp, defineComponent, h, KeepAlive, markRaw, nextTick, ref, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ColumnInfo, ConnectionConfig, QueryResult, QueryTab } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";

const apiMocks = vi.hoisted(() => ({
  prepareDataGridSave: vi.fn(),
  executeBatch: vi.fn(),
  executeInTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  executeQuery: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  analyzeEditableQueryEditability: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  cancelQuery: vi.fn(),
  closeQuerySession: vi.fn(),
  closeClientConnectionSession: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    prepareDataGridSave: apiMocks.prepareDataGridSave,
    executeBatch: apiMocks.executeBatch,
    executeInTransaction: apiMocks.executeInTransaction,
    executeInManualTransaction: apiMocks.executeInManualTransaction,
    executeQuery: apiMocks.executeQuery,
    executeMultiWithProgress: apiMocks.executeMultiWithProgress,
    analyzeEditableQueryEditability: apiMocks.analyzeEditableQueryEditability,
    prepareQueryPaginationExecutionPlan: apiMocks.prepareQueryPaginationExecutionPlan,
    cancelQuery: apiMocks.cancelQuery,
    closeQuerySession: apiMocks.closeQuerySession,
    closeClientConnectionSession: apiMocks.closeClientConnectionSession,
    saveEditorSettings: vi.fn().mockResolvedValue(undefined),
    saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
    saveHistory: vi.fn().mockResolvedValue(undefined),
    getTablePartitionStatus: vi.fn().mockResolvedValue(null),
    listObjectStatistics: vi.fn().mockResolvedValue([]),
    getTableComment: vi.fn().mockResolvedValue(null),
    buildDataGridContextFilterCondition: vi.fn().mockResolvedValue(null),
    buildTableSelectSql: vi.fn().mockResolvedValue("SELECT id, name FROM users"),
    unlockConnectionWrites: vi.fn(),
    lockConnectionWrites: vi.fn(),
    connectionWriteUnlockState: vi.fn().mockResolvedValue(0),
  };
});

vi.mock("vue-virtual-scroller", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    RecycleScroller: defineComponent({
      props: {
        items: {
          type: Array as PropType<unknown[]>,
          default: () => [],
        },
      },
      setup(props, { attrs, slots }) {
        return () =>
          h(
            "div",
            attrs,
            props.items.map((item) => slots.default?.({ item })),
          );
      },
    }),
  };
});

vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      hasUserSizedColumns: ref(false),
      renderedColumnWidths: ref([100, 160]),
      totalWidth: ref(260),
      columnVars: ref({ "--total-w": "260px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { clearDataGridPendingSnapshotsForTab, dataGridPendingChangesState } from "@/composables/useDataGridEditor";
import { useDataGridActions } from "@/composables/useDataGridActions";
import { useSqlExecution } from "@/composables/useSqlExecution";
import type { DataGridReloadIntent } from "@/lib/dataGrid/dataGridToolbar";
import { resultGridCacheKey, resultGridInstanceKey, resultSqlForGrid } from "@/lib/tabs/tabPresentation";
import { useConnectionStore } from "@/stores/connectionStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement; tabId: string }> = [];

function createResult(rows: QueryResult["rows"]): QueryResult {
  return markRaw<QueryResult>({
    columns: ["id", "name"],
    rows,
    affected_rows: rows.length,
    execution_time_ms: 1,
  });
}

function mountResultGridWithExecution(options: { keepAlive?: boolean; tabId?: string } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "canvas",
    dataGridMultiRowTranspose: false,
    dataGridHideNullColumns: false,
    dataGridStripedRows: true,
    dataGridQuickEntry: false,
    dataGridCellDetailDialogDefault: false,
    cellDetailPanelLayout: "right",
  });

  const tabId = options.tabId ?? "query-tab-16677";
  const initialResult = createResult([
    [1, "Alice"],
    [2, "Bob"],
  ]);
  const tab = ref<QueryTab>({
    id: tabId,
    title: "Query 1",
    connectionId: "conn-1",
    database: "app",
    sql: "SELECT id, name FROM users",
    mode: "query",
    result: initialResult,
    results: [initialResult],
    activeResultIndex: 0,
    resultGridRevision: "rev-1",
    resultViewGeneration: "gen-1",
    isExecuting: false,
    isExplaining: false,
  });
  const connection: ConnectionConfig = {
    id: "conn-1",
    name: "MySQL",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "app",
  };
  const queryStore = useQueryStore();
  queryStore.tabs.push(tab.value);
  vi.spyOn(useConnectionStore(), "getConfig").mockReturnValue(connection);
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);
  const executeCurrentSql = vi.spyOn(queryStore, "executeCurrentSql").mockResolvedValue(undefined);

  const columns: ColumnInfo[] = [
    { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
    { name: "name", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
  ];

  const visible = ref(true);
  const result = ref<QueryResult>(initialResult);
  const grid = ref<{
    hasPendingChanges: boolean;
    onToolbarCommit: () => Promise<void>;
  }>();
  const gridKey = computed(() => resultGridInstanceKey(tab.value));
  const reloadEmitted = vi.fn(() => {
    // Query-result commit triggers an in-place reload that replaces rows while
    // keeping the same resultGridRevision / pendingStateKey.
    const reloaded = createResult(result.value.rows.map((row) => [...row]));
    result.value = reloaded;
    tab.value.result = reloaded;
    tab.value.results = [reloaded];
  });

  const GridWrapper = defineComponent({
    setup() {
      return () =>
        h(DataGrid, {
          ref: grid,
          result: result.value,
          sql: tab.value.sql,
          databaseType: "mysql",
          context: "results",
          editable: true,
          sourceColumns: ["id", "name"],
          connectionId: "conn-1",
          database: "app",
          tabId,
          cacheKey: `${tabId}-current-0`,
          pendingStateKey: gridKey.value,
          viewGeneration: tab.value.resultViewGeneration,
          tableMeta: { tableName: "users", columns, primaryKeys: ["id"] },
          onReload: reloadEmitted,
        });
    },
  });

  let execution!: ReturnType<typeof useSqlExecution>;
  const host = document.createElement("div");
  document.body.append(host);
  const Root = defineComponent({
    setup() {
      execution = useSqlExecution({
        activeTab: computed(() => tab.value),
        activeConnection: computed(() => connection),
        executableSql: computed(() => tab.value.sql),
        activeOutputView: ref("result"),
      });
      return () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () => (options.keepAlive ? h(KeepAlive, null, { default: () => (visible.value ? h(GridWrapper) : null) }) : visible.value ? h(GridWrapper) : null),
          },
        );
    },
  });

  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  settingsStore.updateEditorSettings({ dataGridRenderMode: "dom" });
  mountedApps.push({ app, host, tabId });
  return { app, host, tab, visible, result, grid, gridKey, execution, executeCurrentSql, reloadEmitted };
}

async function settle() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function gridRoot(host: HTMLElement): HTMLElement {
  const root = host.querySelector<HTMLElement>("[data-grid-root]");
  if (!root) throw new Error("Data grid root not found");
  return root;
}

function cellElement(host: HTMLElement, rowIndex: number, visibleColIndex: number): HTMLElement {
  const cell = host.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"] [data-visible-col-index="${visibleColIndex}"]`);
  if (!cell) throw new Error(`Cell not found: (${rowIndex}, ${visibleColIndex})`);
  return cell;
}

async function openInlineEditor(host: HTMLElement, rowIndex: number, visibleColIndex: number): Promise<HTMLInputElement | HTMLTextAreaElement> {
  const cell = cellElement(host, rowIndex, visibleColIndex);
  cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  await settle();
  gridRoot(host).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
  await settle();
  const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(".cell-edit-input");
  if (!input) throw new Error("Cell editor did not open");
  return input;
}

describe("DataGrid committed changes and query execution guard (#16677)", () => {
  beforeEach(() => {
    apiMocks.prepareDataGridSave.mockReset().mockResolvedValue({
      statements: ["UPDATE users SET name='Alice-Saved' WHERE id=1"],
      rollbackStatements: [],
    });
    apiMocks.executeBatch.mockReset().mockResolvedValue({ affected_rows: 1 });
    apiMocks.executeInTransaction.mockReset().mockResolvedValue({ affected_rows: 1 });
    apiMocks.executeMultiWithProgress.mockReset();
    apiMocks.analyzeEditableQueryEditability.mockReset().mockResolvedValue({ editable: false, reason: "multiple-statements" });
    apiMocks.prepareQueryPaginationExecutionPlan.mockReset().mockImplementation(async (options: { sql: string }) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    apiMocks.cancelQuery.mockReset().mockResolvedValue(true);
    apiMocks.closeQuerySession.mockReset().mockResolvedValue(undefined);
    apiMocks.closeClientConnectionSession.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    while (mountedApps.length > 0) {
      const mounted = mountedApps.pop()!;
      mounted.app.unmount();
      mounted.host.remove();
      clearDataGridPendingSnapshotsForTab(mounted.tabId);
    }
    vi.restoreAllMocks();
  });

  it("does not prompt uncommitted changes after editing, scrolling while editing, and committing", async () => {
    vi.useFakeTimers();
    try {
      const { host, grid, gridKey, execution, executeCurrentSql } = mountResultGridWithExecution({ tabId: "query-tab-scroll-commit" });
      await settle();

      // Open inline cell editor and type a new value.
      const input = await openInlineEditor(host, 0, 1);
      input.value = "Alice-Saved";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      // Trigger a scroll snapshot while the cell editor is still open.
      const scroller = host.querySelector<HTMLElement>("[data-grid-root] .overflow-auto") ?? host.querySelector<HTMLElement>("[data-grid-root] [tabindex]");
      if (scroller) {
        scroller.scrollTop = 20;
        scroller.dispatchEvent(new Event("scroll"));
      }
      vi.advanceTimersByTime(150);
      await settle();

      // Finish the inline edit and commit via the toolbar save path.
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();
      expect(grid.value?.hasPendingChanges).toBe(true);

      await grid.value?.onToolbarCommit();
      vi.advanceTimersByTime(150);
      await settle();

      expect(grid.value?.hasPendingChanges).toBe(false);
      expect(dataGridPendingChangesState(gridKey.value, "query-tab-scroll-commit", "gen-1")).toBeUndefined();

      // Re-executing the query must run directly without popping the uncommitted dialog.
      await execution.tryExecute();
      expect(execution.showResultChangesDialog.value).toBe(false);
      expect(executeCurrentSql).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not prompt uncommitted changes after KeepAlive tab switch and commit", async () => {
    const { host, visible, grid, gridKey, execution, executeCurrentSql } = mountResultGridWithExecution({
      keepAlive: true,
      tabId: "query-tab-keepalive-commit",
    });
    await settle();

    const input = await openInlineEditor(host, 0, 1);
    input.value = "Alice-Saved";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();

    // Leave the tab (KeepAlive deactivates and snapshots the pending change), then come back.
    window.dispatchEvent(new CustomEvent("dbx:before-tab-switch", { detail: { fromTabId: "query-tab-keepalive-commit", tabId: "other-tab" } }));
    visible.value = false;
    await settle();
    expect(dataGridPendingChangesState(gridKey.value, "query-tab-keepalive-commit", "gen-1")).toBe("pending");

    visible.value = true;
    await settle();
    await grid.value?.onToolbarCommit();
    await settle();

    expect(grid.value?.hasPendingChanges).toBe(false);
    expect(dataGridPendingChangesState(gridKey.value, "query-tab-keepalive-commit", "gen-1")).toBeUndefined();

    await execution.tryExecute();
    expect(execution.showResultChangesDialog.value).toBe(false);
    expect(executeCurrentSql).toHaveBeenCalledOnce();
  });

  it("still prompts when real uncommitted changes remain on an unmounted grid", async () => {
    const { host, visible, execution, executeCurrentSql } = mountResultGridWithExecution({
      keepAlive: false,
      tabId: "query-tab-unmounted-dirty",
    });
    await settle();

    const input = await openInlineEditor(host, 0, 1);
    input.value = "Alice-Unsaved";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();

    // Unmount the result grid (e.g. switched to Summary view) without committing.
    visible.value = false;
    await settle();

    const running = execution.tryExecute();
    await vi.waitFor(() => expect(execution.showResultChangesDialog.value).toBe(true));
    expect(executeCurrentSql).not.toHaveBeenCalled();

    execution.onResultChangesConfirm(false);
    expect(await running).toMatchObject({ status: "not-started", reason: "cancelled" });
  });

  it("clears detail-editor pending draft after applying a generated value and committing", async () => {
    const { host, grid, gridKey, execution, executeCurrentSql } = mountResultGridWithExecution({
      tabId: "query-tab-detail-generated-commit",
    });
    await settle();

    // Open Cell Details from the cell context menu and switch to Value Editor.
    cellElement(host, 0, 1).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await settle();
    const openDetailsBtn = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((btn) => btn.textContent?.includes("Open Cell Details"));
    expect(openDetailsBtn).toBeDefined();
    openDetailsBtn!.click();
    await settle();

    const valueEditorTab = [...host.querySelectorAll<HTMLButtonElement>("[role='tab']")].find((btn) => btn.textContent?.includes("Value Editor"));
    expect(valueEditorTab).toBeDefined();
    valueEditorTab!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    valueEditorTab!.click();
    await settle();

    const generateTrigger = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Generate"));
    expect(generateTrigger).toBeDefined();
    generateTrigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    generateTrigger!.click();
    await settle();

    const uuidOption = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((item) => item.textContent?.includes("UUID v4"));
    expect(uuidOption).toBeDefined();
    uuidOption!.click();
    await settle();

    expect(grid.value?.hasPendingChanges).toBe(true);
    await grid.value?.onToolbarCommit();
    await settle();

    expect(grid.value?.hasPendingChanges).toBe(false);
    expect(dataGridPendingChangesState(gridKey.value, "query-tab-detail-generated-commit", "gen-1")).toBeUndefined();

    await execution.tryExecute();
    expect(execution.showResultChangesDialog.value).toBe(false);
    expect(executeCurrentSql).toHaveBeenCalledOnce();
  });

  function mountMultiResultGridWithReloadActions(tabId: string) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({
      dataGridRenderMode: "canvas",
      dataGridMultiRowTranspose: false,
      dataGridHideNullColumns: false,
      dataGridStripedRows: true,
      dataGridQuickEntry: false,
      dataGridCellDetailDialogDefault: false,
      cellDetailPanelLayout: "right",
    });

    const firstResult = createResult([
      [1, "Alice"],
      [2, "Bob"],
    ]);
    const secondResult = createResult([[10, "Order-1"]]);
    const multiSql = "SELECT id, name FROM users; SELECT id, name FROM orders";
    const connection: ConnectionConfig = {
      id: "conn-1",
      name: "MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "app",
    };
    const queryStore = useQueryStore();
    const tab = ref<QueryTab>({
      id: tabId,
      title: "Query Multi",
      connectionId: "conn-1",
      database: "app",
      sql: multiSql,
      lastExecutedSql: multiSql,
      resultBaseSql: multiSql,
      mode: "query",
      result: firstResult,
      results: [firstResult, secondResult],
      activeResultIndex: 0,
      resultGridRevision: "rev-1",
      resultViewGeneration: "gen-1",
      isExecuting: false,
      isExplaining: false,
    });
    queryStore.tabs.push(tab.value);
    const connectionStore = useConnectionStore();
    vi.spyOn(connectionStore, "getConfig").mockReturnValue(connection);
    vi.spyOn(connectionStore, "ensureConnected").mockResolvedValue(undefined);
    vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);

    const columns: ColumnInfo[] = [
      { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
      { name: "name", data_type: "varchar", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
    ];

    const grid = ref<{
      hasPendingChanges: boolean;
      isSaving: boolean;
      onToolbarRefresh: () => Promise<void>;
      onToolbarCommit: () => Promise<void>;
    }>();
    let execution!: ReturnType<typeof useSqlExecution>;
    let actions!: ReturnType<typeof useDataGridActions>;

    const host = document.createElement("div");
    document.body.append(host);
    const Root = defineComponent({
      setup() {
        const activeTab = computed(() => queryStore.tabs.find((candidate) => candidate.id === tabId));
        execution = useSqlExecution({
          activeTab,
          activeConnection: computed(() => connection),
          executableSql: computed(() => activeTab.value?.sql ?? ""),
          activeOutputView: ref("result"),
        });
        actions = useDataGridActions(activeTab, {
          confirmReplacePendingResultChanges: execution.confirmReplaceResultGroupChanges,
        });
        return () => {
          const current = activeTab.value;
          if (!current?.result) return null;
          const instanceKey = resultGridInstanceKey(current);
          return h(
            TooltipProvider,
            { delayDuration: 0 },
            {
              default: () =>
                h(DataGrid, {
                  key: instanceKey,
                  ref: grid,
                  result: current.result!,
                  sql: resultSqlForGrid(current),
                  loading: current.isExecuting,
                  databaseType: "mysql",
                  context: "results",
                  editable: true,
                  sourceColumns: ["id", "name"],
                  connectionId: "conn-1",
                  database: "app",
                  tabId,
                  cacheKey: resultGridCacheKey(current),
                  pendingStateKey: instanceKey,
                  viewGeneration: current.resultViewGeneration,
                  tableMeta: { tableName: current.activeResultIndex === 1 ? "orders" : "users", columns, primaryKeys: ["id"] },
                  onReload: (sql?: string, searchText?: string, whereInput?: string, orderBy?: string, limit?: number, offset?: number, intent?: DataGridReloadIntent) => actions.onReloadData(tabId, sql, searchText, whereInput, orderBy, limit, offset, intent),
                }),
            },
          );
        };
      },
    });

    const app = createApp(Root);
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    settingsStore.updateEditorSettings({ dataGridRenderMode: "dom" });
    mountedApps.push({ app, host, tabId });
    const currentTab = () => queryStore.tabs.find((candidate) => candidate.id === tabId)!;
    return { host, queryStore, currentTab, grid, execution, actions };
  }

  async function enableToolbarAutoRefresh(host: HTMLElement, intervalText = "5s") {
    const trigger = host.querySelector<HTMLButtonElement>('[data-toolbar-action="autoRefresh"]');
    expect(trigger).not.toBeNull();
    trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    trigger!.click();
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    const option = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes(intervalText));
    expect(option).toBeDefined();
    option!.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    option!.click();
    await vi.advanceTimersByTimeAsync(20);
    await settle();
    expect(trigger!.getAttribute("aria-pressed")).toBe("true");
  }

  it("guards multi-result manual refresh when a non-active result holds a real uncommitted draft", async () => {
    const tabId = "query-tab-multi-manual-refresh-guard";
    apiMocks.executeMultiWithProgress.mockImplementation(async () => [
      createResult([
        [1, "Alice-Refreshed"],
        [2, "Bob"],
      ]),
      createResult([[10, "Order-1-Refreshed"]]),
    ]);
    const { host, queryStore, currentTab, grid, execution } = mountMultiResultGridWithReloadActions(tabId);
    await settle();

    // Edit a real cell in Result 0 without committing.
    const input = await openInlineEditor(host, 0, 1);
    input.value = "Alice-Draft";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(grid.value?.hasPendingChanges).toBe(true);

    const firstResultKey = resultGridInstanceKey({ ...currentTab(), activeResultIndex: 0 });
    const secondResultKey = resultGridInstanceKey({ ...currentTab(), activeResultIndex: 1 });

    // Switch to Result 1; Result 0's real draft is cached in the pending snapshot.
    queryStore.setActiveResultIndex(tabId, 1);
    await settle();
    expect(grid.value?.hasPendingChanges).toBe(false);
    expect(dataGridPendingChangesState(firstResultKey, tabId, currentTab().resultViewGeneration)).toBe("pending");

    // Manual refresh from Result 1 must prompt via the whole-group guard instead of replacing immediately.
    void grid.value?.onToolbarRefresh();
    await vi.waitFor(() => expect(execution.showResultChangesDialog.value).toBe(true));
    expect(apiMocks.executeMultiWithProgress).not.toHaveBeenCalled();
    expect(host.querySelector(".animate-spin")).toBeNull();

    // Cancelling preserves Result 0's real draft and leaves Result 1 interactive without a stuck overlay.
    execution.onResultChangesConfirm(false);
    await settle();
    expect(apiMocks.executeMultiWithProgress).not.toHaveBeenCalled();
    expect(host.querySelector(".animate-spin")).toBeNull();
    expect(dataGridPendingChangesState(firstResultKey, tabId, currentTab().resultViewGeneration)).toBe("pending");

    queryStore.setActiveResultIndex(tabId, 0);
    await settle();
    expect(grid.value?.hasPendingChanges).toBe(true);
    expect(cellElement(host, 0, 1).textContent).toContain("Alice-Draft");

    // Switch back to Result 1 and confirm the discard prompt: whole-group refresh runs and clears stale drafts.
    queryStore.setActiveResultIndex(tabId, 1);
    await settle();
    void grid.value?.onToolbarRefresh();
    await vi.waitFor(() => expect(execution.showResultChangesDialog.value).toBe(true));
    execution.onResultChangesConfirm(true);
    await vi.waitFor(() => expect(apiMocks.executeMultiWithProgress).toHaveBeenCalledTimes(1));
    await settle();

    expect(cellElement(host, 0, 1).textContent).toContain("Order-1-Refreshed");
    expect(dataGridPendingChangesState(firstResultKey, tabId, currentTab().resultViewGeneration)).toBeUndefined();
    expect(dataGridPendingChangesState(secondResultKey, tabId, currentTab().resultViewGeneration)).toBeUndefined();

    queryStore.setActiveResultIndex(tabId, 0);
    await settle();
    expect(grid.value?.hasPendingChanges).toBe(false);
    expect(cellElement(host, 0, 1).textContent).toContain("Alice-Refreshed");
  });

  it("skips multi-result auto-refresh when a non-active result has a draft or active save, and refreshes cleanly after commit", async () => {
    vi.useFakeTimers();
    try {
      const tabId = "query-tab-multi-auto-refresh-guard";
      let refreshCount = 0;
      apiMocks.executeMultiWithProgress.mockImplementation(async () => {
        refreshCount += 1;
        return [
          createResult([
            [1, `Alice-Server-${refreshCount}`],
            [2, "Bob"],
          ]),
          createResult([[10, `Order-Server-${refreshCount}`]]),
        ];
      });
      const { host, queryStore, currentTab, grid, execution, actions } = mountMultiResultGridWithReloadActions(tabId);
      await settle();

      // Create a real uncommitted draft in Result 0 and switch to Result 1.
      const input = await openInlineEditor(host, 0, 1);
      input.value = "Alice-Draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();

      const firstResultKey = resultGridInstanceKey({ ...currentTab(), activeResultIndex: 0 });
      queryStore.setActiveResultIndex(tabId, 1);
      await settle();

      // Enable real toolbar auto-refresh on Result 1 and let multiple ticks fire.
      await enableToolbarAutoRefresh(host, "5s");
      await vi.advanceTimersByTimeAsync(15_000);
      await settle();
      // Also exercise the direct onReloadData("auto-refresh") path.
      await actions.onReloadData(tabId, resultSqlForGrid(currentTab()), "", "", "", undefined, undefined, "auto-refresh");
      await settle();

      expect(apiMocks.executeMultiWithProgress).not.toHaveBeenCalled();
      expect(execution.showResultChangesDialog.value).toBe(false);
      expect(host.querySelector(".animate-spin")).toBeNull();
      expect(dataGridPendingChangesState(firstResultKey, tabId, currentTab().resultViewGeneration)).toBe("pending");

      // Switch back to Result 0: draft must remain intact, then start an in-flight save.
      queryStore.setActiveResultIndex(tabId, 0);
      await settle();
      expect(grid.value?.hasPendingChanges).toBe(true);
      expect(cellElement(host, 0, 1).textContent).toContain("Alice-Draft");

      let finishSave!: (result: { affected_rows: number }) => void;
      apiMocks.executeBatch.mockImplementationOnce(
        () =>
          new Promise<{ affected_rows: number }>((resolve) => {
            finishSave = resolve;
          }),
      );
      const commitPromise = grid.value!.onToolbarCommit();
      await vi.waitFor(() => expect(apiMocks.executeBatch).toHaveBeenCalledTimes(1));

      // Switch to Result 1 while Result 0's save is still in flight.
      queryStore.setActiveResultIndex(tabId, 1);
      await settle();
      expect(dataGridPendingChangesState(firstResultKey, tabId, currentTab().resultViewGeneration)).toBe("saving");

      await actions.onReloadData(tabId, resultSqlForGrid(currentTab()), "", "", "", undefined, undefined, "auto-refresh");
      await actions.onReloadData(tabId, resultSqlForGrid(currentTab()), "", "", "", undefined, undefined, "refresh");
      await settle();
      expect(apiMocks.executeMultiWithProgress).not.toHaveBeenCalled();
      expect(execution.showResultChangesDialog.value).toBe(false);

      // Finish the save; once committed, switching to Result 1 refreshes without a false prompt.
      finishSave({ affected_rows: 1 });
      await commitPromise;
      await settle();
      apiMocks.executeMultiWithProgress.mockClear();

      expect(dataGridPendingChangesState(firstResultKey, tabId, currentTab().resultViewGeneration)).toBeUndefined();
      expect(grid.value?.isSaving).toBe(false);
      await grid.value?.onToolbarRefresh();
      await vi.advanceTimersByTimeAsync(0);
      await settle();
      expect(apiMocks.executeMultiWithProgress).toHaveBeenCalledTimes(1);
      expect(execution.showResultChangesDialog.value).toBe(false);

      // Auto-refresh on Result 1 also runs cleanly once Result 0 has no pending draft.
      await enableToolbarAutoRefresh(host, "5s");
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      expect(apiMocks.executeMultiWithProgress).toHaveBeenCalledTimes(2);
      expect(execution.showResultChangesDialog.value).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
