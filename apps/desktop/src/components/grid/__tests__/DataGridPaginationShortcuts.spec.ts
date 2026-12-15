// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, shallowRef, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import { resultPaginationFailures } from "@/lib/query/queryResultError";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ShortcutActionId } from "@/lib/editor/shortcutRegistry";

vi.mock("@/composables/useDataGridColumnResize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridColumnResize")>();
  const { ref } = await import("vue");
  return {
    ...actual,
    useDataGridColumnResize: () => ({
      initColumnWidths: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      renderedColumnWidths: ref([120]),
      totalWidth: ref(120),
      columnVars: ref({ "--total-w": "120px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];
const shortcutCases = [
  { actionId: "goToFirstPage", key: "F1", offset: 0, functionName: "firstPage" },
  { actionId: "goToPreviousPage", key: "F2", offset: 100, functionName: "prevPage" },
  { actionId: "goToNextPage", key: "F3", offset: 300, functionName: "nextPage" },
  { actionId: "goToLastPage", key: "F4", offset: 400, functionName: "lastPage" },
] as const;

const RecycleScroller = defineComponent({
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
});

function mountGrid(
  options: {
    pageOffset?: number;
    totalRowCount?: number;
    loading?: boolean;
    paginationEnabled?: boolean;
    infiniteScroll?: boolean;
    empty?: boolean;
    configurePaginationShortcuts?: boolean;
    pageSizePreference?: "results" | "table-open";
  } = {},
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "canvas",
    infiniteScroll: options.infiniteScroll ?? false,
    shortcuts: {
      ...settingsStore.editorSettings.shortcuts,
      ...(options.configurePaginationShortcuts === false
        ? {}
        : {
            goToFirstPage: "Alt+F1",
            goToPreviousPage: "Alt+F2",
            goToNextPage: "Alt+F3",
            goToLastPage: "Alt+F4",
          }),
    },
  });
  const result = markRaw<QueryResult>({
    columns: ["id"],
    rows: options.empty ? [] : [[1]],
    affected_rows: 0,
    execution_time_ms: 0,
  });
  const paginate = vi.fn();
  const gridState = shallowRef<Record<string, unknown>>({});

  const host = document.createElement("div");
  document.body.append(host);
  const Root = defineComponent({
    setup() {
      return () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(DataGrid, {
                result,
                databaseType: "mysql",
                context: "table-data",
                pageSizePreference: options.pageSizePreference,
                pageLimit: 100,
                pageOffset: options.pageOffset ?? 200,
                totalRowCount: options.totalRowCount ?? 500,
                loading: options.loading ?? false,
                paginationEnabled: options.paginationEnabled ?? true,
                ...gridState.value,
                onPaginate: paginate,
              }),
          },
        );
    },
  });
  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.component("RecycleScroller", RecycleScroller);
  app.mount(host);
  const mounted = { app, host };
  mountedApps.push(mounted);
  return { host, paginate, settingsStore, gridState };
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

function dispatchShortcut(target: HTMLElement, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, altKey: true, key });
  target.dispatchEvent(event);
  return event;
}

function menuActionButton(label: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')).find((candidate) => candidate.textContent?.trim() === label);
  if (!button) throw new Error(`Menu action button not found: ${label}`);
  return button;
}

async function openCustomPageSizeMenu(host: HTMLElement): Promise<HTMLInputElement> {
  const trigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find((button) => button.textContent?.includes("100"));
  expect(trigger).toBeDefined();
  trigger!.click();
  await settle();
  const input = document.querySelector<HTMLInputElement>('[role="menu"] input[type="number"]');
  expect(input).not.toBeNull();
  return input!;
}

async function enterCustomPageSize(host: HTMLElement, size: string): Promise<void> {
  const input = await openCustomPageSizeMenu(host);
  input.value = size;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
});

