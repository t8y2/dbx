// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { expect, it, onTestFinished, vi } from "vitest";
import zh from "@/i18n/locales/zh-CN";
import * as ddlCache from "@/lib/metadata/objectDdlCache";
import { loadObjectMetadataFacet } from "@/lib/metadata/objectMetadataCache";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import QueryEditor from "../QueryEditor.vue";
import * as hover from "../useQueryEditorHover";

vi.mock("@/lib/metadata/objectMetadataCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/metadata/objectMetadataCache")>()),
  loadObjectMetadataFacet: vi.fn(async () => ({ value: [] })),
}));

async function mountEditor(sql: string, databaseType: "mysql" | "postgres" | "oracle" | "snowflake") {
  const pinia = createPinia();
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  const lookup = vi.spyOn(useConnectionStore(pinia), "lookupLocalCompletionTables");
  const setupHover = vi.spyOn(hover, "useQueryEditorHover");
  vi.spyOn(ddlCache, "loadObjectDdl").mockResolvedValue({ ddl: "CREATE TABLE orders (id int)", cacheStatus: "memory" });
  const host = document.createElement("div");
  document.body.append(host);
  const dialect = databaseType === "postgres" ? "postgres" : "mysql";
  const app = createApp(() => h(QueryEditor, { modelValue: sql, tabId: "peek", connectionId: "c", database: "shop", databaseType, dialect, autoFocus: false }));
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage }, missingWarn: false, fallbackWarn: false }));
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  app.mount(host);
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull());
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  const posAtCoords = vi.spyOn(view, "posAtCoords");
  const openFromMenu = async (pos: number) => {
    posAtCoords.mockReturnValue(pos);
    host.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
    await nextTick();
    document.querySelector<HTMLElement>('[data-menu-action="editor.object.peek-table-structure"]')!.click();
    await nextTick();
  };
  return { lookup, setupHover, view, openFromMenu };
}

it.each([
  ['public."Orders"', "public.Orders"],
  ['"Public".orders', "Public.orders"],
])("keeps PostgreSQL previews for %s and public.orders separate as metadata loads", async (quoted, name) => {
  const sql = `SELECT * FROM ${quoted}; SELECT * FROM public.orders`;
  const quotedPos = sql.indexOf(quoted) + quoted.lastIndexOf(".") + 2;
  const { lookup, openFromMenu } = await mountEditor(sql, "postgres");
  const columns = vi.mocked(loadObjectMetadataFacet);
  columns.mockResolvedValueOnce({ value: [{ name: "quoted_id", data_type: "int" }], cacheStatus: "memory" });
  lookup.mockReturnValue([]);
  await openFromMenu(quotedPos);
  const original = document.querySelector<HTMLElement>("[data-structure-peek-panel]")!;
  expect(original.getAttribute("aria-label")).toBe(`表结构：${name}`);

  columns.mockResolvedValueOnce({ value: [{ name: "order_id", data_type: "int" }], cacheStatus: "memory" });
  lookup.mockReturnValue([{ name: "orders", schema: "public", comment: "客户订单" }]);
  await openFromMenu(sql.lastIndexOf("orders") + 1);
  expect(original.getAttribute("aria-label")).toBe(`表结构：${name}`);
  expect(original.querySelector('[data-structure-peek-cell="name"]')?.textContent?.trim()).toBe("quoted_id");
  const other = document.querySelector<HTMLElement>('[data-structure-peek-panel][aria-label="表结构：public.orders — 客户订单"]')!;
  expect(other.querySelector('[data-structure-peek-cell="name"]')?.textContent?.trim()).toBe("order_id");

  // Only public.orders is cached. The quoted target must still activate its own panel.
  await openFromMenu(quotedPos);
  expect(document.querySelectorAll("[data-structure-peek-panel]")).toHaveLength(2);
  expect(Number(original.style.zIndex)).toBeGreaterThan(Number(other.style.zIndex));
  expect(columns.mock.calls.map(([request]) => `${request.schema}.${request.tableName}`)).toEqual([name, "public.orders"]);
});

it.each(["oracle", "snowflake"] as const)("keeps quoted lowercase names distinct from folded uppercase names in %s", async (databaseType) => {
  const sql = 'SELECT * FROM "orders"; SELECT * FROM orders';
  const { lookup, openFromMenu } = await mountEditor(sql, databaseType);
  lookup.mockReturnValue([{ name: "ORDERS", comment: "客户订单" }]);
  await openFromMenu(sql.indexOf("orders") + 1);
  await openFromMenu(sql.lastIndexOf("orders") + 1);
  const panels = document.querySelectorAll("[data-structure-peek-panel]");
  expect(Array.from(panels, (panel) => panel.getAttribute("aria-label"))).toEqual(["表结构：orders", "表结构：ORDERS — 客户订单"]);
  expect(vi.mocked(loadObjectMetadataFacet).mock.calls.map(([request]) => request.tableName)).toEqual(["orders", "ORDERS"]);
});

