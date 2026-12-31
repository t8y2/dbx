// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function mountGrid(context: "results" | "table-data" = "table-data", tableType = "VIEW", offset = 0) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  settings.updateEditorSettings({ dataGridRenderMode: "canvas", infiniteScroll: false, shortcuts: { ...settings.editorSettings.shortcuts, goToPreviousPage: "F7", goToNextPage: "F8" } });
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
        paginationEnabled: true,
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
      gridRowHeight: number;
      canvasScrollTop: number;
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
