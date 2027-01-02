// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function mountGrid(context: "results" | "table-data" = "table-data", tableType = "VIEW", offset = 0, mode: "dom" | "canvas" = "canvas", comparison = false, loadedPageStride?: number) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  settings.updateEditorSettings({ dataGridRenderMode: mode, dataGridSearchMode: "filter", infiniteScroll: false, shortcuts: { ...settings.editorSettings.shortcuts, goToFirstPage: "F6", goToPreviousPage: "F7", goToNextPage: "F8", goToLastPage: "F9" } });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const result: QueryResult = { columns: ["id"], rows: Array.from({ length: 401 }, (_, i) => [i]), has_more: false, page_has_more: false, affected_rows: 0, execution_time_ms: 0 };
  const paginate = vi.fn();
  const loading = shallowRef(false);
  const limit = shallowRef(100);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        context,
        databaseType: "mysql",
        result,
        loading: loading.value,
        tableMeta: { tableName: "v", tableType, columns: [], primaryKeys: [] },
        pageOffset: offset,
        pageLimit: limit.value,
        totalRowCount: 401,
        totalRowCountIsExact: true,
        paginationEnabled: !comparison,
        loadedPageStride,
        onPaginate: paginate,
      }),
    ),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await nextTick();
  const { setupState: state } = grid.value!.$ as unknown as {
    setupState: {
      loadAllRowsAndGoToLast(): void;
      browsingLoadedView: boolean;
      loadedViewStride: number;
      loadedViewRow: number;
      selectedRowIds: Set<number>;
      gridRowHeight: number;
      canvasScrollTop: number;
      domGridScrollTop: number;
      dataGridSelectionScroller(): HTMLElement | null;
      displayRowCount: number;
      beginRowSelection(index: number, id: number, event: MouseEvent): void;
      selection: { finishRowSelection(): void };
      rowStatusFilter: "all" | "changed";
      searchText: string;
      localColumnFilters: Record<number, Set<string>>;
      handleGridPaginationShortcut(event: KeyboardEvent): boolean;
      changePageSize(size: number): void;
    };
  };
  const shortcut = (key: string, handled: boolean) => {
    const event = new KeyboardEvent("keydown", { key, cancelable: true });
    expect(state.handleGridPaginationShortcut(event)).toBe(handled);
    expect(event.defaultPrevented).toBe(handled);
  };
  return {
    state,
    grid,
    limit,
    loading,
    shortcut,
    paginate,
    pager: () => host.querySelector('[aria-label="' + i18n.global.t("grid.loadedViewPages") + '"]'),
    dispose() {
      app.unmount();
      host.remove();
    },
  };
}

it("uses loaded rows for view shortcuts, follows scroll, selection and filtering, and resets the stride on refresh and resize", async () => {
  const { state, grid, limit, loading, shortcut, paginate, pager, dispose } = await mountGrid();
  try {
    expect(state.browsingLoadedView).toBe(false);
    state.loadAllRowsAndGoToLast();
    await nextTick();
    await nextTick();
    expect(pager()).not.toBeNull();
    expect(state.loadedViewRow).toBe(400);
    limit.value = 401;
    await nextTick();
    expect(state.loadedViewStride).toBe(100);
    shortcut("F8", false);
    shortcut("F7", true);
    await nextTick();
    expect(state.loadedViewRow).toBe(300);
    state.canvasScrollTop = 122 * state.gridRowHeight;
    await nextTick();
    expect(state.loadedViewRow).toBe(122);
    state.canvasScrollTop = 0;
    await nextTick();
    shortcut("F7", false);
    shortcut("F8", true);
    await nextTick();
    grid.value!.selectRow(302);
    await nextTick();
    expect(state.loadedViewRow).toBe(302);
    state.localColumnFilters = { 0: new Set(["missing"]) };
    await nextTick();
    expect(state.loadedViewRow).toBe(0);
    shortcut("F8", false);
    state.localColumnFilters = {};
    loading.value = true;
    await nextTick();
    shortcut("F8", false);
    expect(paginate).not.toHaveBeenCalled();
    loading.value = false;
    await nextTick();
    state.changePageSize(50);
    await nextTick();
    expect(state.loadedViewStride).toBe(0);
    expect(pager()).toBeNull();
    state.loadAllRowsAndGoToLast();
    await nextTick();
    expect(state.loadedViewStride).toBe(50);
    await grid.value!.onToolbarRefresh();
    await nextTick();
    expect(state.loadedViewStride).toBe(0);
    expect(pager()).toBeNull();
  } finally {
    dispose();
  }
});
it.each([
  ["results", "VIEW", 0],
  ["table-data", "TABLE", 0],
  ["table-data", "VIEW", 100],
] as const)("does not intercept %s %s at offset %i", async (context, type, offset) => {
  const { state, shortcut, pager, paginate, dispose } = await mountGrid(context, type, offset);
  try {
    state.loadAllRowsAndGoToLast();
    await nextTick();
    expect(state.browsingLoadedView).toBe(false);
    expect(pager()).toBeNull();
    if (offset) {
      paginate.mockClear();
      shortcut("F7", true);
      expect(paginate).toHaveBeenCalledOnce();
    }
  } finally {
    dispose();
  }
});

