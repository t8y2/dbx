// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import zh from "@/i18n/locales/zh-CN";
import VisualSelectDialog from "../VisualSelectDialog.vue";

const api = vi.hoisted(() => ({ listSchemas: vi.fn(), listTables: vi.fn(), listForeignKeys: vi.fn(), loadTableColumns: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/metadata/tableMetadataCache", () => api);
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
  api.loadTableColumns.mockResolvedValue({ columns: [{ name: "id", data_type: "int" }] });
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(() => h(VisualSelectDialog, { connectionId: "local", database: "shop", schema: "sales", dialect: "postgres", onOpenQuery: openQuery }));
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage } }));
});

afterEach(() => {
  app.unmount();
  host.remove();
});

function pick(name: string) {
  return document.querySelector<HTMLButtonElement>(`aside button[title="${name}"]`);
}

function setSchema(name: string) {
  const choice = document.querySelector<HTMLSelectElement>("aside select")!;
  choice.value = name;
  choice.dispatchEvent(new Event("change"));
}

it("restricts the palette to visible schemas, hands off only on demand, and never loads view keys", async () => {
  app.mount(host);
  await vi.waitFor(() => expect(pick("report")).toBeTruthy());
  expect(api.listSchemas).toHaveBeenCalledWith("local", "shop", true);
  expect(api.listTables).toHaveBeenCalledWith("local", "shop", "sales", undefined, 100, 0, ["TABLE", "VIEW"], undefined, undefined, true);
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
  api.loadTableColumns.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
  app.mount(host);
  await vi.waitFor(() => expect(pick("orders")).toBeTruthy());
  pick("orders")!.click();
  setSchema("archive");
  await vi.waitFor(() => expect(api.listTables).toHaveBeenCalledTimes(2));
  release({ columns: [{ name: "old", data_type: "int" }] });
  await vi.waitFor(() => expect(pick("orders")?.disabled).toBe(false));
  expect(document.querySelector("article")).toBeNull();
  expect(api.listForeignKeys).not.toHaveBeenCalled();
  pick("orders")!.click();
  await vi.waitFor(() => expect(document.querySelector("article")?.textContent).toContain("archive.orders"));
  expect(api.loadTableColumns).toHaveBeenLastCalledWith(expect.objectContaining({ database: "shop", schema: "archive", tableName: "orders", exactIdentity: true }));
  expect(api.listForeignKeys).toHaveBeenCalledWith("local", "shop", "archive", "orders", undefined, true);
  expect(openQuery).not.toHaveBeenCalled();
});
