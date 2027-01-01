// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh-CN";
import { clearTableMetadataCache, loadTableColumns } from "@/lib/metadata/tableMetadataCache";
import type { BuilderDialect } from "@/lib/query/visualSelect";
import VisualSelectDialog from "../VisualSelectDialog.vue";

const api = vi.hoisted(() => ({ listSchemas: vi.fn(), listTables: vi.fn(), getColumns: vi.fn(), listForeignKeys: vi.fn(), executeQuery: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { generateSqlQuoteIdentifiers: true } }) }));

let app: ReturnType<typeof createApp>;
let host: HTMLElement;
const openQuery = vi.fn();
const table = { name: "orders", table_type: "TABLE" };
const view = { name: "report", table_type: "VIEW" };

beforeEach(() => {
  vi.resetAllMocks();
  api.listSchemas.mockResolvedValue(["sales", "archive"]);
  api.listTables.mockResolvedValue([table, view]);
  api.listForeignKeys.mockResolvedValue([]);
  api.getColumns.mockResolvedValue([{ name: "id", data_type: "int" }]);
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  app.unmount();
  host.remove();
  clearTableMetadataCache();
  expect(api.executeQuery).not.toHaveBeenCalled();
});

function mount(dialect: BuilderDialect, database: string, schema?: string, catalog?: string) {
  app = createApp(() => h(VisualSelectDialog, { connectionId: "local", database, schema, catalog, dialect, onOpenQuery: openQuery }));
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage } }));
  app.mount(host);
}

function pick(name: string) {
  return document.querySelector<HTMLButtonElement>(`aside button[title="${name}"]`);
}

function setSchema(name: string) {
  const choice = document.querySelector<HTMLSelectElement>("aside select")!;
  choice.value = name;
  choice.dispatchEvent(new Event("change"));
}

it.each([
  { dialect: "postgres", database: "shop", schema: "sales", owner: "sales", source: '"sales"."orders"' },
  { dialect: "mysql", database: "shop", schema: undefined, owner: "shop", source: "`orders`" },
  { dialect: "sqlite", database: "analytics", schema: undefined, owner: "analytics", source: '"analytics"."orders"' },
  { dialect: "sqlite", database: "main", schema: "archive", owner: "archive", source: '"archive"."orders"' },
  { dialect: "sqlserver", database: "shop", schema: "archive", owner: "archive", source: "[archive].[orders]" },
] as const)("reuses ordinary $dialect columns for $owner in $database and reads tables and foreign keys in the same scope", async ({ dialect, database, schema, owner, source }) => {
  const catalog = dialect === "postgres" ? "catalog" : undefined;
  mount(dialect, database, schema, catalog);
  await vi.waitFor(() => expect(pick("orders")).toBeTruthy());
  if (dialect === "postgres" || dialect === "sqlserver") expect(api.listSchemas).toHaveBeenCalledExactlyOnceWith("local", database, true);
  else expect(api.listSchemas).not.toHaveBeenCalled();
  api.getColumns.mockResolvedValueOnce([{ name: "cached_id", data_type: "int" }]);
  await loadTableColumns({ connectionId: "local", database, schema: owner, catalog, tableName: table.name, tableType: table.table_type, databaseType: dialect });
  pick("orders")!.click();
  await vi.waitFor(() => expect(document.querySelector("article")).toBeTruthy());
  expect(api.getColumns).toHaveBeenCalledExactlyOnceWith("local", database, owner, "orders", catalog);
  expect(api.listTables).toHaveBeenCalledExactlyOnceWith("local", database, owner, undefined, 100, 0, ["TABLE", "VIEW"], catalog);
  expect(api.listForeignKeys).toHaveBeenCalledExactlyOnceWith("local", database, owner, "orders", catalog);
  document.querySelector<HTMLInputElement>("article input[type='checkbox']")!.click();
  await nextTick();
  const sql = document.querySelector("[role=dialog] pre")?.textContent;
  expect(sql).toContain("cached_id");
  expect(sql).toContain(`FROM ${source} AS t1`);
  expect(openQuery).not.toHaveBeenCalled();
});

it("restricts the palette to visible schemas, hands off only on demand, and never loads view keys", async () => {
  mount("postgres", "shop", "hidden");
  await vi.waitFor(() => expect(pick("report")).toBeTruthy());
  expect(api.listSchemas).toHaveBeenCalledWith("local", "shop", true);
  expect(api.listTables).toHaveBeenCalledWith("local", "shop", "sales", undefined, 100, 0, ["TABLE", "VIEW"], undefined);
  pick("report")!.click();
  await vi.waitFor(() => expect(document.querySelector("article")).toBeTruthy());
  document.querySelector<HTMLInputElement>("article input[type='checkbox']")!.click();
  await nextTick();
  const sql = 'SELECT t1."id"\nFROM "sales"."report" AS t1\nLIMIT 100;';
  expect(document.querySelector("[role=dialog] pre")?.textContent).toBe(sql);
  expect(api.listForeignKeys).not.toHaveBeenCalled();
  expect(openQuery).not.toHaveBeenCalled();
  const open = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((button) => button.textContent?.includes(zh.grid.openSqlInNewQuery))!;
  open.click();
  expect(openQuery).toHaveBeenCalledWith(sql);
  pick("orders")!.click();
  await vi.waitFor(() => expect(document.querySelectorAll("article")).toHaveLength(2));
  expect(open.disabled).toBe(true);
  expect(document.querySelector("[role=dialog] pre")).toBeNull();
  expect(openQuery).toHaveBeenCalledOnce();
});

it("ignores the old table response after switching to a same-named object in another schema", async () => {
  let release!: (result: unknown) => void;
  api.getColumns.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
  mount("postgres", "shop", "sales");
  await vi.waitFor(() => expect(pick("orders")).toBeTruthy());
  pick("orders")!.click();
  setSchema("archive");
  await vi.waitFor(() => expect(api.listTables).toHaveBeenCalledTimes(2));
  release([{ name: "old", data_type: "int" }]);
  await vi.waitFor(() => expect(pick("orders")?.disabled).toBe(false));
  expect(document.querySelector("article")).toBeNull();
  expect(api.listForeignKeys).not.toHaveBeenCalled();
  pick("orders")!.click();
  await vi.waitFor(() => expect(document.querySelector("article")?.textContent).toContain("archive.orders"));
  expect(api.getColumns).toHaveBeenNthCalledWith(1, "local", "shop", "sales", "orders", undefined);
  expect(api.getColumns).toHaveBeenNthCalledWith(2, "local", "shop", "archive", "orders", undefined);
  expect(api.listForeignKeys).toHaveBeenCalledExactlyOnceWith("local", "shop", "archive", "orders", undefined);
  expect(openQuery).not.toHaveBeenCalled();
});