describe("DataGrid pagination shortcuts", () => {
  it("keeps export and load-all in the footer when the top toolbar slot is unavailable", async () => {
    const { host, gridState } = mountGrid();
    gridState.value = { exportActionsToolbar: "grid" };
    await settle();

    expect(host.querySelectorAll('button[aria-label="Export"]')).toHaveLength(1);
    expect(host.querySelectorAll('button[aria-label="Load all and go to the last row"]')).toHaveLength(1);
  });

  it.each([
    ["session-lost", "grid.paginationSessionLost"],
    ["disconnected", "grid.paginationDisconnected"],
    ["failed", "grid.paginationFailed"],
  ] as const)("renders a %s pagination failure beside the retained rows", async (kind, messageKey) => {
    const { host, paginate, gridState } = mountGrid();
    const result: QueryResult = { columns: ["id"], rows: [[17]], affected_rows: 0, execution_time_ms: 1 };
    gridState.value = { result };
    await settle();
    const root = gridRoot(host);
    dispatchShortcut(root, "F3");
    await settle();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([300, 100]);

    const message = "Page request timed out";
    resultPaginationFailures.set(result, { kind, errorResult: { ...result, execution_error: true, rows: [[message]] } });
    await settle();
    expect(root.querySelector('[role="status"][aria-atomic="true"]')?.textContent).toContain(i18n.global.t(messageKey, { message }));
    expect(root.querySelector("[data-grid-column-count]")).not.toBeNull();
    dispatchShortcut(root, "F3");
    await settle();
    if (kind === "session-lost") {
      expect(paginate).toHaveBeenCalledOnce();
      expect(root.querySelector(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)).toBeNull();
    } else {
      expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([300, 100]);
    }

    gridState.value = { result: { ...result, rows: [[18]] } };
    await settle();
    expect(root.querySelector('[role="status"][aria-atomic="true"]')?.textContent?.trim()).toBe("");
  });

  it("warns only when the exported page may omit rows and respects the view option", async () => {
    const { host, gridState, settingsStore } = mountGrid();
    await settle();
    const openExport = async () => {
      host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.export")}"]`)!.click();
      await settle();
    };
    await openExport();
    expect(document.querySelector('[role="note"]')?.textContent).toContain(i18n.global.t("grid.incompleteExportWarning", { count: 1 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    gridState.value = { pageOffset: 0, totalRowCount: 1 };
    await settle();
    await openExport();
    expect(document.querySelector('[role="note"]')).toBeNull();
    gridState.value = { pageOffset: 0, totalRowCount: undefined, result: { columns: ["id"], rows: [[1]], affected_rows: 0, execution_time_ms: 0, has_more: true } };
    await settle();
    expect(document.querySelector('[role="note"]')).not.toBeNull();
    settingsStore.updateEditorSettings({ warnIncompleteExport: false });
    await settle();
    expect(document.querySelector('[role="note"]')).toBeNull();
  });

  it("allows pointer focus and editing in the custom page size input", async () => {
    const { host, paginate } = mountGrid();
    await settle();
    const trigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find((button) => button.textContent?.includes("100"));
    expect(trigger).toBeDefined();
    trigger!.click();
    await settle();

    const input = document.querySelector<HTMLInputElement>('[role="menu"] input[type="number"]');
    expect(input).not.toBeNull();
    const pointer = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
    input!.dispatchEvent(pointer);
    // Canceling pointerdown suppresses the browser's native focus behavior.
    expect(pointer.defaultPrevented).toBe(false);
    input!.focus();
    input!.value = "250";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(input);
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 250]);
  });

  it.each(shortcutCases)("runs $functionName through the configured $actionId shortcut", async ({ key, offset }) => {
    const { host, paginate } = mountGrid();
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);
    root.focus();

    const event = dispatchShortcut(root, key);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([offset, 100]);
  });

  it("keeps the header sort clause single when fetching the next page (#16782/#16758)", async () => {
    const { host, paginate, gridState } = mountGrid();
    gridState.value = {
      tableMeta: {
        tableName: "items",
        columns: [{ name: "id", data_type: "int" }],
        primaryKeys: ["id"],
      },
    };
    await settle();

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Sort: id"]');
    expect(trigger).not.toBeNull();
    trigger!.click();
    await settle();
    const ascItem = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Sort Database Ascending"));
    expect(ascItem).toBeDefined();
    ascItem!.click();
    await settle();

    const root = gridRoot(host);
    root.focus();
    dispatchShortcut(root, "F3");
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    // The column arrow mirrors the imported structured sort; appending it again would
    // produce "`id` ASC, `id` ASC" and fail on SQL Server (code 169).
    expect(paginate.mock.calls[0]?.[3]).toBe("`id` ASC");
  });

  it.each([
    ["goToFirstPage", "F1"],
    ["goToPreviousPage", "F2"],
  ] as const)("does not consume %s on the first page", async (_actionId, key) => {
    const { host, paginate } = mountGrid({ pageOffset: 0 });
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);

    const event = dispatchShortcut(root, key);
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledOnce();
    expect(paginate).not.toHaveBeenCalled();
  });

  it.each([
    ["goToNextPage", "F3"],
    ["goToLastPage", "F4"],
  ] as const)("does not consume %s on the last page", async (_actionId, key) => {
    const { host, paginate } = mountGrid({ pageOffset: 400 });
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);

    const event = dispatchShortcut(root, key);
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledOnce();
    expect(paginate).not.toHaveBeenCalled();
  });

  it.each([
    ["loading", { loading: true }],
    ["disabled pagination", { paginationEnabled: false }],
    ["infinite scroll", { infiniteScroll: true }],
    ["no available pages", { pageOffset: 0, totalRowCount: 0, empty: true }],
  ] as const)("does not consume pagination shortcuts during %s", async (_label, options) => {
    const { host, paginate } = mountGrid(options);
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);

    for (const { key } of shortcutCases) {
      const event = dispatchShortcut(root, key);
      expect(event.defaultPrevented).toBe(false);
    }
    await settle();

    expect(bubbled).toHaveBeenCalledTimes(shortcutCases.length);
    expect(paginate).not.toHaveBeenCalled();
  });

  it("does not trigger or consume pagination shortcuts from editable targets", async () => {
    const { host, paginate } = mountGrid();
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);
    const targets = [document.createElement("input"), document.createElement("textarea"), document.createElement("div"), document.createElement("div")];
    targets[2]!.setAttribute("contenteditable", "true");
    targets[3]!.setAttribute("role", "textbox");

    for (const target of targets) {
      root.append(target);
      const event = dispatchShortcut(target, "F3");
      expect(event.defaultPrevented).toBe(false);
    }
    await settle();

    expect(bubbled).toHaveBeenCalledTimes(targets.length);
    expect(paginate).not.toHaveBeenCalled();
  });

  it("keeps legacy settings without pagination mappings keyboard-neutral", async () => {
    const { host, paginate } = mountGrid({ configurePaginationShortcuts: false });
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);

    const event = dispatchShortcut(root, "F3");
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledOnce();
    expect(paginate).not.toHaveBeenCalled();
    const actionIds: ShortcutActionId[] = shortcutCases.map(({ actionId }) => actionId);
    expect(actionIds).toHaveLength(4);
  });
});

describe("DataGrid infinite scroll", () => {
  it("requests the next Dameng table-data segment after dragging the canvas scrollbar to the bottom", async () => {
    const { host, paginate, gridState } = mountGrid({ infiniteScroll: true, pageOffset: 0, totalRowCount: 300 });
    gridState.value = {
      databaseType: "dameng",
      context: "table-data",
      pageLimit: 100,
      pageOffset: 0,
      totalRowCount: 300,
      result: {
        columns: ["id"],
        rows: Array.from({ length: 100 }, (_, index) => [index + 1]),
        affected_rows: 0,
        execution_time_ms: 0,
      },
    };
    await settle();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    const scroller = host.querySelector<HTMLElement>(".canvas-grid-scroller");
    expect(scroller).not.toBeNull();
    Object.defineProperties(scroller!, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 2600 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    scroller!.dispatchEvent(new Event("scroll"));
    await settle();

    const scrollbar = host.querySelector<HTMLElement>(".data-grid-vertical-scrollbar");
    expect(scrollbar).not.toBeNull();
    vi.spyOn(scrollbar!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 10,
      height: 300,
      top: 0,
      right: 10,
      bottom: 300,
      left: 0,
      toJSON: () => ({}),
    });
    scrollbar!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientY: 300 }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(scroller!.scrollTop).toBe(2300);

    scroller!.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    await vi.waitFor(() => expect(paginate).toHaveBeenCalledOnce());
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([100, 100]);
  });
});

describe("DataGrid custom page size persistence", () => {
  it("applying a custom page size is temporary and does not write editor settings", async () => {
    const { host, paginate, settingsStore } = mountGrid();
    await settle();
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings");

    await enterCustomPageSize(host, "250");
    menuActionButton(i18n.global.t("grid.applyForThisQuery")).click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 250]);
    expect(updateEditorSettings).not.toHaveBeenCalled();
    expect(settingsStore.editorSettings.pageSize).toBe(100);
    expect(settingsStore.editorSettings.tableOpenPageSize).toBe(100);
  });

  it("set-as-default persists the table-open page size for table grids", async () => {
    const { host, paginate, settingsStore } = mountGrid();
    await settle();
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings");

    await enterCustomPageSize(host, "250");
    menuActionButton(i18n.global.t("grid.applyAndSetDefault")).click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 250]);
    expect(updateEditorSettings).toHaveBeenCalledWith({ tableOpenPageSize: 250 });
    expect(settingsStore.editorSettings.tableOpenPageSize).toBe(250);
    expect(settingsStore.editorSettings.pageSize).toBe(100);
  });

  it("set-as-default persists the query page size for results grids", async () => {
    const { host, paginate, settingsStore } = mountGrid({ pageSizePreference: "results" });
    await settle();
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings");

    await enterCustomPageSize(host, "250");
    menuActionButton(i18n.global.t("grid.applyAndSetDefault")).click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 250]);
    expect(updateEditorSettings).toHaveBeenCalledWith({ pageSize: 250 });
    expect(settingsStore.editorSettings.pageSize).toBe(250);
    expect(settingsStore.editorSettings.tableOpenPageSize).toBe(100);
  });

  it("shows effective page size conflict and keeps queryResultMaxRows unchanged unless opted in for For-now and Set-default (#16273)", async () => {
    const { host, paginate, settingsStore } = mountGrid({ pageSizePreference: "results" });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 500, pageSize: 100 });
    await settle();
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings");

    await enterCustomPageSize(host, "1000");
    const conflict = document.querySelector<HTMLElement>("[data-page-size-max-rows-conflict]");
    const checkbox = document.querySelector<HTMLInputElement>("[data-raise-query-result-max-rows-checkbox]");
    expect(conflict?.textContent).toContain("500");
    expect(checkbox?.checked).toBe(false);

    // Clicking "For now" without checking keeps queryResultMaxRows intact and passes no override.
    menuActionButton(i18n.global.t("grid.applyForThisQuery")).click();
    await settle();
    expect(updateEditorSettings).not.toHaveBeenCalled();
    expect(settingsStore.editorSettings.queryResultMaxRows).toBe(500);
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 1_000]);
    expect(paginate.mock.calls[0]?.[5]).toBeUndefined();
    const cappedTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find((button) => button.textContent?.includes("500 / 1000"));
    expect(cappedTrigger).toBeDefined();

    // Clicking "Set default" without checking saves pageSize only without mutating queryResultMaxRows.
    cappedTrigger!.click();
    await settle();
    const input = document.querySelector<HTMLInputElement>('[role="menu"] input[type="number"]')!;
    input.value = "1000";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(document.querySelector<HTMLInputElement>("[data-raise-query-result-max-rows-checkbox]")?.checked).toBe(false);

    menuActionButton(i18n.global.t("grid.applyAndSetDefault")).click();
    await settle();
    expect(updateEditorSettings).toHaveBeenCalledWith({ pageSize: 1_000 });
    expect(settingsStore.editorSettings.pageSize).toBe(1_000);
    expect(settingsStore.editorSettings.queryResultMaxRows).toBe(500);
    expect(paginate).toHaveBeenCalledTimes(2);
    expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([0, 1_000]);
    expect(paginate.mock.calls[1]?.[5]).toBeUndefined();
  });

  it("applies a per-query max-rows override only when confirmed for For-now without changing persisted settings (#16273)", async () => {
    const { host, paginate, settingsStore } = mountGrid({ pageSizePreference: "results" });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000, pageSize: 100 });
    await settle();
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings");

    await enterCustomPageSize(host, "200000");
    const checkbox = document.querySelector<HTMLInputElement>("[data-raise-query-result-max-rows-checkbox]")!;
    expect(checkbox.checked).toBe(false);
    checkbox.click();
    await settle();
    expect(checkbox.checked).toBe(true);
    expect(document.querySelector("[data-page-size-max-rows-conflict]")?.textContent).toContain("200000");

    menuActionButton(i18n.global.t("grid.applyForThisQuery")).click();
    await settle();

    expect(updateEditorSettings).not.toHaveBeenCalled();
    expect(settingsStore.editorSettings.queryResultMaxRows).toBe(100_000);
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 200_000]);
    expect(paginate.mock.calls[0]?.[5]).toBe(200_000);
    // Reopening the popover resets the opt-in checkbox to unchecked.
    const trigger = Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find((button) => button.textContent?.includes("200000"));
    expect(trigger?.textContent).not.toContain("100000 / 200000");
    trigger!.click();
    await settle();
    expect(document.querySelector<HTMLInputElement>("[data-raise-query-result-max-rows-checkbox]")?.checked).toBe(false);
  });

  it("raises queryResultMaxRows before paginating when Set-default is explicitly confirmed (#16273)", async () => {
    const { host, paginate, settingsStore } = mountGrid({ pageSizePreference: "results" });
    await settle();
    const callOrder: string[] = [];
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings").mockImplementation((patch) => {
      callOrder.push("settings");
      Object.assign(settingsStore.editorSettings, patch);
    });
    paginate.mockImplementation(() => {
      callOrder.push(`paginate:${settingsStore.editorSettings.queryResultMaxRows}`);
    });

    await enterCustomPageSize(host, "200000");
    document.querySelector<HTMLInputElement>("[data-raise-query-result-max-rows-checkbox]")!.click();
    await settle();
    menuActionButton(i18n.global.t("grid.applyAndSetDefault")).click();
    await settle();

    expect(updateEditorSettings).toHaveBeenCalledWith({ pageSize: 200_000, queryResultMaxRows: 200_000 });
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 200_000]);
    expect(paginate.mock.calls[0]?.[5]).toBeUndefined();
    expect(callOrder).toEqual(["settings", "paginate:200000"]);
  });

  it("applies 200,000 rows without conflict prompt when queryResultMaxRows is disabled (unlimited, #16273)", async () => {
    const { host, paginate, settingsStore } = mountGrid({ pageSizePreference: "results" });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: false, queryResultMaxRows: 100_000, pageSize: 100 });
    await settle();
    const updateEditorSettings = vi.spyOn(settingsStore, "updateEditorSettings");

    await enterCustomPageSize(host, "200000");
    expect(document.querySelector("[data-page-size-max-rows-conflict]")).toBeNull();
    expect(document.querySelector("[data-raise-query-result-max-rows-checkbox]")).toBeNull();

    menuActionButton(i18n.global.t("grid.applyAndSetDefault")).click();
    await settle();

    expect(updateEditorSettings).toHaveBeenCalledWith({ pageSize: 200_000 });
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 200_000]);
  });
});

describe("DataGrid SQL load-all exhaustion", () => {
  it.each(["oracle", "oceanbase-oracle"])("reloads the first %s SQL page from offset zero when no cursor is available", async (databaseType) => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ pageOffset: 0, totalRowCount: 145 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 1_000 });
    gridState.value = {
      context: "results",
      databaseType,
      pageSql: "SELECT * FROM (SELECT ID, DEF_TYPE FROM EVENTS ORDER BY DEF_TYPE) WHERE ROWNUM <= 100",
      executedPageOffset: 0,
      executedPageLimit: 100,
      result: { columns: ["ID", "DEF_TYPE"], rows: Array.from({ length: 100 }, (_, i) => [i + 1, "02"]), has_more: false, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 1_000]);
    expect(paginate.mock.calls[0]?.[4]).toBe(false);
  });

  it("keeps appending when there is an Oracle result cursor", async () => {
    const { host, paginate, gridState } = mountGrid({ pageOffset: 0, totalRowCount: 145 });
    gridState.value = {
      context: "results",
      databaseType: "oracle",
      result: { columns: ["ID"], rows: Array.from({ length: 100 }, (_, i) => [i + 1]), has_more: true, session_id: "oracle-cursor", affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([100, 45]);
    expect(paginate.mock.calls[0]?.[4]).toBe(true);
  });

  it.each([0, 1])("stops after a %i-row tail and does not probe again", async (tailRows) => {
    const { host, paginate, gridState } = mountGrid({ pageOffset: 0, totalRowCount: 100 });
    const result = (count: number, appended?: number) => ({ columns: ["id"], rows: Array.from({ length: count }, (_, i) => [i]), has_more: false, appended_from_row_count: appended, affected_rows: 0, execution_time_ms: 0 });
    gridState.value = { context: "results", pageSql: "SELECT id FROM items LIMIT 100", executedPageOffset: 0, executedPageLimit: 100, result: result(100) };
    await settle();
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!;
    button.click();
    await settle();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([100, 100]);
    gridState.value = { ...gridState.value, executedPageOffset: 100, result: result(100 + tailRows, 100) };
    await settle();
    button.click();
    await settle();
    expect(paginate).toHaveBeenCalledOnce();
  });

  it("respects the configured result cap when a SQL page is full", async () => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ pageOffset: 0, totalRowCount: 100 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100 });
    gridState.value = { context: "results", pageSql: "SELECT id FROM items LIMIT 100", result: { columns: ["id"], rows: Array.from({ length: 100 }, (_, i) => [i]), has_more: false, truncated: true, affected_rows: 0, execution_time_ms: 0 } };
    await settle();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();
    expect(paginate).not.toHaveBeenCalled();
  });

  it.each([false, true])("probes past a cached total and stops at an empty tail (infiniteScroll=%s)", async (infiniteScroll) => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ infiniteScroll, pageOffset: 0, totalRowCount: 100 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 1000 });
    const rows = Array.from({ length: 100 }, (_, index) => [index]);
    gridState.value = { context: "results", pageSql: "SELECT id FROM items LIMIT 100", executedPageOffset: 0, executedPageLimit: 100, result: { columns: ["id"], rows, has_more: false, affected_rows: 0, execution_time_ms: 0 } };
    await settle();
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!;
    button.click();
    await settle();
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([100, 100]);
    expect(paginate.mock.calls[0]?.[4]).toBe(true);

    // COUNT said 100, but the original session has another full page.
    gridState.value = { ...gridState.value, executedPageOffset: 100, result: { columns: ["id"], rows: [...rows, ...rows], has_more: false, appended_from_row_count: 100, affected_rows: 0, execution_time_ms: 0 } };
    await settle();
    expect(paginate).toHaveBeenCalledTimes(2);
    expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([200, 100]);

    gridState.value = { ...gridState.value, executedPageOffset: 200, result: { columns: ["id"], rows: [...rows, ...rows], has_more: false, appended_from_row_count: 200, affected_rows: 0, execution_time_ms: 0 } };
    await settle();
    button.click();
    await settle();
    expect(paginate).toHaveBeenCalledTimes(2);
  });
});

describe("DataGrid load-all on a jumped-to discrete page (#11940)", () => {
  it("reloads from the first row instead of splicing from the stale page boundary", async () => {
    // 30-row table, 10 rows/page, jumped to page 9 (offset 80, past the
    // end): the grid still holds the stale first page. Continuing the run
    // from rows.length would append rows starting at the wrong offset and
    // mark the broken set as fully loaded. "Load all" must reload every row
    // from row 0 in one non-append request instead.
    const { host, paginate, gridState } = mountGrid({ pageOffset: 80, totalRowCount: 30 });
    gridState.value = {
      context: "table-data",
      pageLimit: 10,
      pageOffset: 80,
      totalRowCount: 30,
      result: { columns: ["id"], rows: [[1]], has_more: false, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!;
    button.click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    // The reload limit comes from the displayed total, which the #10968
    // reconcile may have extended past the stale COUNT — it only needs to
    // cover every row; the server stops at the real end.
    expect(paginate.mock.calls[0]?.[0]).toBe(0);
    expect(paginate.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(30);
    expect(paginate.mock.calls[0]?.[4]).toBe(false);
  });

  it("reloads through the confirm dialog when the reload is large", async () => {
    const { host, paginate, gridState } = mountGrid({ pageOffset: 80, totalRowCount: 260_000 });
    gridState.value = {
      context: "table-data",
      pageLimit: 10,
      pageOffset: 80,
      totalRowCount: 260_000,
      result: { columns: ["id"], rows: [[1]], has_more: false, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();
    const confirmButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === i18n.global.t("grid.loadAllRowsContinue"));
    expect(confirmButton).toBeDefined();
    confirmButton!.click();
    await settle();

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.[0]).toBe(0);
    expect(paginate.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(260_000);
    expect(paginate.mock.calls[0]?.[4]).toBe(false);
  });

  it("a finished reload lands on the last row, reports all loaded, and restarts row numbers at 1", async () => {
    const { host, settingsStore, gridState } = mountGrid({ pageOffset: 80, totalRowCount: 30 });
    // DOM rendering so row numbers and the footer are inspectable.
    settingsStore.updateEditorSettings({ dataGridRenderMode: "dom" });
    gridState.value = {
      context: "table-data",
      pageLimit: 10,
      pageOffset: 80,
      totalRowCount: 30,
      result: { columns: ["id"], rows: [[1]], has_more: false, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();

    // The reload replaces the discrete page through the normal (non-append)
    // path: offset 0, all 30 rows, no appended_from_row_count.
    gridState.value = {
      context: "table-data",
      pageLimit: 30,
      pageOffset: 0,
      totalRowCount: 30,
      result: {
        columns: ["id"],
        rows: Array.from({ length: 30 }, (_, index) => [index + 1]),
        has_more: false,
        affected_rows: 0,
        execution_time_ms: 0,
      },
    };
    await settle();

    const footer = host.textContent || "";
    expect(footer).toMatch(/all loaded/i);
    // Row numbers restart at 1 and never run past the reloaded set.
    const rowNumbers = [...host.querySelectorAll("*")].map((el) => (el.childElementCount === 0 ? Number(el.textContent) : NaN)).filter((n) => Number.isInteger(n) && n > 0 && n <= 999);
    expect(rowNumbers.length).toBeGreaterThan(0);
    expect(Math.max(...rowNumbers)).toBeLessThanOrEqual(30);
    expect(Math.min(...rowNumbers)).toBe(1);
  });

  it("continues chunking past the cap when total row count is unknown and has_more is true (#12418)", async () => {
    // Jumped to page 9 (offset 80), unknown total, result cap is 5.
    const { host, paginate, settingsStore, gridState } = mountGrid({ pageOffset: 80 });
    settingsStore.updateEditorSettings({ dataGridRenderMode: "dom", queryResultMaxRowsEnabled: true, queryResultMaxRows: 5 });
    gridState.value = {
      context: "table-data",
      pageLimit: 10,
      pageOffset: 80,
      totalRowCount: undefined,
      result: { columns: ["id"], rows: [[1]], has_more: true, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();

    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();

    // 1st request: reloads from first row (offset: 0, limit: 5, append: false)
    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([0, 5]);
    expect(paginate.mock.calls[0]?.[4]).toBe(false);

    // Backend returns 5 rows with has_more: true
    gridState.value = {
      context: "table-data",
      pageLimit: 5,
      pageOffset: 0,
      totalRowCount: undefined,
      result: {
        columns: ["id"],
        rows: Array.from({ length: 5 }, (_, index) => [index + 1]),
        has_more: true,
        affected_rows: 0,
        execution_time_ms: 0,
      },
    };
    await settle();

    // 2nd request: continues past the cap via append (offset: 5, limit: 5, append: true)
    expect(paginate).toHaveBeenCalledTimes(2);
    expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([5, 5]);
    expect(paginate.mock.calls[1]?.[4]).toBe(true);

    // Second chunk lands with 3 rows (tail) and has_more: false
    gridState.value = {
      context: "table-data",
      pageLimit: 5,
      pageOffset: 0,
      totalRowCount: undefined,
      result: {
        columns: ["id"],
        rows: Array.from({ length: 8 }, (_, index) => [index + 1]),
        has_more: false,
        appended_from_row_count: 5,
        affected_rows: 0,
        execution_time_ms: 0,
      },
    };
    await settle();

    // Run terminates after tail chunk
    expect(paginate).toHaveBeenCalledTimes(2);
    const footer = host.textContent || "";
    expect(footer).toMatch(/all loaded/i);
  });

  it("does not report all loaded if reload lands at cap with unknown total and missing has_more (#12418)", async () => {
    const { host, settingsStore, gridState } = mountGrid({ pageOffset: 80 });
    settingsStore.updateEditorSettings({ dataGridRenderMode: "dom", queryResultMaxRowsEnabled: true, queryResultMaxRows: 5 });
    gridState.value = {
      context: "table-data",
      pageLimit: 10,
      pageOffset: 80,
      totalRowCount: undefined,
      result: { columns: ["id"], rows: [[1]], has_more: false, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();
    host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!.click();
    await settle();

    // Reload returned exactly 5 rows (the cap), but has_more is undefined
    gridState.value = {
      context: "table-data",
      pageLimit: 5,
      pageOffset: 0,
      totalRowCount: undefined,
      result: {
        columns: ["id"],
        rows: Array.from({ length: 5 }, (_, index) => [index + 1]),
        has_more: undefined,
        affected_rows: 0,
        execution_time_ms: 0,
      },
    };
    await settle();

    const footer = host.textContent || "";
    expect(footer).not.toMatch(/all loaded/i);
  });
});

describe("DataGrid multi-chunk load-all run", () => {
  it("keeps loading consecutive chunks across multiple post-flush ticks until total is reached (#11230)", async () => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ infiniteScroll: true, pageOffset: 0, totalRowCount: 260_000 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000 });
    const initialRows = Array.from({ length: 500 }, (_, index) => [index]);
    gridState.value = {
      context: "table-data",
      pageLimit: 500,
      pageOffset: 0,
      totalRowCount: 260_000,
      result: { columns: ["id"], rows: initialRows, has_more: true, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();

    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.loadAllAndGoToLastRow")}"]`)!;
    button.click();
    await settle();

    const confirmButton = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === i18n.global.t("grid.loadAllRowsContinue"));
    if (confirmButton) {
      confirmButton.click();
      await settle();
    }

    expect(paginate).toHaveBeenCalledOnce();
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([500, 99_500]);
    expect(paginate.mock.calls[0]?.[4]).toBe(true);

    const chunk1Rows = [...initialRows, ...Array.from({ length: 99_500 }, (_, index) => [index + 500])];
    gridState.value = {
      ...gridState.value,
      result: { columns: ["id"], rows: chunk1Rows, has_more: true, appended_from_row_count: 500, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();

    expect(paginate).toHaveBeenCalledTimes(2);
    expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([100_000, 99_500]);
    expect(paginate.mock.calls[1]?.[4]).toBe(true);

    const chunk2Rows = [...chunk1Rows, ...Array.from({ length: 99_500 }, (_, index) => [index + 100_000])];
    gridState.value = {
      ...gridState.value,
      result: { columns: ["id"], rows: chunk2Rows, has_more: true, appended_from_row_count: 100_000, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();

    expect(paginate).toHaveBeenCalledTimes(3);
    expect(paginate.mock.calls[2]?.slice(0, 2)).toEqual([199_500, 60_500]);
    expect(paginate.mock.calls[2]?.[4]).toBe(true);

    const chunk3Rows = [...chunk2Rows, ...Array.from({ length: 60_500 }, (_, index) => [index + 199_500])];
    gridState.value = {
      ...gridState.value,
      result: { columns: ["id"], rows: chunk3Rows, has_more: false, appended_from_row_count: 199_500, affected_rows: 0, execution_time_ms: 0 },
    };
    await settle();

    expect(paginate).toHaveBeenCalledTimes(3);
  });
});

describe("DataGrid result column count", () => {
  it.each(["results", "table-data"])("shows the returned column count for %s, including empty results", async (context) => {
    const { host, gridState } = mountGrid();
    gridState.value = { context, result: { columns: ["id", "name", "email"], rows: [[1, "Alice", "alice@example.test"]], affected_rows: 0, execution_time_ms: 1 } };
    await settle();
    const count = () => host.querySelector("[data-grid-column-count]")?.textContent;
    expect(count()).toBe(i18n.global.t("grid.columnsCount", { count: 3 }));
    gridState.value = { context, result: { columns: ["id", "name"], rows: [], affected_rows: 0, execution_time_ms: 1 } };
    await settle();
    expect(count()).toBe(i18n.global.t("grid.columnsCount", { count: 2 }));
    gridState.value = { context, result: { columns: [], rows: [], affected_rows: 7, execution_time_ms: 1 } };
    await settle();
    expect(host.querySelector("[data-grid-column-count]")).toBeNull();
    expect(host.textContent).toContain(i18n.global.t("grid.rowsAffected", { count: 7 }));
  });
});

describe("total page count in the result footer (#13848)", () => {
  function pageCount(host: HTMLElement) {
    return host.querySelector("[data-pagination-total-pages]");
  }

  it("shows the total before the page-size menu and rounds a partial last page up", async () => {
    const { host } = mountGrid({ totalRowCount: 251, pageOffset: 0 });
    await settle();
    const total = pageCount(host);
    expect(total?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 3 }));
    expect(total?.nextElementSibling?.textContent).toContain("100");
  });

  it("updates when the page size or exact result count changes", async () => {
    const { host, gridState } = mountGrid({ totalRowCount: 251, pageOffset: 0 });
    await settle();
    gridState.value = { pageLimit: 200 };
    await settle();
    expect(pageCount(host)?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 2 }));
    gridState.value = { pageLimit: 200, totalRowCount: 50 };
    await settle();
    expect(pageCount(host)?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 1 }));
  });

  it("does not invent a total when more rows exist and the count is unknown", async () => {
    const { host, gridState } = mountGrid({ pageOffset: 0 });
    gridState.value = {
      totalRowCount: undefined,
      result: markRaw({ columns: ["id"], rows: Array.from({ length: 100 }, (_, i) => [i]), affected_rows: 0, execution_time_ms: 0, has_more: true, page_has_more: true }),
    };
    await settle();
    expect(pageCount(host)).toBeNull();
  });

  it("does not present an estimated count as an exact total", async () => {
    const { host, gridState } = mountGrid({ totalRowCount: 1000, pageOffset: 0 });
    gridState.value = {
      totalRowCountIsExact: false,
      result: markRaw({ columns: ["id"], rows: Array.from({ length: 100 }, (_, i) => [i]), affected_rows: 0, execution_time_ms: 0, has_more: true, page_has_more: true }),
    };
    await settle();
    expect(pageCount(host)).toBeNull();
  });

  it("shows the last page once the backend confirms there are no more pages", async () => {
    const { host, gridState } = mountGrid({ pageOffset: 200 });
    gridState.value = {
      totalRowCount: undefined,
      result: markRaw({ columns: ["id"], rows: [[201]], affected_rows: 0, execution_time_ms: 0, page_has_more: false }),
    };
    await settle();
    expect(pageCount(host)?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 3 }));
  });

  it("keeps empty results consistent with the existing single-page navigation", async () => {
    const { host } = mountGrid({ totalRowCount: 0, pageOffset: 0, empty: true });
    await settle();
    expect(pageCount(host)?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 1 }));
  });

  it("hides the page count when pagination is disabled", async () => {
    const { host } = mountGrid({ paginationEnabled: false });
    await settle();
    expect(pageCount(host)).toBeNull();
  });

  it("hides the page count in infinite-scroll mode", async () => {
    const { host } = mountGrid({ infiniteScroll: true });
    await settle();
    expect(pageCount(host)).toBeNull();
  });
});

