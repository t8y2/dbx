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

async function mountGrid(value: CellValue, type = "VARCHAR", context: "table-data" | "results" = "table-data", masked = false, spatial = false) {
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
  const result = shallowRef<QueryResult>({ columns: ["customer"], column_types: [type], spatial_columns: spatial ? [{ column_index: 0, srid: 4326 }] : undefined, rows: [["ignored"], [value]], affected_rows: 0, execution_time_ms: 1 });
  const database = shallowRef("sales");
  const tableName = shallowRef("orders");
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
        tableMeta: { database: database.value, tableName: tableName.value, primaryKeys: [], columns: [{ name: "customer", data_type: type, is_nullable: true, is_primary_key: false, column_default: null, extra: null }] },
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
  const state = (
    grid.value!.$ as unknown as {
      setupState: { onCellContext: (id: number, row: number, col: number, visible: number) => void; onGridContextMenuOpen: () => void; onGridContextMenuClose: () => void; gridContextMenuItems: CellMenuItem[]; formatterKeyForColumn: (index: number) => string; statisticsColumnIndexes: number[] };
    }
  ).setupState;
  function mask() {
    useSettingsStore(pinia).editorSettings.columnFormatters[state.formatterKeyForColumn(0)] = { kind: "mask", prefix: 1, suffix: 1 };
    expect(state.statisticsColumnIndexes).toEqual([]);
  }
  if (masked) mask();
  state.onCellContext(1, 1, 0, 0);
  state.onGridContextMenuOpen();
  const item = state.gridContextMenuItems.find((entry) => entry.cellMenuActionId === "cellLookup");
  state.onGridContextMenuClose();
  return { item, tables, columns, condition, result, database, mask, tableName };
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

it.each([null, "NULL", "", "0", "9007199254740993"])("preserves a literal %j when building a predicate", async (value) => {
  const { item, condition } = await mountGrid(value);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-confirm]");
  expect(condition.mock.calls[0]![0].value).toBe(value);
});

it("hides the action on binary cells and SQL result sets", async () => {
  expect((await mountGrid("0x4944", "BLOB")).item).toBeUndefined();
  expect((await mountGrid("100", "INT", "results")).item).toBeUndefined();
});

it("loads more tables only on demand and clears the selected column on late metadata", async () => {
  const { item, tables, columns } = await mountGrid(12, "INT");
  tables.mockResolvedValueOnce(Array.from({ length: 41 }, (_, i) => ({ name: "table_" + i, table_type: "TABLE" })));
  const first = Promise.withResolvers<Awaited<ReturnType<typeof api.getColumns>>>();
  columns.mockReturnValueOnce(first.promise);
  item!.action!();
  await click("[data-lookup-table]");
  expect(document.querySelectorAll("[data-lookup-table]")).toHaveLength(40);
  await click("[data-lookup-more]");
  expect(tables.mock.calls[1]!.slice(4, 6)).toEqual([41, 40]);
  await click("[data-lookup-table]:last-child");
  await click("[data-lookup-column]");
  first.resolve([{ name: "old", data_type: "INT", is_nullable: true, is_primary_key: false, column_default: null, extra: null }]);
  await first.promise;
  await nextTick();
  expect(document.querySelector("[data-lookup-column]")!.textContent).toContain("user`key");
  await click("[data-lookup-confirm]");
  expect(openTableTarget.mock.calls[0]![0]).toMatchObject({ tableName: "order details", columnName: "user`key" });
});

it.each(["database", "result", "cancel"])("discards a late predicate after %s changes", async (reason) => {
  const { item, condition, database, result } = await mountGrid(1, "INT");
  const pending = Promise.withResolvers<string>();
  condition.mockReturnValueOnce(pending.promise);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-confirm]");
  if (reason === "database") database.value = "archive";
  if (reason === "result") result.value = { ...result.value, rows: [[2], [3]] };
  if (reason === "cancel") await click("[data-lookup-cancel]");
  await nextTick();
  pending.resolve("late");
  await pending.promise;
  await nextTick();
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("never opens an unfiltered table on missing or failed predicate generation", async () => {
  const { item, condition } = await mountGrid("001");
  condition.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lookup failed"));
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-confirm]");
  await click("[data-lookup-confirm]");
  expect(openTableTarget).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("lookup failed");
});

it.each(["0x11", " ", "unknown"])("does not implicitly match numeric zero for %j", async (text) => {
  const { item, columns } = await mountGrid(text);
  columns.mockResolvedValueOnce([{ name: "id", data_type: "BIGINT", is_nullable: true, is_primary_key: false, column_default: null, extra: null }]);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  expect(document.querySelector<HTMLButtonElement>("[data-lookup-column]")!.disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>("[data-lookup-confirm]")!.disabled).toBe(true);
});

