// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { CellMenuItem } from "@/lib/dataGrid/cellMenuPreferences";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

const openTableTarget = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useNavigationTargets", () => ({ useNavigationTargets: () => ({ openTableTarget }) }));

async function mountGrid(value: CellValue, type = "VARCHAR", context: "table-data" | "results" = "table-data") {
  openTableTarget.mockReset();
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  const tables = vi.spyOn(api, "listTables").mockResolvedValue([{ name: "order details", table_type: "TABLE" }]);
  const columns = vi.spyOn(api, "getColumns").mockResolvedValue([{ name: "user`key", data_type: "VARCHAR", is_nullable: true, is_primary_key: false, column_default: null, extra: null }]);
  const condition = vi.spyOn(api, "buildDataGridContextFilterCondition").mockResolvedValue("predicate");
  const pinia = createPinia();
  setActivePinia(pinia);
  useConnectionStore(pinia).connections.push({ id: "db", db_type: "mysql", database: "other" } as ConnectionConfig);
  Object.assign(useSettingsStore(pinia).editorSettings, { dataGridRenderMode: "dom", dataGridQuickEntry: false });
  const result = shallowRef<QueryResult>({ columns: ["customer"], column_types: [type], rows: [["ignored"], [value]], affected_rows: 0, execution_time_ms: 1 });
  const database = shallowRef("sales");
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        context,
        result: result.value,
        connectionId: "db",
        database: database.value,
        databaseType: "mysql",
        tableMeta: { database: database.value, tableName: "orders", primaryKeys: [], columns: [{ name: "customer", data_type: type, is_nullable: true, is_primary_key: false, column_default: null, extra: null }] },
        editable: false,
      }),
    ),
  );
  app.use(pinia).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  const state = (grid.value!.$ as unknown as { setupState: { onCellContext: (id: number, row: number, col: number, visible: number) => void; onGridContextMenuOpen: () => void; onGridContextMenuClose: () => void; gridContextMenuItems: CellMenuItem[] } }).setupState;
  state.onCellContext(1, 1, 0, 0);
  state.onGridContextMenuOpen();
  const item = state.gridContextMenuItems.find((entry) => entry.cellMenuActionId === "cellLookup");
  state.onGridContextMenuClose();
  return { item, tables, columns, condition, result, database };
}

async function click(selector: string) {
  const button = await vi.waitFor(() => {
    const element = document.querySelector<HTMLButtonElement>(selector);
    expect(element).toBeTruthy();
    return element!;
  });
  button.click();
  await nextTick();
}

it("opens a one-off lookup on the clicked cell without a foreign key or a write", async () => {
  const { item, tables, columns, condition } = await mountGrid("  O'Brien  ");
  expect(tables).not.toHaveBeenCalled();
  expect(item).toBeDefined();
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  expect(tables).toHaveBeenCalledWith("db", "sales", "sales", undefined, 41, 0, ["TABLE"]);
  expect(columns).toHaveBeenCalledWith("db", "sales", "sales", "order details");
  expect(openTableTarget).not.toHaveBeenCalled();
  await click("[data-lookup-confirm]");
  expect(condition).toHaveBeenCalledWith(expect.objectContaining({ columnName: "user`key", columnInfo: expect.objectContaining({ data_type: "VARCHAR" }), mode: "equals", value: "  O'Brien  " }));
  expect(openTableTarget).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "db", database: "sales", tableName: "order details", columnName: "user`key", whereInput: "predicate" }), expect.anything());
});
