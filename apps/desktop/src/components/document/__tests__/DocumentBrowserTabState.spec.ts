// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

const backend = vi.hoisted(() => ({
  documentFindDocuments: vi.fn(),
  documentCountDocuments: vi.fn(),
  cancelQuery: vi.fn(),
  ensureConnected: vi.fn(),
  documentInsertDocument: vi.fn(),
  documentUpdateDocument: vi.fn(),
  documentDeleteDocument: vi.fn(),
  documentSaveMeilisearchBatch: vi.fn(),
}));

const dataGrid = vi.hoisted(() => ({
  paginate: undefined as ((offset: number, limit: number) => Promise<void>) | undefined,
  sort: undefined as ((column: string, columnIndex: number, direction: "asc" | "desc" | null) => void) | undefined,
  reload: undefined as (() => Promise<void>) | undefined,
  pageOffset: undefined as number | undefined,
  rowCount: undefined as number | undefined,
  columnCount: undefined as number | undefined,
  localColumnFilters: undefined as Record<string, string[]> | undefined,
  localColumnFilterColumns: undefined as string[] | undefined,
  localFiltersChange: undefined as ((filters: Record<string, string[]>) => void) | undefined,
  viewStateKey: undefined as string | undefined,
  viewGeneration: undefined as string | undefined,
  sortColumn: undefined as string | undefined,
  sortDirection: undefined as string | undefined,
}));

const settings = vi.hoisted(() => ({
  editorSettings: {
    pageSize: 2,
    tableOpenPageSize: 2,
    infiniteScroll: false,
    mongoViewMode: "table" as "document" | "table",
    columnWidthDensity: "standard" as "compact" | "standard" | "comfortable",
    dataGridRenderMode: "canvas" as "canvas" | "dom",
    tableFontFamily: "system-ui",
    tableFontSize: 12,
    numericColumnRightAlign: true,
    confirmDangerousSqlExecution: true,
    exportBatchSize: 2,
    exportRowLimitEnabled: false,
    exportRowLimit: 100_000,
    dataGridFilterEditorView: "quick" as "quick" | "conditions" | "text",
    dataGridKeepFilterEditorExpanded: false,
    dataGridTextFilterPanelHeight: 160,
  },
  updateEditorSettings: vi.fn(),
}));

vi.mock("vue-i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-i18n")>()),
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/backend/api", () => ({
  getColumns: vi.fn(),
  documentFindDocuments: backend.documentFindDocuments,
  documentCountDocuments: backend.documentCountDocuments,
  dynamodbDescribeTable: vi.fn(),
  cancelQuery: backend.cancelQuery,
  documentInsertDocument: backend.documentInsertDocument,
  documentUpdateDocument: backend.documentUpdateDocument,
  documentDeleteDocument: backend.documentDeleteDocument,
  documentSaveMeilisearchBatch: backend.documentSaveMeilisearchBatch,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ ensureConnected: backend.ensureConnected, getConfig: () => undefined }),
}));

vi.mock("@/stores/settingsStore", () => ({
  TABLE_FONT_SIZE_MIN: 8,
  TABLE_FONT_SIZE_MAX: 16,
  useSettingsStore: () => settings,
}));