it("leaves lookup disabled on denied metadata access", async () => {
  const { item, columns } = await mountGrid(1);
  columns.mockRejectedValueOnce(new Error("Access denied"));
  item!.action!();
  await click("[data-lookup-table]");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Access denied"));
  expect(document.querySelector<HTMLButtonElement>("[data-lookup-confirm]")!.disabled).toBe(true);
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("does not expose a masked column in the lookup menu", async () => {
  const { item, tables } = await mountGrid("synthetic-customer-204", "VARCHAR", "table-data", true);
  expect(item).toBeUndefined();
  expect(tables).not.toHaveBeenCalled();
});

it.each(["menu", "dialog", "pending"])("invalidates the %s when a column is masked", async (phase) => {
  const { item, mask, condition, tables } = await mountGrid("synthetic-customer-204");
  const pending = Promise.withResolvers<string>();
  condition.mockReturnValueOnce(pending.promise);
  if (phase === "menu") mask();
  item!.action!();
  if (phase !== "menu") {
    await click("[data-lookup-table]");
    await click("[data-lookup-column]");
    if (phase === "pending") await click("[data-lookup-confirm]");
    mask();
  }
  await nextTick();
  pending.resolve("late predicate");
  await pending.promise;
  await nextTick();
  if (phase === "menu") expect(tables).not.toHaveBeenCalled();
  expect(document.querySelector("[data-lookup-confirm]")).toBeNull();
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("ignores an old menu action after switching tables in the same database", async () => {
  const { item, tableName, tables } = await mountGrid(1);
  tableName.value = "orders_history";
  await nextTick();
  item!.action!();
  await nextTick();
  expect(tables).not.toHaveBeenCalled();
});

it.each(["POINT", "linestring", "MULTIPOLYGON", "geometrycollection", "VARCHAR"])("excludes %s spatial source cells by type or result metadata", async (type) => {
  const { item } = await mountGrid("POINT (1 2)", type, "table-data", false, type === "VARCHAR");
  expect(item).toBeUndefined();
});

it("only offers scalar target columns", async () => {
  const { item, columns } = await mountGrid("demo");
  columns.mockResolvedValueOnce(["point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geometrycollection", "BLOB", "VARCHAR"].map((data_type) => ({ name: data_type, data_type, is_nullable: true, is_primary_key: false, column_default: null, extra: null })));
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  expect(document.querySelectorAll("[data-lookup-column]")).toHaveLength(1);
  expect(document.querySelector("[data-lookup-column]")?.textContent).toContain("VARCHAR");
});

it("previews matching rows in the picker without opening a new tab or exposing masked target fields", async () => {
  const { item, condition } = await mountGrid("  O'Brien  ");
  const build = vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT bounded");
  const execute = vi.spyOn(api, "executeMulti").mockResolvedValue([
    {
      columns: ["code", "name"],
      rows: [
        ["X-103", "first"],
        ["X-107", null],
      ],
      execution_time_ms: 1,
      affected_rows: 0,
    },
  ]);
  const settings = useSettingsStore().editorSettings;
  settings.columnFormatters["db::sales::::order details::code"] = { kind: "mask", prefix: 1, suffix: 1 };
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  expect(build).not.toHaveBeenCalled();
  await click("[data-lookup-preview]");
  const preview = () => document.querySelector("[data-lookup-results]");
  await vi.waitFor(() => expect(preview()?.textContent).toContain("first"));
  expect(condition).toHaveBeenCalledWith(expect.objectContaining({ columnName: "user`key", value: "  O'Brien  " }));
  expect(build).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ databaseType: "mysql", database: "sales", includeDatabaseName: true, tableName: "order details", whereInput: "predicate", limit: 10 }));
  expect(execute).toHaveBeenCalledExactlyOnceWith("db", "sales", "SELECT bounded", undefined, expect.any(String), expect.objectContaining({ maxRows: 10, fetchSize: 10 }));
  expect(preview()?.textContent).toContain("X***3");
  expect(preview()?.textContent).toContain("NULL");
  expect(preview()?.outerHTML).not.toContain("X-10");
  expect(openTableTarget).not.toHaveBeenCalled();
  settings.columnFormatters["db::sales::::order details::code"] = { kind: "mask", prefix: 0, suffix: 0 };
  await nextTick();
  expect(preview()?.textContent).toContain("*****");
  expect(preview()?.textContent).not.toContain("X***3");
  await click("[data-lookup-confirm]");
  expect(openTableTarget).toHaveBeenCalledOnce();
});

it("clears a previous match when selecting another field and treats a missing match as empty", async () => {
  const { item, columns } = await mountGrid(null);
  columns.mockResolvedValueOnce(["account", "customer"].map((name) => ({ name, data_type: "VARCHAR", is_nullable: true, is_primary_key: false, column_default: null, extra: null })));
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT bounded");
  const result = { columns: ["name"], execution_time_ms: 1, affected_rows: 0 };
  const execute = vi
    .spyOn(api, "executeMulti")
    .mockResolvedValueOnce([{ ...result, rows: [["first match"]] }])
    .mockResolvedValueOnce([{ ...result, rows: [] }]);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-preview]");
  await vi.waitFor(() => expect(document.querySelector("[data-lookup-results]")?.textContent).toContain("first match"));
  await click('[data-lookup-column][title="customer"]');
  expect(document.querySelector("[data-lookup-results]")).toBeNull();
  expect(execute).toHaveBeenCalledOnce();
  await click("[data-lookup-preview]");
  await vi.waitFor(() => expect(document.querySelector("[data-lookup-results]")?.textContent).toContain("order details"));
  expect(document.querySelector("[data-lookup-results]")?.querySelector("table")).toBeNull();
  expect(execute).toHaveBeenCalledTimes(2);
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("stops before dispatch if the source is masked while preparing the preview", async () => {
  const { item, mask } = await mountGrid("sample");
  const pending = Promise.withResolvers<string>();
  const build = vi.spyOn(api, "buildTableSelectSql").mockReturnValue(pending.promise);
  const execute = vi.spyOn(api, "executeMulti").mockResolvedValue([]);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-preview]");
  await vi.waitFor(() => expect(build).toHaveBeenCalledOnce());
  mask();
  await nextTick();
  pending.resolve("late");
  await pending.promise;
  await nextTick();
  expect(execute).not.toHaveBeenCalled();
  expect(document.querySelector("[data-lookup-preview]")).toBeNull();
});

it("cancels only the pending lookup on close and releases a late result session", async () => {
  const { item } = await mountGrid("example");
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT bounded");
  const pending = Promise.withResolvers<QueryResult[]>();
  const execute = vi.spyOn(api, "executeMulti").mockReturnValue(pending.promise);
  const cancel = vi.spyOn(api, "cancelQuery").mockResolvedValue(true);
  const close = vi.spyOn(api, "closeQuerySession").mockResolvedValue(true);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-preview]");
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await click("[data-lookup-preview]");
  expect(execute).toHaveBeenCalledOnce();
  await click("[data-lookup-cancel]");
  expect(cancel).toHaveBeenCalledExactlyOnceWith(execute.mock.calls[0]![4]);
  pending.resolve([{ columns: ["name"], rows: [["late result"]], execution_time_ms: 1, affected_rows: 0, session_id: "late-cursor" }]);
  await vi.waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith("db", "sales", "late-cursor"));
  expect(document.body.textContent).not.toContain("late result");
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("keeps a permission failure in the dialog and never launches a fallback query", async () => {
  const { item } = await mountGrid(15);
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT bounded");
  const execute = vi.spyOn(api, "executeMulti").mockRejectedValue(new Error("Access denied"));
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-preview]");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Access denied"));
  expect(execute).toHaveBeenCalledOnce();
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("resolves custom, date and number formats without looking up another target from an inline preview", async () => {
  const { item, columns } = await mountGrid("sample");
  const fields = ["account", "created", "amount", "owner", "secret"].map((name) => ({ name, data_type: name === "created" ? "DATE" : "VARCHAR", is_nullable: true, is_primary_key: false, column_default: null, extra: null }));
  columns.mockResolvedValueOnce(fields);
  const settings = useSettingsStore().editorSettings;
  settings.customColumnFormatters["upper"] = { id: "upper", name: "upper", template: "A-${upper}" };
  settings.globalDateTimeDisplayFormat = "YYYY/MM/DD";
  settings.globalNumberGrouping = true;
  settings.columnFormatters = {
    "db::sales::::order details::account": { kind: "custom-ref", formatterId: "upper" },
    "db::sales::::order details::owner": { kind: "foreign-key-display", refTable: "staff", refColumn: "id", displayColumn: "name" },
    "db::sales::::order details::secret": { kind: "mask", prefix: 0, suffix: 2 },
  };
  vi.spyOn(api, "buildTableSelectSql").mockResolvedValue("SELECT bounded");
  const execute = vi.spyOn(api, "executeMulti").mockResolvedValue([{ columns: fields.map((field) => field.name), column_types: ["VARCHAR", "", "DECIMAL", "INT", "INT"], rows: [["demo", "2026-07-29", "9007199254740993.10", 4567, 123456]], affected_rows: 0, execution_time_ms: 1 }]);
  item!.action!();
  await click("[data-lookup-table]");
  await click("[data-lookup-column]");
  await click("[data-lookup-preview]");
  await vi.waitFor(() => expect(document.querySelector("[data-lookup-results]")).toBeTruthy());
  expect(Array.from(document.querySelectorAll("[data-lookup-results] td"), (td) => td.textContent)).toEqual(["A-DEMO", "2026/07/29", "9,007,199,254,740,993.10", "4567", "****56"]);
  expect(execute).toHaveBeenCalledOnce();
  expect(columns).toHaveBeenCalledOnce();
  expect(openTableTarget).not.toHaveBeenCalled();
});

