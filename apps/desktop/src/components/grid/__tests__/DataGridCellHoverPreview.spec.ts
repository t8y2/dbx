// @vitest-environment happy-dom

import { createApp, defineComponent, h, markRaw, nextTick, shallowRef, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CELL_HOVER_PREVIEW_CLOSE_DELAY_MS, CELL_HOVER_PREVIEW_MAX_LENGTH, CELL_HOVER_PREVIEW_OPEN_DELAY_MS } from "@/lib/dataGrid/cellHoverPreview";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    buildTableSelectSql: vi.fn(async ({ tableName }: { tableName: string }) => `SELECT * FROM ${tableName}`),
    getTableColumns: vi.fn().mockResolvedValue([]),
    getTableIndexes: vi.fn().mockResolvedValue([]),
    getTableConstraints: vi.fn().mockResolvedValue([]),
    getTableForeignKeys: vi.fn().mockResolvedValue([]),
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
      onResizeStart: vi.fn(),
      autoFitColumn: vi.fn(),
      renderedColumnWidths: ref([100, 140, 140, 140]),
      totalWidth: ref(520),
      columnVars: ref({ "--total-w": "520px" }),
      hasUserSizedColumns: ref(false),
      getIsResizing: () => false,
    }),
  };
});

import DataGrid from "../DataGrid.vue";
import { useSettingsStore } from "@/stores/settingsStore";

const mountedApps: Array<{ app: App; host: HTMLElement }> = [];
const LONG_JSON = JSON.stringify({
  service: "order-gateway",
  traceId: "tr-20261210-9918273645",
  message: "Full cell content beyond the 256-character grid display limit: " + "payload_segment_".repeat(25),
});
const HUGE_TEXT = "A".repeat(CELL_HOVER_PREVIEW_MAX_LENGTH + 123);

