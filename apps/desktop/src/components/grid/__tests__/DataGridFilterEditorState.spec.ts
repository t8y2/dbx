// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, reactive, shallowRef, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { DataGridFilterEditorView } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearDataGridStructuredFilterStates, dropDataGridStructuredFilterMemoryCache } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { resetDataGridFilterModeOrder, saveDataGridFilterModeOrder } from "@/lib/dataGrid/dataGridFilterModeOrder";
import { clearDataGridSortBuilderMemoryCache } from "@/composables/useDataGridSortBuilder";
import { restoredDataTabReloadFilters } from "@/lib/table/tableDataRefresh";

const backendMocks = vi.hoisted(() => ({
  buildTableSelectSql: vi.fn(async ({ tableName, whereInput, orderBy }: { tableName: string; whereInput?: string; orderBy?: string }) => `SELECT * FROM ${tableName}${whereInput ? ` WHERE ${whereInput}` : ""}${orderBy ? ` ORDER BY ${orderBy}` : ""}`),
  loadEditorSettings: vi.fn().mockResolvedValue({}),
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
  buildDataGridContextFilterCondition: vi.fn(async ({ columnName, value, mode, values }: { columnName: string; value: unknown; mode?: string; values?: unknown[] }) => {
    if (mode === "in") return `\`${columnName}\` IN (${values?.join(", ")})`;
    if (mode === "like") return `\`${columnName}\` LIKE '%${String(value)}%'`;
    return `\`${columnName}\` = ${String(value)}`;
  }),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    listPlugins: async () => [],
    buildTableSelectSql: backendMocks.buildTableSelectSql,
    buildDataGridContextFilterCondition: backendMocks.buildDataGridContextFilterCondition,
    listPlugins: vi.fn().mockResolvedValue([]),
    loadEditorSettings: backendMocks.loadEditorSettings,
    saveEditorSettings: backendMocks.saveEditorSettings,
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

function panelSelector(view: DataGridFilterEditorView): string {
  return view === "conditions" ? "[data-grid-filter-workbench]" : "[data-grid-text-filter-workbench]";
}

function filterToggle(host: HTMLElement): HTMLButtonElement {
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Filter"][aria-expanded]');
  if (!toggle) throw new Error("Filter editor toggle not found");
  return toggle;
}

function sortPanelSelector(view: DataGridFilterEditorView): string {
  return view === "conditions" ? "[data-grid-sort-workbench]" : "[data-grid-text-sort-workbench]";
}

function sortToggle(host: HTMLElement): HTMLButtonElement {
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Sort"][aria-expanded]');
  if (!toggle) throw new Error("Sort editor toggle not found");
  return toggle;
}

function applyButton(host: HTMLElement, view: DataGridFilterEditorView): HTMLButtonElement {
  const panel = host.querySelector(panelSelector(view));
  const button = [...(panel?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((candidate) => candidate.textContent?.trim() === "Apply Filter");
  if (!button) throw new Error("Filter editor apply button not found");
  return button;
}

function sortApplyButton(host: HTMLElement, view: DataGridFilterEditorView): HTMLButtonElement {
  const panel = host.querySelector(sortPanelSelector(view));
  const button = [...(panel?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((candidate) => candidate.textContent?.trim() === "Apply Sort");
  if (!button) throw new Error("Sort editor apply button not found");
  return button;
}

async function selectSortColumn(workbench: Element, columnName: string) {
  const trigger = workbench.querySelector<HTMLElement>('[data-slot="select-trigger"]');
  if (!trigger) throw new Error("Sort column select trigger not found");
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await settle();

  const search = document.querySelector<HTMLInputElement>("[data-sort-column-search] input");
  if (!search) throw new Error("Sort column search input not found");
  search.value = columnName;
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
}

function mountGrid(
  view: DataGridFilterEditorView,
  keepExpanded: boolean,
  options: {
    dataGridOrderByVisible?: boolean;
    initialOrderByInput?: string;
    initialWhereInput?: string;
    sortColumn?: string;
    sortColumnIndex?: number;
    sortDirection?: "asc" | "desc";
    sortMode?: "database" | "local";
    overrides?: Record<string, unknown>;
  } = {},
) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "canvas",
    dataGridFilterEditorView: view,
    dataGridKeepFilterEditorExpanded: keepExpanded,
    dataGridOrderByVisible: options.dataGridOrderByVisible ?? true,
  });
  const result = markRaw<QueryResult>({
    columns: ["id"],
    rows: [[1]],
    affected_rows: 0,
    execution_time_ms: 0,
  });
  const onExecuteSql = vi.fn().mockResolvedValue(undefined);
  const onReload = vi.fn();
  const onSort = vi.fn();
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
                initialOrderByInput: options.initialOrderByInput,
                initialWhereInput: options.initialWhereInput,
                sortColumn: options.sortColumn,
                sortColumnIndex: options.sortColumnIndex,
                sortDirection: options.sortDirection,
                sortMode: options.sortMode,
                tableMeta: {
                  tableName: "items",
                  columns: [{ name: "id", data_type: "int" }],
                  primaryKeys: ["id"],
                },
                onExecuteSql,
                onReload,
                onSort,
                ...options.overrides,
              }),
          },
        );
    },
  });
  const app = createApp(Root);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mountedApps.push({ app, host });
  return { host, onExecuteSql, onReload, onSort };
}

async function settle() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function contextMenuButton(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((candidate) => candidate.textContent?.trim() === label);
  if (!button) throw new Error(`Context menu item not found: ${label}`);
  return button;
}

function openCellCustomFilter(host: HTMLElement) {
  return chooseCellFilter(host, "Custom Filter");
}

