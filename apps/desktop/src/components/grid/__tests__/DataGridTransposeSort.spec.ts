// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, ref, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { TransposedMarkdownLabels } from "@/lib/dataGrid/transposedMarkdown";
import type { QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";
import { sortDataGridRowIndexesByColumns, type DataGridSortColumn, type DataGridSortDirection, type DataGridSortMode } from "@/lib/dataGrid/dataGridSort";

const exportMarkdown = vi.hoisted(() => vi.fn(async (_path: string, _columns: string[], _rows: unknown[][], _transposed?: TransposedMarkdownLabels) => undefined));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  exportQueryResultMarkdown: exportMarkdown,
  saveEditorSettings: vi.fn(async () => undefined),
}));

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
        return () => h("div", attrs, [slots.before?.(), props.items.map((item, index) => slots.default?.({ item, index }))]);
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
      renderedColumnWidths: ref([120, 120]),
      totalWidth: ref(240),
      columnVars: ref({ "--total-w": "240px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

async function settle() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function transposeFieldNames(host: HTMLElement): string[] {
  return [...host.querySelectorAll<HTMLElement>("[data-grid-transpose-column-index]")].map((field) => field.querySelector<HTMLElement>("[data-grid-transpose-field-name]")?.textContent?.trim() ?? field.textContent?.trim().split("\n")[0] ?? "");
}

function transposeField(host: HTMLElement, columnIndex: number): HTMLElement {
  const field = host.querySelector<HTMLElement>(`[data-grid-transpose-column-index="${columnIndex}"]`);
  if (!field) throw new Error(`Transpose field not found: ${columnIndex}`);
  return field.closest<HTMLElement>(".data-grid-transpose-row")!;
}

function menuAction(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((candidate) => candidate.textContent?.trim() === label);
  if (!button) throw new Error(`Sort menu action not found: ${label}`);
  return button;
}

async function selectTransposeSort(host: HTMLElement, columnIndex: number, labelKey: string) {
  const trigger = transposeField(host, columnIndex).querySelector<HTMLButtonElement>("[data-grid-transpose-sort]");
  if (!trigger) throw new Error(`Transpose sort trigger not found: ${columnIndex}`);
  trigger.click();
  await settle();
  menuAction(i18n.global.t(labelKey)).click();
  await settle();
}

function transposeValues(host: HTMLElement, columnIndex: number): string[] {
  return [...transposeField(host, columnIndex).querySelectorAll<HTMLElement>("[data-grid-transpose-cell]")].map((cell) => cell.textContent?.trim() ?? "");
}

function transposeRecordHeader(host: HTMLElement, recordIndex: number): HTMLElement {
  const header = host.querySelector<HTMLElement>(`[data-grid-transpose-record-header][data-grid-transpose-record-index="${recordIndex}"]`);
  if (!header) throw new Error(`Transpose record header not found: ${recordIndex}`);
  return header;
}

function mountGrid(rowsOrContext?: QueryResult["rows"] | "table-data" | "results", columnNames = ["zeta", "alpha"], initialSort?: DataGridSortColumn & { mode?: DataGridSortMode }) {
  const context = typeof rowsOrContext === "string" ? rowsOrContext : "table-data";
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({ dataGridRenderMode: "dom", dataGridMultiRowTranspose: true });

  const originalRows: QueryResult["rows"] = Array.isArray(rowsOrContext)
    ? rowsOrContext
    : [
        ["b", "10"],
        ["a", null],
        ["c", "2"],
      ];
  const result = ref<QueryResult>(
    markRaw({
      columns: columnNames,
      column_types: ["varchar", "bigint"],
      rows: originalRows,
      affected_rows: 0,
      execution_time_ms: 0,
    }),
  );
  const resultColumnComments = ref<Array<string | undefined>>();
  const grid = ref<{ toggleColumnVisibility: (columnIndex: number) => void; moveDisplayableColumn: (from: number, to: number) => void }>();
  const sortColumn = ref(initialSort?.column);
  const sortColumnIndex = ref(initialSort?.columnIndex);
  const sortDirection = ref(initialSort?.direction);
  const sortMode = ref(initialSort?.mode);
  const sortColumns = ref<DataGridSortColumn[]>();
  const onSort = vi.fn((column: string, columnIndex: number, direction: DataGridSortDirection | null, _whereInput?: string, mode: DataGridSortMode = "database", _effectiveOrderBy?: string, columns?: DataGridSortColumn[]) => {
    const sorts = columns ?? (direction ? [{ column, columnIndex, direction }] : []);
    const indexes = sortDataGridRowIndexesByColumns(originalRows, sorts, result.value.column_types);
    result.value = markRaw({ ...result.value, rows: indexes.map((index) => originalRows[index]!) });
    sortColumn.value = sorts[0]?.column;
    sortColumnIndex.value = sorts[0]?.columnIndex;
    sortDirection.value = sorts[0]?.direction;
    sortMode.value = sorts.length ? mode : undefined;
    sortColumns.value = mode === "local" ? sorts : undefined;
  });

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
                ref: grid,
                result: result.value,
                resultColumnComments: resultColumnComments.value,
                onSort,
                databaseType: "mysql",
                context,
                sortColumn: sortColumn.value,
                sortColumnIndex: sortColumnIndex.value,
                sortDirection: sortDirection.value,
                sortMode: sortMode.value,
                sortColumns: sortColumns.value,
                tableMeta: {
                  tableName: "scores",
                  columns: [
                    { name: columnNames[0]!, data_type: "varchar", comment: "Display name with a long comment", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
                    { name: columnNames[1]!, data_type: "bigint", comment: "Score", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
                  ],
                  primaryKeys: [columnNames[0]!],
                },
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
  return { host, settingsStore, result, resultColumnComments, grid, onSort, sortColumns };
}

async function openTranspose(host: HTMLElement, selectedRows = 1) {
  const firstRowNumber = host.querySelector<HTMLElement>(".data-grid-row-number");
  if (!firstRowNumber) throw new Error("Row number not found");
  firstRowNumber.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  if (selectedRows > 1) {
    host.querySelectorAll<HTMLElement>(".data-grid-row-number")[selectedRows - 1]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, shiftKey: true }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  }
  firstRowNumber.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0 }));
  await settle();
}