it("opens a referencing MySQL table by a chosen key without rounding the source BIGINT", async () => {
  const { item, columns, condition } = await mountGrid("557840248055570432", "BIGINT");
  const metadata = vi.spyOn(api, "listForeignKeysForDatabase").mockResolvedValue({
    shipments: [{ name: "fk_ship", column: "order_id", ref_schema: "sales", ref_table: "orders", ref_column: "customer" }],
    "order details": [{ name: "fk_detail", column: "user`key", ref_schema: "sales", ref_table: "orders", ref_column: "customer" }],
  });
  item!.action!();
  await nextTick();
  expect(metadata).not.toHaveBeenCalled();
  expect(columns).not.toHaveBeenCalled();
  await click("[data-lookup-relations]");
  await vi.waitFor(() => expect(document.querySelectorAll("[data-lookup-relation]")).toHaveLength(2));
  expect(metadata).toHaveBeenCalledOnce();
  expect(metadata.mock.calls[0]!.slice(0, 3)).toEqual(["db", "sales", "sales"]);
  const target = [...document.querySelectorAll<HTMLButtonElement>("[data-lookup-relation]")].find((button) => button.textContent?.includes("fk_detail"));
  target!.click();
  await vi.waitFor(() => expect(openTableTarget).toHaveBeenCalledOnce());
  expect(columns).toHaveBeenLastCalledWith("db", "sales", "sales", "order details");
  expect(condition).toHaveBeenCalledWith(expect.objectContaining({ columnName: "user`key", mode: "equals", value: "557840248055570432" }));
  expect(openTableTarget).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "db", database: "sales", tableName: "order details", columnName: "user`key", whereInput: "predicate" }), expect.anything());
});

