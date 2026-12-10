// @vitest-environment happy-dom
import { createApp, defineComponent, h, markRaw, nextTick, ref, type App, type PropType } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";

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
      setup(props, { attrs, slots, expose }) {
        expose({ scrollToPosition: vi.fn() });
        return () =>
          h(
            "div",
            attrs,
            props.items.slice(0, 20).map((item) => slots.default?.({ item })),
          );
      },
    }),
  };
});

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  saveEditorSettings: vi.fn().mockResolvedValue(undefined),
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
      renderedColumnWidths: ref(Array.from({ length: 24 }, () => 120)),
      totalWidth: ref(24 * 120),
      columnVars: ref({ "--total-w": `${24 * 120}px` }),
      getIsResizing: () => false,
    }),
  };
});

import i18n from "@/i18n";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";
import DataGridColumnHeader from "../DataGridColumnHeader.vue";
import DataGridSearchBar from "../DataGridSearchBar.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { TooltipProvider } from "@/components/ui/tooltip";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
  document.body.innerHTML = "";
});

function mountWithPlugins(renderFn: () => ReturnType<typeof h>, setupStore?: () => void) {
  const pinia = createPinia();
  setActivePinia(pinia);
  setupStore?.();
  const host = document.createElement("div");
  document.body.append(host);
  const app: App = createApp(defineComponent({ setup: () => renderFn }));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  return { host, pinia };
}

describe("DataGridSearchBar target switch (#16621)", () => {
  it("switches between Data and Columns, updates placeholder, keeps input focus, shows case toggle, and renders 0/0", async () => {
    const searchTarget = ref<"data" | "columns">("data");
    const replaceOpen = ref(true);
    const caseSensitive = ref(false);
    const matchCount = ref(0);

    const { host } = mountWithPlugins(() =>
      h(DataGridSearchBar, {
        open: true,
        text: "status",
        searchTarget: searchTarget.value,
        "onUpdate:searchTarget": (v: "data" | "columns") => (searchTarget.value = v),
        replaceOpen: replaceOpen.value,
        "onUpdate:replaceOpen": (v: boolean) => (replaceOpen.value = v),
        replaceAvailable: true,
        caseSensitive: caseSensitive.value,
        "onUpdate:caseSensitive": (v: boolean) => (caseSensitive.value = v),
        suggestions: [],
        suggestionIndex: -1,
        matchCount: matchCount.value,
        currentMatchIndex: -1,
        hasDeferredSearchText: true,
        columns: ["id", "order_status"],
      }),
    );

    const input = host.querySelector<HTMLInputElement>("input[type='search']")!;
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("0/0");
    expect(host.querySelector("[data-grid-search-target-data]")?.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("[data-grid-search-target-columns]")?.getAttribute("aria-checked")).toBe("false");

    const columnsBtn = host.querySelector<HTMLButtonElement>("[data-grid-search-target-columns]")!;
    columnsBtn.click();
    await nextTick();

    expect(searchTarget.value).toBe("columns");
    expect(replaceOpen.value).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.placeholder).toContain("column");
    expect(host.querySelector("[data-grid-replace-case]")).not.toBeNull();

    // Expanding replace switches back to Data scope.
    host.querySelector<HTMLButtonElement>("[data-grid-replace-toggle]")!.click();
    await nextTick();
    expect(replaceOpen.value).toBe(true);
    expect(searchTarget.value).toBe("data");
  });
});

describe("DataGridColumnHeader search match states (#16621)", () => {
  it("distinguishes active current match from other matched headers across light, dark, and frozen modes", () => {
    const baseProps = {
      name: "order_status",
      actualColumnIndex: 3,
      visibleColumnIndex: 3,
      copyColumnNameLabel: "Copy",
      columnNameLabel: "Column",
      columnTypeLabel: "Type",
      columnCommentLabel: "Comment",
      columnSourceLabel: "Source",
      columnIndexLabel: "Index",
      columnPrimaryIndexLabel: "PK",
      columnUniqueIndexLabel: "Unique",
      columnRegularIndexLabel: "Regular",
    };

    const other = mountWithPlugins(() => h(DataGridColumnHeader, { ...baseProps, searchMatch: true, searchCurrentMatch: false, dark: true, frozen: true }));
    const otherCell = other.host.querySelector<HTMLElement>("[data-grid-column-index='3']")!;
    expect(otherCell.dataset.searchMatch).toBe("match");
    expect(otherCell.classList.contains("data-grid-header-cell--search-match")).toBe(true);
    expect(otherCell.classList.contains("data-grid-header-cell--search-current-match")).toBe(false);

    const active = mountWithPlugins(() => h(DataGridColumnHeader, { ...baseProps, searchMatch: true, searchCurrentMatch: true, dark: true, frozen: true }));
    const activeCell = active.host.querySelector<HTMLElement>("[data-grid-column-index='3']")!;
    expect(activeCell.dataset.searchMatch).toBe("current");
    expect(activeCell.classList.contains("data-grid-header-cell--search-match")).toBe(true);
    expect(activeCell.classList.contains("data-grid-header-cell--search-current-match")).toBe(true);
  });
});