async function chooseCellFilter(host: HTMLElement, label: string) {
  // Canvas rendering has no per-cell DOM, so switch to the DOM grid before
  // driving the cell context menu.
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom" });
  await settle();
  const cell = host.querySelector<HTMLElement>('[data-row-index="0"] [data-visible-col-index="0"]');
  if (!cell) throw new Error("Grid cell not found");
  cell.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 12, clientY: 12 }));
  await settle();
  contextMenuButton("Filter").dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
  await settle();
  contextMenuButton(label).click();
  await settle();
}

function unmountGrids() {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
}

afterEach(() => {
  unmountGrids();
  document.querySelectorAll("[data-dbx-context-menu]").forEach((menu) => menu.remove());
  clearDataGridSortBuilderMemoryCache();
  clearDataGridStructuredFilterStates();
  resetDataGridFilterModeOrder("mysql");
});

describe.each(["conditions", "text"] as const)("DataGrid %s filter editor state", (view) => {
  it("keeps a manually opened editor open after apply and still allows manual close", async () => {
    const { host, onExecuteSql } = mountGrid(view, false, { initialWhereInput: "id = 1" });
    await settle();

    expect(host.querySelector(panelSelector(view))).toBeNull();
    filterToggle(host).click();
    await settle();
    expect(host.querySelector(panelSelector(view))).not.toBeNull();

    applyButton(host, view).click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledOnce());
    expect(host.querySelector(panelSelector(view))).not.toBeNull();

    filterToggle(host).click();
    await settle();
    expect(host.querySelector(panelSelector(view))).toBeNull();
  });

  it("previews WHERE edits in the open panel before running a query", async () => {
    const { host, onExecuteSql } = mountGrid(view, true);
    await settle();

    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]');
    if (!where) throw new Error("WHERE input not found");
    const ruleValue = () => host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`${panelSelector(view)} [data-filter-value-editor]`);
    async function enterWhere(value: string) {
      where!.value = value;
      where!.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    }

    await enterWhere("id = 1");
    expect(ruleValue()?.value).toBe("1");
    expect(onExecuteSql).not.toHaveBeenCalled();

    await enterWhere("id = ");
    expect(ruleValue()?.value).toBe("");
    applyButton(host, view).click();
    await settle();
    expect(onExecuteSql).not.toHaveBeenCalled();

    await enterWhere("WHERE (`id`>=2)");
    expect(ruleValue()?.value).toBe("2");
    const field = ruleValue();
    if (!field) throw new Error("Filter rule value not found");
    field.value = "3";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(where.value).toBe("`id` = 3"));
    expect(onExecuteSql).not.toHaveBeenCalled();
    applyButton(host, view).click();

    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE `id` = 3"));
    expect(where.value).toBe("`id` = 3");
  });

  it("syncs a MySQL numeric NOT LIKE predicate without adding wildcards", async () => {
    backendMocks.buildDataGridContextFilterCondition.mockImplementationOnce(async ({ columnName, value }) => `\`${columnName}\` NOT LIKE '${String(value)}'`);
    const { host, onExecuteSql } = mountGrid(view, true);
    await settle();

    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')!;
    where.value = "`id` NOT LIKE  1";
    where.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    const value = host.querySelector<HTMLInputElement>(`${panelSelector(view)} [data-filter-value-editor]`)!;
    expect(value.value).toBe("1");
    expect(host.querySelector(panelSelector(view))?.textContent).toContain("Does not match LIKE pattern");
    expect(onExecuteSql).not.toHaveBeenCalled();

    value.value = "11";
    value.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(where.value).toBe("`id` NOT LIKE '11'"));
    expect(onExecuteSql).not.toHaveBeenCalled();
    applyButton(host, view).click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE `id` NOT LIKE '11'"));
  });

  it("reparses the whole WHERE after out-of-order edits and multiline pastes", async () => {
    const { host, onExecuteSql } = mountGrid(view, true);
    await settle();

    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')!;
    const multiline = "`id` IN (\n  1,\n  11\n)";
    const drafts: Array<[string, string[]]> = [
      ["11", []],
      ["`id` 11", []],
      ["`id` >= 11", ["11"]],
      ["`id` >= 11 AND `id`", []],
      ["`id` >= 11 AND `id` NOT LIKE ", []],
      ["`id` >= 11 AND `id` NOT LIKE 1", ["11", "1"]],
      ["`id` >= 11 OR `id` NOT LIKE 1 AND `id` = 2", []],
      ["`id` IN (\n  1,\n  11", []],
      [multiline, ["1, 11"]],
    ];

    for (const [draft, expectedValues] of drafts) {
      where.value = draft;
      where.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();

      const editorValues = [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(`${panelSelector(view)} [data-filter-value-editor]`)].map((editor) => editor.value).filter(Boolean);
      expect(editorValues, draft).toEqual(expectedValues);
      expect(where.value).toBe(draft);
      expect(onExecuteSql).not.toHaveBeenCalled();
    }

    applyButton(host, view).click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE `id` IN (1, 11)"));
  });

  it("uses the persisted expansion preference only as the initial state", async () => {
    const { host } = mountGrid(view, true);
    await settle();

    expect(host.querySelector(panelSelector(view))).not.toBeNull();
    expect(filterToggle(host).getAttribute("aria-expanded")).toBe("true");

    filterToggle(host).click();
    await settle();
    expect(host.querySelector(panelSelector(view))).toBeNull();

    filterToggle(host).click();
    await settle();
    expect(host.querySelector(panelSelector(view))).not.toBeNull();
  });

  it("opens the matching sort workbench and keeps it mutually exclusive with the filter workbench", async () => {
    const { host } = mountGrid(view, true);
    await settle();

    expect(host.querySelector(panelSelector(view))).not.toBeNull();
    expect(host.querySelector(sortPanelSelector(view))).toBeNull();

    sortToggle(host).click();
    await settle();
    expect(host.querySelector(panelSelector(view))).toBeNull();
    expect(host.querySelector(sortPanelSelector(view))).not.toBeNull();
    expect(sortToggle(host).getAttribute("aria-expanded")).toBe("true");

    filterToggle(host).click();
    await settle();
    expect(host.querySelector(sortPanelSelector(view))).toBeNull();
    expect(host.querySelector(panelSelector(view))).not.toBeNull();
  });

  it("closes and removes the sort workbench when dataGridOrderByVisible is toggled off", async () => {
    const { host } = mountGrid(view, false);
    await settle();

    expect(host.querySelector(sortPanelSelector(view))).toBeNull();
    const toggle = sortToggle(host);
    toggle.click();
    await settle();
    expect(host.querySelector(sortPanelSelector(view))).not.toBeNull();
    expect(sortToggle(host).getAttribute("aria-expanded")).toBe("true");

    useSettingsStore().updateEditorSettings({ dataGridOrderByVisible: false });
    await settle();

    expect(host.querySelector(sortPanelSelector(view))).toBeNull();
    // Column-header sorting remains available when the toolbar editor is hidden.
    expect(toggle.isConnected).toBe(false);
  });

  it("deactivates active structured sort and re-queries without ORDER BY when dataGridOrderByVisible is toggled off", async () => {
    const { host, onExecuteSql, onSort } = mountGrid(view, false);
    await settle();

    sortToggle(host).click();
    await settle();
    const workbench = host.querySelector(sortPanelSelector(view));
    if (!workbench) throw new Error("Sort workbench not found");
    await selectSortColumn(workbench, "id");

    sortApplyButton(host, view).click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledTimes(1));
    expect(onExecuteSql.mock.calls[0][0]).toContain("ORDER BY `id` ASC");

    useSettingsStore().updateEditorSettings({ dataGridOrderByVisible: false });
    await settle();

    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledTimes(2));
    expect(onExecuteSql.mock.calls[1][0]).not.toContain("ORDER BY");
    expect(host.querySelector(sortPanelSelector(view))).toBeNull();

    // Subsequent column sort when ORDER BY is hidden does not stack with previous structured sort
    const sortBtn = host.querySelector<HTMLButtonElement>('button[title="Sort"]');
    if (sortBtn) {
      sortBtn.click();
      await settle();
      const ascItem = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Sort Database Ascending"));
      ascItem?.click();
      await settle();
      expect(onSort).toHaveBeenCalledWith("id", 0, "asc", undefined, "database", "`id` ASC");
    }
  });

  it("clears restored column and manual sorts when mounted with ORDER BY hidden", async () => {
    const { onExecuteSql, onSort } = mountGrid(view, false, {
      dataGridOrderByVisible: false,
      initialOrderByInput: "`id` ASC",
      sortColumn: "id",
      sortColumnIndex: 0,
      sortDirection: "asc",
      sortMode: "database",
    });
    await settle();

    expect(onSort).toHaveBeenCalledWith("id", 0, null, undefined, "database", "");
    expect(onExecuteSql).not.toHaveBeenCalled();
  });
});

