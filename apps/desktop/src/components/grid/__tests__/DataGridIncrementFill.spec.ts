// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useSettingsStore } from "@/stores/settingsStore";
import { sortResultRows } from "@/lib/query/results/resultOrder";
import type { QueryResult, QueryTab } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function mountGrid(mode: "dom" | "canvas", seed: number | string | null, editable = true) {
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const pinia = createPinia();
  setActivePinia(pinia);
  Object.assign(useSettingsStore(pinia).editorSettings, { dataGridRenderMode: mode, dataGridQuickEntry: false, tableFontSize: 13, dataGridRowPadding: "auto" });
  const rows = [
    [1, seed],
    [2, 40],
    [3, 44],
    [4, 45],
  ];
  const result = shallowRef<QueryResult>({ columns: ["ID", "SORT_NO"], column_types: ["INT", "BIGINT"], rows, affected_rows: 0, execution_time_ms: 1 });
  const tableMeta = { tableName: "orders", primaryKeys: ["ID"], columns: result.value.columns.map((name, i) => ({ name, data_type: i === 0 ? "INT" : "BIGINT", is_nullable: true, is_primary_key: i === 0 })) };
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "table-data", result: result.value, databaseType: "mysql", tableMeta, editable })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const el = host.querySelector<HTMLElement>(".data-grid-scroller")!;
  Object.defineProperties(el, { clientHeight: { value: 260 }, clientWidth: { value: 900 } });
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 260));
  const row = document.createElement("div");
  vi.spyOn(document, "elementFromPoint").mockImplementation((_x, y) => {
    row.dataset.rowIndex = String(Math.floor(y / 26));
    return row;
  });
  grid.value!.selectSingleCell(0, 1);
  await nextTick();
  const handle = host.querySelector<HTMLElement>("[data-increment-fill]");
  const state = (
    grid.value!.$ as unknown as {
      setupState: {
        dirtyRows: Map<number, Map<number, unknown>>;
        undoGridChange: () => boolean;
        localColumnFilters: Record<number, Set<string>>;
        incrementFillEnd?: number;
        deletedRows: Set<number>;
        displayItemAt: (index: number) => { isDraft?: boolean; isDeleted?: boolean };
        selectRow: (index: number) => void;
        selectColumn: (index: number) => void;
        selectAllCells: () => void;
        selectedCellKeys: Set<string>;
        showTranspose: boolean;
      };
    }
  ).setupState;
  function drag(type: string, y: number) {
    (type === "pointerdown" ? host.querySelector<HTMLElement>("[data-increment-fill]")! : window).dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 2, clientX: 180, clientY: y }));
  }
  return { state, rows, handle, drag, result, grid, host };
}

it.each(["dom", "canvas"] as const)("extends only the numeric column in one undoable edit on %s", async (mode) => {
  const { state, rows, handle, drag } = await mountGrid(mode, 251);
  expect(handle).not.toBeNull();
  drag("pointerdown", 26);
  drag("pointermove", 85);
  expect(state.dirtyRows.size).toBe(0);
  drag("pointerup", 85);
  expect([...state.dirtyRows].map(([id, changes]) => [id, [...changes]])).toEqual([
    [1, [[1, 252]]],
    [2, [[1, 253]]],
    [3, [[1, 254]]],
  ]);
  expect(rows[3]).toEqual([4, 45]);
  expect(state.undoGridChange()).toBe(true);
  expect(state.dirtyRows.size).toBe(0);
});

it.each([null, 1.25, Number.MAX_SAFE_INTEGER + 1, "0x10", "1.5", ""])("does not offer numbering for %s", async (value) => {
  expect((await mountGrid("dom", value)).handle).toBeNull();
});

it("leaves read-only results unchanged", async () => {
  expect((await mountGrid("dom", 9, false)).handle).toBeNull();
});