vi.mock("@/components/grid/DataGrid.vue", () => {
  return {
    default: defineComponent({
      name: "DataGridStub",
      inheritAttrs: false,
      props: {
        result: { type: Object, required: true },
        pageOffset: { type: Number, required: false },
        sortColumn: { type: String, required: false },
        sortDirection: { type: String, required: false },
        pageLimit: { type: Number, required: false },
        pageSizePreference: { type: String, required: false },
        viewStateKey: { type: String, required: false },
        viewGeneration: { type: String, required: false },
        localColumnFilterColumns: { type: Array, required: false },
      },
      setup(props, { attrs, expose, slots }) {
        dataGrid.paginate = attrs.onPaginate as typeof dataGrid.paginate;
        dataGrid.sort = attrs.onSort as typeof dataGrid.sort;
        dataGrid.reload = attrs.onReload as typeof dataGrid.reload;
        dataGrid.localFiltersChange = attrs.onLocalColumnFiltersChange as typeof dataGrid.localFiltersChange;
        expose({
          visibleColumnCount: 2,
          displayableColumnCount: 2,
          hiddenColumnCount: 0,
          orderedColumnLayoutOptions: [],
          filteredColumnLayoutOptions: () => [],
          toggleColumnVisibility: vi.fn(),
          showAllColumns: vi.fn(),
          invertColumnVisibility: vi.fn(),
          hasCustomColumnOrder: false,
          moveDisplayableColumn: vi.fn(),
          resetColumnOrder: vi.fn(),
          nullColumnsHidden: false,
          canToggleAllNullColumns: false,
          allNullColumnCount: 0,
          toggleAllNullColumns: vi.fn(),
          multiRowTranspose: false,
          setMultiRowTranspose: vi.fn(),
          resetInfiniteScrollState: vi.fn(),
        });
        return () => {
          dataGrid.pageOffset = props.pageOffset;
          dataGrid.sortColumn = props.sortColumn;
          dataGrid.sortDirection = props.sortDirection;
          dataGrid.viewStateKey = props.viewStateKey;
          dataGrid.viewGeneration = props.viewGeneration;
          dataGrid.rowCount = (props.result as { rows: unknown[] }).rows.length;
          dataGrid.columnCount = (props.result as { columns: unknown[] }).columns.length;
          dataGrid.localColumnFilters = (props.result as { local_column_filters?: Record<string, string[]> }).local_column_filters;
          dataGrid.localColumnFilterColumns = props.localColumnFilterColumns as string[] | undefined;
          return h("div", [
            // Rendering the real search-bar slot exposes the filter/sort inputs
            // the same way the actual grid toolbar does.
            h("div", slots["search-bar"]?.({ localFilterCount: 0, hasLocalColumnFilters: false, localFilterSummaries: [], clearLocalFilter: () => undefined })),
            h("div", slots["query-workbenches"]?.()),
            h("div", { "data-testid": "data-grid" }, (props.result as { rows: unknown[] }).rows.length),
          ]);
        };
      },
    }),
  };
});

vi.mock("@/components/redis/RedisJsonEditor.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { modelValue: { type: String, required: true } },
      setup(props) {
        return () => h("div", {}, props.modelValue);
      },
    }),
  };
});

vi.mock("@/components/ui/popover", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = (name: string) =>
    defineComponent({
      name,
      setup(_, { slots }) {
        return () => h("div", slots.default?.());
      },
    });
  return { Popover: passthrough("PopoverStub"), PopoverTrigger: passthrough("PopoverTriggerStub"), PopoverContent: passthrough("PopoverContentStub") };
});

vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const passthrough = (name: string) =>
    defineComponent({
      name,
      setup(_, { slots }) {
        return () => h("div", slots.default?.());
      },
    });
  return { Select: passthrough("SelectStub"), SelectContent: passthrough("SelectContentStub"), SelectItem: passthrough("SelectItemStub"), SelectTrigger: passthrough("SelectTriggerStub"), SelectValue: passthrough("SelectValueStub") };
});

import DocumentBrowser from "@/components/document/DocumentBrowser.vue";
import { resetBrowserStateCaches, saveDocumentBrowserState } from "@/lib/tabs/documentBrowserStateCache";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushUi() {
  for (let index = 0; index < 4; index++) {
    await Promise.resolve();
    await nextTick();
  }
}

async function mountBrowser(options: { databaseType?: "mongodb" | "elasticsearch"; stateKey?: string } = {}) {
  const browserProps = {
    connectionId: "conn-1",
    database: "test",
    collection: "docs",
    databaseType: options.databaseType ?? "mongodb",
    stateKey: options.stateKey,
  };
  app = createApp(defineComponent({ setup: () => () => h(TooltipProvider, {}, { default: () => h(DocumentBrowser, browserProps) }) }));
  app.mount(root!);
  await flushUi();
}

function documentResult(start: number, count: number, total: number, extra: Record<string, unknown> = {}) {
  return {
    documents: Array.from({ length: count }, (_, index) => {
      const id = start + index;
      return { _id: String(id), name: `row_${id}` };
    }),
    total,
    total_is_exact: true,
    ...extra,
  };
}

function queryTextareas(): HTMLTextAreaElement[] {
  return [...root!.querySelectorAll("textarea.document-query-input")];
}

