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

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  buildDataGridContextFilterCondition: async () => undefined,
}));

async function mountGrid(mode: "canvas" | "dom", { editable = false } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: mode, infiniteScroll: false });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const result = shallowRef<QueryResult>({
    columns: ["id", "name"],
    rows: Array.from({ length: 100 }, (_, id) => [id, null]),
    affected_rows: 0,
    execution_time_ms: 0,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "results", databaseType: "mysql", result: result.value, editable, customSaveHandler: editable ? { supportsInsert: true, save: async () => {} } : undefined })));
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await nextTick();
  const root = host.querySelector<HTMLElement>("[data-grid-root]")!;
  const scroller = host.querySelector<HTMLElement>(".data-grid-scroller")!;
  return {
    grid: grid.value!,
    scroller,
    root,
    result,
    escape: () => press(root, "Escape"),
    dispose() {
      app.unmount();
      host.remove();
    },
  };
}

it.each(["canvas", "dom"] as const)("clears selections on Escape and blank clicks in %s", async (mode) => {
  const { grid, scroller, escape, dispose } = await mountGrid(mode);
  try {
    grid.selectSingleCell(2, 1);
    expect(grid.selectedStoredRowIndex()).toBe(2);
    expect(escape()).toBe(false);
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
    expect(escape()).toBe(true);
    grid.selectRow(3);
    scroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    expect(grid.hasRowSelection).toBe(true);
    scroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(grid.hasRowSelection).toBe(false);
    if (mode === "canvas") {
      const canvas = scroller.querySelector("canvas")!;
      grid.selectSingleCell(1, 0);
      canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 5000 }));
      expect(grid.selectedStoredRowIndex()).toBeUndefined();
    }
  } finally {
    dispose();
  }
});

async function refreshGrid({ grid, result }: Awaited<ReturnType<typeof mountGrid>>) {
  await grid.onToolbarRefresh();
  result.value = { ...result.value, rows: [...result.value.rows] };
  await nextTick();
  await nextTick();
  await new Promise(requestAnimationFrame);
}

