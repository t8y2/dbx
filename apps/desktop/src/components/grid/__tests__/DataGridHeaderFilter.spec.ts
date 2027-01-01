// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { CellMenuItem } from "@/lib/dataGrid/cellMenuPreferences";
import type { ConnectionConfig, QueryResult } from "@/types/database";
import DataGrid from "../DataGrid.vue";

let nextGrid = 0;
async function mountGrid(initialWhereInput = "", context: "table-data" | "results" = "table-data", keyed = false) {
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
  const query = useQueryStore(pinia);
  if (keyed) {
    result.value.columns = ["uid", "status"];
    result.value.rows = [[1, "open"]];
  }
  const tableMeta = {
    database: "sales",
    tableName: "orders",
    tableType: "TABLE",
    primaryKeys: keyed ? ["uid"] : [],
    columns: result.value.columns.map((name) => ({ name, data_type: name === "uid" ? "INT" : "VARCHAR", is_nullable: name !== "uid", is_primary_key: name === "uid", column_default: null, extra: null })),
  };
  const tabId = keyed ? query.createTab("conn", "sales", "orders", "data") : undefined;
  if (tabId) Object.assign(query.tabs[0]!, { tableMeta, result: result.value, whereInput: initialWhereInput });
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
        editable: keyed,
        tabId,
        tableMeta,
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
  return { state, menu, execute, sql, host, result, query, conn: useConnectionStore(pinia).connections[0]! };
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

it("opens a separate MySQL key draft without executing SQL or changing the original tab", async () => {
  const { host, query, execute } = await mountGrid("uid=1", "table-data", true);
  const button = host.querySelector<HTMLButtonElement>("[data-key-delete-draft]");
  expect(button).toBeTruthy();
  button!.click();
  expect(query.tabs).toHaveLength(2);
  expect(query.tabs[0]).toMatchObject({ mode: "data", whereInput: "uid=1" });
  expect(query.tabs[1]).toMatchObject({ mode: "query", connectionId: "conn", database: "sales", sql: "DELETE FROM `sales`.`orders` WHERE `uid` = 1 LIMIT 1;" });
  expect(execute).not.toHaveBeenCalled();
});

it("rechecks unapplied edits, read-only and production protection at click time", async () => {
  const { host, query, conn, state } = await mountGrid("uid=1", "table-data", true);
  const button = host.querySelector<HTMLButtonElement>("[data-key-delete-draft]")!;
  conn.read_only = true;
  button.click();
  conn.read_only = false;
  conn.production_databases = ["sales"];
  button.click();
  conn.production_databases = [];
  state.updateTypedWhereInput("uid=2");
  button.click();
  await nextTick();
  expect(host.querySelector("[data-key-delete-draft]")).toBeNull();
  expect(query.tabs).toHaveLength(1);
});

it("ignores a retained draft action after switching to a different data tab", async () => {
  const { host, query, execute } = await mountGrid("uid=1", "table-data", true);
  const button = host.querySelector<HTMLButtonElement>("[data-key-delete-draft]")!;
  query.createTab("conn", "archive", "orders", "data");
  button.click();
  expect(query.tabs.map((tab) => tab.mode)).toEqual(["data", "data"]);
  expect(execute).not.toHaveBeenCalled();
});

it("keeps manual transactions and stale results out of independent DELETE drafts", async () => {
  const { host, query } = await mountGrid("uid=1", "table-data", true);
  const button = host.querySelector<HTMLButtonElement>("[data-key-delete-draft]")!;
  const tab = query.tabs[0]!;
  tab.autoCommit = false;
  button.click();
  tab.autoCommit = true;
  tab.result = { ...tab.result!, rows: [[2, "stale"]] };
  button.click();
  expect(query.tabs).toHaveLength(1);
});