it("offers both outgoing constraints on one field and never selects by matching names alone", async () => {
  const { item, columns, condition } = await mountGrid(0, "INT");
  columns.mockResolvedValueOnce([{ name: "uid", data_type: "INT", is_nullable: false, is_primary_key: true, column_default: null, extra: null }]);
  vi.spyOn(api, "listForeignKeysForDatabase").mockResolvedValue({
    orders: [
      { name: "fk_a", column: "customer", ref_schema: "sales", ref_table: "users", ref_column: "uid" },
      { name: "fk_b", column: "customer", ref_schema: "sales", ref_table: "contacts", ref_column: "uid" },
      { name: "cross", column: "customer", ref_schema: "archive", ref_table: "users", ref_column: "uid" },
    ],
    details: [
      { name: "pair", column: "customer", ref_schema: "sales", ref_table: "orders", ref_column: "customer" },
      { name: "pair", column: "tenant", ref_schema: "sales", ref_table: "orders", ref_column: "tenant" },
      { name: "other", column: "customer", ref_schema: "sales", ref_table: "Orders", ref_column: "customer" },
    ],
  });
  item!.action!();
  await click("[data-lookup-relations]");
  await vi.waitFor(() => expect(document.querySelectorAll("[data-lookup-relation]")).toHaveLength(2));
  const text = [...document.querySelectorAll("[data-lookup-relation]")].map((entry) => entry.textContent).join(" ");
  expect(text).toContain("fk_a");
  expect(text).toContain("fk_b");
  expect(openTableTarget).not.toHaveBeenCalled();
  await click("[data-lookup-relation]:last-child");
  await vi.waitFor(() => expect(openTableTarget).toHaveBeenCalledOnce());
  expect(condition).toHaveBeenCalledWith(expect.objectContaining({ columnName: "uid", mode: "equals", value: "0" }));
  expect(openTableTarget.mock.calls[0]![0]).toMatchObject({ tableName: "contacts", columnName: "uid", whereInput: "predicate" });
});

