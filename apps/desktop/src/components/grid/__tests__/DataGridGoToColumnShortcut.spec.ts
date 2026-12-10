// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, ref, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { DatabaseType, QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";
import HBaseBrowser from "@/components/hbase/HBaseBrowser.vue";
import * as api from "@/lib/backend/api";
import type { DataGridToolbarActionCapability } from "@/lib/dataGrid/dataGridToolbar";
import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";

vi.mock("@/lib/metadata/objectDdlCache", () => ({
  loadObjectDdl: vi.fn(async () => ({ ddl: "CREATE TABLE users (id INT);", cacheStatus: "remote" })),
}));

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
    displayableColumns?: boolean;
    columns?: string[];
    slots?: Record<string, () => ReturnType<typeof h>>;
    withTableMetadata?: boolean;
    context?: "table-data" | "results";
    columnLayoutScopeKey?: string;
    queryMultiSource?: boolean;
    databaseType?: DatabaseType;
    sourceDatabase?: string;
    joinedWriteTargetCount?: number;
    filterControls?: boolean;
  } = {},
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "canvas",
    shortcuts: {
      ...settingsStore.editorSettings.shortcuts,
      goToColumn: "Mod+G",
    },
  });
  const result = markRaw<QueryResult>({
    columns: options.columns ?? ["id"],
    rows: [Array.from({ length: (options.columns ?? ["id"]).length }, (_, index) => index + 1)],
    affected_rows: 0,
    execution_time_ms: 0,
    hidden_column_indexes: options.displayableColumns === false ? [0] : undefined,
  });

  const grid = ref<{
    tableInfoToolbarCapability: DataGridToolbarActionCapability;
    goToColumnToolbarCapability: DataGridToolbarActionCapability;
    moveDisplayableColumn: (fromDisplayableIndex: number, toDisplayableIndex: number) => void;
  }>();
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
              h(
                DataGrid,
                {
                  ref: grid,
                  result,
                  databaseType: options.databaseType ?? "mysql",
                  context: options.context ?? "table-data",
                  columnLayoutScopeKey: options.columnLayoutScopeKey,
                  onExecuteSql: options.filterControls ? async () => undefined : undefined,
                  queryMultiSource: options.queryMultiSource,
                  joinedWriteTargets: options.joinedWriteTargetCount ? Array.from({ length: options.joinedWriteTargetCount }, (_, index) => ({ tableMeta: { tableName: `table_${index}`, columns: [], primaryKeys: [] }, sourceColumns: ["id"] })) : undefined,
                  ...(options.withTableMetadata
                    ? {
                        connectionId: "test-connection",
                        database: "test-database",
                        tableMeta: { tableName: "users", database: options.sourceDatabase, schema: options.databaseType === "sqlserver" ? "dbo" : "test-database", columns: [], primaryKeys: [] },
                      }
                    : {}),
                },
                options.slots,
              ),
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
  return { ...mounted, settingsStore, grid };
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

function mockToolbarGeometry(geometry: { width: number; filters: number; actions: number; compactActions?: number; leading?: number; conditionInputs?: { where: number; order: number } }) {
  const observers: Array<{ callback: () => void; elements: Set<Element> }> = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      elements = new Set<Element>();
      constructor(callback: () => void) {
        observers.push({ callback, elements: this.elements });
      }
      observe(element: Element) {
        this.elements.add(element);
      }
      unobserve(element: Element) {
        this.elements.delete(element);
      }
      disconnect() {
        this.elements.clear();
      }
    },
  );
  const isLeading = (element: HTMLElement) => !!element.querySelector("[data-test-toolbar-leading]");
  const conditionLabelWidth = (element: HTMLElement) => (element.closest("[data-grid-condition-editor]")?.getAttribute("data-grid-condition-editor") === "where" ? 42 : 67);

  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-grid-condition-input-viewport")) {
      const kind = this.closest("[data-grid-condition-editor]")?.getAttribute("data-grid-condition-editor") === "where" ? "where" : "order";
      const compact = !!this.closest("[data-grid-condition-editor]")?.querySelector(".data-grid-topbar-condition-label--compact");
      return (geometry.conditionInputs?.[kind] ?? 250) + (compact ? conditionLabelWidth(this) : 0);
    }
    if (this.classList.contains("data-grid-topbar-condition-label")) return this.classList.contains("data-grid-topbar-condition-label--compact") ? 0 : conditionLabelWidth(this);
    if (this.classList.contains("data-grid-topbar-shell") || this.dataset.gridTopbarRow === "filters") return geometry.width;
    if (this.dataset.gridTopbarRow === "actions") return isLeading(this) ? (geometry.leading ?? 0) : Math.max(0, geometry.width - (geometry.leading ?? 0));
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("data-grid-topbar-condition-label")) return conditionLabelWidth(this);
    if (this.classList.contains("data-grid-topbar-shell")) return geometry.width;
    if (this.dataset.gridTopbarRow === "filters") return this.querySelector(".data-grid-topbar--compact") ? geometry.width : Math.max(geometry.width, geometry.filters);
    if (this.dataset.gridTopbarRow === "actions") {
      if (isLeading(this)) return geometry.leading ?? 0;
      const actions = this.querySelector(".data-grid-topbar-action-label--compact") ? (geometry.compactActions ?? geometry.actions) : geometry.actions;
      return Math.max(this.clientWidth, actions);
    }
    return 0;
  });
  return (selector = ".data-grid-topbar-shell") => {
    for (const observer of observers) {
      if ([...observer.elements].some((element) => element.matches(selector))) observer.callback();
    }
  };
}

