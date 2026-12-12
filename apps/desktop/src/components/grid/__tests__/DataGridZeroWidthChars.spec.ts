// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, shallowRef, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";

const clipboardMocks = vi.hoisted(() => ({
  copyToClipboard: vi.fn().mockResolvedValue(true),
  extractDataGridSelection: vi.fn(async (request: { rows: Array<Array<unknown>> }) => ({
    text: request.rows.map((row) => row.map((cell) => (cell === null ? "" : String(cell))).join("\t")).join("\n"),
    mimeType: "text/plain",
    fileExtension: "txt",
    rowCount: request.rows.length,
    columnCount: request.rows[0]?.length ?? 0,
  })),
}));

vi.mock("@/lib/common/clipboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/common/clipboard")>();
  return {
    ...actual,
    copyToClipboard: clipboardMocks.copyToClipboard,
  };
});

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    buildTableSelectSql: vi.fn(async ({ tableName }: { tableName: string }) => `SELECT * FROM ${tableName}`),
    extractDataGridSelection: clipboardMocks.extractDataGridSelection,
    loadEditorSettings: vi.fn().mockResolvedValue({}),
    saveEditorSettings: vi.fn().mockResolvedValue(undefined),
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
      growColumnWidthsToFitSamples: vi.fn(),
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      autoFitAllColumns: vi.fn(),
      resetColumnWidths: vi.fn(),
      hasUserSizedColumns: ref(false),
      renderedColumnWidths: ref([80, 220, 220]),
      totalWidth: ref(560),
      columnVars: ref({ "--total-w": "560px", "--col-w-0": "80px", "--col-w-1": "220px", "--col-w-2": "220px" }),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import DataGridZeroWidthCharsControl from "../DataGridZeroWidthCharsControl.vue";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
import { parseSettingsTransferFile, serializeSettingsTransfer, transferCategoryForKey } from "@/lib/settings/settingsTransfer";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];

function mountGrid(options: { renderMode?: "dom" | "canvas"; editable?: boolean; showZeroWidthChars?: boolean; showWhitespace?: boolean } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: options.renderMode ?? "dom",
    dataGridShowZeroWidthChars: options.showZeroWidthChars ?? false,
    dataGridShowWhitespace: options.showWhitespace ?? false,
  });

  const resultRef = shallowRef(
    markRaw<QueryResult>({
      columns: ["id", "name", "note"],
      rows: [
        [1, "hello\u200Bworld", "\uFEFFleading-bom"],
        [2, "normal text", "soft\u00ADhyphen\u202Ebidi"],
        [3, null, "space \u200Djoin"],
      ],
      affected_rows: 0,
      execution_time_ms: 1,
    }),
  );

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
                result: resultRef.value,
                databaseType: "mysql",
                context: options.editable ? "table-data" : "results",
                editable: options.editable ?? false,
                connectionId: "conn-1",
                database: "db1",
                tableMeta: options.editable
                  ? {
                      tableName: "users",
                      columns: [
                        { name: "id", data_type: "int" },
                        { name: "name", data_type: "varchar(255)" },
                        { name: "note", data_type: "varchar(255)" },
                      ],
                      primaryKeys: ["id"],
                    }
                  : undefined,
                onExecuteSql: vi.fn().mockResolvedValue(undefined),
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
  return { host, settingsStore };
}

async function settle() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 25));
}

afterEach(() => {
  clipboardMocks.copyToClipboard.mockClear();
  clipboardMocks.extractDataGridSelection.mockClear();
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
});