describe("DataGrid custom filter menu", () => {
  it.each(["quick", "conditions", "text"] as const)("opens the rule builder seeded from the right-clicked cell in %s view", async (view) => {
    saveDataGridFilterModeOrder("mysql", ["like", "equals"]);
    const { host } = mountGrid(view, false);
    await settle();

    await openCellCustomFilter(host);

    expect(host.querySelector("[data-grid-filter-workbench]")).not.toBeNull();
    const valueEditor = [...host.querySelectorAll<HTMLInputElement>("[data-filter-value-editor]")].find((input) => input.value === "1");
    expect(valueEditor, "seeded value editor").toBeDefined();
    expect(valueEditor?.closest("[data-filter-rule-item]")?.textContent).toContain("Equals");
    await vi.waitFor(() => expect(document.activeElement).toBe(valueEditor));
    await vi.waitFor(() => expect(host.querySelector("[data-grid-filter-workbench]")?.textContent).toContain("`id` = 1"));
  });
});

describe("DataGrid toolbar refresh and context filters", () => {
  function whereInput(host: HTMLElement): HTMLTextAreaElement {
    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]');
    if (!where) throw new Error("WHERE input not found");
    return where;
  }

  async function typeWhere(host: HTMLElement, value: string) {
    const where = whereInput(host);
    where.value = value;
    where.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  }

  async function refresh(host: HTMLElement) {
    const button = host.querySelector<HTMLButtonElement>('[data-toolbar-action="refresh"]');
    if (!button) throw new Error("Refresh button not found");
    button.click();
    await settle();
  }

  const reloadedWhere = (onReload: ReturnType<typeof vi.fn>) => onReload.mock.calls.map((call) => call[2]);

  it.each(["field", "operator"])("applies Contains Value after closing an unapplied %s selection (#16903)", async (draft) => {
    const { host, onExecuteSql, onReload } = mountGrid("quick", false);
    await settle();
    const toggle = filterToggle(host);
    toggle.click();
    await settle();
    const triggers = () => [...document.querySelectorAll('[data-filter-rule-item] [data-slot="select-trigger"]')];
    const field = draft === "field";
    triggers()[field ? 0 : 1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await settle();
    const option = [...document.querySelectorAll('[role="option"]')].find((item) => item.textContent?.trim() === (field ? "id" : "Contains"));
    option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    toggle.click();
    await settle();
    expect(onExecuteSql).not.toHaveBeenCalled();

    await chooseCellFilter(host, "Contains Value");
    const expected = "`id` LIKE '%1%'";
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith(`SELECT * FROM items WHERE ${expected}`));
    expect(whereInput(host).value).toBe(expected);
    await refresh(host);
    expect(reloadedWhere(onReload)).toEqual([expected]);

    whereInput(host).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledTimes(2));
    toggle.click();
    await settle();
    expect(triggers().map((trigger) => trigger.textContent?.trim())).toEqual(field ? ["id", "Equals"] : ["Column", "Contains"]);
    expect(document.querySelector<HTMLInputElement>("[data-filter-value-editor]")?.value).toBe("");
  });

  it.each(["before", "after"])("keeps the imported rule editable when changed %s a context filter (#16903)", async (when) => {
    const { host, onExecuteSql } = mountGrid("quick", false, { initialWhereInput: "id = 1" });
    await settle();
    const toggle = filterToggle(host);
    toggle.click();
    await settle();
    const editor = () => document.querySelector<HTMLInputElement>("[data-filter-value-editor]")!;
    const changeRule = () => {
      editor().value = "2";
      editor().dispatchEvent(new Event("input", { bubbles: true }));
    };
    if (when === "before") {
      changeRule();
      await vi.waitFor(() => expect(whereInput(host).value).toBe("`id` = 2"));
    }
    toggle.click();
    await settle();

    await chooseCellFilter(host, "Contains Value");
    const expected = "(`id` LIKE '%1%') AND (id = 1)";
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith(`SELECT * FROM items WHERE ${expected}`));
    expect(whereInput(host).value).toBe(expected);

    toggle.click();
    await settle();
    expect(editor().value).toBe(when === "before" ? "2" : "1");
    if (when === "after") {
      changeRule();
      await settle();
    }
    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Apply Filter");
    apply!.click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenLastCalledWith("SELECT * FROM items WHERE (`id` LIKE '%1%') AND (`id` = 2)"));
  });

  it("uses the last applied WHERE when a cell filter interrupts a typed edit (#16903)", async () => {
    const { host, onExecuteSql, onReload } = mountGrid("quick", false, { initialWhereInput: "id > 0" });
    await settle();
    await typeWhere(host, "id = ");
    await chooseCellFilter(host, "Filter by This Value");
    const expected = "(id > 0) AND (`id` = 1)";
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith(`SELECT * FROM items WHERE ${expected}`));
    expect(whereInput(host).value).toBe(expected);
    await refresh(host);
    expect(reloadedWhere(onReload)).toEqual([expected]);
  });

  it.each(["quick", "conditions", "text"] as const)("reloads with the text shown in the WHERE input in %s view", async (view) => {
    const { host, onReload } = mountGrid(view, false);
    await settle();

    await typeWhere(host, "id = 1");
    await refresh(host);
    await typeWhere(host, "id > 1 AND length(name) = 2");
    await refresh(host);
    await typeWhere(host, "");
    await refresh(host);

    expect(reloadedWhere(onReload)).toEqual(["id = 1", "id > 1 AND length(name) = 2", undefined]);
  });

  it("replaces a right-click filter that was edited in the WHERE input", async () => {
    const { host, onExecuteSql, onReload } = mountGrid("quick", false);
    await settle();
    await openCellCustomFilter(host);
    applyButton(host, "conditions").click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE `id` = 1"));

    await typeWhere(host, "`id` = 2");
    await refresh(host);

    expect(reloadedWhere(onReload)).toEqual(["`id` = 2"]);
    expect(whereInput(host).value).toBe("`id` = 2");
  });
});