function typeInTextarea(textarea: HTMLTextAreaElement, value: string) {
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressEnter(textarea: HTMLTextAreaElement) {
  textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}

beforeEach(async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  });
  backend.documentFindDocuments.mockReset();
  backend.documentCountDocuments.mockReset();
  backend.cancelQuery.mockReset();
  backend.ensureConnected.mockReset();
  backend.ensureConnected.mockResolvedValue(undefined);
  backend.documentCountDocuments.mockResolvedValue(0);
  backend.documentFindDocuments.mockResolvedValue(documentResult(1, 2, 2));
  dataGrid.paginate = undefined;
  dataGrid.sort = undefined;
  dataGrid.reload = undefined;
  dataGrid.pageOffset = undefined;
  dataGrid.rowCount = undefined;
  dataGrid.columnCount = undefined;
  dataGrid.localColumnFilters = undefined;
  dataGrid.localColumnFilterColumns = undefined;
  dataGrid.localFiltersChange = undefined;
  dataGrid.viewStateKey = undefined;
  dataGrid.viewGeneration = undefined;
  dataGrid.sortColumn = undefined;
  dataGrid.sortDirection = undefined;
  settings.editorSettings.infiniteScroll = false;
  settings.editorSettings.tableOpenPageSize = 2;
  settings.editorSettings.dataGridFilterEditorView = "quick";
  settings.editorSettings.dataGridKeepFilterEditorExpanded = false;
  resetBrowserStateCaches();

  root = document.createElement("div");
  document.body.appendChild(root);
});

afterEach(() => {
  app?.unmount();
  root?.remove();
  app = null;
  root = null;
  vi.unstubAllGlobals();
});

describe("MongoDB query controls (#13355)", () => {
  it("shows feedback for an empty filter instead of silently running an unfiltered query", async () => {
    await mountBrowser();
    root!.querySelector<HTMLButtonElement>('button[aria-label="grid.filter"]')!.click();
    await flushUi();
    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "grid.applyFilter")!;
    apply.click();
    await flushUi();
    expect(document.querySelector("[data-document-filter-builder-error]")?.textContent).toContain("grid.filterBuilderCompleteRuleFirst");
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
  });

  it.each(["conditions", "text"] as const)("uses the %s sorting preference and synchronizes JSON, rules and header state", async (view) => {
    settings.editorSettings.dataGridFilterEditorView = view;
    settings.editorSettings.dataGridKeepFilterEditorExpanded = true;
    await mountBrowser();
    const [, sort] = queryTextareas();
    typeInTextarea(sort!, '{"name":-1}');
    await flushUi();
    const selector = view === "conditions" ? "[data-grid-sort-workbench]" : "[data-grid-text-sort-workbench]";
    const panel = root!.querySelector(selector)!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("name");
    expect(panel.textContent).toContain("DESC");
    expect(dataGrid.sortColumn).toBe("name");
    expect(dataGrid.sortDirection).toBe("desc");
    const apply = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "grid.sortBuilderApply")!;
    apply.click();
    await flushUi();
    expect(backend.documentFindDocuments.mock.calls.at(-1)?.[7]).toBe('{"name":-1}');
    expect(root!.querySelector(selector)).not.toBeNull();
  });

  it("provides the quick sort popover next to the sort JSON", async () => {
    await mountBrowser();
    const toggle = root!.querySelector<HTMLButtonElement>('button[aria-label="grid.sort"]')!;
    expect(toggle).not.toBeNull();
    toggle.click();
    await flushUi();
    expect(document.body.textContent).toContain("grid.sortBuilderAddRule");
  });

  it("imports a typed find filter and replaces it through the panel", async () => {
    await mountBrowser();
    const [filter] = queryTextareas();
    typeInTextarea(filter!, '{"name":"row_1"}');
    await flushUi();
    root!.querySelector<HTMLButtonElement>('button[aria-label="grid.filter"]')!.click();
    await flushUi();
    const input = [...document.querySelectorAll<HTMLInputElement>("input")].find((element) => element.value === "row_1")!;
    expect(input).toBeDefined();
    input.value = "row_2";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();
    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "grid.applyFilter")!;
    apply.click();
    await flushUi();
    expect(JSON.parse(filter!.value)).toEqual({ name: "row_2" });
    expect(JSON.parse(backend.documentFindDocuments.mock.calls.at(-1)![5]!)).toEqual({ name: "row_2" });
  });

  it.each([
    ["edge whitespace", '{"code":" A "}'],
    ["whitespace-only", '{"code":"   "}'],
  ])("preserves %s string values when importing a typed find filter into the panel and re-applying", async (_label, rawFilter) => {
    await mountBrowser();
    const [filter] = queryTextareas();
    typeInTextarea(filter!, rawFilter);
    await flushUi();
    root!.querySelector<HTMLButtonElement>('button[aria-label="grid.filter"]')!.click();
    await flushUi();
    const apply = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "grid.applyFilter")!;
    apply.click();
    await flushUi();
    expect(JSON.parse(filter!.value)).toEqual(JSON.parse(rawFilter));
    expect(JSON.parse(backend.documentFindDocuments.mock.calls.at(-1)![5]!)).toEqual(JSON.parse(rawFilter));
  });

  it("keeps incomplete JSON editable without executing it", async () => {
    await mountBrowser();
    const [filter] = queryTextareas();
    typeInTextarea(filter!, '{"name":');
    await flushUi();
    expect(filter!.value).toBe('{"name":');
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
  });
});