function mountGrid(options: { hoverPreview?: boolean; rows?: (string | number | boolean | null)[][]; context?: "table-data" | "query-result" } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  settingsStore.updateEditorSettings({
    dataGridRenderMode: "dom",
    dataGridCellHoverPreview: options.hoverPreview ?? false,
  });

  const resultRef = shallowRef(
    markRaw<QueryResult>({
      columns: ["id", "payload", "nullable_col", "huge_col"],
      rows: options.rows ?? [
        [1, LONG_JSON, null, HUGE_TEXT],
        [2, "line one\nline two", "", "short"],
      ],
      affected_rows: 0,
      execution_time_ms: 0,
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
                context: options.context ?? "table-data",
                connectionId: "conn-1",
                database: "db1",
                tableMeta:
                  (options.context ?? "table-data") === "table-data"
                    ? {
                        tableName: "events",
                        columns: [
                          { name: "id", data_type: "int" },
                          { name: "payload", data_type: "text" },
                          { name: "nullable_col", data_type: "text" },
                          { name: "huge_col", data_type: "longtext" },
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
  return { app, host, settingsStore };
}

async function flushUi() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function queryCell(host: HTMLElement, rowIndex: number, visibleColIdx: number): HTMLElement {
  const cell = host.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"] [data-visible-col-index="${visibleColIdx}"]`);
  if (!cell) throw new Error(`Missing grid cell (${rowIndex}, ${visibleColIdx})`);
  return cell;
}

function queryPopover(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>("[data-grid-cell-hover-preview]");
}

afterEach(() => {
  for (const { app, host } of mountedApps.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.useRealTimers();
});

describe("DataGrid cell hover preview", () => {
  it("stays disabled by default and opens after hover delay once enabled", async () => {
    vi.useFakeTimers();
    const { host, settingsStore } = mountGrid({ hoverPreview: false });
    await flushUi();

    const payloadCell = queryCell(host, 0, 1);
    payloadCell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(1000);
    await flushUi();
    expect(queryPopover()).toBeNull();

    settingsStore.updateEditorSettings({ dataGridCellHoverPreview: true });
    await flushUi();

    payloadCell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS - 50);
    await flushUi();
    expect(queryPopover()).toBeNull();

    await vi.advanceTimersByTimeAsync(50);
    await flushUi();
    const popover = queryPopover();
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("payload");
    expect(popover?.querySelector("pre")?.textContent).toBe(LONG_JSON);
  });

  it("skips NULL and empty string cells and cancels before delay on quick leave", async () => {
    vi.useFakeTimers();
    const { host } = mountGrid({ hoverPreview: true });
    await flushUi();

    // Quick leave before delay expires cancels open timer.
    const payloadCell = queryCell(host, 0, 1);
    payloadCell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(200);
    payloadCell.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS);
    await flushUi();
    expect(queryPopover()).toBeNull();

    // NULL cell does not open popover.
    queryCell(host, 0, 2).dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS + 50);
    await flushUi();
    expect(queryPopover()).toBeNull();

    // Empty string cell does not open popover.
    queryCell(host, 1, 2).dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS + 50);
    await flushUi();
    expect(queryPopover()).toBeNull();
  });

  it("keeps popover open when pointer enters it during grace period and closes after leaving", async () => {
    vi.useFakeTimers();
    const { host } = mountGrid({ hoverPreview: true });
    await flushUi();

    const cell = queryCell(host, 1, 1);
    cell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS);
    await flushUi();
    const popover = queryPopover();
    expect(popover?.querySelector("pre")?.textContent).toBe("line one\nline two");

    // Leave cell, then enter popover before grace timer expires.
    cell.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_CLOSE_DELAY_MS / 2);
    popover!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_CLOSE_DELAY_MS * 2);
    await flushUi();
    expect(queryPopover()).not.toBeNull();

    // Leave popover -> closes cleanly after grace period.
    popover!.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_CLOSE_DELAY_MS);
    await flushUi();
    expect(queryPopover()).toBeNull();
  });

  it("dismisses cleanly on Escape, contextmenu, mousedown, setting disable, and unmount", async () => {
    vi.useFakeTimers();
    const { app, host, settingsStore } = mountGrid({ hoverPreview: true });
    await flushUi();

    const cell = queryCell(host, 0, 1);
    const openHover = async () => {
      cell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS);
      await flushUi();
      expect(queryPopover()).not.toBeNull();
    };

    await openHover();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushUi();
    expect(queryPopover()).toBeNull();

    await openHover();
    cell.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(queryPopover()).toBeNull();

    // Hovering while the context menu is still open must not reopen the preview.
    cell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS + 50);
    await flushUi();
    expect(queryPopover()).toBeNull();

    // Close the context menu, then hover opens again cleanly.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushUi();

    await openHover();
    cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    await flushUi();
    expect(queryPopover()).toBeNull();

    await openHover();
    settingsStore.updateEditorSettings({ dataGridCellHoverPreview: false });
    await flushUi();
    expect(queryPopover()).toBeNull();

    settingsStore.updateEditorSettings({ dataGridCellHoverPreview: true });
    await flushUi();
    cell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    app.unmount();
    host.remove();
    mountedApps.length = 0;
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS + 100);
    await flushUi();
    expect(queryPopover()).toBeNull();
  });

  it("clamps oversized cell values with truncation hint and opens Cell Details from popover", async () => {
    vi.useFakeTimers();
    const { host } = mountGrid({ hoverPreview: true });
    await flushUi();

    const hugeCell = queryCell(host, 0, 3);
    hugeCell.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS);
    await flushUi();

    const popover = queryPopover();
    expect(popover).not.toBeNull();
    expect(popover?.querySelector("pre")?.textContent?.length).toBe(CELL_HOVER_PREVIEW_MAX_LENGTH);
    expect(popover?.querySelector("[data-hover-preview-truncated]")).not.toBeNull();

    const detailsButton = popover?.querySelector<HTMLButtonElement>("[data-hover-preview-details]");
    detailsButton?.click();
    await flushUi();
    expect(queryPopover()).toBeNull();
    expect(host.querySelector("[data-cell-detail-panel]")).not.toBeNull();
  });

  it("suppresses native title tooltip on transpose cells while hover preview is enabled", async () => {
    vi.useFakeTimers();
    const { host, settingsStore } = mountGrid({
      hoverPreview: true,
      context: "query-result",
      rows: [[1, LONG_JSON, "alpha", "beta"]],
    });
    await flushUi();

    const rowNumberCell = host.querySelector<HTMLElement>('[data-row-index="0"] > div');
    expect(rowNumberCell).not.toBeNull();
    rowNumberCell!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushUi();

    const transposeCell = host.querySelector<HTMLElement>(".data-grid-transpose-row .cursor-text");
    expect(transposeCell).not.toBeNull();
    expect(transposeCell?.getAttribute("title")).toBeNull();

    // Hovering a transpose cell opens the hover preview popover.
    transposeCell!.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    await vi.advanceTimersByTimeAsync(CELL_HOVER_PREVIEW_OPEN_DELAY_MS);
    await flushUi();
    expect(queryPopover()).not.toBeNull();

    settingsStore.updateEditorSettings({ dataGridCellHoverPreview: false });
    await flushUi();
    expect(queryPopover()).toBeNull();
    expect(transposeCell?.getAttribute("title")).toBeTruthy();
  });
});
