// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { DataGridFilterEditorView } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearDataGridStructuredFilterStates, saveDataGridStructuredFilterState } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { clearDataGridSortBuilderMemoryCache } from "@/composables/useDataGridSortBuilder";

const backendMocks = vi.hoisted(() => ({
  buildTableSelectSql: vi.fn(async ({ tableName, whereInput, orderBy }: { tableName: string; whereInput?: string; orderBy?: string }) => `SELECT * FROM ${tableName}${whereInput ? ` WHERE ${whereInput}` : ""}${orderBy ? ` ORDER BY ${orderBy}` : ""}`),
  loadEditorSettings: vi.fn().mockResolvedValue({}),
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
  buildDataGridContextFilterCondition: vi.fn(async ({ columnName, value }: { columnName: string; value: unknown }) => `\`${columnName}\` = ${String(value)}`),
}));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    buildTableSelectSql: backendMocks.buildTableSelectSql,
    buildDataGridContextFilterCondition: backendMocks.buildDataGridContextFilterCondition,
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
    onUpdateWhereInput?: (value: string) => void;
    sortColumn?: string;
    sortColumnIndex?: number;
    sortDirection?: "asc" | "desc";
    sortMode?: "database" | "local";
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
                onSort,
                "onUpdate:whereInput": options.onUpdateWhereInput,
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
  return { host, onExecuteSql, onSort };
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

async function openCellCustomFilter(host: HTMLElement) {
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
  contextMenuButton("Custom Filter").click();
  await settle();
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  document.querySelectorAll("[data-dbx-context-menu]").forEach((menu) => menu.remove());
  clearDataGridSortBuilderMemoryCache();
  clearDataGridStructuredFilterStates();
});

