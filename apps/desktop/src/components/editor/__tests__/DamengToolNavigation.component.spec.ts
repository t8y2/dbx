// @vitest-environment happy-dom
import { createApp, h } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

vi.mock("@/lib/backend/api", async (load) => ({
  ...(await load<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  loadAiConfigs: async () => [],
  loadAiConfig: async () => null,
  loadAiChatSelection: async () => null,
  loadDesktopSettings: async () => null,
  loadMcpGlobalPolicy: async () => ({}),
}));

vi.mock("@/lib/backend/tauriRuntime", async (load) => ({ ...(await load<typeof import("@/lib/backend/tauriRuntime")>()), isTauriRuntime: () => true }));
it("scrolls the mounted desktop settings page to the Dameng tool directory", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: "data", initialSection: "data-dameng-client-bin-dir" }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  try {
    app.mount(host);
    await vi.waitFor(
      () => {
        const target = host.querySelector('[data-settings-search-id="data-dameng-client-bin-dir"]');
        expect(target?.querySelector("#dameng-client-bin-dir")).toBeTruthy();
        expect(scrolled.mock.contexts.some((node) => target?.contains(node as HTMLElement))).toBe(true);
      },
      { timeout: 5000 },
    );
  } finally {
    app.unmount();
    host.remove();
    scrolled.mockRestore();
  }
});