it.each([null, Number.MAX_SAFE_INTEGER + 1])("does not use a null or imprecise numeric key (%j) for relationship navigation", async (value) => {
  const { item } = await mountGrid(value, "BIGINT");
  item!.action!();
  await vi.waitFor(() => expect(document.querySelector("[data-lookup-table]")).toBeTruthy());
  expect(document.querySelector("[data-lookup-relations]")).toBeNull();
});

it("shows a single outgoing FK without opening it before confirmation", async () => {
  const { item, columns } = await mountGrid("204");
  vi.spyOn(api, "listForeignKeysForDatabase").mockResolvedValue({ orders: [{ name: "fk", column: "customer", ref_schema: "sales", ref_table: "users", ref_column: "uid" }] });
  item!.action!();
  await click("[data-lookup-relations]");
  await vi.waitFor(() => expect(document.querySelector("[data-lookup-relations]")).toBeNull());
  expect(document.querySelector("[data-lookup-relation]")?.textContent).toContain("fk");
  expect(openTableTarget).not.toHaveBeenCalled();
  columns.mockResolvedValueOnce([{ name: "uid", data_type: "VARCHAR", is_nullable: false, is_primary_key: true, column_default: null, extra: null }]);
  await click("[data-lookup-relation]");
  await vi.waitFor(() => expect(openTableTarget).toHaveBeenCalledOnce());
  expect(openTableTarget.mock.calls[0]![0]).toMatchObject({ tableName: "users", columnName: "uid", whereInput: "predicate" });
});

it.each(["mariadb", "mycat"])("keeps the manual lookup and skips relationship reads for %s", async (profile) => {
  const { item, columns } = await mountGrid("204");
  const metadata = vi.spyOn(api, "listForeignKeysForDatabase").mockResolvedValue({});
  const connection = useConnectionStore().getConfig("db")!;
  if (profile === "mariadb") connection.driver_profile = profile;
  else connection.database_info = { ...connection.database_info, productVersion: "MyCAT" };
  item!.action!();
  await click("[data-lookup-table]");
  expect(document.querySelector("[data-lookup-relations]")).toBeNull();
  await click("[data-lookup-column]");
  await click("[data-lookup-confirm]");
  expect(columns).toHaveBeenCalledWith("db", "sales", "sales", "order details");
  expect(metadata).not.toHaveBeenCalled();
  expect(openTableTarget).toHaveBeenCalledOnce();
});

it("preserves metadata errors and never falls back to an unrelated column or an unfiltered table", async () => {
  const { item, columns, condition } = await mountGrid("not a number");
  vi.spyOn(api, "listForeignKeysForDatabase")
    .mockRejectedValueOnce(new Error("Access denied"))
    .mockResolvedValue({
      details: [{ name: "fk", column: "id", ref_schema: "sales", ref_table: "orders", ref_column: "customer" }],
    });
  item!.action!();
  await click("[data-lookup-relations]");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("Access denied"));
  await click("[data-lookup-relations]");
  await click("[data-lookup-relation]");
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).toBeTruthy());
  columns.mockResolvedValueOnce([{ name: "id", data_type: "INT", is_nullable: false, is_primary_key: true, column_default: null, extra: null }]);
  await click("[data-lookup-relation]");
  await vi.waitFor(() => expect(columns).toHaveBeenCalledTimes(2));
  expect(condition).not.toHaveBeenCalled();
  expect(openTableTarget).not.toHaveBeenCalled();
});

it.each(["switch", "mask"])("cancels pending foreign key metadata after %s and ignores late rows", async (reason) => {
  const { item, tableName, mask, columns } = await mountGrid("204");
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.listForeignKeysForDatabase>>>();
  const metadata = vi.spyOn(api, "listForeignKeysForDatabase").mockReturnValueOnce(pending.promise);
  const cancel = vi.spyOn(api, "cancelQuery").mockResolvedValue(true);
  item!.action!();
  await click("[data-lookup-relations]");
  if (reason === "switch") tableName.value = "other";
  else mask();
  await nextTick();
  expect(cancel).toHaveBeenCalledWith(metadata.mock.calls[0]![4]);
  pending.resolve({ details: [{ name: "fk", column: "id", ref_schema: "sales", ref_table: "orders", ref_column: "customer" }] });
  await pending.promise;
  await nextTick();
  expect(document.querySelector("[data-lookup-relation]")).toBeNull();
  expect(columns).not.toHaveBeenCalled();
  expect(openTableTarget).not.toHaveBeenCalled();
});