describe("DocumentBrowser filter toggle", () => {
  function filterCheckbox() {
    const checkbox = root!.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="grid.applyFilter"]');
    expect(checkbox).not.toBeNull();
    return checkbox!;
  }

  it("disables and restores a filter without losing the text or sort order", async () => {
    await mountBrowser();
    const [filter, sort] = queryTextareas();
    typeInTextarea(filter, '{"name":"row_1"}');
    typeInTextarea(sort, '{"name":-1}');
    pressEnter(filter);
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBe('{"name":"row_1"}');

    filterCheckbox().click();
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBeUndefined();
    expect(backend.documentFindDocuments.mock.lastCall![7]).toBe('{"name":-1}');
    expect(filter.value).toBe('{"name":"row_1"}');

    filterCheckbox().click();
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBe('{"name":"row_1"}');
  });

  it("keeps disabled filters disabled after switching tabs and refreshing", async () => {
    await mountBrowser({ stateKey: "toggle-tab" });
    typeInTextarea(queryTextareas()[0], '{"name":"row_1"}');
    filterCheckbox().click();
    await flushUi();
    app!.unmount();
    app = null;
    root!.replaceChildren();
    await mountBrowser({ stateKey: "toggle-tab" });

    expect(filterCheckbox().checked).toBe(false);
    expect(queryTextareas()[0].value).toBe('{"name":"row_1"}');
    await dataGrid.reload!();
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBeUndefined();
    filterCheckbox().click();
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBe('{"name":"row_1"}');
  });

  it("does not parse incomplete filter text while the filter is disabled", async () => {
    await mountBrowser();
    typeInTextarea(queryTextareas()[0], '{"name":');
    backend.documentFindDocuments.mockClear();
    filterCheckbox().click();
    await flushUi();
    expect(backend.documentFindDocuments).toHaveBeenCalledOnce();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBeUndefined();
    expect(queryTextareas()[0].value).toBe('{"name":');
  });

  it("toggles manual and structured conditions together and resets pagination", async () => {
    saveDocumentBrowserState("structured-toggle", {
      filterInput: '{"name":"row_1"}',
      sortInput: "",
      appliedDocumentFilter: { active: true },
      documentFilterRules: [],
      page: 1,
    });
    backend.documentFindDocuments.mockResolvedValue(documentResult(1, 2, 6));
    await mountBrowser({ stateKey: "structured-toggle" });
    const combined = '{"$and":[{"name":"row_1"},{"active":true}]}';
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBe(combined);
    filterCheckbox().click();
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![3]).toBe(0);
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBeUndefined();
    filterCheckbox().click();
    await flushUi();
    expect(backend.documentFindDocuments.mock.lastCall![5]).toBe(combined);
  });
});

