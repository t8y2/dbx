// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(async () => []),
}));

const exportWithExtractor = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useDataGridExport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useDataGridExport")>();
  return {
    ...actual,
    useDataGridExport: (options: Parameters<typeof actual.useDataGridExport>[0]) => ({ ...actual.useDataGridExport(options), exportWithExtractor }),
  };
});

function mountResults(renderMode: "dom" | "canvas" = "dom") {
  const pinia = createPinia();
  setActivePinia(pinia);
  Object.assign(useSettingsStore().editorSettings, { dataGridRenderMode: renderMode, dataGridQuickEntry: false, infiniteScroll: true });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const result = shallowRef<QueryResult>({
    columns: ["id", "name"],
    column_types: ["int", "varchar"],
    rows: [
      [1, "old"],
      [2, "other"],
    ],
    affected_rows: 0,
    execution_time_ms: 1,
    page_has_more: true,
  });
  const generation = shallowRef("first");
  const paginate = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(
        DataGrid,
        {
          ref: grid,
          result: result.value,
          context: "results",
          databaseType: "mysql",
          editable: true,
          tableMeta: {
            tableName: "users",
            columns: [
              { name: "id", data_type: "int", is_nullable: false, extra: null, column_default: null, is_primary_key: true },
              { name: "name", data_type: "varchar", is_nullable: true, extra: null, column_default: null, is_primary_key: false },
            ],
            primaryKeys: ["id"],
          },
          viewGeneration: generation.value,
          paginationEnabled: true,
          pageLimit: 2,
          totalRowCount: 8,
          onPaginate: paginate,
          fullExportResult: vi.fn(),
        },
        { "result-toolbar-actions": () => [] },
      ),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  async function filter(text: string) {
    if (!host.querySelector("[data-result-row-filter]")) {
      host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.filterRows")}"]`)!.click();
      await nextTick();
    }
    const input = host.querySelector<HTMLInputElement>("[data-result-row-filter] input")!;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return {
    grid,
    host,
    result,
    generation,
    paginate,
    filter,
    dispose: () => {
      app.unmount();
      host.remove();
    },
  };
}

it("filters the edited value before save without mutating the original row", async () => {
  const { grid, host, result, filter, dispose } = mountResults();
  try {
    await nextTick();
    grid.value!.selectSingleCell(0, 1);
    expect(grid.value!.editSelectedCell()).toBe(true);
    await vi.waitFor(() => expect(host.querySelector(".cell-edit-input")).not.toBeNull());
    const editor = host.querySelector<HTMLInputElement>(".cell-edit-input")!;
    editor.value = "pending";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await nextTick();
    expect(grid.value!.hasPendingChanges).toBe(true);
    expect(grid.value!.displayItems[0]?.data[1]).toBe("pending");
    await filter("pending");
    await vi.waitFor(() => expect(grid.value!.visibleSourceIndexes()).toEqual([0]));
    await filter("old");
    await vi.waitFor(() => expect(grid.value!.visibleSourceIndexes()).toEqual([]));
    expect(result.value.rows[0]?.[1]).toBe("old");
    expect(grid.value!.hasPendingChanges).toBe(true);
  } finally {
    dispose();
  }
});

it("clears stale selection and keeps the filter across appends but not across executions", async () => {
  const { grid, host, result, generation, filter, dispose } = mountResults();
  try {
    await nextTick();
    grid.value!.selectSingleCell(0, 1);
    await nextTick();
    expect(host.querySelectorAll(".cell-selected")).toHaveLength(1);
    await filter("other");
    await vi.waitFor(() => expect(grid.value!.visibleSourceIndexes()).toEqual([1]));
    expect(host.querySelectorAll(".cell-selected")).toHaveLength(0);
    result.value = { ...result.value, rows: [...result.value.rows, [3, "another"]], appended_from_row_count: 2 };
    await nextTick();
    expect(grid.value!.visibleSourceIndexes()).toEqual([1, 2]);
    generation.value = "second";
    await nextTick();
    expect(grid.value!.visibleSourceIndexes()).toEqual([0, 1, 2]);
    expect(host.querySelector("[data-result-row-filter]")).toBeNull();
  } finally {
    dispose();
  }
});

it("blocks automatic page appends while filtering and resumes after clearing", async () => {
  const { host, grid, filter, paginate, dispose } = mountResults("canvas");
  try {
    await filter("other");
    await vi.waitFor(() => expect(grid.value!.visibleSourceIndexes()).toEqual([1]));
    const scroller = host.querySelector<HTMLElement>(".data-grid-scroller")!;
    Object.defineProperties(scroller, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
    async function scrollToEnd() {
      for (const top of [100, 400]) {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    await scrollToEnd();
    expect(paginate).not.toHaveBeenCalled();
    await filter("");
    await nextTick();
    // 清空条件时网格会在下一帧回到顶部，等定位完成后再模拟向下滚动。
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await scrollToEnd();
    expect(paginate).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

it("uses only the filtered selection for MySQL UPDATE exports even when all visible cells are selected", async () => {
  const { host, grid, filter, dispose } = mountResults();
  try {
    const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((button) => button.textContent?.trim() === label);
    async function exportAllVisible() {
      host.querySelector<HTMLElement>("[data-grid-root]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true }));
      await nextTick();
      host.querySelector<HTMLElement>(".data-grid-scroller")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await nextTick();
      menuItem(i18n.global.t("grid.export"))!.click();
      await nextTick();
      menuItem(i18n.global.t("grid.copyExtractorSqlUpdates"))!.click();
      await nextTick();
    }
    await nextTick();
    await exportAllVisible();
    expect(exportWithExtractor).toHaveBeenLastCalledWith("sql-updates", undefined, "result", undefined);
    await filter("other");
    await vi.waitFor(() => expect(grid.value!.visibleSourceIndexes()).toEqual([1]));
    await exportAllVisible();
    expect(exportWithExtractor).toHaveBeenLastCalledWith("sql-updates", undefined, "selection", undefined);
  } finally {
    dispose();
  }
});
