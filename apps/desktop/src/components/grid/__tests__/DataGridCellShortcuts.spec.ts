// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

it("moves a single cell by the configured keys, respects visible bounds and leaves transpose alone", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  Object.assign(settings.editorSettings, {
    dataGridRenderMode: "dom",
    shortcuts: { ...settings.editorSettings.shortcuts, toggleTranspose: "Alt+T", selectNextGridCell: "Tab", selectPreviousGridCell: "Shift+Tab" },
  });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const result: QueryResult = {
    columns: ["id", "city", "status"],
    rows: [
      [1, "north", "open"],
      [2, "south", "closed"],
    ],
    affected_rows: 0,
    execution_time_ms: 1,
  };
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, result, context: "results" })));
  app.use(pinia).use(i18n).mount(host);
  try {
    await nextTick();
    const root = host.querySelector<HTMLElement>("[data-grid-root]")!;
    async function press(key: string, modifiers: KeyboardEventInit = {}) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
      root.dispatchEvent(event);
      await nextTick();
      return event.defaultPrevented;
    }
    const selection = () => [...host.querySelectorAll(".data-grid-cell.cell-selected")].map((cell) => cell.textContent?.trim());
    expect(await press("Tab")).toBe(false);
    grid.value!.selectSingleCell(1, 1);
    await nextTick();
    expect(selection()).toEqual(["south"]);
    expect(await press("Tab")).toBe(true);
    expect(selection()).toEqual(["closed"]);
    await press("Tab");
    expect(selection()).toEqual(["closed"]);
    await press("Tab", { shiftKey: true });
    expect(selection()).toEqual(["south"]);
    await press("ArrowLeft");
    await press("Tab", { shiftKey: true });
    expect(selection()).toEqual(["2"]);
    grid.value!.hideColumns([1]);
    await nextTick();
    grid.value!.selectSingleCell(1, 0);
    await press("Tab");
    expect(selection()).toEqual(["closed"]);
    expect(await press("t", { altKey: true })).toBe(true);
    expect(host.querySelector("[data-grid-transpose-header]")).not.toBeNull();
    expect(await press("Tab")).toBe(false);
    expect(host.querySelector("[data-grid-transpose-header]")).not.toBeNull();
  } finally {
    app.unmount();
    host.remove();
  }
});