describe.each(["conditions", "text"] as const)("DataGrid %s filter editor state", (view) => {
  it("keeps a manually opened editor open after apply and still allows manual close", async () => {
    const { host, onExecuteSql } = mountGrid(view, false);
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

  it("moves an applied manual WHERE into the panel when it opens (#15320)", async () => {
    const { host, onExecuteSql } = mountGrid(view, false, { initialWhereInput: "`id` = 1" });
    await settle();

    expect(host.querySelector(panelSelector(view))).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("`id` = 1");

    filterToggle(host).click();
    await vi.waitFor(() => expect(host.querySelector(panelSelector(view))?.textContent).toContain("WHERE `id` = 1"));

    // The condition moved into the panel: the WHERE box shows the same
    // predicate rebuilt from the rule, and opening it did not re-run the
    // query.
    await vi.waitFor(() => expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("`id` = 1"));
    expect(onExecuteSql).not.toHaveBeenCalled();
  });

  it("leaves an unparseable manual WHERE in the WHERE box when the panel opens (#15320)", async () => {
    const { host } = mountGrid(view, false, { initialWhereInput: "LOWER(id) = 'x'" });
    await settle();

    filterToggle(host).click();
    await settle();

    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("LOWER(id) = 'x'");
    expect(host.querySelector(panelSelector(view))?.textContent).toContain("WHERE LOWER(id) = 'x'");
  });

  it("keeps mixed AND/OR precedence when a manual WHERE moves into the panel (#15323 review)", async () => {
    const { host, onExecuteSql } = mountGrid(view, false, { initialWhereInput: "id = 1 OR id = 2 AND id = 3" });
    await settle();

    filterToggle(host).click();
    await vi.waitFor(() => expect(host.querySelector(panelSelector(view))?.textContent).toContain("WHERE `id` = 1 OR (`id` = 2 AND `id` = 3)"));

    // The condition moved into the panel with its SQL meaning intact, and
    // opening it did not re-run the query.
    await vi.waitFor(() => expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("`id` = 1 OR (`id` = 2 AND `id` = 3)"));
    expect(onExecuteSql).not.toHaveBeenCalled();
  });

  it("does not commit a migration whose build finished after the WHERE changed (#15323 review)", async () => {
    const { host, onExecuteSql } = mountGrid(view, false, { initialWhereInput: "`id` = 1" });
    await settle();

    let resolveBuild!: (condition: string) => void;
    const buildPromise = new Promise<string>((resolve) => {
      resolveBuild = resolve;
    });
    const callsBefore = backendMocks.buildDataGridContextFilterCondition.mock.calls.length;
    backendMocks.buildDataGridContextFilterCondition.mockImplementationOnce(() => buildPromise);

    filterToggle(host).click();
    // Wait until the migration has actually started its (now pending) build.
    await vi.waitFor(() => expect(backendMocks.buildDataGridContextFilterCondition.mock.calls.length).toBeGreaterThan(callsBefore));

    // While the condition build is still pending, the user types a newer WHERE.
    const whereInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]');
    if (!whereInput) throw new Error("WHERE input not found");
    whereInput.value = "`id` = 2";
    whereInput.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    resolveBuild("`id` = 1");
    // Let the migration's continuation run to completion before asserting:
    // a single tick is not enough for the promise chain plus the Vue
    // re-render to land, and asserting too early would pass vacuously even
    // with the guard removed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    await settle();

    // The stale migration was dropped: the newer manual input is untouched,
    // the panel still shows it, and nothing re-ran the query.
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("`id` = 2");
    expect(host.querySelector(panelSelector(view))?.textContent).toContain("WHERE `id` = 2");
    expect(onExecuteSql).not.toHaveBeenCalled();
  });

  it("leaves a manual WHERE in the WHERE box when a rule cannot rebuild (#15323 review)", async () => {
    const { host, onExecuteSql } = mountGrid(view, false, { initialWhereInput: "id = 1 AND id = 2" });
    await settle();

    const callsBefore = backendMocks.buildDataGridContextFilterCondition.mock.calls.length;
    // The first rule's condition cannot be built: the migration must leave
    // the whole WHERE manual instead of moving only the second rule. The
    // panel preview builds conditions too, so fail by value, not by call.
    backendMocks.buildDataGridContextFilterCondition.mockImplementation(async ({ columnName, value }: { columnName: string; value: unknown }) => (String(value) === "1" ? (null as unknown as string) : `\`${columnName}\` = ${String(value)}`));

    filterToggle(host).click();
    await vi.waitFor(() => expect(backendMocks.buildDataGridContextFilterCondition.mock.calls.length).toBeGreaterThan(callsBefore));
    // Let the migration's continuation run to completion before asserting:
    // asserting too early would pass vacuously even with the guard removed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    await settle();
    backendMocks.buildDataGridContextFilterCondition.mockImplementation(async ({ columnName, value }: { columnName: string; value: unknown }) => `\`${columnName}\` = ${String(value)}`);

    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("id = 1 AND id = 2");
    expect(host.querySelector(panelSelector(view))?.textContent).toContain("WHERE id = 1 AND id = 2");
    expect(onExecuteSql).not.toHaveBeenCalled();
  });

  it("keeps the old grouping when restoring rules saved by the previous panel (#15323 review)", async () => {
    // Seed the cache exactly as the previous panel saved it: no recorded
    // grouping, and the applied SQL in its left-associative form.
    saveDataGridStructuredFilterState(["", "", "table-data", "", "items"].join("\u0001"), {
      scopeKey: ["", "", "", "table-data", "", "items", "id"].join("\u0001"),
      manualWhereInput: "",
      rules: [
        { id: "rule-1", columnName: "id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" },
        { id: "rule-2", columnName: "id", mode: "equals", rawValue: "2", rawEndValue: "", conjunction: "OR" },
        { id: "rule-3", columnName: "id", mode: "equals", rawValue: "3", rawEndValue: "", conjunction: "AND" },
      ],
      appliedWhereInput: "((`id` = 1) OR (`id` = 2)) AND (`id` = 3)",
      serverColumnFilters: {},
    });

    const { host, onExecuteSql } = mountGrid(view, false);
    await settle();

    filterToggle(host).click();
    await vi.waitFor(() => expect(host.querySelector(panelSelector(view))?.textContent).toContain("WHERE ((`id` = 1) OR (`id` = 2)) AND (`id` = 3)"));

    // Edit the last rule and reapply: the saved meaning must survive the edit.
    const valueEditor = [...host.querySelectorAll<HTMLInputElement>("[data-filter-value-editor]")].find((input) => input.value === "3");
    if (!valueEditor) throw new Error("Third rule value editor not found");
    valueEditor.value = "4";
    valueEditor.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    applyButton(host, view).click();
    await vi.waitFor(() => expect(onExecuteSql).toHaveBeenCalledOnce());
    expect(onExecuteSql.mock.calls[0][0]).toContain("WHERE ((`id` = 1) OR (`id` = 2)) AND (`id` = 4)");
  });

  it("builds an imported manual WHERE with SQL precedence after restoring an old cache with no complete rule (#15323 review)", async () => {
    // Seed the cache exactly as the previous panel saved it: no recorded
    // grouping (so it restores as legacy) and no complete rule, with a mixed
    // AND/OR manual WHERE already applied.
    saveDataGridStructuredFilterState(["", "", "table-data", "", "items"].join("\u0001"), {
      scopeKey: ["", "", "", "table-data", "", "items", "id"].join("\u0001"),
      manualWhereInput: "id = 1 OR id = 2 AND id = 3",
      rules: [],
      appliedWhereInput: "id = 1 OR id = 2 AND id = 3",
      serverColumnFilters: {},
    });

    // The panel preview rebuilds after the grouping flips to "sql", so it
    // cannot tell a wrong migration from a right one — assert on the WHERE
    // the grid actually emits to its parent instead, which is what the next
    // execution runs.
    const whereEmissions: string[] = [];
    const { host, onExecuteSql } = mountGrid(view, false, { onUpdateWhereInput: (value) => whereEmissions.push(value) });
    await settle();

    filterToggle(host).click();
    await vi.waitFor(() => expect(whereEmissions).toContain("`id` = 1 OR (`id` = 2 AND `id` = 3)"));
    await settle();

    // The migration must not have emitted the legacy regrouping at any point,
    // and opening the panel did not re-run the query.
    expect(whereEmissions).not.toContain("((`id` = 1) OR (`id` = 2)) AND (`id` = 3)");
    await vi.waitFor(() => expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="WHERE"]')?.value).toBe("`id` = 1 OR (`id` = 2 AND `id` = 3)"));
    expect(onExecuteSql).not.toHaveBeenCalled();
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
    const { host } = mountGrid(view, false);
    await settle();

    await openCellCustomFilter(host);

    expect(host.querySelector("[data-grid-filter-workbench]")).not.toBeNull();
    const valueEditor = [...host.querySelectorAll<HTMLInputElement>("[data-filter-value-editor]")].find((input) => input.value === "1");
    expect(valueEditor, "seeded value editor").toBeDefined();
    await vi.waitFor(() => expect(document.activeElement).toBe(valueEditor));
    await vi.waitFor(() => expect(host.querySelector("[data-grid-filter-workbench]")?.textContent).toContain("`id` = 1"));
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
});

describe("DataGrid quick filter editor state", () => {
  it("continues to close its popover after apply", async () => {
    const { host, onExecuteSql } = mountGrid("quick", true);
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
