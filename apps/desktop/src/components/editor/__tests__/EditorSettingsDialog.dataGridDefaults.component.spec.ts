// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

// 重置设置草稿无需加载连接和查询会话。
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [] }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tabs: [] }) }));

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  loadAiConfigs: async () => [],
  loadAiConfig: async () => null,
  loadAiChatSelection: async () => null,
  loadDesktopSettings: async () => null,
  loadMcpGlobalPolicy: async () => ({}),
}));

it("resets automatic full text loading from both the data tab and the global reset", async () => {
  const tab = ref("data");
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: tab.value }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  const toggle = () => host.querySelector<HTMLElement>("#data-grid-auto-load-table-text")!;
  const button = (key: string) => Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.trim() === key)!;
  try {
    app.mount(host);
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-checked")).toBe("false"));
    for (const scope of ["data", "about"]) {
      toggle().click();
      await nextTick();
      expect(toggle().getAttribute("aria-checked")).toBe("true");
      tab.value = scope;
      await nextTick();
      button(scope === "data" ? "settings.resetDefaults" : "settings.resetAllDefaults").click();
      tab.value = "data";
      await nextTick();
      expect(toggle().getAttribute("aria-checked")).toBe("false");
    }
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
  }
});