describe("DataGrid structured filter apply ordering", () => {
  // Conditions resolve only when the test releases them, keyed by the rule value.
  function deferConditionsByValue() {
    const pending = new Map<string, { promise: Promise<string>; resolve: (value: string) => void }>();
    const entry = (value: string) => {
      let item = pending.get(value);
      if (!item) {
        let resolve!: (condition: string) => void;
        const promise = new Promise<string>((done) => (resolve = done));
        item = { promise, resolve };
        pending.set(value, item);
      }
      return item;
    };
    backendMocks.buildDataGridContextFilterCondition.mockImplementation(({ columnName, value }: { columnName: string; value: unknown }) => entry(String(value)).promise.then(() => `\`${columnName}\` = ${String(value)}`));
    return { release: (value: string) => entry(value).resolve(value) };
  }

  async function seedRule(host: HTMLElement) {
    await openCellCustomFilter(host);
    const editor = [...host.querySelectorAll<HTMLInputElement>("[data-filter-value-editor]")].find((input) => input.value === "1");
    if (!editor) throw new Error("Seeded value editor not found");
    return editor;
  }

  // Lets any stale continuation run to completion before asserting nothing happened.
  const flushPendingWork = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

  function setValue(input: HTMLInputElement, value: string) {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function workbenchButton(host: HTMLElement, label: string): HTMLButtonElement {
    const button = [...(host.querySelector("[data-grid-filter-workbench]")?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((candidate) => candidate.textContent?.trim() === label);
    if (!button) throw new Error(`Filter workbench button not found: ${label}`);
    return button;
  }

  afterEach(() => {
    backendMocks.buildDataGridContextFilterCondition.mockImplementation(async ({ columnName, value }: { columnName: string; value: unknown }) => `\`${columnName}\` = ${String(value)}`);
  });

  it("keeps the newest apply when an older apply resolves last", async () => {
    const { host, onExecuteSql } = mountGrid("conditions", false);
    await settle();
    const conditions = deferConditionsByValue();
    const editor = await seedRule(host);

    workbenchButton(host, "Apply Filter").click();
    await settle();
    setValue(editor, "2");
    await settle();
    workbenchButton(host, "Apply Filter").click();
    await settle();

    conditions.release("2");
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledOnce());
    conditions.release("1");
    await flushPendingWork();

    expect(onExecuteSql).toHaveBeenCalledOnce();
    expect(onExecuteSql.mock.calls[0][0]).toContain("`id` = 2");
  });

  it("does not restore a cleared filter when an earlier apply resolves afterwards", async () => {
    const { host, onExecuteSql } = mountGrid("conditions", false);
    await settle();
    const conditions = deferConditionsByValue();
    await seedRule(host);

    workbenchButton(host, "Apply Filter").click();
    await settle();
    workbenchButton(host, "Clear Filter").click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledOnce());
    expect(onExecuteSql.mock.calls[0][0]).not.toContain("WHERE");

    conditions.release("1");
    await flushPendingWork();

    expect(onExecuteSql).toHaveBeenCalledOnce();
  });

  it("ignores a pending cell condition after clearing filters (#16903)", async () => {
    const { host, onExecuteSql } = mountGrid("quick", false, { initialWhereInput: "id > 0" });
    await settle();
    const conditions = deferConditionsByValue();
    await chooseCellFilter(host, "Filter by This Value");
    await chooseCellFilter(host, "Clear Filter");
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items"));
    conditions.release("1");
    await flushPendingWork();
    expect(onExecuteSql).toHaveBeenCalledOnce();
  });
});

describe("DataGrid typed WHERE commit with an applied structured filter", () => {
  function workbenchButton(host: HTMLElement, label: string): HTMLButtonElement {
    const button = [...(host.querySelector("[data-grid-filter-workbench]")?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((candidate) => candidate.textContent?.trim() === label);
    if (!button) throw new Error(`Filter workbench button not found: ${label}`);
    return button;
  }

  function ruleValueEditors(host: HTMLElement): HTMLInputElement[] {
    return [...host.querySelectorAll<HTMLInputElement>("[data-grid-filter-workbench] [data-filter-value-editor]")];
  }

  function funnelBadgeText(host: HTMLElement): string {
    return filterToggle(host).querySelector("span")?.textContent ?? "";
  }

  function sqlPreviewText(host: HTMLElement): string {
    const preview = host.querySelector("[data-grid-filter-workbench] code");
    if (!preview) throw new Error("Filter SQL preview not found");
    return preview.textContent ?? "";
  }

  async function typeWhere(host: HTMLElement, value: string) {
    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]');
    if (!where) throw new Error("WHERE input not found");
    where.value = value;
    where.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  }

  function pressEnter(host: HTMLElement) {
    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]');
    if (!where) throw new Error("WHERE input not found");
    where.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  }

  afterEach(() => {
    backendMocks.buildDataGridContextFilterCondition.mockImplementation(async ({ columnName, value }: { columnName: string; value: unknown }) => `\`${columnName}\` = ${String(value)}`);
  });

  it("keeps the applied structured filter while typing and replaces it without AND on Enter", async () => {
    const { host, onExecuteSql } = mountGrid("conditions", false, { initialWhereInput: "`id` = 2" });
    await settle();

    // Seeding a builder rule from the cell context menu leaves the manual WHERE
    // unimported, so applying the rule stores it as the applied structured WHERE.
    await openCellCustomFilter(host);
    workbenchButton(host, "Apply Filter").click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE (`id` = 2) AND (`id` = 1)"));
    expect(ruleValueEditors(host).some((editor) => editor.value === "1")).toBe(true);
    expect(funnelBadgeText(host)).toBe("1");

    // An unparseable typed WHERE only drafts: no requery, applied filter still active.
    await typeWhere(host, "LENGTH(`id`) > 1");
    expect(onExecuteSql).toHaveBeenCalledOnce();
    expect(ruleValueEditors(host).some((editor) => editor.value === "1")).toBe(true);
    expect(funnelBadgeText(host)).toBe("1");

    pressEnter(host);
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledTimes(2));
    // The executed WHERE is only the new predicate: no AND with the discarded structured filter.
    expect(onExecuteSql.mock.calls[1][0]).toBe("SELECT * FROM items WHERE LENGTH(`id`) > 1");
    // The discarded rule leaves the editor: rule rows, count badge and SQL preview follow.
    expect(ruleValueEditors(host).map((editor) => editor.value)).toEqual([""]);
    expect(funnelBadgeText(host)).toBe("");
    await vi.waitFor(() => expect(sqlPreviewText(host)).toBe("WHERE LENGTH(`id`) > 1"));
  });

  it("still resets builder rules imported from a WHERE that later turned unparseable", async () => {
    const { host, onExecuteSql } = mountGrid("conditions", true);
    await settle();

    await typeWhere(host, "`id` = 1");
    expect(ruleValueEditors(host).map((editor) => editor.value)).toEqual(["1"]);

    await typeWhere(host, "LENGTH(`id`) > 1");
    pressEnter(host);
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE LENGTH(`id`) > 1"));
    expect(ruleValueEditors(host).map((editor) => editor.value)).toEqual([""]);
    expect(funnelBadgeText(host)).toBe("");
    await vi.waitFor(() => expect(sqlPreviewText(host)).toBe("WHERE LENGTH(`id`) > 1"));
  });
});

