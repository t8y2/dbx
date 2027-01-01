// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, vi, onTestFinished } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ForeignKeyInfo } from "@/types/database";
import DataGrid from "../DataGrid.vue";

const fk = { name: "fk_owner", column: "owner", ref_table: "users", ref_column: "id" };
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listIndexes: async () => [],
  listForeignKeys: async () => [fk],
  getColumns: async () => [
    { name: "id", data_type: "varchar" },
    { name: "name", data_type: "varchar" },
  ],
  buildTableSelectSql: async () => "SELECT id,name FROM users",
  executeQuery: async () => ({ columns: ["id", "name"], rows: [["002", "Sam"]], has_more: false, affected_rows: 0, execution_time_ms: 0 }),
}));

async function mountGrid(owner: { data_type: string; enum_values?: string[] } = { data_type: "varchar" }) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().updateEditorSettings({ dataGridRenderMode: "dom" });
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const editable = shallowRef(true);
  const host = document.body.appendChild(document.createElement("div"));
  const columns = [
    { name: "id", data_type: "int", is_nullable: false, is_primary_key: true },
    { name: "owner", ...owner, is_nullable: true, is_primary_key: false },
  ];
  const result = { columns: ["id", "owner"], rows: [[17, "001"]], has_more: false, affected_rows: 0, execution_time_ms: 0 };
  const tableMeta = { database: "shop", tableName: "orders", columns, primaryKeys: ["id"] };
  const app = createApp(() => h(TooltipProvider, null, () => h(DataGrid, { ref: grid, context: "table-data", editable: editable.value, connectionId: "demo", database: "shop", databaseType: "mysql", tableMeta, result })));
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  await nextTick();
  const { setupState: state } = grid.value!.$ as unknown as {
    setupState: {
      foreignKeysLoaded: boolean;
      foreignKeys: ForeignKeyInfo[];
      displayItems: { id: number }[];
      inlineBulkEditActive: boolean;
      editingCell: unknown;
      dirtyRows: Map<number, Map<number, unknown>>;
      startCellEdit(id: number, col: number, expanded: boolean): Promise<boolean>;
      foreignKeyLookup: unknown;
    };
  };
  await vi.waitFor(() => expect(state.foreignKeysLoaded).toBe(true));
  expect(await state.startCellEdit(state.displayItems[0]!.id, 1, false)).toBe(true);
  await nextTick();
  return { host, state, editable };
}

it("keeps the picker open during editor focus retries and commits only the selected key", async () => {
  const { state, host } = await mountGrid();
  expect(state.foreignKeyLookup).toBeTruthy();
  const input = host.querySelector<HTMLInputElement>("input.cell-edit-input")!;
  expect(input).toBeTruthy();
  input.focus();
  const event = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true });
  input.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  // The grid retries focus for three frames when the editor first opens.
  for (let i = 0; i < 3; i++) await new Promise<number>((resolve) => requestAnimationFrame(resolve));
  await vi.waitFor(() => expect(document.querySelector("[data-fk-choice]")?.textContent).toContain("Sam"));
  expect(state.editingCell).toBeTruthy();
  expect(state.dirtyRows.size).toBe(0);
  document.querySelector<HTMLElement>("[data-fk-choice]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.activeElement).toBe(input));
  expect(state.dirtyRows.size).toBe(0);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.querySelector("[data-fk-choice]")?.textContent).toContain("Sam"));
  document.querySelector<HTMLButtonElement>("[data-fk-choice]")!.click();
  await nextTick();
  expect(state.editingCell).toBeNull();
  expect(state.dirtyRows.get(0)?.get(1)).toBe("002");
});
it("disables the picker for bulk edits, compound keys, ambiguous constraints, and read-only tables", async () => {
  const { state, host, editable } = await mountGrid();
  const button = () => host.querySelector("[data-fk-picker-trigger]");
  expect(button()).toBeTruthy();
  state.inlineBulkEditActive = true;
  await nextTick();
  expect(button()).toBeNull();
  state.inlineBulkEditActive = false;
  for (const other of [
    { ...fk, column: "region" },
    { ...fk, name: "other" },
  ]) {
    state.foreignKeys = [fk, other];
    await nextTick();
    expect(button()).toBeNull();
  }
  state.foreignKeys = [fk];
  await nextTick();
  expect(button()).toBeTruthy();
  editable.value = false;
  await nextTick();
  expect(button()).toBeNull();
});

it.each([{ data_type: "boolean" }, { data_type: "date" }, { data_type: "enum", enum_values: ["001", "002"] }])("leaves the $data_type cell editor in charge", async (owner) => {
  const { state, host } = await mountGrid(owner);
  expect(state.editingCell).toBeTruthy();
  expect(state.foreignKeyLookup).toBeUndefined();
  expect(host.querySelector("[data-fk-picker-trigger]")).toBeNull();
});