describe("SQL query result pagination past page 100 (#16521)", () => {
  function pageJumpInput(host: HTMLElement): HTMLInputElement {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${i18n.global.t("grid.jumpToPage")}"]`);
    if (!input) throw new Error("Page jump input not found");
    return input;
  }

  function nextPageButton(host: HTMLElement): HTMLButtonElement {
    const input = pageJumpInput(host);
    const button = input.nextElementSibling as HTMLButtonElement | null;
    if (!button || button.tagName !== "BUTTON") throw new Error("Next page button not found");
    return button;
  }

  function lastPageButton(host: HTMLElement): HTMLButtonElement {
    const button = nextPageButton(host).nextElementSibling as HTMLButtonElement | null;
    if (!button || button.tagName !== "BUTTON") throw new Error("Last page button not found");
    return button;
  }

  it("navigates past page 100 via Next, direct page input, and Last when total exceeds queryResultMaxRows", async () => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ pageOffset: 99_000, totalRowCount: 250_000 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000, pageSize: 1000 });
    const rows = Array.from({ length: 1000 }, (_, index) => [99_001 + index]);
    gridState.value = {
      context: "results",
      databaseType: "mysql",
      pageSql: "SELECT * FROM orders WHERE status = 'paid' LIMIT 1000 OFFSET 99000",
      pageLimit: 1000,
      pageOffset: 99_000,
      totalRowCount: 250_000,
      result: markRaw({ columns: ["id"], rows, affected_rows: 0, execution_time_ms: 1 }),
    };
    await settle();

    // Footer reflects all 250 pages instead of clamping to 100 pages (100,000 / 1,000).
    expect(host.querySelector("[data-pagination-total-pages]")?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 250 }));
    const input = pageJumpInput(host);
    expect(input.value).toBe("100");
    expect(nextPageButton(host).disabled).toBe(false);
    expect(lastPageButton(host).disabled).toBe(false);

    // Clicking Next advances from page 100 to page 101 (offset 100,000).
    nextPageButton(host).click();
    await settle();
    expect(paginate).toHaveBeenCalledTimes(1);
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([100_000, 1000]);

    // Typing a page number > 100 and pressing Enter jumps directly to page 105.
    input.value = "105";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(paginate).toHaveBeenCalledTimes(2);
    expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([104_000, 1000]);

    // Clicking Last jumps to the real last page (page 250, offset 249,000).
    lastPageButton(host).click();
    await settle();
    expect(paginate).toHaveBeenCalledTimes(3);
    expect(paginate.mock.calls[2]?.slice(0, 2)).toEqual([249_000, 1000]);
  });

  it("navigates past page 100 when total row count is unknown on a full server-side SQL page", async () => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ pageOffset: 99_000 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000, pageSize: 1000 });
    const rows = Array.from({ length: 1000 }, (_, index) => [99_001 + index]);
    gridState.value = {
      context: "results",
      databaseType: "mysql",
      pageSql: "SELECT * FROM orders WHERE status = 'paid' LIMIT 1000 OFFSET 99000",
      pageLimit: 1000,
      pageOffset: 99_000,
      totalRowCount: undefined,
      result: markRaw({ columns: ["id"], rows, affected_rows: 0, execution_time_ms: 1 }),
    };
    await settle();

    expect(host.querySelector("[data-pagination-total-pages]")).toBeNull();
    expect(nextPageButton(host).disabled).toBe(false);

    nextPageButton(host).click();
    await settle();
    expect(paginate).toHaveBeenCalledTimes(1);
    expect(paginate.mock.calls[0]?.slice(0, 2)).toEqual([100_000, 1000]);

    const input = pageJumpInput(host);
    input.value = "120";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(paginate).toHaveBeenCalledTimes(2);
    expect(paginate.mock.calls[1]?.slice(0, 2)).toEqual([119_000, 1000]);
  });

  it("keeps cumulative cursor results without server-side SQL pagination bounded by queryResultMaxRows", async () => {
    const { host, paginate, settingsStore, gridState } = mountGrid({ pageOffset: 99_000, totalRowCount: 250_000 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000, pageSize: 1000 });
    const rows = Array.from({ length: 1000 }, (_, index) => [99_001 + index]);
    gridState.value = {
      context: "results",
      databaseType: "oracle",
      pageSql: undefined,
      pageLimit: 1000,
      pageOffset: 99_000,
      totalRowCount: 250_000,
      result: markRaw({ columns: ["id"], rows, has_more: false, affected_rows: 0, execution_time_ms: 1 }),
    };
    await settle();

    expect(host.querySelector("[data-pagination-total-pages]")?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 100 }));
    expect(nextPageButton(host).disabled).toBe(true);

    const input = pageJumpInput(host);
    input.value = "105";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(input.value).toBe("100");
    expect(paginate).not.toHaveBeenCalled();
  });

  it("clamps Agent cursor pagination totals to enabled queryResultMaxRows unless explicitly overridden (#16273)", async () => {
    const { host, settingsStore, gridState } = mountGrid({ pageOffset: 0, totalRowCount: 250_000 });
    settingsStore.updateEditorSettings({ queryResultMaxRowsEnabled: true, queryResultMaxRows: 100_000, pageSize: 200_000 });
    gridState.value = {
      context: "results",
      databaseType: "kingbase",
      pageSql: undefined,
      pageLimit: 200_000,
      pageOffset: 0,
      totalRowCount: 250_000,
      result: markRaw({ columns: ["id"], rows: [[1], [2]], has_more: false, affected_rows: 0, execution_time_ms: 1 }),
    };
    await settle();

    // Without override: effective page size is capped to 100,000 and total is bounded to 100,000.
    expect(host.querySelector("[data-pagination-total-pages]")?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 1 }));
    expect(Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).some((button) => button.textContent?.includes("100000 / 200000"))).toBe(true);

    // With explicit per-query override: 200,000-row Agent cursor page is not clamped back to 100,000.
    gridState.value = {
      ...gridState.value,
      queryResultMaxRowsOverride: 200_000,
    };
    await settle();

    expect(host.querySelector("[data-pagination-total-pages]")?.textContent).toBe(i18n.global.t("grid.totalPages", { count: 1 }));
    expect(Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).some((button) => button.textContent?.includes("100000 / 200000"))).toBe(false);
  });
});