async function exportSelectedMarkdown(host: HTMLElement) {
  const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === i18n.global.t("grid.export"));
  if (!trigger) throw new Error("Export menu trigger not found");
  trigger.click();
  await settle();
  const selected = [...document.querySelectorAll<HTMLButtonElement>("[data-export-menu-grid] button")].find((button) => button.getAttribute("aria-label") === i18n.global.t("grid.exportSelectedRowsMarkdown"));
  expect(selected, "The real export menu must offer selected-row Markdown").toBeDefined();
  selected!.click();
  await vi.waitFor(() => expect(exportMarkdown).toHaveBeenCalledOnce());
  return exportMarkdown.mock.calls[0]!;
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  exportMarkdown.mockClear();
});

describe("DataGrid transpose sorting", () => {
  it("exports a selected transposed record as Markdown field/value rows through the real menu", async () => {
    const { host, settingsStore } = mountGrid("results");
    settingsStore.updateEditorSettings({ dataGridMultiRowTranspose: false });
    await settle();
    await openTranspose(host);
    expect(host.querySelector("[data-grid-transpose-header]")).not.toBeNull();

    const [path, headers, rows, transposed] = await exportSelectedMarkdown(host);
    expect(path).toMatch(/\.md$/);
    expect(headers).toEqual(["zeta", "alpha"]);
    expect(rows).toEqual([["b", "10"]]);
    expect(transposed).toEqual({ field: i18n.global.t("common.column"), data: i18n.global.t("settings.dataTab") });
  });

  it("exports only selected transpose records into separate Markdown value columns", async () => {
    const { host } = mountGrid("results");
    await settle();
    await openTranspose(host, 2);

    const [, headers, rows, transposed] = await exportSelectedMarkdown(host);
    expect(headers).toEqual(["zeta", "alpha"]);
    expect(rows).toEqual([
      ["b", "10"],
      ["a", null],
    ]);
    expect(transposed).toEqual({ field: i18n.global.t("common.column"), data: i18n.global.t("settings.dataTab") });
  });

  it("keeps selected-row Markdown in the normal table orientation outside transpose mode", async () => {
    const { host } = mountGrid("results");
    await settle();
    const rowNumber = host.querySelector<HTMLElement>(".data-grid-row-number")!;
    rowNumber.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    await settle();

    const [, headers, rows] = await exportSelectedMarkdown(host);
    expect(headers).toEqual(["zeta", "alpha"]);
    expect(rows).toEqual([["b", "10"]]);
    expect(exportMarkdown.mock.calls[0]).toHaveLength(3);
  });

  it("follows the displayed field sort when exporting transposed Markdown", async () => {
    const { host } = mountGrid("results");
    await settle();
    await openTranspose(host);
    host.querySelector<HTMLButtonElement>("[data-grid-transpose-column-sort]")!.click();
    await settle();
    expect(transposeFieldNames(host)).toEqual(["alpha", "zeta"]);

    const [, headers, rows] = await exportSelectedMarkdown(host);
    expect(headers).toEqual(["alpha", "zeta"]);
    expect(rows).toEqual([["10", "b"]]);
  });

  it("keeps repeated field names paired with their values after hiding, reordering and sorting", async () => {
    const { host, result, grid } = mountGrid("results");
    result.value = { ...result.value, columns: ["zeta", "alpha", "alpha", "hidden"], column_types: ["varchar", "varchar", "varchar", "varchar"], rows: [["b", "first", "second", "not exported"]] };
    await settle();
    grid.value!.moveDisplayableColumn(2, 0);
    grid.value!.toggleColumnVisibility(3);
    await settle();
    await openTranspose(host);
    host.querySelector<HTMLButtonElement>("[data-grid-transpose-column-sort]")!.click();
    await settle();
    expect(transposeFieldNames(host)).toEqual(["alpha", "alpha", "zeta"]);
    expect([...host.querySelectorAll<HTMLElement>("[data-grid-transpose-column-index]")].map((field) => field.dataset.gridTransposeColumnIndex)).toEqual(["2", "1", "0"]);

    const [, headers, rows] = await exportSelectedMarkdown(host);
    expect(headers).toEqual(["alpha", "alpha", "zeta"]);
    expect(rows).toEqual([["second", "first", "b"]]);
  });

  it.each(["table-data", "results"] as const)("moves all field metadata into an independent information column for %s", async (context) => {
    const { host, settingsStore } = mountGrid(context);
    settingsStore.updateEditorSettings({ dataGridShowTransposeFieldMetadata: true });
    await settle();
    await openTranspose(host);
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(2);
    expect(host.querySelector("[data-grid-transpose-column-info]")).toBeNull();

    settingsStore.updateEditorSettings({ dataGridTransposeMetadataInInfoColumn: true });
    await settle();
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(0);
    expect(host.querySelectorAll("[data-grid-transpose-type-line]")).toHaveLength(0);
    const info = [...host.querySelectorAll<HTMLElement>("[data-grid-transpose-column-info]")];
    expect(info).toHaveLength(2);
    expect(info[0].textContent).toContain("Display name with a long comment");
    expect(info[0].textContent).toContain("varchar");
    expect(info[0].textContent).toContain("Nullable: No");
    expect(info[0].textContent).not.toContain("zeta");
    expect(info[0].title).toContain("Display name with a long comment");
    expect(info[1].textContent).toContain("Score");
    expect(info[1].textContent).toContain("Nullable: Yes");

    settingsStore.updateEditorSettings({ dataGridTransposeMetadataInInfoColumn: false });
    await settle();
    expect(host.querySelectorAll("[data-grid-transpose-column-info]")).toHaveLength(0);
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(2);
    expect(host.querySelectorAll("[data-grid-transpose-type-line]")).toHaveLength(2);
  });

  it("keeps normal and transposed comment placement independent", async () => {
    const { host, settingsStore } = mountGrid("results");
    settingsStore.updateEditorSettings({ dataGridColumnCommentsInInfoArea: true, dataGridShowTransposeFieldMetadata: true });
    await settle();
    // #13171: the info-area comment is additive; the header line stays visible.
    expect(host.querySelectorAll("[data-grid-header-comment-line]")).toHaveLength(2);
    await openTranspose(host);
    expect(host.querySelectorAll("[data-grid-transpose-column-info]")).toHaveLength(0);
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(2);

    settingsStore.updateEditorSettings({ dataGridColumnCommentsInInfoArea: false, dataGridTransposeMetadataInInfoColumn: true, dataGridShowTransposeFieldMetadata: false });
    await settle();
    expect(host.querySelectorAll("[data-grid-transpose-column-info]")).toHaveLength(2);
    expect(host.querySelectorAll("[data-grid-transpose-type-line]")).toHaveLength(0);
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(0);
  });

  it("uses ordinal query comments for duplicate names and clears stale metadata for a new result", async () => {
    const { host, settingsStore, result, resultColumnComments } = mountGrid();
    settingsStore.updateEditorSettings({ dataGridColumnCommentsInInfoArea: true });
    result.value = { ...result.value, columns: ["name", "name"] };
    resultColumnComments.value = ["First source", "Second source"];
    await settle();
    host.querySelector<HTMLElement>('[data-grid-column-index="1"]')!.click();
    await settle();
    expect(host.querySelector("[data-grid-column-info]")?.textContent).toContain("Second source");
    expect(host.querySelector("[data-grid-column-info]")?.textContent).not.toContain("First source");

    resultColumnComments.value = [undefined, undefined];
    await settle();
    expect(host.querySelector("[data-grid-column-info]")?.textContent).toContain("bigint");
    expect(host.querySelector("[data-grid-column-info]")?.textContent).not.toContain("Second source");
    expect(host.querySelector("[data-grid-column-info]")?.textContent).not.toContain("undefined");
  });

  it("shows selected column metadata in the status area while keeping header comments", async () => {
    const { host, settingsStore } = mountGrid();
    await settle();
    expect(host.querySelectorAll("[data-grid-header-comment-line]")).toHaveLength(2);
    settingsStore.updateEditorSettings({ dataGridColumnCommentsInInfoArea: true });
    await settle();
    // #13171: both surfaces show at once.
    expect(host.querySelectorAll("[data-grid-header-comment-line]")).toHaveLength(2);
    host.querySelector<HTMLElement>('[data-grid-column-index="0"]')!.click();
    await settle();
    expect(host.querySelector("[data-grid-column-info]")?.textContent).toContain("Display name with a long comment");
    host.querySelector<HTMLElement>('[data-grid-column-index="1"]')!.click();
    await settle();
    expect(host.querySelector("[data-grid-column-info]")?.textContent).toContain("Score");
    expect(host.querySelector("[data-grid-column-info]")?.textContent).toContain("bigint");
    settingsStore.updateEditorSettings({ dataGridColumnCommentsInInfoArea: false });
    await settle();
    expect(host.querySelector("[data-grid-column-info]")).toBeNull();
    expect(host.querySelectorAll("[data-grid-header-comment-line]")).toHaveLength(2);
  });

  it("sorts transpose field rows from the column-name header", async () => {
    const { host } = mountGrid();
    await settle();
    await openTranspose(host);
    expect(transposeFieldNames(host)).toEqual(["zeta", "alpha"]);
    host.querySelector<HTMLButtonElement>("[data-grid-transpose-column-sort]")!.click();
    await settle();
    expect(transposeFieldNames(host)).toEqual(["alpha", "zeta"]);
  });

  it("shows the explanatory index hint on transposed field icons without opening the field popover", async () => {
    const { host } = mountGrid("results");
    await settle();
    await openTranspose(host);
    const icon = host.querySelector<SVGElement>('[data-grid-transpose-index-indicator][data-index-kind="primary"]')!;
    expect(icon).toBeTruthy();
    const hint = i18n.global.t("grid.columnPrimaryIndexHint");
    expect(icon.getAttribute("aria-label")).toBe(hint);
    expect(icon.hasAttribute("title")).toBe(false);

    const trigger = icon.parentElement!;
    const fieldHeader = trigger.closest<HTMLElement>("[data-grid-transpose-column-index]")!;
    const triggerHover = vi.spyOn(trigger, "matches").mockImplementation((selector) => selector === ":hover");
    const fieldHeaderHover = vi.spyOn(fieldHeader, "matches").mockImplementation((selector) => selector === ":hover");
    try {
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await vi.waitFor(() => {
        expect([...document.querySelectorAll<HTMLElement>('[role="tooltip"]')].some((tooltip) => tooltip.textContent?.includes(hint))).toBe(true);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const tooltips = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')];
      expect(tooltips.some((tooltip) => tooltip.textContent?.includes(hint))).toBe(true);
      expect(tooltips.some((tooltip) => tooltip.querySelector("[data-grid-transpose-field-tooltip]"))).toBe(false);
    } finally {
      triggerHover.mockRestore();
      fieldHeaderHover.mockRestore();
    }
  });

  it("suppresses transposed index icon hints when header tooltips are disabled", async () => {
    const { host, settingsStore } = mountGrid("results");
    settingsStore.updateEditorSettings({ showColumnHeaderTooltips: false });
    await settle();
    await openTranspose(host);
    const icon = host.querySelector<SVGElement>('[data-grid-transpose-index-indicator][data-index-kind="primary"]')!;
    const trigger = icon.parentElement!;
    const fieldHeader = trigger.closest<HTMLElement>("[data-grid-transpose-column-index]")!;
    const triggerHover = vi.spyOn(trigger, "matches").mockImplementation((selector) => selector === ":hover");
    const fieldHeaderHover = vi.spyOn(fieldHeader, "matches").mockImplementation((selector) => selector === ":hover");
    try {
      trigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
      const hint = i18n.global.t("grid.columnPrimaryIndexHint");
      const tooltips = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')];
      expect(tooltips.some((tooltip) => tooltip.textContent?.includes(hint))).toBe(false);
      expect(tooltips.some((tooltip) => tooltip.querySelector("[data-grid-transpose-field-tooltip]"))).toBe(false);
    } finally {
      triggerHover.mockRestore();
      fieldHeaderHover.mockRestore();
    }
  });

  it("toggles descending field-name order from the same header button", async () => {
    const { host } = mountGrid();
    await settle();
    await openTranspose(host);
    const trigger = host.querySelector<HTMLButtonElement>("[data-grid-transpose-column-sort]");
    if (!trigger) throw new Error("Transpose column sort trigger not found");
    trigger.click();
    await settle();
    trigger.click();
    await settle();
    expect(transposeFieldNames(host)).toEqual(["zeta", "alpha"]);
  });

  it("allows resizing and auto-fitting the independent transpose info column", async () => {
    const { host, settingsStore } = mountGrid();
    settingsStore.updateEditorSettings({ dataGridTransposeMetadataInInfoColumn: true });
    await settle();
    await openTranspose(host);

    const handle = host.querySelector<HTMLElement>("[data-grid-transpose-info-resize-handle]");
    expect(handle).not.toBeNull();

    const headerInfoCell = handle!.parentElement as HTMLElement;
    expect(headerInfoCell.style.width).toBe("360px");
    const rowInfoCell = host.querySelector<HTMLElement>("[data-grid-transpose-column-info]");
    expect(rowInfoCell?.style.width).toBe("360px");

    // Drag to widen (+150px)
    handle!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 200 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: 350 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    await settle();

    expect(headerInfoCell.style.width).toBe("510px");
    expect(rowInfoCell?.style.width).toBe("510px");

    // Drag to narrow below min width (should clamp to minTransposeInfoWidth = 120px)
    handle!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 350 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: -100 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    await settle();

    expect(headerInfoCell.style.width).toBe("120px");
    expect(rowInfoCell?.style.width).toBe("120px");

    // Double-click to auto-fit
    handle!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await settle();

    const autoFittedWidth = parseInt(headerInfoCell.style.width, 10);
    expect(autoFittedWidth).toBeGreaterThan(120);
    expect(rowInfoCell?.style.width).toBe(`${autoFittedWidth}px`);
  });

  it("keeps the transpose header fixed and resizes record columns from it", async () => {
    const { host } = mountGrid();
    await settle();
    await openTranspose(host);

    const transposeHeader = host.querySelector<HTMLElement>("[data-grid-transpose-header]");
    expect(transposeHeader).not.toBeNull();
    expect(transposeHeader!.closest(".transpose-grid-scroller")).toBeNull();
    expect(host.querySelector('[data-grid-transpose-cell][data-grid-transpose-record-index="0"] [data-grid-transpose-record-resize-handle]')).toBeNull();

    const initialHeader = host.querySelector<HTMLElement>('[data-grid-transpose-record-header][data-grid-transpose-record-index="0"]');
    const resizeHandle = initialHeader?.querySelector<HTMLElement>("[data-grid-transpose-record-resize-handle]");
    const initialWidth = parseInt(initialHeader?.style.width ?? "0", 10);
    expect(initialWidth).toBeGreaterThan(0);
    expect(resizeHandle).not.toBeNull();
    expect(host.querySelectorAll('[data-grid-transpose-cell][data-grid-transpose-record-index="0"]')).toHaveLength(2);

    resizeHandle!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: 200 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: 280 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    await settle();

    const resizedHeader = host.querySelector<HTMLElement>('[data-grid-transpose-record-header][data-grid-transpose-record-index="0"]');
    const resizedWidth = parseInt(resizedHeader?.style.width ?? "0", 10);
    const resizedCells = [...host.querySelectorAll<HTMLElement>('[data-grid-transpose-cell][data-grid-transpose-record-index="0"]')];
    expect(resizedWidth).toBeGreaterThan(initialWidth);
    expect(resizedCells.map((cell) => cell.style.width)).toEqual([`${resizedWidth}px`, `${resizedWidth}px`]);

    host.querySelector<HTMLElement>('[data-grid-transpose-record-header][data-grid-transpose-record-index="0"] [data-grid-transpose-record-resize-handle]')!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await settle();

    const autoFittedHeader = host.querySelector<HTMLElement>('[data-grid-transpose-record-header][data-grid-transpose-record-index="0"]');
    const autoFittedWidth = autoFittedHeader?.style.width;
    expect(autoFittedWidth).not.toBe(`${resizedWidth}px`);
    expect([...host.querySelectorAll<HTMLElement>('[data-grid-transpose-cell][data-grid-transpose-record-index="0"]')].map((cell) => cell.style.width)).toEqual([autoFittedWidth, autoFittedWidth]);
  });

  it("displays column comments and types in transpose view by default and allows toolbar toggling", async () => {
    const { host, settingsStore } = mountGrid();
    await settle();
    await openTranspose(host);

    // Displayed by default without manual configuration
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(2);
    expect(host.querySelectorAll("[data-grid-transpose-type-line]")).toHaveLength(2);
    expect(host.querySelector("[data-grid-transpose-comment-line]")?.textContent).toContain("Display name with a long comment");
    expect(host.querySelector("[data-grid-transpose-type-line]")?.textContent).toContain("varchar");

    // Toggle via toolbar button
    const toggleBtn = host.querySelector<HTMLButtonElement>("[data-grid-transpose-toggle-metadata]");
    expect(toggleBtn).not.toBeNull();
    toggleBtn!.click();
    await settle();

    expect(settingsStore.editorSettings.dataGridShowTransposeFieldMetadata).toBe(false);
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(0);
    expect(host.querySelectorAll("[data-grid-transpose-type-line]")).toHaveLength(0);

    // Toggle back on via toolbar button
    toggleBtn!.click();
    await settle();
    expect(settingsStore.editorSettings.dataGridShowTransposeFieldMetadata).toBe(true);
    expect(host.querySelectorAll("[data-grid-transpose-comment-line]")).toHaveLength(2);
    expect(host.querySelectorAll("[data-grid-transpose-type-line]")).toHaveLength(2);
  });

  it.each([undefined, "database"] as const)("preserves restored database sorting (sort mode=%s)", async (mode) => {
    const { host, onSort } = mountGrid(undefined, ["name", "score"], { column: "score", columnIndex: 1, direction: "desc", mode });
    await settle();
    await openTranspose(host);
    await selectTransposeSort(host, 1, "grid.clearSort");
    expect(onSort).toHaveBeenLastCalledWith("score", 1, null, undefined, "database", undefined);
  });

  it.each([false, true])("opens the sort menu on plain click and supports Shift quick-sort, menu multi-sort, and Alt multi-sort in transpose=%s", async (transpose) => {
    const { host, onSort, result, sortColumns } = mountGrid(
      [
        ["b", "10"],
        ["a", "2"],
        ["a", "10"],
        ["a", "2"],
      ],
      ["name", "score"],
    );
    await settle();
    if (transpose) await openTranspose(host);
    const sortButton = (columnIndex: number) => host.querySelector<HTMLButtonElement>(`[data-grid-column-sort][data-grid-sort-column-index="${columnIndex}"]`)!;
    const clickSort = async (columnIndex: number, modifiers: { altKey?: boolean; shiftKey?: boolean } = {}) => {
      sortButton(columnIndex).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers }));
      await settle();
    };
    const openMenuAndSelect = async (columnIndex: number, labelKey: string) => {
      sortButton(columnIndex).click();
      await settle();
      menuAction(i18n.global.t(labelKey)).click();
      await settle();
    };

    // Plain click opens the sort menu without triggering a database sort.
    await clickSort(0);
    expect(onSort).not.toHaveBeenCalled();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    // Selecting Database Ascending triggers database sort.
    menuAction(i18n.global.t("grid.sortDatabaseAscending")).click();
    await settle();
    expect(onSort).toHaveBeenLastCalledWith("name", 0, "asc", undefined, "database", "`name` ASC");

    // Shift-click toggles single-column quick sort in the active mode (database).
    await clickSort(1, { shiftKey: true });
    expect(onSort).toHaveBeenLastCalledWith("score", 1, "asc", undefined, "database", "`score` ASC");
    expect(sortColumns.value).toBeUndefined();
    await clickSort(1, { shiftKey: true });
    expect(onSort).toHaveBeenLastCalledWith("score", 1, "desc", undefined, "database", "`score` DESC");
    expect(host.querySelectorAll("[data-grid-sort-priority]")).toHaveLength(0);

    // Explicit menu entry appends a second column for current-page multi-sort.
    await openMenuAndSelect(0, "grid.appendCurrentPageAscending");
    expect(sortColumns.value).toEqual([
      { column: "score", columnIndex: 1, direction: "desc" },
      { column: "name", columnIndex: 0, direction: "asc" },
    ]);
    expect(result.value.rows).toEqual([
      ["a", "10"],
      ["b", "10"],
      ["a", "2"],
      ["a", "2"],
    ]);
    expect([...host.querySelectorAll("[data-grid-sort-priority]")].map((el) => el.textContent)).toEqual(["2", "1"]);

    // Alt-click cycles the column within multi-sort (asc -> desc -> remove single column).
    await clickSort(0, { altKey: true });
    expect(sortColumns.value).toEqual([
      { column: "score", columnIndex: 1, direction: "desc" },
      { column: "name", columnIndex: 0, direction: "desc" },
    ]);
    expect(result.value.rows).toEqual([
      ["b", "10"],
      ["a", "10"],
      ["a", "2"],
      ["a", "2"],
    ]);
    await clickSort(0, { altKey: true });
    expect(sortColumns.value).toEqual([{ column: "score", columnIndex: 1, direction: "desc" }]);
    expect(host.querySelectorAll("[data-grid-sort-priority]")).toHaveLength(0);

    // Alt-click appends again; menu "Remove This Column Sort" removes only one column, and "Clear Sort" clears all.
    await clickSort(0, { altKey: true });
    expect(sortColumns.value).toEqual([
      { column: "score", columnIndex: 1, direction: "desc" },
      { column: "name", columnIndex: 0, direction: "asc" },
    ]);
    await openMenuAndSelect(0, "grid.removeColumnSort");
    expect(sortColumns.value).toEqual([{ column: "score", columnIndex: 1, direction: "desc" }]);
    await clickSort(0, { altKey: true });
    await openMenuAndSelect(1, "grid.clearSort");
    expect(sortColumns.value).toEqual([]);
    expect(result.value.rows).toEqual([
      ["b", "10"],
      ["a", "2"],
      ["a", "10"],
      ["a", "2"],
    ]);
  });

  it("uses the shared local/database sort actions and keeps the active record and row selection", async () => {
    const { host, onSort } = mountGrid(undefined, ["name", "score"]);
    await settle();
    await openTranspose(host);

    expect(transposeValues(host, 1)).toEqual(["10", "NULL", "2"]);
    const nextRecordButton = host.querySelector(".lucide-chevron-right")?.closest<HTMLButtonElement>("button");
    if (!nextRecordButton) throw new Error("Next transpose record button not found");
    nextRecordButton.click();
    await settle();
    expect(transposeRecordHeader(host, 0).classList.contains("transpose-record-header-selected")).toBe(true);
    expect(transposeRecordHeader(host, 1).classList.contains("transpose-record-header-active")).toBe(true);

    await selectTransposeSort(host, 1, "grid.sortCurrentPageAscending");
    expect(onSort).toHaveBeenLastCalledWith("score", 1, "asc", undefined, "local");
    expect(transposeValues(host, 1)).toEqual(["2", "10", "NULL"]);
    expect(transposeRecordHeader(host, 1).classList.contains("transpose-record-header-selected")).toBe(true);
    expect(transposeRecordHeader(host, 2).classList.contains("transpose-record-header-active")).toBe(true);

    await selectTransposeSort(host, 1, "grid.sortDatabaseDescending");
    expect(onSort).toHaveBeenLastCalledWith("score", 1, "desc", undefined, "database", "`score` DESC");
    expect(transposeValues(host, 1)).toEqual(["10", "2", "NULL"]);
    expect(transposeRecordHeader(host, 0).classList.contains("transpose-record-header-selected")).toBe(true);
    expect(transposeRecordHeader(host, 2).classList.contains("transpose-record-header-active")).toBe(true);

    await selectTransposeSort(host, 1, "grid.clearSort");
    expect(onSort).toHaveBeenLastCalledWith("score", 1, null, undefined, "database", undefined);
    expect(transposeValues(host, 1)).toEqual(["10", "NULL", "2"]);
    expect(transposeRecordHeader(host, 0).classList.contains("transpose-record-header-selected")).toBe(true);
    // Clearing restores the original row order, so the followed record moves from
    // display index 2 back to index 1; the active header follows the record.
    expect(transposeRecordHeader(host, 1).classList.contains("transpose-record-header-active")).toBe(true);
    expect(host.querySelector(".transpose-grid-scroller")).not.toBeNull();
  });
});