function goToColumnItem(name: string, position: number): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.replaceAll(/\s/g, "") === `${name}#${position}`);
  if (!button) throw new Error(`Go-to-column item ${name} not found`);
  return button;
}

function goToColumnOrder(): string[] {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-column-lookup-panel] button")].map((button) => button.textContent?.replaceAll(/\s/g, "") ?? "").filter((text) => text.includes("#"));
}

function goToColumnEvent(target: HTMLElement): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "g" });
  target.dispatchEvent(event);
  return event;
}

function dialogButton(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === label);
  if (!button) throw new Error(`Dialog button ${label} not found`);
  return button;
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.unstubAllGlobals();
});

describe("DataGrid go-to-column shortcut", () => {
  it("switches between the split and original single-row toolbar layouts", async () => {
    const { host, settingsStore } = mountGrid();
    await settle();

    const topbar = host.querySelector<HTMLElement>("[data-grid-toolbar-layout]");
    expect(topbar?.dataset.gridToolbarLayout).toBe("single");

    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await settle();

    expect(topbar?.dataset.gridToolbarLayout).toBe("split");
    expect(topbar?.classList.contains("grid")).toBe(true);

    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "single" });
    await settle();

    expect(topbar?.dataset.gridToolbarLayout).toBe("single");
    expect(topbar?.classList.contains("flex")).toBe(true);
    expect(host.querySelector('[data-grid-topbar-row="actions"].ml-auto')).not.toBeNull();

    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await settle();

    expect(topbar?.dataset.gridToolbarLayout).toBe("split");
    expect(topbar?.classList.contains("grid")).toBe(true);
    expect(host.querySelector('[data-grid-topbar-row="filters"].data-grid-topbar-scroll--row-divider')).not.toBeNull();
  });

  it("keeps split toolbar labels expanded below the single-row breakpoint and resets layout history", async () => {
    mockToolbarGeometry({ width: 800, filters: 600, actions: 600 });
    const { host, settingsStore } = mountGrid();
    await settle();
    const refresh = () => host.querySelector<HTMLElement>('[data-toolbar-action="refresh"] .data-grid-topbar-action-label');
    await vi.waitFor(() => expect(refresh()?.classList.contains("data-grid-topbar-action-label--compact")).toBe(true));

    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(refresh()?.classList.contains("data-grid-topbar-action-label--compact")).toBe(false));
    expect(host.querySelector(".data-grid-topbar--compact")).toBeNull();

    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "single" });
    await vi.waitFor(() => expect(refresh()?.classList.contains("data-grid-topbar-action-label--compact")).toBe(true));
    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(refresh()?.classList.contains("data-grid-topbar-action-label--compact")).toBe(false));
  });

  it("compacts split filter controls independently from action labels", async () => {
    const geometry = { width: 800, filters: 900, actions: 500 };
    const resize = mockToolbarGeometry(geometry);
    const { host, settingsStore } = mountGrid();
    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(host.querySelector(".data-grid-topbar--compact")).not.toBeNull());
    expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).toBeNull();

    geometry.width = 940;
    resize();
    await vi.waitFor(() => expect(host.querySelector(".data-grid-topbar--compact")).toBeNull());
    expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).toBeNull();
  });

  it("measures both split action segments and restores their labels when the pane grows", async () => {
    const geometry = { width: 700, filters: 500, actions: 650, compactActions: 450, leading: 100 };
    const resize = mockToolbarGeometry(geometry);
    const { host, settingsStore } = mountGrid({ slots: { "result-toolbar-leading": () => h("span", { "data-test-toolbar-leading": "" }, "Results") } });
    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).not.toBeNull());
    expect(host.querySelector(".data-grid-topbar--compact")).toBeNull();

    geometry.width = 800;
    resize();
    await vi.waitFor(() => expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).toBeNull());
    expect(host.querySelector(".data-grid-topbar--compact")).toBeNull();
  });

  it("restores split action labels while the filter row still needs compact controls", async () => {
    const geometry = { width: 700, filters: 900, actions: 750, compactActions: 450, leading: 100 };
    const resize = mockToolbarGeometry(geometry);
    const { host, settingsStore } = mountGrid({ slots: { "result-toolbar-leading": () => h("span", { "data-test-toolbar-leading": "" }, "Results") } });
    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).not.toBeNull());
    expect(host.querySelector(".data-grid-topbar--compact")).not.toBeNull();

    geometry.width = 900;
    resize();
    await vi.waitFor(() => expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).toBeNull());
    expect(host.querySelector(".data-grid-topbar--compact")).not.toBeNull();

    geometry.width = 940;
    resize();
    await vi.waitFor(() => expect(host.querySelector(".data-grid-topbar--compact")).toBeNull());
  });

  it("compacts WHERE and ORDER BY when inputs become too narrow without row overflow", async () => {
    const geometry = { width: 500, filters: 500, actions: 300, conditionInputs: { where: 150, order: 120 } };
    const resize = mockToolbarGeometry(geometry);
    const { host, settingsStore } = mountGrid({ filterControls: true, withTableMetadata: true });
    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(host.querySelectorAll("[data-grid-condition-editor] > div > .data-grid-topbar-condition-label--compact")).toHaveLength(2));
    expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).toBeNull();

    geometry.width = 800;
    geometry.conditionInputs = { where: 260, order: 230 };
    resize();
    await vi.waitFor(() => expect(host.querySelector(".data-grid-topbar-condition-label--compact")).toBeNull());
  });

  it("remeasures the WHERE/ORDER BY divider without resizing the pane and avoids premature label expansion", async () => {
    const geometry = { width: 800, filters: 800, actions: 300, conditionInputs: { where: 260, order: 120 } };
    const resize = mockToolbarGeometry(geometry);
    const { host, settingsStore } = mountGrid({ filterControls: true, withTableMetadata: true });
    settingsStore.updateEditorSettings({ dataGridToolbarLayout: "split" });
    await vi.waitFor(() => expect(host.querySelectorAll("[data-grid-condition-editor] > div > .data-grid-topbar-condition-label--compact")).toHaveLength(2));

    geometry.conditionInputs.order = 165;
    resize("[data-grid-condition-input-viewport]");
    await settle();
    expect(host.querySelectorAll("[data-grid-condition-editor] > div > .data-grid-topbar-condition-label--compact")).toHaveLength(2);

    geometry.conditionInputs.order = 190;
    resize("[data-grid-condition-input-viewport]");
    await vi.waitFor(() => expect(host.querySelector(".data-grid-topbar-condition-label--compact")).toBeNull());
    expect(host.querySelector('[data-toolbar-action="refresh"] .data-grid-topbar-action-label--compact')).toBeNull();
  });

  it("does not duplicate the DDL action in the table-data toolbar", async () => {
    const { host } = mountGrid({ withTableMetadata: true });
    await settle();

    expect(host.querySelector('[data-toolbar-action="tableInfo"]')).toBeNull();
  });

  it("shows a DDL action for query results with table metadata", async () => {
    const { host, grid } = mountGrid({ withTableMetadata: true, context: "results" });
    await settle();

    expect(grid.value?.tableInfoToolbarCapability.visible).toBe(true);
    expect(grid.value?.tableInfoToolbarCapability.label).toBe("DDL");
    expect(host.querySelector('[data-toolbar-action="tableInfo"]')).toBeNull();
  });

  it.each([1, 2])("hides DDL for a multi-source query with %i writable targets", async (joinedWriteTargetCount) => {
    const { grid } = mountGrid({ withTableMetadata: true, context: "results", queryMultiSource: true, joinedWriteTargetCount });
    await settle();
    expect(grid.value?.tableInfoToolbarCapability.visible).toBe(false);
  });

  it.each([
    { withTableMetadata: false, databaseType: "mysql" as const },
    { withTableMetadata: true, databaseType: "mongodb" as const },
  ])("hides DDL without a supported source: %j", async (options) => {
    const { grid } = mountGrid({ ...options, context: "results" });
    await settle();
    expect(grid.value?.tableInfoToolbarCapability.visible).toBe(false);
  });

  it.each([undefined, "reporting"])("opens DDL using source database %s with execution-database fallback", async (sourceDatabase) => {
    const { host, settingsStore, grid } = mountGrid({ withTableMetadata: true, context: "results", databaseType: "sqlserver", sourceDatabase });
    settingsStore.updateEditorSettings({ tableInfoActiveTab: "indexes" });
    await settle();
    await grid.value!.tableInfoToolbarCapability.onTrigger();
    await vi.waitFor(() => {
      expect(loadObjectDdl).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "test-connection", database: sourceDatabase ?? "test-database", schema: "dbo", tableName: "users" }), expect.anything());
      expect(host.querySelector("[data-table-info-drawer]")?.textContent).toContain("CREATE TABLE");
    });
    expect(grid.value?.tableInfoToolbarCapability.active).toBe(true);
  });

  it("keeps result actions and query filters in their separate toolbar rows", async () => {
    const { host } = mountGrid({
      slots: {
        "result-toolbar-leading": () => h("span", { "data-testid": "result-view" }, "结果视图"),
        "result-toolbar-actions": () => h("span", { "data-testid": "result-actions" }, "结果操作"),
        "search-bar": () => h("span", { "data-testid": "search-controls" }, "文档筛选"),
      },
    });
    await settle();

    const actionRowSelector = '[data-grid-topbar-row="actions"]';
    const filterRowSelector = '[data-grid-topbar-row="filters"]';
    expect(host.querySelector('[data-testid="result-view"]')?.closest(actionRowSelector)).not.toBeNull();
    expect(host.querySelector('[data-testid="result-actions"]')?.closest(actionRowSelector)).not.toBeNull();
    expect(host.querySelector('[data-testid="search-controls"]')?.closest(filterRowSelector)).not.toBeNull();
  });

  it("opens and consumes the configured shortcut when a column is displayable", async () => {
    const { host } = mountGrid();
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);
    root.focus();
    expect(document.activeElement).toBe(root);

    const event = goToColumnEvent(root);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(host.querySelector("[data-column-lookup-panel]")).not.toBeNull();
    expect(document.activeElement?.getAttribute("placeholder")).toBe("Search column/comment...");
  });

  it("toggles the column lookup panel from its toolbar capability", async () => {
    const { host, grid } = mountGrid({ columns: ["id", "name"] });
    await settle();

    expect(grid.value?.goToColumnToolbarCapability.active).toBe(false);

    await grid.value!.goToColumnToolbarCapability.onTrigger();
    await settle();

    expect(host.querySelector("[data-column-lookup-panel]")).not.toBeNull();
    expect(grid.value?.goToColumnToolbarCapability.active).toBe(true);

    await grid.value!.goToColumnToolbarCapability.onTrigger();
    await settle();

    expect(host.querySelector("[data-column-lookup-panel]")).toBeNull();
    expect(grid.value?.goToColumnToolbarCapability.active).toBe(false);
  });

  it.each([
    { view: "table", modifier: { ctrlKey: true } },
    { view: "transpose", modifier: { metaKey: true } },
  ])("routes Find to the focused column lookup or data grid in $view view", async ({ view, modifier }) => {
    const { host } = mountGrid({ columns: ["id", "name"] });
    await settle();
    const root = gridRoot(host);
    root.focus();
    if (view === "transpose") {
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      await settle();
      expect(host.querySelector("[data-grid-transpose-header]")).not.toBeNull();
    }
    goToColumnEvent(root);
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-panel] input")!;
    expect(document.activeElement).toBe(input);
    input.value = "name";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);
    await settle();

    const find = () => new KeyboardEvent("keydown", { key: "f", ...modifier, bubbles: true, cancelable: true });
    input.dispatchEvent(find());
    await settle();
    expect(host.querySelector("[data-grid-search-bar]")).toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("name");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);

    root.focus();
    root.dispatchEvent(find());
    await settle();
    expect(document.activeElement).toBe(host.querySelector("[data-grid-search-bar] input"));
  });

  it.each([
    { binding: "Mod+Shift+J", keys: { key: "J", shiftKey: true } },
    { binding: "Mod+Alt+Enter", keys: { key: "Enter", altKey: true } },
  ])("honors $binding as Find in column lookup and as transpose on the grid", async ({ binding, keys }) => {
    const { host, settingsStore } = mountGrid({ columns: ["id", "name"] });
    settingsStore.updateEditorSettings({ shortcuts: { ...settingsStore.editorSettings.shortcuts, focusSearch: binding, toggleTranspose: binding } });
    await settle();
    goToColumnEvent(gridRoot(host));
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    input.value = "name";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);
    await settle();

    const oldShortcut = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(oldShortcut);
    expect(oldShortcut.defaultPrevented).toBe(false);
    expect(input.selectionStart).toBe(input.value.length);

    const remappedFind = () => new KeyboardEvent("keydown", { ...keys, ctrlKey: true, bubbles: true, cancelable: true });
    const newShortcut = remappedFind();
    input.dispatchEvent(newShortcut);
    await settle();
    expect(newShortcut.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
    expect(host.querySelector("[data-grid-search-bar]")).toBeNull();

    const root = gridRoot(host);
    root.focus();
    root.dispatchEvent(remappedFind());
    await settle();
    expect(host.querySelector("[data-grid-transpose-header]")).not.toBeNull();
    expect(host.querySelector("[data-grid-search-bar]")).toBeNull();
  });

  it.each([
    { binding: "Mod+F", keys: { key: "f" }, menuKey: "Enter" },
    { binding: "Mod+Alt+Enter", keys: { key: "Enter", altKey: true }, menuKey: "ArrowDown" },
  ])("routes $binding from the match-mode button and opens its menu with $menuKey", async ({ binding, keys, menuKey }) => {
    const { host, settingsStore } = mountGrid();
    settingsStore.updateEditorSettings({ shortcuts: { ...settingsStore.editorSettings.shortcuts, focusSearch: binding } });
    await settle();
    goToColumnEvent(gridRoot(host));
    await settle();
    const trigger = host.querySelector<HTMLButtonElement>('[data-column-lookup-panel] button[aria-haspopup="menu"]')!;
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { ...keys, metaKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(input);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: menuKey, bubbles: true, cancelable: true }));
    await settle();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens column lookup and refocuses its search with a shared Go to Column and Find shortcut", async () => {
    const { host, settingsStore } = mountGrid();
    settingsStore.updateEditorSettings({ shortcuts: { ...settingsStore.editorSettings.shortcuts, goToColumn: "Mod+F", focusSearch: "Mod+F" } });
    await settle();
    const find = () => new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true });
    const root = gridRoot(host);
    root.focus();
    root.dispatchEvent(find());
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    expect(document.activeElement).toBe(input);
    input.value = "id";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);

    const trigger = host.querySelector<HTMLButtonElement>('[data-column-lookup-panel] button[aria-haspopup="menu"]')!;
    trigger.focus();
    trigger.dispatchEvent(find());
    await settle();
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[data-grid-search-bar]")).toBeNull();
  });

  it("moves the lookup selection with arrows and chooses it with Enter", async () => {
    const { host } = mountGrid({ columns: ["id", "name"] });
    await settle();
    const root = gridRoot(host);
    root.focus();
    goToColumnEvent(root);
    await settle();

    const input = document.activeElement as HTMLInputElement;
    const down = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" });
    input.dispatchEvent(down);
    await settle();

    expect(down.defaultPrevented).toBe(true);
    expect(goToColumnItem("name", 2).classList).toContain("bg-accent");

    const enter = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" });
    input.dispatchEvent(enter);
    await settle();

    expect(enter.defaultPrevented).toBe(true);
    expect(host.querySelector("[data-column-lookup-panel]")).not.toBeNull();
    expect(document.activeElement).toBe(root);
  });

  it("toggles the selected column lookup text without changing a collapsed selection", async () => {
    const { host, settingsStore } = mountGrid({ columns: ["id", "user_accounts"] });
    settingsStore.updateEditorSettings({ shortcuts: { ...settingsStore.editorSettings.shortcuts, toggleCaseSelection: "Shift+F6" } });
    await settle();
    goToColumnEvent(gridRoot(host));
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;

    const insertText = vi.fn((_command: string, _showUi: boolean, replacement?: string) => {
      input.setRangeText(replacement ?? "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: insertText });
    try {
      input.focus();
      input.value = "user_accounts";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      input.setSelectionRange(0, 4);
      const toggle = () => new KeyboardEvent("keydown", { key: "F6", code: "F6", shiftKey: true, bubbles: true, cancelable: true });
      const event = toggle();
      input.dispatchEvent(event);
      await settle();
      expect(event.defaultPrevented).toBe(true);
      expect(insertText).toHaveBeenCalledWith("insertText", false, "USER");
      expect(input.value).toBe("USER_accounts");
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);

      input.setSelectionRange(4, 4);
      const noSelection = toggle();
      input.dispatchEvent(noSelection);
      expect(noSelection.defaultPrevented).toBe(false);
      expect(insertText).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it.each([
    { key: "Enter", isComposing: true },
    { key: "Enter", keyCode: 229 },
    { key: "Escape", isComposing: true },
    { key: "ArrowDown", isComposing: true },
    { key: "ArrowUp", keyCode: 229 },
  ])("leaves the column lookup unchanged during IME input: %j", async (init) => {
    const { host } = mountGrid({ columns: ["id", "name"] });
    await settle();
    goToColumnEvent(gridRoot(host));
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-panel] input")!;
    expect(document.activeElement).toBe(input);

    const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(goToColumnItem("id", 1).classList).toContain("bg-accent");
  });

  it.each(["before", "after", "tied"] as const)("keeps the IME confirmation Enter separate from selecting a column (%s)", async (order) => {
    const { host } = mountGrid({ columns: ["编号", "名称"] });
    await settle();
    const root = gridRoot(host);
    goToColumnEvent(root);
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value = "名";
    const confirm = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true });
    if (order === "before") input.dispatchEvent(confirm);
    const commit = Object.assign(new Event("compositionend", { bubbles: true }), { data: "名" });
    input.dispatchEvent(commit);
    if (order === "after") {
      Object.defineProperty(confirm, "timeStamp", { value: commit.timeStamp - 1 });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    } else if (order === "tied") {
      Object.defineProperty(confirm, "timeStamp", { value: commit.timeStamp });
    }
    if (order !== "before") input.dispatchEvent(confirm);
    await settle();

    expect(confirm.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(goToColumnOrder()).toEqual(["名称#2"]);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(root);
  });

  it.each([0, 1, 70])("selects the matched column on the first new Enter after a mouse IME commit (timestamp delta %i ms)", async (delay) => {
    const { host } = mountGrid({ columns: ["编号", "名称"] });
    await settle();
    const root = gridRoot(host);
    goToColumnEvent(root);
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    input.value = "名";
    const commit = Object.assign(new Event("compositionend", { bubbles: true }), { data: "名" });
    input.dispatchEvent(commit);
    await settle();
    expect(goToColumnOrder()).toEqual(["名称#2"]);
    if (delay === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const enter = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true });
    Object.defineProperty(enter, "timeStamp", { value: commit.timeStamp + delay });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(root);
  });

  it.each(["cancel", "blur", "keyup"])("accepts an intentional Enter after IME %s", async (scenario) => {
    const { host } = mountGrid();
    await settle();
    const root = gridRoot(host);
    goToColumnEvent(root);
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    input.dispatchEvent(Object.assign(new Event("compositionend", { bubbles: true }), { data: scenario === "cancel" ? "" : "字" }));
    if (scenario === "blur") {
      root.focus();
      input.focus();
    } else if (scenario === "keyup") {
      input.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
    }
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(root);
  });

  it("discards active composition when the column lookup is closed", async () => {
    const { host, grid } = mountGrid();
    await settle();
    const root = gridRoot(host);
    goToColumnEvent(root);
    await settle();
    const lookupInput = () => host.querySelector<HTMLInputElement>("[data-column-lookup-search]")!;
    lookupInput().dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await grid.value!.goToColumnToolbarCapability.onTrigger();
    await settle();
    expect(host.querySelector("[data-column-lookup-panel]")).toBeNull();
    goToColumnEvent(root);
    await settle();
    lookupInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(root);
  });

  it("requires confirmation before persisting table-data column order", async () => {
    const { host, grid } = mountGrid({ columns: ["id", "name"], columnLayoutScopeKey: "test-confirm-column-order-save" });
    await settle();

    grid.value!.moveDisplayableColumn(1, 0);
    await settle();

    expect(document.body.textContent).toContain(i18n.global.t("grid.confirmColumnOrderTitle"));
    dialogButton(i18n.global.t("common.save")).click();
    await settle();

    const root = gridRoot(host);
    root.focus();
    goToColumnEvent(root);
    await settle();

    expect(goToColumnOrder()).toEqual(["name#2", "id#1"]);
  });

  it("discards a table-data column reorder when confirmation is cancelled", async () => {
    const { host, grid } = mountGrid({ columns: ["id", "name"], columnLayoutScopeKey: "test-confirm-column-order-cancel" });
    await settle();

    grid.value!.moveDisplayableColumn(1, 0);
    await settle();

    expect(document.body.textContent).toContain(i18n.global.t("grid.confirmColumnOrderTitle"));
    dialogButton(i18n.global.t("common.cancel")).click();
    await settle();

    const root = gridRoot(host);
    root.focus();
    goToColumnEvent(root);
    await settle();

    expect(goToColumnOrder()).toEqual(["id#1", "name#2"]);
  });

  it("does not consume a shared Go to Column and Find shortcut without a displayable column", async () => {
    const { host, settingsStore } = mountGrid({ displayableColumns: false });
    settingsStore.updateEditorSettings({ shortcuts: { ...settingsStore.editorSettings.shortcuts, focusSearch: "Mod+G" } });
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);

    const event = goToColumnEvent(root);
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledOnce();
    expect(host.querySelector("[data-column-lookup-panel]")).toBeNull();
  });

  it("does not trigger or consume shortcuts from editable targets", async () => {
    const { host } = mountGrid();
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);
    const targets = [document.createElement("input"), document.createElement("textarea"), document.createElement("div"), document.createElement("div")];
    targets[2]!.setAttribute("contenteditable", "true");
    targets[3]!.setAttribute("role", "textbox");

    for (const target of targets) {
      root.append(target);
      const event = goToColumnEvent(target);
      expect(event.defaultPrevented).toBe(false);
    }
    await settle();

    expect(bubbled).toHaveBeenCalledTimes(targets.length);
    expect(host.querySelector("[data-column-lookup-panel]")).toBeNull();
  });

  it("leaves an unmatched root event untouched", async () => {
    const { host } = mountGrid();
    await settle();
    const root = gridRoot(host);
    const bubbled = vi.fn();
    host.addEventListener("keydown", bubbled);
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "j" });

    root.dispatchEvent(event);
    await settle();

    expect(event.defaultPrevented).toBe(false);
    expect(bubbled).toHaveBeenCalledOnce();
    expect(host.querySelector("[data-column-lookup-panel]")).toBeNull();
  });

  it("opens Find in the embedded HBase grid with its configured shortcut", async () => {
    vi.spyOn(api, "hbaseScanRows").mockResolvedValue({ rows: [], truncated: false });
    const pinia = createPinia();
    const settingsStore = useSettingsStore(pinia);
    settingsStore.updateEditorSettings({ shortcuts: { ...settingsStore.editorSettings.shortcuts, focusSearch: "Mod+Shift+J" } });
    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(() => h(TooltipProvider, {}, () => h(HBaseBrowser, { tabId: "hbase-tab", connectionId: "hbase-connection", namespace: "default", table: "orders" })));
    app.use(pinia).use(i18n).component("RecycleScroller", RecycleScroller);
    app.mount(host);
    mountedApps.push({ app, host });
    await settle();

    const root = gridRoot(host);
    root.focus();
    const oldFind = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
    root.dispatchEvent(oldFind);
    await settle();
    expect(oldFind.defaultPrevented).toBe(false);
    expect(host.querySelector("[data-grid-search-bar]")).toBeNull();

    const find = new KeyboardEvent("keydown", { key: "J", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    root.dispatchEvent(find);
    await settle();
    expect(find.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(host.querySelector("[data-grid-search-bar] input"));
  });
});