it("picks up the comment when a case-insensitive lookup supplies the stored spelling on reopen", async () => {
  const sql = "SELECT * FROM orders";
  const { lookup, openFromMenu } = await mountEditor(sql, "mysql");
  const pos = sql.indexOf("orders") + 1;
  lookup.mockReturnValue([]);
  await openFromMenu(pos);
  lookup.mockReturnValue([{ name: "Orders", comment: "客户订单" }]);
  await openFromMenu(pos);
  const panels = document.querySelectorAll("[data-structure-peek-panel]");
  expect(panels).toHaveLength(1);
  expect(panels[0]!.getAttribute("aria-label")).toContain("客户订单");
  expect(loadObjectMetadataFacet).toHaveBeenCalledTimes(1);
});

it("does not replace the comment on a case-insensitive panel match with a different resolved name", async () => {
  const sql = "SELECT * FROM Orders; SELECT * FROM orders";
  const { lookup, openFromMenu } = await mountEditor(sql, "mysql");
  lookup.mockReturnValue([{ name: "Orders", comment: "原表" }]);
  await openFromMenu(sql.indexOf("Orders") + 1);
  lookup.mockReturnValue([{ name: "orders", comment: "另一张表" }]);
  await openFromMenu(sql.indexOf("orders") + 1);
  const panels = document.querySelectorAll("[data-structure-peek-panel]");
  expect(panels).toHaveLength(1);
  expect(panels[0]!.getAttribute("aria-label")).toBe("表结构：Orders — 原表");
});

it.each(["menu", "pin"])("retains a loaded comment when reopening the same %s preview without metadata", async (entry) => {
  const sql = "SELECT * FROM orders";
  const { lookup, setupHover, view, openFromMenu } = await mountEditor(sql, "mysql");
  const metadata = vi.mocked(loadObjectMetadataFacet);
  const pos = sql.indexOf("orders") + 1;
  const open = async (comment?: string) => {
    const table = { name: "orders", database: "shop", comment };
    if (entry === "pin") {
      setupHover.mock.calls[0]![0].metadata.cachedTables = [table];
      const result = setupHover.mock.results[0]!;
      if (result.type !== "return") throw new Error("Hover setup failed");
      const callsBeforeHover = metadata.mock.calls.length;
      const tooltip = await result.value.resolveSqlHoverTooltip(view, pos);
      const content = tooltip!.create();
      expect(metadata.mock.calls.slice(callsBeforeHover).map(([, facet]) => facet)).toEqual(["columns"]);
      const callsBeforePin = metadata.mock.calls.length;
      content.dom.querySelector<HTMLButtonElement>('button[aria-label="固定表结构预览"]')!.click();
      content.destroy?.();
      await nextTick();
      expect(metadata).toHaveBeenCalledTimes(callsBeforePin);
    } else {
      lookup.mockReturnValue([table]);
      await openFromMenu(pos);
    }
    const panels = document.querySelectorAll("[data-structure-peek-panel]");
    expect(panels).toHaveLength(1);
    return panels[0]!.getAttribute("aria-label");
  };

  expect(await open("客户订单")).toBe("表结构：orders — 客户订单");
  expect(await open()).toBe("表结构：orders — 客户订单");
  expect(await open("  ")).toBe("表结构：orders — 客户订单");
  expect(await open("已归档订单")).toBe("表结构：orders — 已归档订单");
  if (entry === "menu") expect(metadata.mock.calls.map(([, facet]) => facet)).toEqual(["columns"]);

  document.querySelector<HTMLButtonElement>('[data-structure-peek-panel] button[aria-label="关闭"]')!.click();
  await nextTick();
  expect(await open()).toBe("表结构：orders");
});

it("shows the visible MySQL DECLARE expression locally without looking up a table", async () => {
  const sql = "CREATE PROCEDURE p() BEGIN DECLARE v_ids JSON DEFAULT (JSON_ARRAY(7, 8)); SELECT JSON_LENGTH(v_ids); END";
  const { lookup, setupHover, view } = await mountEditor(sql, "mysql");
  const result = setupHover.mock.results[0]!;
  if (result.type !== "return") throw new Error("Hover setup failed");
  lookup.mockClear();
  const pos = sql.lastIndexOf("v_ids");
  const tooltip = await result.value.resolveSqlHoverTooltip(view, pos + 1);
  expect(tooltip).toMatchObject({ pos, end: pos + 5 });
  expect(tooltip!.create().dom.textContent).toContain("DECLARE v_ids JSON DEFAULT (JSON_ARRAY(7, 8))");
  expect(lookup).not.toHaveBeenCalled();
  expect(loadObjectMetadataFacet).not.toHaveBeenCalled();
});

it("recognizes an unquoted MySQL count variable without treating COUNT() as its reference", async () => {
  const sql = "CREATE PROCEDURE p() BEGIN DECLARE count INT DEFAULT 5; SELECT count, COUNT(*) FROM orders; END";
  const { setupHover, view, lookup } = await mountEditor(sql, "mysql");
  const result = setupHover.mock.results[0]!;
  if (result.type !== "return") throw new Error("Hover setup failed");
  lookup.mockClear();
  const tooltip = await result.value.resolveSqlHoverTooltip(view, sql.lastIndexOf("count") + 1);
  expect(tooltip?.create().dom.textContent).toContain("DECLARE count INT DEFAULT 5");
  expect(await result.value.resolveSqlHoverTooltip(view, sql.indexOf("COUNT(") + 1)).toBeNull();
  expect(lookup).not.toHaveBeenCalled();
});