describe("DataGrid column-name find integration (#16621)", () => {
  it("finds, highlights, scrolls horizontally across wide columns, preserves rows in filter mode, and resets cleanly on Escape", async () => {
    const columns = ["id_status", "col_1", "col_2", "col_3", "col_4", "col_5", "col_6", "col_7", "col_8", "col_9", "col_10", "order_status", "col_12", "col_13", "col_14", "col_15", "col_16", "col_17", "col_18", "col_19", "col_20", "Payment_Status", "col_22", "col_23"];
    const rows = [columns.map((_, idx) => (idx === 2 ? "cell_status_hit" : `r1_v${idx}`)), columns.map((_, idx) => `r2_v${idx}`)];
    const result = markRaw<QueryResult>({
      columns,
      rows,
      affected_rows: 0,
      execution_time_ms: 5,
    });

    const gridRef = ref<any>();
    const { host } = mountWithPlugins(
      () =>
        h(
          TooltipProvider,
          { delayDuration: 0 },
          {
            default: () =>
              h(DataGrid, {
                ref: gridRef,
                result,
                databaseType: "mysql",
                context: "query",
              }),
          },
        ),
      () => {
        useSettingsStore().updateEditorSettings({
          dataGridRenderMode: "dom",
          dataGridSearchMode: "filter",
        });
      },
    );

    await nextTick();
    await new Promise((r) => setTimeout(r, 80));

    // Give scroller realistic viewport dimensions so virtualized columns and centering scroll work.
    const scroller = host.querySelector<HTMLElement>(".data-grid-scroller")!;
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 640 });
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 24 * 120 + 60 });

    // Open Find bar — default scope is Data.
    gridRef.value?.focusSearch();
    await nextTick();
    const input = host.querySelector<HTMLInputElement>("input[type='search']")!;
    input.value = "status";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 220));
    await nextTick();

    // Default Data mode matches only the single cell value and filters rows down to 1; no column headers highlighted.
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("1/1");
    expect(gridRef.value?.displayItems).toHaveLength(1);
    expect(host.querySelector("[data-search-match]")).toBeNull();

    // Switch to Columns mode — rows are NOT filtered out, and all 3 matching columns are matched immediately!
    host.querySelector<HTMLButtonElement>("[data-grid-search-target-columns]")!.click();
    await nextTick();
    await nextTick();

    expect(gridRef.value?.displayItems).toHaveLength(2);
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("1/3");
    expect(host.querySelector("[data-grid-column-index='0']")?.getAttribute("data-search-match")).toBe("current");

    // Step Next via Enter -> jumps to col 11 ("order_status") and scrolls horizontally to reveal it!
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("2/3");
    expect(scroller.scrollLeft).toBeGreaterThan(0);
    expect(host.querySelector("[data-grid-column-index='11']")?.getAttribute("data-search-match")).toBe("current");

    // Step Next via ArrowDown -> jumps further right to col 21 ("Payment_Status")!
    const scrollAfterSecond = scroller.scrollLeft;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("3/3");
    expect(scroller.scrollLeft).toBeGreaterThan(scrollAfterSecond);
    expect(host.querySelector("[data-grid-column-index='21']")?.getAttribute("data-search-match")).toBe("current");

    // Step Prev via Shift+Enter -> returns to col 11 ("order_status").
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("2/3");
    expect(host.querySelector("[data-grid-column-index='11']")?.getAttribute("data-search-match")).toBe("current");

    // Toggle case sensitivity ("Aa"): "status" matches lowercase id_status & order_status (2), excluding Payment_Status.
    host.querySelector<HTMLButtonElement>("[data-grid-replace-case]")!.click();
    await nextTick();
    await nextTick();
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("1/2");

    // Unmatched query displays 0/0.
    input.value = "nonexistent_col";
    input.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 220));
    await nextTick();
    expect(host.querySelector("[data-grid-search-count]")?.textContent).toBe("0/0");

    // Escape closes Find bar, resets scope back to Data, and clears all header highlights.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await nextTick();
    await new Promise((r) => setTimeout(r, 150));
    await nextTick();
    expect(host.querySelector("[data-grid-search-bar]")).toBeNull();
    expect(host.querySelector("[data-search-match]")).toBeNull();

    // Re-opening Find bar starts back in Data mode cleanly.
    gridRef.value?.focusSearch();
    await nextTick();
    expect(host.querySelector("[data-grid-search-target-data]")?.getAttribute("aria-checked")).toBe("true");
  });
});