describe("DataGrid quick filter editor state", () => {
  const editor = () => document.querySelector<HTMLInputElement>("[data-filter-value-editor]");
  const columnSearch = () => document.querySelector("[data-filter-column-search]");
  const selections = () => [...document.querySelectorAll('[data-filter-rule-item] [data-slot="select-trigger"]')].map((trigger) => trigger.textContent?.trim());

  async function quickGrid(initialWhereInput?: string) {
    const grid = shallowRef<InstanceType<typeof DataGrid>>();
    const result = reactive({
      columns: ["id", "name"],
      rows: [
        [1, "alpha"],
        [2, "beta"],
        [3, "gamma"],
      ],
      affected_rows: 0,
      execution_time_ms: 0,
    });
    const tableMeta = {
      tableName: "items",
      columns: [
        { name: "id", data_type: "int" },
        { name: "name", data_type: "varchar" },
      ],
      primaryKeys: ["id"],
    };
    const mounted = mountGrid("quick", false, { initialWhereInput, overrides: { ref: grid, result, tableMeta } });
    useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom" });
    await settle();
    const toggle = filterToggle(mounted.host);
    async function togglePanel() {
      toggle.click();
      await settle();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }
    const select = (col: number) => grid.value!.selectSingleCell(0, col);
    return { ...mounted, select, togglePanel, toggle, result };
  }

  async function clickAction(label: string, index = 0) {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-filter-rules-scroll] button")].filter((b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);
    buttons[index]!.click();
    await settle();
  }

  it("uses the first available operator for new rules and leaves edited rules alone", async () => {
    const { select, togglePanel } = await quickGrid();
    select(1);
    await togglePanel();
    saveDataGridFilterModeOrder("mysql", ["ilike", "like", "equals"]);
    await settle();
    expect(selections()).toEqual(["name", "Contains"]);
    editor()!.value = "draft";
    editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    resetDataGridFilterModeOrder("mysql");
    await clickAction("Add rule");
    expect(selections()).toEqual(["name", "Contains", "Column", "Equals"]);
    expect(editor()?.value).toBe("draft");
    await clickAction("Reset rules");
    expect(selections()).toEqual(["Column", "Equals"]);
  });

  it.each(["cell", "range", "sparse", "header", "right-click"])("prefills a single column once on open for %s", async (kind) => {
    saveDataGridFilterModeOrder("mysql", ["ilike", "like", "equals"]);
    const { host, select, togglePanel, result, onExecuteSql, onReload } = await quickGrid();
    const cell = (row: number) => host.querySelector<HTMLElement>(`[data-row-index="${row}"] [data-visible-col-index="1"]`)!;
    if (kind === "header") host.querySelector<HTMLElement>('[data-grid-column-index="1"]')!.click();
    else if (kind === "right-click") {
      cell(0).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await settle();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    } else {
      select(1);
      if (kind !== "cell") {
        cell(2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, shiftKey: kind === "range", ctrlKey: kind === "sparse" }));
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      }
    }
    await togglePanel();
    expect(selections()).toEqual(["name", "Contains"]);
    expect(editor()?.value).toBe("");
    expect(document.activeElement).toBe(editor());
    select(0);
    result.columns = [...result.columns];
    await settle();
    expect(selections()).toEqual(["name", "Contains"]);
    expect(onExecuteSql).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
  });

  it.each(["no selection", "multiple columns", "whole row"])("opens the column picker for %s", async (kind) => {
    const { host, togglePanel } = await quickGrid();
    if (kind === "multiple columns") {
      const headers = host.querySelectorAll<HTMLElement>("[data-grid-column-index]");
      headers[0].click();
      headers[1].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    } else if (kind === "whole row") {
      host.querySelector<HTMLElement>(".data-grid-row-number")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    }
    await togglePanel();
    expect(columnSearch()).not.toBeNull();
  });

  it.each(["field", "operator"])("keeps a manually selected %s with no value and leaves focus on the trigger", async (draft) => {
    const { select, togglePanel, toggle } = await quickGrid();
    select(1);
    await togglePanel();
    await clickAction("Reset rules");
    const field = draft === "field";
    const trigger = document.querySelectorAll('[data-filter-rule-item] [data-slot="select-trigger"]')[field ? 0 : 1];
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await settle();
    const option = [...document.querySelectorAll('[role="option"]')].find((item) => item.textContent?.trim() === (field ? "id" : "Contains"));
    option!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    await togglePanel();
    saveDataGridFilterModeOrder("mysql", ["like", "equals"]);
    select(1);
    toggle.focus();
    await togglePanel();
    expect(selections()).toEqual(field ? ["id", "Equals"] : ["Column", "Contains"]);
    expect(editor()?.value).toBe("");
    expect(columnSearch()).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it.each(["", "LENGTH(name) > 1", "id = 1"])("uses the current default only for empty rules after restoring %s", async (sql) => {
    const first = await quickGrid(sql || "id = 1");
    if (sql) first.host.querySelector("textarea[aria-label='WHERE']")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    else {
      await first.togglePanel();
      await clickAction("Clear Filter");
    }
    await vi.waitFor(() => expect(first.onExecuteSql).toHaveBeenCalledOnce());
    unmountGrids();
    dropDataGridStructuredFilterMemoryCache();
    saveDataGridFilterModeOrder("mysql", ["like", "equals"]);
    const { host, select, togglePanel } = await quickGrid();
    select(1);
    await togglePanel();
    expect(selections()).toEqual(sql === "id = 1" ? ["id", "Equals"] : [sql ? "Column" : "name", "Contains"]);
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe(sql);
  });

  it.each(["Apply Filter", "Filter only this rule"])("accepts a valueless suggestion only on %s, even if the panel closes during apply", async (label) => {
    saveDataGridFilterModeOrder("mysql", ["is-null", "equals"]);
    const { select, togglePanel, onExecuteSql } = await quickGrid();
    select(1);
    await togglePanel();
    expect(selections()).toEqual(["name", "Is NULL"]);
    expect(editor()).toBeNull();
    expect(onExecuteSql).not.toHaveBeenCalled();
    let finish!: (condition: string) => void;
    backendMocks.buildDataGridContextFilterCondition.mockReturnValueOnce(new Promise<string>((resolve) => (finish = resolve)));
    await clickAction(label);
    await togglePanel();
    finish("name IS NULL");
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledExactlyOnceWith("SELECT * FROM items WHERE name IS NULL"));
    select(0);
    await togglePanel();
    expect(selections()).toEqual(["name", "Is NULL"]);
  });

  it.each(["typed", "picked"])("keeps a %s value with the suggested field and applies it on Enter", async (source) => {
    const { host, select, togglePanel, onExecuteSql } = await quickGrid();
    select(1);
    await togglePanel();
    if (source === "picked") {
      await clickAction("Database value filter");
      const value = [...document.querySelectorAll("button span")].find((span) => span.textContent?.trim() === "beta");
      value!.closest("button")!.click();
    } else {
      editor()!.value = "beta";
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await settle();
    await togglePanel();
    select(0);
    await togglePanel();
    expect(selections()).toEqual(["name", "Equals"]);
    expect(editor()?.value).toBe("beta");
    await togglePanel();
    expect(onExecuteSql).not.toHaveBeenCalled();
    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')!;
    expect(where.value).toContain("beta");
    where.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledWith(expect.stringContaining("WHERE `name` = beta")));
  });

  it.each(["Reset rules", "Remove", "sibling", "group", "no selection"])("suggests a new field after clearing an unapplied rule with %s", async (kind) => {
    const { select, togglePanel, onExecuteSql } = await quickGrid();
    if (kind !== "no selection") select(0);
    await togglePanel();
    if (kind === "no selection") {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
    }
    if (kind === "sibling" || kind === "no selection") {
      await clickAction("Add rule");
      await clickAction("Remove", 1);
    } else if (kind === "group") {
      await clickAction("Add filter group");
      await clickAction("Delete filter group");
    } else {
      editor()!.value = "7";
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
      await clickAction(kind);
    }
    await togglePanel();
    select(1);
    await togglePanel();
    expect(selections()).toEqual(["name", "Equals"]);
    expect(onExecuteSql).not.toHaveBeenCalled();
  });

  it.each([undefined, "id = 1"])("prefills after erasing typed SQL only without an applied WHERE (%s)", async (initialWhere) => {
    const { host, togglePanel, select } = await quickGrid(initialWhere);
    const where = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')!;
    for (const value of ["id = 2", ""]) {
      where.value = value;
      where.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    }
    select(1);
    await togglePanel();
    expect(selections()[0]).toBe(initialWhere ? "Column" : "name");
    expect(where.value).toBe("");
  });

  it("keeps empty filter application open and does not execute a query (#13355)", async () => {
    const { host, onExecuteSql } = mountGrid("quick", false);
    await settle();
    filterToggle(host).click();
    await settle();
    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === "Apply Filter")!;
    apply.click();
    await settle();
    expect(onExecuteSql).not.toHaveBeenCalled();
    expect(filterToggle(host).getAttribute("aria-expanded")).toBe("true");
  });

  it("continues to close its popover after apply", async () => {
    const { host, onExecuteSql } = mountGrid("quick", true, { initialWhereInput: "id = 1" });
    await settle();

    const toggle = filterToggle(host);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === "Apply Filter");
    if (!apply) throw new Error("Quick filter apply button not found");
    apply.click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledOnce());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("DataGrid sort synchronization (#13355)", () => {
  it("stores the applied sort state without dropping secondary fields and clears its fallback", async () => {
    const state = reactive<Record<string, unknown>>({
      result: { columns: ["id", "name"], rows: [[1, "alpha"]], affected_rows: 0, execution_time_ms: 0 },
      tableMeta: {
        tableName: "items",
        columns: [
          { name: "id", data_type: "int" },
          { name: "name", data_type: "varchar" },
        ],
        primaryKeys: ["id"],
      },
      sortColumn: undefined,
      sortColumnIndex: undefined,
      sortDirection: undefined,
      sortMode: undefined,
    });
    for (const key of ["sortColumn", "sortColumnIndex", "sortDirection", "sortMode"])
      state[`onUpdate:${key}`] = (value: unknown) => {
        state[key] = value;
      };
    const { host } = mountGrid("conditions", false, { overrides: state });
    await settle();
    const text = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="ORDER BY"]')!;
    text.value = "`id` DESC, `name` ASC";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    sortToggle(host).click();
    await settle();
    const panel = host.querySelector("[data-grid-sort-workbench]")!;
    const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Apply Sort")!;
    apply.click();
    await vi.waitFor(() => expect(state.sortColumn).toBe("id"));
    expect(state.sortDirection).toBe("desc");
    expect(text.value).toBe("`id` DESC, `name` ASC");
    expect(backendMocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: "`id` DESC, `name` ASC" }));
    [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Clear Sort")!.click();
    await vi.waitFor(() => expect(state.sortColumn).toBeUndefined());
    expect(state.sortDirection).toBeUndefined();
    expect(text.value).toBe("");
    expect(backendMocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: undefined }));
  });

  it("retains a MongoDB controlled sort arrow without SQL table metadata", async () => {
    const sort = reactive({ context: "results", databaseType: "mongodb", onExecuteSql: undefined, tableMeta: undefined, sortColumn: "id" as string | undefined, sortColumnIndex: 0, sortDirection: "desc" as string | undefined });
    const { host } = mountGrid("conditions", false, { overrides: sort });
    await settle();
    expect(host.querySelector('button[aria-label="Sort: id DESC"]')).not.toBeNull();
    sort.sortColumn = undefined;
    sort.sortDirection = undefined;
    await settle();
    expect(host.querySelector('button[aria-label="Sort: id DESC"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Sort: id"]')).not.toBeNull();
  });

  it("imports restored text sorting without applying the same field twice", async () => {
    const { host } = mountGrid("conditions", false, { initialOrderByInput: "`id` ASC" });
    await settle();
    sortToggle(host).click();
    await settle();
    const panel = host.querySelector("[data-grid-sort-workbench]")!;
    const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Apply Sort")!;
    apply.click();
    await vi.waitFor(() => expect(backendMocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: "`id` ASC" })));
  });

  it("synchronizes text sorting with its builder and the column arrow", async () => {
    const { host } = mountGrid("conditions", false);
    await settle();
    const text = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="ORDER BY"]')!;
    text.value = "`id` DESC";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    sortToggle(host).click();
    await settle();
    const panel = host.querySelector("[data-grid-sort-workbench]")!;
    expect(panel.textContent).toContain("id");
    expect(panel.textContent).toContain("DESC");
    const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Apply Sort")!;
    apply.click();
    await vi.waitFor(() => expect(backendMocks.buildTableSelectSql).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: "`id` DESC" })));
    expect(text.value).toBe("`id` DESC");
    expect(host.querySelector('button[aria-label="Sort: id DESC"]')).not.toBeNull();
  });

  it("emits one ORDER BY term from a column-header sort with the ORDER BY editor visible (#16782/#16758)", async () => {
    const mirrored = reactive<{ orderByInput?: string; structuredOrderByInput?: string }>({});
    const { host, onSort } = mountGrid("conditions", false, {
      overrides: {
        "onUpdate:orderByInput": (value: string) => {
          mirrored.orderByInput = value;
        },
        "onUpdate:structuredOrderByInput": (value: string) => {
          mirrored.structuredOrderByInput = value;
        },
      },
    });
    await settle();

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Sort: id"]');
    expect(trigger).not.toBeNull();
    trigger!.click();
    await settle();
    const ascItem = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Sort Database Ascending"));
    expect(ascItem).toBeDefined();
    ascItem!.click();
    await settle();

    // The column arrow mirrors the imported structured sort; it must not be appended twice.
    expect(onSort).toHaveBeenCalledWith("id", 0, "asc", undefined, "database", "`id` ASC");
    // The tab fields the grid mirrors must not both hold the same clause either,
    // otherwise refresh/restore merges them into a duplicate.
    expect(restoredDataTabReloadFilters({ whereInput: undefined, orderByInput: mirrored.orderByInput, structuredOrderByInput: mirrored.structuredOrderByInput }).orderBy).toBe("`id` ASC");
  });

  it.each([
    ["mysql", "`id` ASC", "`id` DESC"],
    ["postgres", '"id" ASC', '"id" DESC'],
    ["sqlserver", "[id] ASC", "[id] DESC"],
  ] as const)("emits a single ORDER BY term when clicking column header sort in %s (#16814)", async (databaseType, expectedAsc, expectedDesc) => {
    const tabState = reactive({
      databaseType,
      initialOrderByInput: undefined as string | undefined,
      structuredOrderByInput: undefined as string | undefined,
      "onUpdate:orderByInput": (value: string) => {
        tabState.initialOrderByInput = value;
      },
      "onUpdate:structuredOrderByInput": (value: string) => {
        tabState.structuredOrderByInput = value || undefined;
      },
    });
    const { host, onSort, onReload } = mountGrid("conditions", false, {
      overrides: tabState,
    });
    await settle();

    // Open header sort menu and select Database Descending directly.
    const sortBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Sort: id"]');
    expect(sortBtn).not.toBeNull();
    sortBtn!.click();
    await settle();
    const descItem = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Sort Database Descending"));
    expect(descItem).toBeDefined();
    descItem!.click();
    await settle();

    expect(onSort).toHaveBeenLastCalledWith("id", 0, "desc", undefined, "database", expectedDesc);
    expect(tabState.initialOrderByInput).toBe("");
    expect(tabState.structuredOrderByInput).toBe(expectedDesc);
    const orderByTextarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="ORDER BY"]')!;
    expect(orderByTextarea.value).toBe(expectedDesc);

    // Shift-click toggles to ascending without duplicating the clause.
    const sortedBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Sort: id DESC"]');
    expect(sortedBtn).not.toBeNull();
    sortedBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await settle();
    expect(onSort).toHaveBeenLastCalledWith("id", 0, "asc", undefined, "database", expectedAsc);
    expect(tabState.initialOrderByInput).toBe("");
    expect(tabState.structuredOrderByInput).toBe(expectedAsc);
    expect(orderByTextarea.value).toBe(expectedAsc);

    // Shift-click again switches back to descending without duplicating.
    const ascBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Sort: id ASC"]');
    expect(ascBtn).not.toBeNull();
    ascBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    await settle();
    expect(onSort).toHaveBeenLastCalledWith("id", 0, "desc", undefined, "database", expectedDesc);
    expect(tabState.initialOrderByInput).toBe("");
    expect(tabState.structuredOrderByInput).toBe(expectedDesc);
    expect(orderByTextarea.value).toBe(expectedDesc);

    // Subsequent toolbar refresh keeps a single ORDER BY clause.
    const refreshBtn = host.querySelector<HTMLButtonElement>('[data-toolbar-action="refresh"]');
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.click();
    await settle();
    expect(onReload).toHaveBeenLastCalledWith(undefined, "", undefined, expectedDesc, expect.any(Number), 0, "refresh");
  });

  it("does not duplicate the leading column when refreshing after applying a multi-column structured sort (#16814)", async () => {
    const state = reactive<Record<string, unknown>>({
      result: { columns: ["id", "name"], rows: [[1, "alpha"]], affected_rows: 0, execution_time_ms: 0 },
      tableMeta: {
        tableName: "items",
        columns: [
          { name: "id", data_type: "int" },
          { name: "name", data_type: "varchar" },
        ],
        primaryKeys: ["id"],
      },
      sortColumn: undefined,
      sortColumnIndex: undefined,
      sortDirection: undefined,
      sortMode: undefined,
    });
    for (const key of ["sortColumn", "sortColumnIndex", "sortDirection", "sortMode"]) {
      state[`onUpdate:${key}`] = (value: unknown) => {
        state[key] = value;
      };
    }
    const { host, onReload } = mountGrid("conditions", false, { overrides: state });
    await settle();

    const text = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="ORDER BY"]')!;
    text.value = "`id` DESC, `name` ASC";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    sortToggle(host).click();
    await settle();
    const panel = host.querySelector("[data-grid-sort-workbench]")!;
    const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Apply Sort")!;
    apply.click();
    await vi.waitFor(() => expect(state.sortColumn).toBe("id"));

    const refreshBtn = host.querySelector<HTMLButtonElement>('[data-toolbar-action="refresh"]')!;
    refreshBtn.click();
    await settle();
    expect(onReload).toHaveBeenLastCalledWith(undefined, "", undefined, "`id` DESC, `name` ASC", expect.any(Number), 0, "refresh");
  });
});
