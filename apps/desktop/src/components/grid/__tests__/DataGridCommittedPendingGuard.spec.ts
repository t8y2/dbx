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
import { useSqlExecution } from "@/composables/useSqlExecution";
import { resultGridInstanceKey } from "@/lib/tabs/tabPresentation";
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
});
