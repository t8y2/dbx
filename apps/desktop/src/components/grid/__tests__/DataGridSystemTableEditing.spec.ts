// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

async function mountGrid(config: Pick<ConnectionConfig, "db_type"> & Partial<ConnectionConfig>, tableName: string, editable = true) {
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore(pinia);
  store.connections.push({ id: "local", name: "Local", host: "", port: 0, username: "", password: "", ...config });
  const result: QueryResult = { columns: ["name", "seq"], rows: [["orders", 120]], affected_rows: 0, execution_time_ms: 1 };
  const tableMeta = { tableName, columns: result.columns.map((name) => ({ name, data_type: "", is_nullable: true, is_primary_key: false })), primaryKeys: [] };
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "table-data", result, databaseType: config.db_type, database: "main", connectionId: "local", tableMeta, editable })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  async function press(col: number, key: string) {
    grid.value!.selectSingleCell(0, col);
    await nextTick();
    host.querySelector<HTMLElement>("[data-grid-root]")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await nextTick();
    if (key === "Enter") await vi.dynamicImportSettled();
  }
  const state = (grid.value!.$ as unknown as { setupState: { dirtyRows: Map<number, Map<number, unknown>>; editingCell: { col: number } | null; canInsertRows: boolean; canDeleteRows: boolean; showVirtualRowIdentifierControl: boolean } }).setupState;
  return { press, state, result, host };
}

it.each(["Delete", "Backspace"])("clears a regular editable MySQL cell to a real null with %s", async (key) => {
  const { press, state, result } = await mountGrid({ db_type: "mysql" }, "orders");
  await press(1, key);
  expect(state.dirtyRows.get(0)?.get(1)).toBeNull();
  expect(result.rows[0]![1]).toBe(120);
});

it.each([
  { config: { db_type: "mysql", url_params: "dataCharset=GBK" }, table: "orders" },
  { config: { db_type: "mysql", url_params: "dataCharset=invalid" }, table: "orders" },
  { config: { db_type: "sqlite", show_system_schemas: false }, table: "sqlite_sequence" },
  { config: { db_type: "sqlite", show_system_schemas: true, read_only: true }, table: "sqlite_sequence" },
  { config: { db_type: "sqlite", show_system_schemas: true }, table: "sqlite_stat1" },
  { config: { db_type: "sqlite", show_system_schemas: true }, table: "sqlite_sequence", editable: false },
] as const)("does not clear or edit a protected grid with $config / $table", async (options) => {
  const { press, state } = await mountGrid(options.config, options.table, "editable" in options ? options.editable : true);
  await press(1, "Delete");
  expect(state.dirtyRows.size).toBe(0);
  await press(1, "Enter");
  expect(state.editingCell).toBeNull();
});

it("only opens the sequence value for editing, leaving the row and its name protected", async () => {
  const { press, state, host } = await mountGrid({ db_type: "sqlite", show_system_schemas: true }, "sqlite_sequence");
  expect(state.canInsertRows).toBe(false);
  expect(state.canDeleteRows).toBe(false);
  await press(0, "Delete");
  expect(state.dirtyRows.size).toBe(0);
  await press(0, "Enter");
  expect(state.editingCell).toBeNull();
  await press(1, "Enter");
  await vi.waitFor(() => expect(state.editingCell?.col).toBe(1));
  const input = host.querySelector<HTMLInputElement>(".cell-edit-input")!;
  input.value = "100";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect([...state.dirtyRows.get(0)!]).toEqual([[1, 100]]));
});

it("honors temporary write access without exposing virtual identifiers on the sequence table", async () => {
  const { press, state } = await mountGrid({ db_type: "sqlite", show_system_schemas: true, read_only: true }, "sqlite_sequence");
  const access = useReadOnlyUnlockStore();
  expect(state.showVirtualRowIdentifierControl).toBe(false);
  access.rememberWindow("local", 60_000);
  try {
    await press(1, "Enter");
    await vi.waitFor(() => expect(state.editingCell?.col).toBe(1));
  } finally {
    access.rememberWindow("local", 0);
  }
});