it.each(["canvas", "dom"] as const)("still reveals a selected offscreen row when refreshing from the top in %s", async (mode) => {
  const view = await mountGrid(mode);
  const { grid, scroller, dispose } = view;
  try {
    setScrollableSize(scroller);
    grid.selectSingleCell(90, 0);
    await nextTick();
    expect(scroller.scrollTop).toBe(0);
    await refreshGrid(view);
    expect(grid.selectedStoredRowIndex()).toBe(90);
    expect(scroller.scrollTop).toBeGreaterThan(0);
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("does not restore a selection cleared before refresh in %s", async (mode) => {
  const view = await mountGrid(mode);
  const { grid, scroller, escape, dispose } = view;
  try {
    setScrollableSize(scroller);
    grid.selectSingleCell(90, 0);
    escape();
    await refreshGrid(view);
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
    expect(scroller.scrollTop).toBe(0);

    grid.selectSingleCell(0, 0);
    scroller.scrollTop = 800;
    scroller.scrollLeft = 150;
    scroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await refreshGrid(view);
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
    expect(scroller.scrollTop).toBe(800);
    expect(scroller.scrollLeft).toBe(150);
  } finally {
    dispose();
  }
});

it("restores a pending edit before clearing the selection on the next Escape", async () => {
  const { grid, root, escape, dispose } = await mountGrid("canvas", { editable: true });
  try {
    grid.selectSingleCell(2, 0);
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    await nextTick();
    expect(grid.hasPendingChanges).toBe(true);
    escape();
    expect(grid.hasPendingChanges).toBe(false);
    expect(grid.selectedStoredRowIndex()).toBe(2);
    escape();
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    dispose();
  }
});

function setScrollableSize(scroller: HTMLElement) {
  Object.defineProperties(scroller, { clientHeight: { value: 200 }, scrollHeight: { value: 3000 }, clientWidth: { value: 100 }, scrollWidth: { value: 500 } });
}

it("ignores blank clicks while the DOM grid is scrolling", async () => {
  const { grid, scroller, dispose } = await mountGrid("dom");
  try {
    grid.selectRow(3);
    setScrollableSize(scroller);
    scroller.dispatchEvent(new Event("scroll"));
    await nextTick();
    expect(scroller.classList.contains("is-scrolling")).toBe(true);
    scroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(grid.hasRowSelection).toBe(true);
    await vi.waitFor(() => expect(scroller.classList.contains("is-scrolling")).toBe(false));
    scroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(grid.hasRowSelection).toBe(false);
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("clears transpose selections on blank click and Escape in %s", async (mode) => {
  const { grid, root, dispose } = await mountGrid(mode);
  try {
    const { setupState } = grid.$ as unknown as { setupState: { toggleTranspose(rowIndex: number): void } };
    grid.selectSingleCell(2, 0);
    setupState.toggleTranspose(2);
    await nextTick();
    const transposeScroller = root.querySelector<HTMLElement>(".transpose-grid-scroller")!;
    transposeScroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    expect(grid.selectedStoredRowIndex()).toBe(2);
    transposeScroller.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(grid.selectedStoredRowIndex()).toBeUndefined();

    grid.selectSingleCell(2, 0);
    transposeScroller.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    dispose();
  }
});

it("clears the transpose selection on Escape after cancelling an inline edit", async () => {
  const { grid, root, dispose } = await mountGrid("dom", { editable: true });
  try {
    const { setupState } = grid.$ as unknown as { setupState: { toggleTranspose(rowIndex: number): void } };
    grid.selectSingleCell(0, 0);
    setupState.toggleTranspose(0);
    await nextTick();
    press(root, "x");
    await vi.waitFor(() => expect(root.querySelector(".cell-edit-input")).not.toBeNull());
    press(root.querySelector(".cell-edit-input")!, "Escape");
    await nextTick();
    const transposeScroller = root.querySelector<HTMLElement>(".transpose-grid-scroller")!;
    expect(grid.selectedStoredRowIndex()).toBe(0);
    expect(document.activeElement).toBe(transposeScroller);
    press(transposeScroller, "Escape");
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    dispose();
  }
});

function press(target: Element, key: string, modifiers: KeyboardEventInit = {}) {
  return target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers }));
}

it.each(["canvas", "dom"] as const)("commits the entire inline edit before a blank click clears the range in %s", async (mode) => {
  const { grid, root, scroller, dispose } = await mountGrid(mode, { editable: true });
  try {
    grid.selectSingleCell(0, 0);
    press(root, "ArrowDown", { shiftKey: true });
    Object.defineProperties(scroller, { clientHeight: { value: 250 }, clientWidth: { value: 600 } });
    scroller.dispatchEvent(new Event("scroll"));
    press(root, "x");
    await vi.waitFor(() => expect(root.querySelector(".cell-edit-input")).not.toBeNull());
    if (mode === "dom") await vi.waitFor(() => expect(scroller.classList.contains("is-scrolling")).toBe(false));
    const surface = mode === "canvas" ? scroller.querySelector("canvas")! : scroller;
    surface.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 5000 }));
    root.focus();
    await nextTick();
    expect(grid.hasPendingChanges).toBe(true);
    expect(grid.displayItems.slice(0, 2).map((row) => row.data[0])).toEqual(["x", "x"]);
    expect(root.querySelector(".cell-edit-input")).toBeNull();
    expect(press(root, "Escape")).toBe(true);
    expect(grid.hasPendingChanges).toBe(true);
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("clears the selection on the second Escape when focus returns to the %s scroller", async (mode) => {
  const { grid, root, scroller, dispose } = await mountGrid(mode, { editable: true });
  try {
    grid.selectSingleCell(0, 0);
    Object.defineProperties(scroller, { clientHeight: { value: 250 }, clientWidth: { value: 600 } });
    scroller.dispatchEvent(new Event("scroll"));
    press(root, "x");
    await vi.waitFor(() => expect(root.querySelector(".cell-edit-input")).not.toBeNull());
    press(root.querySelector(".cell-edit-input")!, "Escape");
    await nextTick();
    expect(grid.selectedStoredRowIndex()).toBe(0);
    expect(document.activeElement).toBe(scroller);
    press(scroller, "Escape");
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("dismisses the %s context menu before restoring edits or clearing the selection", async (mode) => {
  const { grid, root, scroller, escape, dispose } = await mountGrid(mode, { editable: true });
  try {
    grid.selectSingleCell(1, 0);
    press(root, "Delete");
    await nextTick();
    expect(grid.hasPendingChanges).toBe(true);
    scroller.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    await nextTick();
    expect(document.querySelector("[data-dbx-context-menu]")).not.toBeNull();
    escape();
    await nextTick();
    expect(document.querySelector("[data-dbx-context-menu]")).toBeNull();
    expect(grid.hasPendingChanges).toBe(true);
    escape();
    expect(grid.hasPendingChanges).toBe(false);
    expect(grid.selectedStoredRowIndex()).toBe(1);
    escape();
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("closes cell details after cancelling an edit before clearing the %s selection", async (mode) => {
  const { grid, root, scroller, escape, dispose } = await mountGrid(mode, { editable: true });
  try {
    grid.selectSingleCell(0, 0);
    const { setupState } = grid.$ as unknown as { setupState: { showCellDetails(row: number, col: number, tab: "details"): void } };
    setupState.showCellDetails(0, 0, "details");
    await nextTick();
    const panel = () => root.querySelector("[data-cell-detail-panel]");
    expect(panel()).not.toBeNull();
    Object.defineProperties(scroller, { clientHeight: { value: 250 }, clientWidth: { value: 600 } });
    scroller.dispatchEvent(new Event("scroll"));
    press(root, "x");
    await vi.waitFor(() => expect(root.querySelector(".cell-edit-input")).not.toBeNull());
    press(root.querySelector(".cell-edit-input")!, "Escape");
    await nextTick();
    expect(document.activeElement).toBe(scroller);
    expect(panel()).not.toBeNull();
    press(scroller, "Escape");
    await nextTick();
    expect(panel()).toBeNull();
    expect(grid.selectedStoredRowIndex()).toBe(0);
    escape();
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    dispose();
  }
});

it.each(["canvas", "dom"] as const)("cancels a pending paste as new rows without clearing the %s selection", async (mode) => {
  const { grid, escape, dispose } = await mountGrid(mode, { editable: true });
  const capability = vi.spyOn(clipboard, "canReadClipboardText").mockReturnValue(false);
  try {
    grid.selectSingleCell(1, 0);
    const { setupState } = grid.$ as unknown as { setupState: { handleAddRowMenuSelect(value: string): Promise<void>; pendingPasteAsNewRows: unknown } };
    await setupState.handleAddRowMenuSelect("paste-new-rows");
    expect(setupState.pendingPasteAsNewRows).toBeTruthy();
    expect(escape()).toBe(false);
    expect(setupState.pendingPasteAsNewRows).toBeNull();
    expect(grid.selectedStoredRowIndex()).toBe(1);
    escape();
    expect(grid.selectedStoredRowIndex()).toBeUndefined();
  } finally {
    capability.mockRestore();
    dispose();
  }
});