describe("DocumentBrowser tab state (tab switch persistence)", () => {
  it("restores filter and sort conditions after unmount/remount", async () => {
    await mountBrowser({ stateKey: "tab-filter-sort" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);

    const [filterTextarea] = queryTextareas();
    typeInTextarea(filterTextarea, '{"name":"row_1"}');
    await flushUi();
    pressEnter(filterTextarea);
    await flushUi();
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
    expect(backend.documentFindDocuments.mock.calls[1]![5]).toBe(JSON.stringify({ name: "row_1" }));

    dataGrid.sort!("name", 1, "asc");
    await flushUi();
    expect(backend.documentFindDocuments.mock.calls[2]![7]).toBe(JSON.stringify({ name: 1 }));

    // Switch away (unmount) and back (remount) — what ContentArea does per tab.
    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-filter-sort" });

    // The remount replays the cached page instead of re-querying (#8679).
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(3);

    const [restoredFilter, restoredSort] = queryTextareas();
    expect(restoredFilter.value).toBe('{"name":"row_1"}');
    expect(restoredSort.value).toBe(JSON.stringify({ name: 1 }));

    // The restored conditions are live, not merely cosmetic: the next query
    // built from them still carries the filter and the new sort direction.
    dataGrid.sort!("name", 1, "desc");
    await flushUi();
    const nextCall = backend.documentFindDocuments.mock.calls[3]!;
    expect(nextCall[5]).toBe(JSON.stringify({ name: "row_1" }));
    expect(nextCall[7]).toBe(JSON.stringify({ name: -1 }));
  });

  it("restores the page position for skip-based stores", async () => {
    backend.documentFindDocuments.mockReset();
    backend.documentFindDocuments.mockResolvedValue(documentResult(1, 2, 6));

    await mountBrowser({ stateKey: "tab-page" });
    expect(backend.documentFindDocuments.mock.calls[0]![3]).toBe(0);

    await dataGrid.paginate!(2, 2);
    await flushUi();
    expect(backend.documentFindDocuments.mock.calls[1]![3]).toBe(2);

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-page" });

    // Restored from cache: the page position survives with no extra query.
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
    expect(dataGrid.pageOffset).toBe(2);

    // Paging still works from the restored page.
    await dataGrid.paginate!(0, 2);
    await flushUi();
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(3);
    expect(backend.documentFindDocuments.mock.calls[2]![3]).toBe(0);
  });

  it("restarts from the first page for cursor-based stores (elasticsearch)", async () => {
    backend.documentFindDocuments.mockReset();
    backend.documentFindDocuments.mockResolvedValueOnce(documentResult(1, 2, 6, { next_cursor: "cursor-1" })).mockResolvedValue(documentResult(3, 2, 6));

    await mountBrowser({ databaseType: "elasticsearch", stateKey: "tab-es" });

    await dataGrid.paginate!(2, 2);
    await flushUi();
    expect(backend.documentFindDocuments.mock.calls[1]![3]).toBe(0);
    expect(backend.documentFindDocuments.mock.calls[1]![10]).toBe("cursor-1");

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ databaseType: "elasticsearch", stateKey: "tab-es" });

    const restoredCall = backend.documentFindDocuments.mock.calls.at(-1)!;
    expect(restoredCall[3]).toBe(0);
    expect(restoredCall[10]).toBeUndefined();
  });

  it("does not re-query the collection when a tab switch remounts a mongodb browser", async () => {
    await mountBrowser({ stateKey: "tab-no-reload" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
    expect(dataGrid.rowCount).toBe(2);

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-no-reload" });

    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
    expect(dataGrid.rowCount).toBe(2);
  });

  it("restores mongodb local column filters after a tab switch", async () => {
    await mountBrowser({ stateKey: "tab-local-filters" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);

    dataGrid.localFiltersChange!({ "1": ["str:OpenGate"] });
    await flushUi();
    expect(dataGrid.localColumnFilters).toEqual({ "1": ["str:OpenGate"] });
    expect(dataGrid.localColumnFilterColumns).toEqual(["_id", "name"]);

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-local-filters" });

    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
    expect(dataGrid.localColumnFilters).toEqual({ "1": ["str:OpenGate"] });
    expect(dataGrid.localColumnFilterColumns).toEqual(["_id", "name"]);
  });

  it("clears mongodb local column filters when the query conditions change", async () => {
    await mountBrowser({ stateKey: "tab-local-filters-query-change" });
    dataGrid.localFiltersChange!({ "1": ["str:OpenGate"] });
    await flushUi();

    const [filterTextarea] = queryTextareas();
    typeInTextarea(filterTextarea, '{"name":"row_1"}');
    await flushUi();
    pressEnter(filterTextarea);
    await flushUi();

    expect(dataGrid.localColumnFilters).toEqual({});
    expect(dataGrid.localColumnFilterColumns).toBeUndefined();
  });

  it("keeps mongodb local column filters when the page size changes mid-session", async () => {
    await mountBrowser({ stateKey: "tab-local-filters-page-size" });
    dataGrid.localFiltersChange!({ "1": ["str:OpenGate"] });
    await flushUi();
    expect(dataGrid.localColumnFilters).toEqual({ "1": ["str:OpenGate"] });

    // A page-size change reloads rows, but the value filter is about columns, not rows.
    await dataGrid.paginate!(0, 10);
    await flushUi();
    expect(dataGrid.localColumnFilters).toEqual({ "1": ["str:OpenGate"] });
    expect(dataGrid.localColumnFilterColumns).toEqual(["_id", "name"]);

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-local-filters-page-size" });

    expect(dataGrid.localColumnFilters).toEqual({ "1": ["str:OpenGate"] });
    expect(dataGrid.localColumnFilterColumns).toEqual(["_id", "name"]);
  });

  it("still forces a real reload from the refresh button after a restore", async () => {
    await mountBrowser({ stateKey: "tab-refresh" });
    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-refresh" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);

    await dataGrid.reload!();
    await flushUi();
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
  });

  it("re-queries when the page size changed while the tab was inactive", async () => {
    await mountBrowser({ stateKey: "tab-page-size" });
    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();

    settings.editorSettings.tableOpenPageSize = 10;
    await mountBrowser({ stateKey: "tab-page-size" });

    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
  });

  it("re-queries when the previous load failed", async () => {
    backend.documentFindDocuments.mockReset();
    backend.documentFindDocuments.mockRejectedValueOnce(new Error("boom")).mockResolvedValue(documentResult(1, 2, 2));

    await mountBrowser({ stateKey: "tab-error" });
    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-error" });

    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
  });

  it("keeps a loaded-but-empty collection distinguishable from a never-loaded one across a remount", async () => {
    backend.documentFindDocuments.mockReset();
    backend.documentFindDocuments.mockResolvedValue({ documents: [], total: 0, total_is_exact: true });

    await mountBrowser({ stateKey: "tab-empty" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
    const loadedColumnCount = dataGrid.columnCount;
    expect(loadedColumnCount).toBeGreaterThan(0);

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-empty" });

    // No reload, and the grid still reads as "a load has completed" so the
    // refresh toolbar stays available (see the empty-collection behavior).
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
    expect(dataGrid.columnCount).toBe(loadedColumnCount);
  });

  it("re-queries a cursor-based store on remount", async () => {
    backend.documentFindDocuments.mockReset();
    backend.documentFindDocuments.mockResolvedValue(documentResult(1, 2, 6));

    await mountBrowser({ databaseType: "elasticsearch", stateKey: "tab-es-reload" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ databaseType: "elasticsearch", stateKey: "tab-es-reload" });

    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(2);
  });

  it("hands the grid a stable view identity so scroll and selection survive the switch", async () => {
    await mountBrowser({ stateKey: "tab-view-state" });
    expect(dataGrid.viewStateKey).toBe("tab-view-state");
    const generation = dataGrid.viewGeneration;
    expect(generation).toBeTruthy();

    app!.unmount();
    app = null;
    root!.replaceChildren();
    await flushUi();
    await mountBrowser({ stateKey: "tab-view-state" });

    // Same logical result, so DataGrid may replay its cached viewport.
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(1);
    expect(dataGrid.viewGeneration).toBe(generation);
  });

  it("mints a new view identity when the data is actually reloaded", async () => {
    await mountBrowser({ stateKey: "tab-view-generation" });
    const generation = dataGrid.viewGeneration;

    await dataGrid.reload!();
    await flushUi();

    // A replacement dataset must not adopt the previous viewport.
    expect(dataGrid.viewGeneration).not.toBe(generation);
  });

  it("keeps tab states isolated from each other", async () => {
    await mountBrowser({ stateKey: "tab-a" });
    dataGrid.sort!("name", 1, "asc");
    await flushUi();
    app!.unmount();
    app = null;
    root!.replaceChildren();

    await mountBrowser({ stateKey: "tab-b" });
    expect(backend.documentFindDocuments).toHaveBeenCalledTimes(3);
    expect(backend.documentFindDocuments.mock.calls[2]![7]).toBeUndefined();
  });
});