it("uses the drag endpoint while keeping the shift anchor independent of the prior last page", async () => {
  const { state, grid, dispose } = await mountGrid();
  try {
    state.loadAllRowsAndGoToLast();
    await nextTick();
    await nextTick();
    grid.value!.selectRow(400);
    await nextTick();
    state.canvasScrollTop = 130 * state.gridRowHeight;
    await nextTick();
    state.beginRowSelection(133, 133, new MouseEvent("mousedown", { button: 0 }));
    await nextTick();
    expect(state.loadedViewRow).toBe(133);
    const scroller = state.dataGridSelectionScroller()!;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, state.gridRowHeight * 10));
    scroller.scrollTop = 200 * state.gridRowHeight;
    document.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, clientY: 5 * state.gridRowHeight + 1 }));
    await nextTick();
    expect(state.loadedViewRow).toBe(205);
    state.selection.finishRowSelection();
    state.beginRowSelection(247, 247, new MouseEvent("mousedown", { button: 0, shiftKey: true }));
    await nextTick();
    expect(state.loadedViewRow).toBe(247);
    state.selection.finishRowSelection();
    await nextTick();
    expect(state.loadedViewRow).toBe(247);
    grid.value!.selectRow(20);
    await nextTick();
    expect(state.loadedViewRow).toBe(20);
  } finally {
    dispose();
  }
});

it.each(["column", "status", "search"])("resets stale DOM scroll offsets when clearing an empty %s filter without a scroll event", async (filter) => {
  const { state, shortcut, dispose } = await mountGrid("table-data", "VIEW", 0, "dom");
  try {
    state.loadAllRowsAndGoToLast();
    await nextTick();
    await nextTick();
    state.domGridScrollTop = 225 * state.gridRowHeight;
    await nextTick();
    expect(state.loadedViewRow).toBe(225);
    function applyFilter(enabled: boolean) {
      if (filter === "column") state.localColumnFilters = enabled ? { 0: new Set(["missing"]) } : {};
      else if (filter === "status") state.rowStatusFilter = enabled ? "changed" : "all";
      else state.searchText = enabled ? "missing" : "";
    }
    applyFilter(true);
    await vi.waitFor(() => expect(state.displayRowCount).toBe(0));
    expect(state.loadedViewRow).toBe(0);
    applyFilter(false);
    await vi.waitFor(() => expect(state.displayRowCount).toBe(401));
    await nextTick();
    expect(state.domGridScrollTop).toBe(0);
    expect(state.loadedViewRow).toBe(0);
    shortcut("F7", false);
    shortcut("F8", true);
    await nextTick();
    expect(state.loadedViewRow).toBe(100);
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("retains the selected page when its %s viewport reaches the bottom", async (mode) => {
  const { state, shortcut, paginate, dispose } = await mountGrid("table-data", "VIEW", 0, mode);
  try {
    state.loadAllRowsAndGoToLast();
    await nextTick();
    await nextTick();
    const scroller = state.dataGridSelectionScroller()!;
    const rowHeight = state.gridRowHeight;
    const viewportRows = 105;
    const maxScrollTop = (state.displayRowCount - viewportRows) * rowHeight;
    let scrollTop = 0;
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: viewportRows * rowHeight },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, maxScrollTop));
        },
      },
    });
    function reportScroll() {
      if (mode === "canvas") state.canvasScrollTop = scroller.scrollTop;
      else state.domGridScrollTop = scroller.scrollTop;
    }
    scroller.scrollTop = 200 * rowHeight;
    reportScroll();
    await nextTick();
    expect(state.loadedViewRow).toBe(200);

    shortcut("F8", true);
    await nextTick();
    await nextTick();
    reportScroll();
    await nextTick();

    expect(scroller.scrollTop).toBe(maxScrollTop);
    expect([...state.selectedRowIds]).toEqual([300]);
    expect(state.loadedViewRow).toBe(300);

    shortcut("F8", true);
    await nextTick();
    await nextTick();
    expect([...state.selectedRowIds]).toEqual([400]);
    expect(state.loadedViewRow).toBe(400);
    expect(paginate).not.toHaveBeenCalled();

    scroller.scrollTop = 275 * rowHeight;
    reportScroll();
    await nextTick();
    expect(state.loadedViewRow).toBe(275);
    scroller.scrollTop = maxScrollTop;
    reportScroll();
    await nextTick();
    expect(state.loadedViewRow).toBe(400);
  } finally {
    dispose();
  }
});

it.each(["dom", "canvas"] as const)("navigates the lower %s pane locally without enabling server pagination", async (mode) => {
  const { state, shortcut, pager, paginate, dispose } = await mountGrid("results", "TABLE", 0, mode, true, 75);
  try {
    expect(pager()).not.toBeNull();
    shortcut("F8", true);
    await nextTick();
    expect(state.loadedViewRow).toBe(75);
    shortcut("F9", true);
    await nextTick();
    expect(state.loadedViewRow).toBe(375);
    shortcut("F7", true);
    await nextTick();
    expect(state.loadedViewRow).toBe(300);
    shortcut("F6", true);
    await nextTick();
    expect(state.loadedViewRow).toBe(0);
    shortcut("F7", false);
    expect(paginate).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
it("keeps shortcuts disabled in comparison grids without a local stride", async () => {
  const { shortcut, pager, paginate, dispose } = await mountGrid("results", "TABLE", 0, "dom", true);
  try {
    expect(pager()).toBeNull();
    shortcut("F8", false);
    expect(paginate).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
