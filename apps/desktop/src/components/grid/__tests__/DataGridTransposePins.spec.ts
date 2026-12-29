// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as clipboard from "@/lib/common/clipboard";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

it("keeps pins with their rows across filters and pending row deletion", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridMultiRowTranspose: true, dataGridQuickEntry: false });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const result: QueryResult = { columns: ["name"], rows: [["Ada"]], has_more: false, affected_rows: 0, execution_time_ms: 0 };
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "results", result, resultTransposeEnabled: true, editable: true, customSaveHandler: { supportsInsert: true, save: async () => {} } })));
  app.use(pinia).use(i18n);
  app.mount(host);
  try {
    const { setupState: state } = grid.value!.$ as unknown as {
      setupState: { rowStatusFilter: string; editor: { addRows(count: number): void; applyDeleteRows(ids: number[]): void; undoPendingChange(): void } };
    };
    const pins = () => host.querySelectorAll<HTMLButtonElement>("[data-grid-transpose-pin-highlight]");
    const pinned = () => Array.from(pins(), (button) => button.getAttribute("aria-pressed") === "true");
    state.editor.addRows(2);
    await vi.waitFor(() => expect(pins().length).toBe(3));
    pins()[0]!.click();
    pins()[2]!.click();
    await nextTick();
    expect(pinned()).toEqual([true, false, true]);
    state.rowStatusFilter = "new";
    await nextTick();
    expect(pinned()).toEqual([false, true]);
    state.rowStatusFilter = "all";
    await nextTick();
    expect(pinned()).toEqual([true, false, true]);
    state.editor.applyDeleteRows([-1]);
    await nextTick();
    expect(pinned()).toEqual([true, true]);
    state.editor.addRows(1);
    await nextTick();
    expect(pinned()).toEqual([true, true, false]);
    pins()[2]!.click();
    await nextTick();
    expect(pinned()).toEqual([true, true, true]);
    state.editor.undoPendingChange();
    state.editor.addRows(1);
    await nextTick();
    expect(pinned()).toEqual([true, true, false]);
  } finally {
    app.unmount();
    host.remove();
  }
});

it("pins a transposed record independently of selection and clears pins when the result changes", async () => {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom", dataGridMultiRowTranspose: true, dataGridShowTransposeFieldMetadata: true, dataGridTransposeMetadataInInfoColumn: false, showColumnTypesInHeader: true, showColumnCommentsInHeader: true });
  const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
  const result = shallowRef<QueryResult>({
    columns: ["name", "name"],
    rows: [
      ["Ada", "Rome"],
      ["Bea", "Paris"],
      ["Cai", "London"],
    ],
    column_types: ["VARCHAR", "TEXT"],
    has_more: false,
    affected_rows: 0,
    execution_time_ms: 0,
  });
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { context: "results", result: result.value, resultTransposeEnabled: true, resultColumnComments: ["User name", "City name"] })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  try {
    const pins = () => host.querySelectorAll<HTMLButtonElement>("[data-grid-transpose-pin-highlight]");
    const header = (index: number) => pins()[index]!.closest<HTMLElement>("[data-grid-transpose-record-header]")!;
    await vi.waitFor(() => expect(pins().length).toBeGreaterThanOrEqual(2));
    pins()[0]!.click();
    header(1).click();
    await nextTick();
    expect(pins()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(header(0).classList.contains("transpose-record-header-active")).toBe(true);
    expect(header(0).classList.contains("transpose-record-header-selected")).toBe(false);
    pins()[0]!.click();
    await nextTick();
    expect(header(0).classList.contains("transpose-record-header-active")).toBe(false);
    expect(host.querySelector("[data-grid-transpose-type-line]")?.textContent).toMatch(/varchar/i);
    host.querySelectorAll<HTMLButtonElement>("[data-grid-transpose-copy-comment]")[1]!.click();
    expect(copy).toHaveBeenCalledWith("City name");
    useSettingsStore().updateEditorSettings({ dataGridTransposeMetadataInInfoColumn: true });
    await nextTick();
    host.querySelector<HTMLButtonElement>("[data-grid-transpose-column-info] [data-grid-transpose-copy-comment]")!.click();
    expect(copy).toHaveBeenLastCalledWith("User name");
    pins()[1]!.click();
    await nextTick();
    expect(pins()[1]!.getAttribute("aria-pressed")).toBe("true");
    result.value = {
      ...result.value,
      rows: [
        ["One", "Two"],
        ["Three", "Four"],
      ],
    };
    await vi.waitFor(() => expect(pins()[1]?.getAttribute("aria-pressed")).toBe("false"));
  } finally {
    app.unmount();
    host.remove();
    copy.mockRestore();
  }
});
