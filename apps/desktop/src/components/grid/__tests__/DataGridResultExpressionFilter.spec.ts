// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

it("filters loaded rows without SQL, retains valid conditions on input errors and resets on re-execution", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  Object.assign(useSettingsStore().editorSettings, { dataGridRenderMode: "canvas", infiniteScroll: true });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const result = shallowRef<QueryResult>({
    columns: ["id", "name"],
    column_types: ["int", "text"],
    rows: [
      [1, "one"],
      [2, "two"],
    ],
    affected_rows: 0,
    execution_time_ms: 1,
    page_has_more: true,
  });
  const generation = shallowRef("first");
  const execute = vi.fn(async () => {});
  const paginate = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(
        DataGrid,
        {
          ref: grid,
          context: "results",
          databaseType: "postgres",
          result: result.value,
          viewGeneration: generation.value,
          pageLimit: 2,
          paginationEnabled: true,
          onExecuteSql: execute,
          onReload: execute,
          onPaginate: paginate,
        },
        { "result-toolbar-actions": () => [] },
      ),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  try {
    await nextTick();
    const toggle = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.global.t("grid.resultExpression")}"]`)!;
    toggle.click();
    await nextTick();
    const panel = host.querySelector<HTMLElement>("[data-result-expression]")!;
    const expression = panel.querySelector<HTMLInputElement>('input[type="text"]')!;
    async function apply(text: string) {
      expression.value = text;
      expression.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expression.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await nextTick();
    }
    await apply("id >= 2 AND (name LIKE 't%' OR name IS NULL)");
    expect(grid.value!.visibleSourceIndexes()).toEqual([1]);
    await apply("unknown = 2");
    expect(panel.querySelector("[role=alert]")).not.toBeNull();
    expect(grid.value!.visibleSourceIndexes()).toEqual([1]);
    grid.value!.selectSingleCell(0, 0);
    expect(grid.value!.selectedStoredRowIndex()).toBe(1);
    result.value = { ...result.value, rows: [...result.value.rows, [3, null], [4, "four"]], appended_from_row_count: 2 };
    await nextTick();
    expect(grid.value!.visibleSourceIndexes()).toEqual([1, 2]);
    expect(grid.value!.selectedStoredRowIndex()).toBe(1);
    const scroller = host.querySelector<HTMLElement>(".canvas-grid-scroller")!;
    Object.defineProperties(scroller, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    for (const top of [100, 400]) {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(paginate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    generation.value = "second";
    await nextTick();
    expect(grid.value!.visibleSourceIndexes()).toEqual([0, 1, 2, 3]);
    expect(host.querySelector("[data-result-expression]")).toBeNull();
    toggle.click();
    await nextTick();
    expect(host.querySelector("[data-result-expression]")?.textContent).toContain("id >= 2");
  } finally {
    app.unmount();
    host.remove();
  }
});