it("keeps high precision integer text exact", async () => {
  const { state, drag } = await mountGrid("canvas", "9007199254740992");
  drag("pointerdown", 26);
  drag("pointermove", 64);
  drag("pointerup", 64);
  expect(state.dirtyRows.get(1)?.get(1)).toBe("9007199254740993");
  expect(state.dirtyRows.get(2)?.get(1)).toBe("9007199254740994");
  expect(state.dirtyRows.has(3)).toBe(false);
});

it.each(["escape", "cancel", "blur", "outside", "click"])("cancels a pending drag on %s", async (reason) => {
  const { state, drag } = await mountGrid("dom", 9);
  drag("pointerdown", 26);
  drag("pointermove", 85);
  if (reason === "escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  if (reason === "cancel") drag("pointercancel", 85);
  if (reason === "blur") window.dispatchEvent(new Event("blur"));
  drag("pointerup", reason === "outside" ? 300 : reason === "click" ? 27 : 85);
  expect(state.dirtyRows.size).toBe(0);
});

it("fills in displayed order and leaves filtered-out source records untouched", async () => {
  const { state, grid, drag, result } = await mountGrid("canvas", 251);
  result.value = sortResultRows(result.value, { mode: "table-data" } as QueryTab, "ID", 0, "desc");
  await nextTick();
  state.localColumnFilters = { 0: new Set(["num:1", "num:3", "num:4"]) };
  await nextTick();
  expect(grid.value!.visibleSourceIndexes().map((index) => result.value.rows[index]![0])).toEqual([4, 3, 1]);
  grid.value!.selectSingleCell(0, 1);
  await nextTick();
  drag("pointerdown", 26);
  drag("pointermove", 66);
  drag("pointerup", 66);
  expect([...state.dirtyRows].map(([index, changes]) => [result.value.rows[index]![0], changes.get(1)])).toEqual([
    [3, 46],
    [1, 47],
  ]);
});

it.each(["result", "filter"])("stops preview and pointer tracking as soon as the %s changes", async (reason) => {
  const { state, drag, result } = await mountGrid("dom", 9);
  drag("pointerdown", 26);
  drag("pointermove", 85);
  expect(state.incrementFillEnd).toBe(3);
  if (reason === "result") result.value = { ...result.value, rows: result.value.rows.slice().reverse() };
  else state.localColumnFilters = { 0: new Set(["num:1", "num:3", "num:4"]) };
  await nextTick();
  expect(state.incrementFillEnd).toBeUndefined();
  drag("pointermove", 63);
  expect(state.incrementFillEnd).toBeUndefined();
  drag("pointerup", 63);
  expect(state.dirtyRows.size).toBe(0);
});

it.each(["deleted", "draft"])("rejects the entire fill if a target is %s", async (target) => {
  const { state, drag } = await mountGrid("dom", 251);
  if (target === "draft") useSettingsStore().editorSettings.dataGridQuickEntry = true;
  else state.deletedRows.add(2);
  await nextTick();
  if (target === "draft") expect(state.displayItemAt(4)?.isDraft).toBe(true);
  else expect(state.displayItemAt(2)?.isDeleted).toBe(true);
  drag("pointerdown", 26);
  const y = target === "draft" ? 112 : 85;
  drag("pointermove", y);
  expect(state.incrementFillEnd).toBe(target === "draft" ? 4 : 3);
  drag("pointerup", y);
  expect(state.dirtyRows.size).toBe(0);
});

it.each(["all", "row", "column", "discrete", "transpose"])("hides the handle for %s selection", async (mode) => {
  const { state, host, handle } = await mountGrid("dom", 9);
  expect(handle).not.toBeNull();
  if (mode === "all") state.selectAllCells();
  if (mode === "row") state.selectRow(0);
  if (mode === "column") state.selectColumn(1);
  if (mode === "discrete") state.selectedCellKeys = new Set(["0:1", "2:1"]);
  if (mode === "transpose") state.showTranspose = true;
  await nextTick();
  expect(host.querySelector("[data-increment-fill]")).toBeNull();
});
