// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, ref, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ColumnInfo, ConnectionConfig, QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";

const apiMocks = vi.hoisted(() => ({
  prepareDataGridSave: vi.fn(),
  executeBatch: vi.fn(),
  executeInTransaction: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  executeQuery: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    prepareDataGridSave: apiMocks.prepareDataGridSave,
    executeBatch: apiMocks.executeBatch,
    executeInTransaction: apiMocks.executeInTransaction,
    beginManualTransaction: apiMocks.beginManualTransaction,
    commitManualTransaction: apiMocks.commitManualTransaction,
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

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: apiMocks.toast }),
}));

vi.mock("vue-virtual-scroller", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    RecycleScroller: defineComponent({
      props: { items: { type: Array as PropType<unknown[]>, default: () => [] } },
      setup(props, { attrs, slots }) {
        return () =>
          h(
            "div",
            attrs,
            props.items.map((item, index) => slots.default?.({ item, index })),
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
import { clearDataGridPendingSnapshotsForTab } from "@/composables/useDataGridEditor";
import { clearAllDataGridSavedRevertHistory } from "@/lib/dataGrid/dataGridSavedRevertHistory";
import { useConnectionStore } from "@/stores/connectionStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement; tabId: string }> = [];

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

function mountGrid(options: { primaryKeys?: string[]; tabId?: string; previewDialog?: boolean; toolbarLayout?: "single" | "split" } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "dom",
    dataGridQuickEntry: false,
    dataGridHideToolbarLabels: false,
    dataGridToolbarLayout: options.toolbarLayout ?? "single",
    dataGridSqlPreviewDialogDefault: options.previewDialog ?? false,
  });
  const connectionStore = useConnectionStore();
  connectionStore.connections = [
    {
      id: "conn-1",
      name: "Local MySQL",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "app",
      read_only: false,
      is_production: false,
    } as ConnectionConfig,
  ];
  vi.spyOn(useHistoryStore(), "add").mockResolvedValue(undefined);

  const tabId = options.tabId ?? "tab-grid-revert";
  const columns: ColumnInfo[] = [
    { name: "id", data_type: "bigint", is_nullable: false, is_primary_key: (options.primaryKeys ?? ["id"]).includes("id") },
    { name: "name", data_type: "varchar(64)", is_nullable: true, is_primary_key: false },
  ];
  const result = ref<QueryResult>(
    markRaw({
      columns: ["id", "name"],
      rows: [["1", null]],
      affected_rows: 1,
      execution_time_ms: 1,
    }),
  );
  const onReload = vi.fn();
  const gridRef = ref<InstanceType<typeof DataGrid> | null>(null);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(
    defineComponent({
      setup() {
        return () =>
          h(TooltipProvider, null, {
            default: () =>
              h(DataGrid, {
                ref: gridRef,
                result: result.value,
                editable: true,
                databaseType: "mysql",
                connectionId: "conn-1",
                database: "app",
                tabId,
                cacheKey: `${tabId}-result-0`,
                tableMeta: {
                  schema: "app",
                  tableName: "users",
                  columns,
                  primaryKeys: options.primaryKeys ?? ["id"],
                },
                sql: "SELECT id, name FROM users",
                onReload,
              }),
          });
      },
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mountedApps.push({ app, host, tabId });
  return { host, gridRef, result, onReload, tabId };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAllDataGridSavedRevertHistory();
  apiMocks.executeBatch.mockResolvedValue({ affected_rows: 1 });
  apiMocks.beginManualTransaction.mockResolvedValue("revert-txn");
  apiMocks.executeInManualTransaction.mockImplementation(async (_session, sql) => {
    if (sql.includes("information_schema.ENGINES")) return [{ rows: [["InnoDB", "YES", "YES"]] }];
    if (sql.startsWith("SHOW CREATE TABLE")) return [{ rows: [["users", "CREATE TABLE `users` (`id` int PRIMARY KEY) ENGINE=InnoDB"]] }];
    return [{ affected_rows: 1 }];
  });
  apiMocks.commitManualTransaction.mockResolvedValue({});
  apiMocks.executeQuery.mockResolvedValue({ columns: ["dbx_keyless_row_matches"], rows: [[1]] });
});

afterEach(() => {
  while (mountedApps.length) {
    const mounted = mountedApps.pop()!;
    mounted.app.unmount();
    mounted.host.remove();
    clearDataGridPendingSnapshotsForTab(mounted.tabId);
  }
  clearAllDataGridSavedRevertHistory();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openAndEditCell(host: HTMLElement, rowIndex: number, visibleColIndex: number, value: string) {
  const cell = host.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"] [data-visible-col-index="${visibleColIndex}"]`);
  expect(cell).not.toBeNull();
  cell!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  await flushUi();
  const root = host.querySelector<HTMLElement>("[data-grid-root]");
  expect(root).not.toBeNull();
  root!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
  await flushUi();
  const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(".cell-edit-input");
  expect(input).not.toBeNull();
  input!.value = value;
  input!.dispatchEvent(new Event("input", { bubbles: true }));
  input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flushUi();
}

describe("DataGrid toolbar overflow", () => {
  it.each(["single", "split"] as const)("settles one overflow step at a time when an icon updates in %s layout", async (toolbarLayout) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    let deliverToolbarMutation: (() => void) | undefined;
    const NativeMutationObserver = MutationObserver;
    vi.stubGlobal(
      "MutationObserver",
      class extends NativeMutationObserver {
        constructor(callback: MutationCallback) {
          super(callback);
          const observe = this.observe.bind(this);
          this.observe = (target, options) => {
            if (target instanceof HTMLElement && target.hasAttribute("data-grid-toolbar-layout")) deliverToolbarMutation = () => callback([], this);
            else observe(target, options);
          };
        }
      },
    );
    const { host } = mountGrid({ toolbarLayout });
    await flushUi();

    const topbar = host.querySelector<HTMLElement>("[data-grid-toolbar-layout]")!;
    const actions = topbar.querySelector<HTMLElement>('[data-grid-topbar-row="actions"]')!;
    let width = 1200;
    Object.defineProperty(topbar, "clientWidth", { get: () => width });
    Object.defineProperty(toolbarLayout === "split" ? actions : topbar, "scrollWidth", { value: 1230 });
    const compactActions = () => actions.querySelectorAll(".data-grid-topbar-action-button--compact").length;

    expect(deliverToolbarMutation).toBeDefined();
    deliverToolbarMutation!();
    vi.advanceTimersToNextFrame();
    await flushUi();
    const count = compactActions();

    const icon = actions.querySelector("button svg")!;
    icon.replaceWith(icon.cloneNode(true));
    deliverToolbarMutation!();
    vi.advanceTimersToNextFrame();
    await flushUi();
    expect(compactActions()).toBe(count);

    vi.advanceTimersByTime(400);
    await flushUi();
    expect(compactActions()).toBeGreaterThan(count);

    width = 1400;
    deliverToolbarMutation!();
    vi.advanceTimersByTime(400);
    await flushUi();
    expect(compactActions()).toBe(0);
  });
});

describe("DataGrid saved-change revert UI (#15818)", () => {
  it("shows revert button after save, cancels cleanly with zero execution/toast, and reverts on confirm", async () => {
    const rollbackSql = "UPDATE `app`.`users` SET `name` = NULL WHERE `id` = 1 AND BINARY `name` = 'edited';";
    const guardSql = "SELECT COUNT(*) AS dbx_keyless_row_matches FROM `app`.`users` WHERE (`id` = 1 AND BINARY `name` = 'edited')";
    apiMocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `app`.`users` SET `name` = 'edited' WHERE `id` = 1;"],
      rollbackStatements: [rollbackSql],
      rollbackGuards: [{ sql: guardSql, minMatchedRows: 1, maxMatchedRows: 1, message: "ambiguous", minMessage: "conflict" }],
      rollbackExpectedAffectedRows: 1,
    });

    const { host, gridRef, onReload } = mountGrid();
    await flushUi();

    // Before saving, revert button is hidden
    expect(host.querySelector('[data-toolbar-action="revertSaved"]')).toBeNull();

    // Edit cell (0, 1) from NULL to "edited" and commit
    await openAndEditCell(host, 0, 1, "edited");
    const exposed = gridRef.value as unknown as { onToolbarCommit: () => Promise<void> };
    await exposed.onToolbarCommit();
    await flushUi();

    const revertButton = host.querySelector<HTMLButtonElement>('[data-toolbar-action="revertSaved"]');
    expect(revertButton).not.toBeNull();
    expect(revertButton!.disabled).toBe(false);

    apiMocks.executeBatch.mockClear();
    apiMocks.executeQuery.mockClear();
    apiMocks.toast.mockClear();
    onReload.mockClear();

    // 1. Click revert -> opens DangerConfirmDialog with inverse SQL -> click Cancel
    revertButton!.click();
    await flushUi();
    const dialogPreview = document.body.querySelector('[data-testid="danger-code-preview"]');
    expect(dialogPreview?.textContent).toContain("UPDATE `app`.`users` SET `name` = NULL");

    const cancelBtn = [...document.body.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === i18n.global.t("common.cancel"));
    expect(cancelBtn).toBeDefined();
    cancelBtn!.click();
    await flushUi();

    expect(apiMocks.executeQuery).not.toHaveBeenCalled();
    expect(apiMocks.executeBatch).not.toHaveBeenCalled();
    expect(apiMocks.toast).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();

    // 2. Click revert again -> click Confirm -> executes guard + rollback SQL + reloads + shows success toast
    revertButton!.click();
    await flushUi();
    const confirmBtn = [...document.body.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === i18n.global.t("grid.revertSavedChangeConfirm"));
    expect(confirmBtn).toBeDefined();
    confirmBtn!.click();
    await flushUi();

    expect(apiMocks.executeQuery).toHaveBeenCalledWith("conn-1", "app", guardSql, undefined);
    expect(apiMocks.executeInManualTransaction).toHaveBeenCalledWith("revert-txn", rollbackSql, "app", undefined);
    expect(apiMocks.commitManualTransaction).toHaveBeenCalledWith("revert-txn");
    expect(onReload).toHaveBeenCalled();
    expect(apiMocks.toast).toHaveBeenCalledWith(i18n.global.t("grid.revertSavedChangeSuccess"), 3000);
    expect(host.querySelector('[data-toolbar-action="revertSaved"]')).toBeNull();
  });

  it("renders disabled revert button with explicit missing-primary-key reason on keyless tables", async () => {
    apiMocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `app`.`users` SET `name` = 'edited' WHERE `id` = 1 AND `name` IS NULL;"],
      rollbackStatements: ["UPDATE `app`.`users` SET `name` = NULL WHERE `id` = 1 AND BINARY `name` = 'edited';"],
      rollbackGuards: [],
      rollbackUnavailableReason: "missing_primary_key",
    });

    const { host, gridRef } = mountGrid({ primaryKeys: [], tabId: "tab-grid-keyless" });
    await flushUi();

    await openAndEditCell(host, 0, 1, "edited");
    const exposed = gridRef.value as unknown as { onToolbarCommit: () => Promise<void> };
    await exposed.onToolbarCommit();
    await flushUi();

    const revertButton = host.querySelector<HTMLButtonElement>('[data-toolbar-action="revertSaved"]');
    expect(revertButton).not.toBeNull();
    expect(revertButton!.disabled).toBe(true);
    expect(revertButton!.parentElement?.getAttribute("title")).toBe(i18n.global.t("grid.revertSavedUnavailableMissingPrimaryKey"));
    host.querySelector<HTMLButtonElement>('[data-toolbar-action="preview"]')!.click();
    await flushUi();
    await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>('[data-testid="sql-preview-revert-saved"]')?.disabled).toBe(true));
    expect(host.querySelector('[data-testid="saved-rollback-preview"]')?.textContent).toContain(i18n.global.t("grid.revertSavedUnavailableMissingPrimaryKey"));
  });

  it.each([false, true])("previews the saved inverse SQL and requests confirmation from the SQL preview (dialog=%s)", async (previewDialog) => {
    const rollbackSql = "UPDATE `users` SET `name` = NULL WHERE `id` = 1 AND BINARY `name` = '';";
    apiMocks.prepareDataGridSave.mockResolvedValue({
      statements: ["UPDATE `users` SET `name` = '' WHERE `id` = 1;"],
      rollbackStatements: [rollbackSql],
      rollbackExpectedAffectedRows: 1,
    });
    const { host, gridRef } = mountGrid({ previewDialog });
    await flushUi();
    await openAndEditCell(host, 0, 1, "edited");
    await gridRef.value!.onToolbarCommit();
    await flushUi();
    apiMocks.executeBatch.mockClear();
    host.querySelector<HTMLButtonElement>('[data-toolbar-action="preview"]')!.click();
    await flushUi();
    const scope = previewDialog ? document.body : host;
    await vi.waitFor(() => expect(scope.querySelector('[data-testid="saved-rollback-preview"]')?.textContent).toContain(rollbackSql));
    const button = scope.querySelector<HTMLButtonElement>('[data-testid="sql-preview-revert-saved"]');
    expect(button?.disabled).toBe(false);
    button!.click();
    await flushUi();
    expect(document.body.querySelectorAll('[data-testid="danger-code-preview"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-testid="danger-code-preview"]')?.textContent).toContain(rollbackSql);
    expect(apiMocks.executeBatch).not.toHaveBeenCalled();
  });
});
