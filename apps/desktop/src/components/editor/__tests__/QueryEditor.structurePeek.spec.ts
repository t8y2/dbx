// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { expect, it, vi } from "vitest";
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

it.each(["menu", "pin"])("retains a loaded comment when reopening the same %s preview without metadata", async (entry) => {
  const sql = "SELECT * FROM orders";
  const pinia = createPinia();
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  const lookup = vi.spyOn(useConnectionStore(pinia), "lookupLocalCompletionTables");
  const setupHover = vi.spyOn(hover, "useQueryEditorHover");
  vi.spyOn(ddlCache, "loadObjectDdl").mockResolvedValue({ ddl: "CREATE TABLE orders (id int)", cacheStatus: "memory" });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(QueryEditor, { modelValue: sql, tabId: "peek", connectionId: "c", database: "shop", databaseType: "mysql", dialect: "mysql", autoFocus: false }));
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zh as DefineLocaleMessage }, missingWarn: false, fallbackWarn: false }));
  try {
    app.mount(host);
    await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull());
    const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    const pos = sql.indexOf("orders") + 1;
    vi.spyOn(view, "posAtCoords").mockReturnValue(pos);
    const open = async (comment?: string) => {
      const table = { name: "orders", database: "shop", comment };
      if (entry === "pin") {
        setupHover.mock.calls[0]![0].metadata.cachedTables = [table];
        const result = setupHover.mock.results[0]!;
        if (result.type !== "return") throw new Error("Hover setup failed");
        const tooltip = await result.value.resolveSqlHoverTooltip(view, pos);
        const content = tooltip!.create();
        content.dom.querySelector<HTMLButtonElement>('button[aria-label="固定表结构预览"]')!.click();
        content.destroy?.();
      } else {
        lookup.mockReturnValue([table]);
        host.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
        await nextTick();
        document.querySelector<HTMLElement>('[data-menu-action="editor.object.peek-table-structure"]')!.click();
      }
      await nextTick();
      const panels = document.querySelectorAll("[data-structure-peek-panel]");
      expect(panels).toHaveLength(1);
      return panels[0]!.getAttribute("aria-label");
    };

    expect(await open("客户订单")).toBe("表结构：orders — 客户订单");
    expect(await open()).toBe("表结构：orders — 客户订单");
    expect(await open("  ")).toBe("表结构：orders — 客户订单");
    expect(await open("已归档订单")).toBe("表结构：orders — 已归档订单");
    expect(vi.mocked(loadObjectMetadataFacet).mock.calls.map(([, facet]) => facet)).toEqual(entry === "menu" ? ["columns"] : []);

    document.querySelector<HTMLButtonElement>('[data-structure-peek-panel] button[aria-label="关闭"]')!.click();
    await nextTick();
    expect(await open()).toBe("表结构：orders");
  } finally {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  }
});
