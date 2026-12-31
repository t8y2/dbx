// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { CellMenuItem } from "@/lib/dataGrid/cellMenuPreferences";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

let nextGrid = 0;
async function mountGrid(initialWhereInput = "", context: "table-data" | "results" = "table-data") {
  vi.spyOn(api, "listIndexes").mockResolvedValue([]);
  vi.spyOn(api, "listForeignKeys").mockResolvedValue([]);
  vi.spyOn(api, "listPlugins").mockResolvedValue([]);
  vi.spyOn(api, "buildDataGridContextFilterCondition").mockImplementation(async ({ columnName, value }) => columnName + " = '" + value + "'");
  const sql = vi.spyOn(api, "buildTableSelectSql").mockImplementation(async ({ whereInput }) => "SELECT * FROM orders" + (whereInput ? " WHERE " + whereInput : ""));
  const execute = vi.fn(async (_sql: string) => {});
  const pinia = createPinia();
  useConnectionStore(pinia).connections.push({ id: "conn", db_type: "mysql", database: "sales" } as ConnectionConfig);
  const settings = useSettingsStore(pinia);
  Object.assign(settings.editorSettings, { dataGridRenderMode: "dom", dataGridQuickEntry: false, dataGridFilterEditorView: "quick" });
  vi.spyOn(settings, "updateEditorSettings").mockImplementation((partial) => {
    Object.assign(settings.editorSettings, partial);
  });
  const result = shallowRef<QueryResult>({ columns: ["region", "status"], rows: [["east", "open"]], affected_rows: 0, execution_time_ms: 1 });
  const cacheKey = "header-" + ++nextGrid;
  const grid = shallowRef<InstanceType<typeof DataGrid>>();
  const host = document.body.appendChild(document.createElement("div"));
  const app = createApp(() =>
    h(TooltipProvider, null, () =>
      h(DataGrid, {
        ref: grid,
        cacheKey,
        context,
        result: result.value,
        connectionId: "conn",
        database: "sales",
        databaseType: "mysql",
        initialWhereInput,
        onExecuteSql: execute,
        editable: false,
        tableMeta: { database: "sales", tableName: "orders", primaryKeys: [], columns: result.value.columns.map((name) => ({ name, data_type: "VARCHAR", is_nullable: true, is_primary_key: false, column_default: null, extra: null })) },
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
  const state = (
    grid.value!.$ as unknown as {
      setupState: {
        onHeaderContext: (column: string, index: number) => void;
        onGridContextMenuOpen: () => void;
        onGridContextMenuClose: () => void;
        gridContextMenuItems: CellMenuItem[];
        structuredFilterRules: { id: string; columnName: string; rawValue: string; disabled?: boolean }[];
        updateStructuredFilterRule: (id: string, patch: { rawValue?: string; disabled?: boolean }) => void;
        updateTypedWhereInput: (value: string) => void;
        applyStructuredFilters: () => Promise<void>;
        currentWhereInput: () => string | undefined;
      };
    }
  ).setupState;
  function menu(index = 1) {
    state.onHeaderContext(result.value.columns[index]!, index);
    state.onGridContextMenuOpen();
    const item = state.gridContextMenuItems.find((entry) => entry.label === i18n.global.t("grid.filterBuilderAddRule"));
    state.onGridContextMenuClose();
    return item;
  }
  return { state, menu, execute, sql, host, result };
}

it("starts the selected header as a single editable filter and does not dispatch until Apply", async () => {
  const { state, menu, execute, sql, host } = await mountGrid();
  const item = menu();
  expect(item).toBeDefined();
  await item!.action!();
  expect(host.querySelectorAll("[data-filter-rule-item]")).toHaveLength(1);
  expect(state.structuredFilterRules).toMatchObject([{ columnName: "status", rawValue: "" }]);
  expect(execute).not.toHaveBeenCalled();
  expect(sql).not.toHaveBeenCalled();
  const rule = state.structuredFilterRules[0]!;
  state.updateStructuredFilterRule(rule.id, { rawValue: "paid" });
  await state.applyStructuredFilters();
  expect(execute).toHaveBeenCalledExactlyOnceWith("SELECT * FROM orders WHERE status = 'paid'");
  state.updateStructuredFilterRule(rule.id, { disabled: true });
  await state.applyStructuredFilters();
  expect(execute).toHaveBeenLastCalledWith("SELECT * FROM orders");
});

it("uses a parsed WHERE only once when another header condition is added", async () => {
  const { state, menu, execute, sql } = await mountGrid("region = 'east'");
  await menu()!.action!();
  expect(state.structuredFilterRules).toMatchObject([
    { columnName: "region", rawValue: "'east'" },
    { columnName: "status", rawValue: "" },
  ]);
  expect(state.currentWhereInput()).toBe("region = 'east'");
  const rule = state.structuredFilterRules[1]!;
  state.updateStructuredFilterRule(rule.id, { rawValue: "paid" });
  expect(execute).not.toHaveBeenCalled();
  await state.applyStructuredFilters();
  expect(sql.mock.lastCall![0].whereInput).toBe("(region = 'east' AND status = 'paid')");
  expect(execute).toHaveBeenCalledOnce();
});

it("keeps a complex manual predicate while disabling and restoring just the new rule", async () => {
  const base = "lower(region) = 'east' OR region IS NULL";
  const { state, menu, execute, sql } = await mountGrid(base);
  await menu()!.action!();
  const rule = state.structuredFilterRules.at(-1)!;
  state.updateStructuredFilterRule(rule.id, { rawValue: "paid" });
  expect(state.currentWhereInput()).toBe(base);
  await state.applyStructuredFilters();
  const combined = sql.mock.lastCall![0].whereInput;
  expect(combined).toBe("(" + base + ") AND (status = 'paid')");
  state.updateStructuredFilterRule(rule.id, { disabled: true });
  expect(execute).toHaveBeenCalledOnce();
  await state.applyStructuredFilters();
  expect(sql.mock.lastCall![0].whereInput).toBe(base);
  state.updateStructuredFilterRule(rule.id, { disabled: false });
  await state.applyStructuredFilters();
  expect(sql.mock.lastCall![0].whereInput).toBe(combined);
  expect(execute).toHaveBeenCalledTimes(3);
});

it("does not reuse an old header or overwrite an incomplete WHERE draft", async () => {
  const { state, menu, execute, result, host } = await mountGrid();
  const stale = menu()!;
  result.value = { ...result.value, rows: [] };
  await nextTick();
  await stale.action!();
  state.updateTypedWhereInput("region IN (");
  const blocked = menu()!;
  expect(typeof blocked.disabled === "function" ? blocked.disabled() : blocked.disabled).toBe(true);
  await blocked.action!();
  expect(host.querySelector("[data-filter-rule-item]")).toBeNull();
  expect(execute).not.toHaveBeenCalled();
});

it("offers no database condition shortcut on a query result header", async () => {
  const { menu } = await mountGrid("", "results");
  expect(menu()).toBeUndefined();
});