describe("DataGrid zero-width character visualization (#16507)", () => {
  it("hides zero-width markers by default and renders inline badges with tooltips once toggled on", async () => {
    const { host, settingsStore } = mountGrid({ renderMode: "dom", showZeroWidthChars: false });
    await settle();

    expect(host.querySelectorAll(".data-grid-zero-width-marker")).toHaveLength(0);

    settingsStore.updateEditorSettings({ dataGridShowZeroWidthChars: true });
    await settle();

    const markers = [...host.querySelectorAll<HTMLElement>(".data-grid-zero-width-marker")];
    expect(markers.map((node) => node.dataset.zeroWidthCode)).toEqual(["U+200B", "U+FEFF", "U+00AD", "U+202E", "U+200D"]);
    expect(markers[0]?.getAttribute("title")).toBe("U+200B · Zero Width Space (ZWSP)");
    expect(markers[1]?.getAttribute("title")).toBe("U+FEFF · Zero Width No-Break Space (BOM)");

    // Normal text and NULL cells do not render zero-width markers.
    const row1NameCell = host.querySelector<HTMLElement>('[data-row-index="1"] [data-visible-col-index="1"]')!;
    expect(row1NameCell.querySelectorAll(".data-grid-zero-width-marker")).toHaveLength(0);
    expect(row1NameCell.textContent?.trim()).toBe("normal text");

    const row2NullCell = host.querySelector<HTMLElement>('[data-row-index="2"] [data-visible-col-index="1"]')!;
    expect(row2NullCell.querySelectorAll(".data-grid-zero-width-marker")).toHaveLength(0);
    expect(row2NullCell.textContent?.trim()).toBe("NULL");

    // Works alongside whitespace visualization.
    settingsStore.updateEditorSettings({ dataGridShowWhitespace: true });
    await settle();
    const row2NoteCell = host.querySelector<HTMLElement>('[data-row-index="2"] [data-visible-col-index="2"]')!;
    expect(row2NoteCell.textContent).toContain("space·");
    expect(row2NoteCell.querySelector(".data-grid-zero-width-marker")?.getAttribute("data-zero-width-code")).toBe("U+200D");

    // Turning the setting off removes all markers cleanly.
    settingsStore.updateEditorSettings({ dataGridShowZeroWidthChars: false });
    await settle();
    expect(host.querySelectorAll(".data-grid-zero-width-marker")).toHaveLength(0);
  });

  it("preserves exact raw values during inline editing, readonly text selection, and clipboard copy", async () => {
    const { host } = mountGrid({ renderMode: "dom", editable: true, showZeroWidthChars: true });
    await settle();

    const cell = host.querySelector<HTMLElement>('[data-row-index="0"] [data-visible-col-index="1"]')!;
    expect(cell.querySelector(".data-grid-zero-width-marker")?.getAttribute("data-zero-width-code")).toBe("U+200B");

    expect(cell.querySelector(".data-grid-zero-width-marker")?.textContent).toBe("\u200B");

    // Select cell and copy via Ctrl+C: raw value must be copied without U+200B badge text.
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    await settle();
    const gridRoot = host.querySelector<HTMLElement>("[data-grid-root]")!;
    gridRoot.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, metaKey: true, bubbles: true }));
    await vi.waitFor(() => expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("hello\u200Bworld"));
    expect(clipboardMocks.extractDataGridSelection).toHaveBeenCalledWith(expect.objectContaining({ rows: [["hello\u200Bworld"]] }));

    // Double-click editable cell: input must contain exact raw value.
    cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const input = host.querySelector<HTMLInputElement>("input.cell-edit-input");
    expect(input).not.toBeNull();
    expect(input?.value).toBe("hello\u200Bworld");
  });

  it("preserves exact raw value when opening readonly text selection on query results", async () => {
    const { host } = mountGrid({ renderMode: "dom", editable: false, showZeroWidthChars: true });
    await settle();

    const bomCell = host.querySelector<HTMLElement>('[data-row-index="0"] [data-visible-col-index="2"]')!;
    expect(bomCell.querySelector(".data-grid-zero-width-marker")?.getAttribute("data-zero-width-code")).toBe("U+FEFF");

    bomCell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await settle();
    const readonlyInput = host.querySelector<HTMLInputElement>('input[data-readonly-cell-selection="true"]');
    expect(readonlyInput).not.toBeNull();
    expect(readonlyInput?.value).toBe("\uFEFFleading-bom");
  });

  it("paints zero-width markers in canvas mode and shows hover tooltip with Unicode code points", async () => {
    const fillText = vi.fn();
    const context = new Proxy(
      {
        font: "13px sans-serif",
        fillText,
        measureText: (text: string) => ({ width: text.length * 7, actualBoundingBoxAscent: 10 }),
      },
      { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);

    const { host, settingsStore } = mountGrid({ renderMode: "canvas", showZeroWidthChars: true });
    await settle();

    await vi.waitFor(() => expect(fillText.mock.calls.some(([text]) => text === "U+200B")).toBe(true));
    expect(fillText.mock.calls.some(([text]) => text === "U+FEFF")).toBe(true);

    // Hover over row 0, col 1 ("hello\u200Bworld") to verify canvas zero-width tooltip.
    const canvas = host.querySelector<HTMLCanvasElement>(".canvas-grid-surface")!;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 700,
      bottom: 300,
      width: 700,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    // Row 0 is y=10; rowNumberWidth (~48) + col0 (80) + offset inside col1 = x=160.
    canvas.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 160, clientY: 10 }));
    await settle();

    const tooltip = host.querySelector<HTMLElement>('[data-canvas-zero-width-tooltip="true"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.textContent).toContain("U+200B · Zero Width Space (ZWSP)");

    // Toggling off clears the canvas tooltip and repaints without badges.
    fillText.mockClear();
    settingsStore.updateEditorSettings({ dataGridShowZeroWidthChars: false });
    await settle();
    expect(host.querySelector('[data-canvas-zero-width-tooltip="true"]')).toBeNull();
    await vi.waitFor(() => expect(fillText.mock.calls.some(([text]) => text === "hello\u200Bworld")).toBe(true));
    expect(fillText.mock.calls.some(([text]) => text === "U+200B")).toBe(false);
  });

  it("renders zero-width markers in transpose view when enabled", async () => {
    const { host, settingsStore } = mountGrid({ renderMode: "dom", showZeroWidthChars: true });
    await settle();

    // Double-click the first row number to enter transpose view.
    const firstRowNumber = host.querySelector<HTMLElement>(".data-grid-row-number");
    expect(firstRowNumber).not.toBeNull();
    firstRowNumber?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0 }));
    await settle();

    const markers = [...host.querySelectorAll<HTMLElement>(".data-grid-zero-width-marker")];
    expect(markers.map((node) => node.dataset.zeroWidthCode)).toContain("U+200B");
    expect(markers.map((node) => node.dataset.zeroWidthCode)).toContain("U+FEFF");

    settingsStore.updateEditorSettings({ dataGridShowZeroWidthChars: false });
    await settle();
    expect(host.querySelectorAll(".data-grid-zero-width-marker")).toHaveLength(0);
  });

  it("toggles dataGridShowZeroWidthChars via DataGridZeroWidthCharsControl and round-trips in settings transfer", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const settingsStore = useSettingsStore();
    expect(settingsStore.editorSettings.dataGridShowZeroWidthChars).toBe(false);

    const host = document.createElement("div");
    document.body.append(host);
    const app = createApp(DataGridZeroWidthCharsControl);
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    mountedApps.push({ app, host });
    await settle();

    const switchButton = host.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(switchButton).not.toBeNull();
    switchButton.click();
    await settle();
    expect(settingsStore.editorSettings.dataGridShowZeroWidthChars).toBe(true);

    switchButton.click();
    await settle();
    expect(settingsStore.editorSettings.dataGridShowZeroWidthChars).toBe(false);

    const serialized = serializeSettingsTransfer({ ...DEFAULT_EDITOR_SETTINGS, dataGridShowZeroWidthChars: true });
    const parsed = parseSettingsTransferFile(serialized);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.editorSettings.dataGridShowZeroWidthChars).toBe(true);
    expect(transferCategoryForKey("dataGridShowZeroWidthChars")).toBe("data");
  });
});
