// @vitest-environment happy-dom
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import DatabaseSearchPanel from "../DatabaseSearchPanel.vue";

const { getConfig, ensureConnected, executeQuery, listTables, getColumns, buildDatabaseSearchColumnsSql, buildDatabaseSearchSql } = vi.hoisted(() => ({
  getColumns: vi.fn(),
  buildDatabaseSearchColumnsSql: vi.fn(),
  buildDatabaseSearchSql: vi.fn(),
  getConfig: vi.fn(),
  ensureConnected: vi.fn(),
  executeQuery: vi.fn(),
  listTables: vi.fn(),
}));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ getConfig, ensureConnected }) }));
vi.mock("@/lib/backend/api", () => ({ executeQuery, listTables, getColumns, buildDatabaseSearchColumnsSql, buildDatabaseSearchSql }));

beforeEach(() => {
  vi.resetAllMocks();
});

async function mountPanel(driverProfile = "sqlserver", databaseType = "sqlserver") {
  const config = reactive({ db_type: databaseType, driver_profile: driverProfile });
  getConfig.mockReturnValue(config);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const onOpenTarget = vi.fn();
  const app = createApp(DatabaseSearchPanel, { connectionId: "c", database: "Orders", schema: "sales", onOpenTarget });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: {} } }));
  const panel = app.mount(host) as InstanceType<typeof DatabaseSearchPanel>;
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  const keyword = host.querySelector("input")!;
  keyword.value = "invoice";
  keyword.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  const search = host.querySelector<HTMLButtonElement>('[data-slot="button"]')!;
  async function options(index = 0) {
    host.querySelectorAll('[role="combobox"]')[index]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeTruthy());
    return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
  }
  async function select(label: string, index = 0) {
    const option = (await options(index)).find((el) => el.textContent?.trim() === label)!;
    option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).toBeNull());
  }
  return { host, panel, config, onOpenTarget, search, select, options };
}

it("searches only the selected module kind and opens a rendered source hit", async () => {
  const { host, panel, onOpenTarget, search, select } = await mountPanel();
  await select("objects.source");
  await select("objects.function", 1);
  executeQuery.mockResolvedValue({ columns: ["object_schema", "object_name", "object_type", "snippet"], rows: [["sales", "get_total", "FUNCTION", "SELECT invoice.amount"]] });
  search.click();
  await vi.waitFor(() => expect(host.textContent).toContain("sales.get_total"));
  expect(executeQuery).toHaveBeenCalledWith("c", "Orders", expect.stringContaining("o.type IN ('FN','IF','TF') AND s.name = N'sales'"), undefined, expect.any(String));
  expect(panel.getCurrentState()).toMatchObject({ searchScope: "source", sourceFilter: "FUNCTION", generalError: "" });
  expect(listTables).not.toHaveBeenCalled();
  const hit = Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.includes("contextMenu.viewSource"))!;
  expect(hit.textContent).toContain("SELECT invoice.amount");
  expect(hit.textContent).toContain("objects.function");
  hit.click();
  expect(onOpenTarget).toHaveBeenCalledWith(expect.objectContaining({ schema: "sales", tableName: "get_total", sourceKind: "FUNCTION", searchScope: "source" }));
});

it("surfaces execution errors instead of treating them as zero matches", async () => {
  const { host, panel, select } = await mountPanel();
  await select("objects.source");
  executeQuery.mockResolvedValue({ columns: ["Error"], rows: [["Definition unavailable"]], execution_error: true });
  await panel.startSearch();
  expect(panel.getCurrentState()).toMatchObject({ generalError: "Definition unavailable", results: [] });
  expect(host.textContent).toContain("Definition unavailable");
});

it("leaves data and structure available but hides source on legacy SQL Server", async () => {
  const { options } = await mountPanel("sqlserver-legacy");
  expect((await options()).map((el) => el.textContent?.trim())).toEqual(["databaseSearch.scopeData", "databaseSearch.scopeStructure"]);
});

it("does not fall through to a table scan when the profile changes during connection", async () => {
  const { config, panel, search, select } = await mountPanel();
  await select("objects.source");
  ensureConnected.mockImplementationOnce(() => {
    config.driver_profile = "sqlserver-legacy";
  });
  await panel.startSearch();
  expect(ensureConnected).toHaveBeenCalled();
  expect(search.disabled).toBe(true);
  expect(executeQuery).not.toHaveBeenCalled();
  expect(listTables).not.toHaveBeenCalled();
  await panel.startSearch();
  expect(ensureConnected).toHaveBeenCalledTimes(1);
});

it.each(["success", "error"])("discards a late source query %s after switching to legacy", async (outcome) => {
  const { config, panel, select } = await mountPanel();
  await select("objects.source");
  executeQuery.mockImplementationOnce(async () => {
    config.driver_profile = " SQLSERVER-Legacy ";
    if (outcome === "error") throw new Error("Outdated source error");
    return { columns: ["object_schema", "object_name", "object_type", "snippet"], rows: [["sales", "old_view", "VIEW", "SELECT invoice.amount"]] };
  });
  await panel.startSearch();
  expect(executeQuery).toHaveBeenCalledOnce();
  expect(listTables).not.toHaveBeenCalled();
  expect(panel.getCurrentState()).toMatchObject({ results: [], generalError: "" });
});

it.each(["catalog", "empty catalog", "failing catalog"])("reads the columns of one PostgreSQL table when the schema has none: %s", async (outcome) => {
  const { panel } = await mountPanel("postgres", "postgres");
  listTables.mockResolvedValue([{ name: "orders", table_type: "TABLE" }]);
  getColumns.mockResolvedValue([{ name: "note", data_type: "text", is_primary_key: false }]);
  buildDatabaseSearchColumnsSql.mockImplementation(async (options: { tableName?: string }) => ({ sql: options.tableName ? "ONE TABLE" : "ALL TABLES" }));
  buildDatabaseSearchSql.mockResolvedValue({ sql: "SEARCH", columns: [] });
  executeQuery.mockImplementation(async (_connection: string, _database: string, sql: string) => {
    if (sql !== "ONE TABLE") return { columns: [], rows: [] };
    if (outcome === "failing catalog") throw new Error("permission denied");
    return { columns: ["table_name", "column_name", "data_type", "is_primary_key"], rows: outcome === "catalog" ? [["orders", "paint", "paint_kind", false]] : [] };
  });

  await panel.startSearch();

  expect(buildDatabaseSearchColumnsSql).toHaveBeenCalledWith(expect.objectContaining({ schema: "sales", tableName: "orders" }));
  const fromCatalog = outcome === "catalog";
  expect(getColumns).toHaveBeenCalledTimes(fromCatalog ? 0 : 1);
  expect(buildDatabaseSearchSql).toHaveBeenCalledWith(expect.objectContaining({ columns: [expect.objectContaining({ name: fromCatalog ? "paint" : "note" })] }));
});
