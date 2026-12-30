// @vitest-environment happy-dom
import { it, expect, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import type { PluginCenterFocus } from "@/lib/plugins/pluginCenterNavigation";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { TooltipProvider } from "reka-ui";
import Center from "./PluginContributionsPanel.vue";
const catalog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/backend/api")>()), listPlugins: async () => [], listPluginTrustedKeys: async () => [], listPluginRepositories: async () => [], fetchPluginMarketplaceCatalogs: catalog }));
it.each([
  [null, 1],
  [{ pluginId: "mock.missing" }, 0],
  [{ section: "settings" as const }, 2],
] as const)("resolves %j without waiting for the catalog", async (focusTarget, expected) => {
  let finish!: () => void;
  catalog.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve([]);
      }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([])),
  );
  const target = document.createElement("div");
  document.body.appendChild(target);
  const focus = ref<PluginCenterFocus | null>(focusTarget);
  const app = createApp({ render: () => h(TooltipProvider, {}, { default: () => h(Center, { focusTarget: focus.value }) }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": {} }, missingWarn: false, fallbackWarn: false }));
  try {
    app.mount(target);
    await vi.waitFor(() => expect(catalog).toHaveBeenCalled());
    const tabs = target.querySelectorAll<HTMLElement>('[role="tab"]');
    expect(tabs[expected]?.getAttribute("data-state")).toBe("active");
    if (!focusTarget) {
      // Already mounted, empty registry, catalog still pending.
      focus.value = { pluginId: "mock.new" };
      await nextTick();
      expect(tabs[0]?.getAttribute("data-state")).toBe("active");
      await vi.waitFor(() => expect(target.querySelector<HTMLInputElement>("[data-plugin-marketplace-search]")?.value).toBe("mock.new"));
      focus.value = { section: "settings" };
      await nextTick();
      expect(tabs[2]?.getAttribute("data-state")).toBe("active");
    }
    finish();
    await Promise.resolve();
    await nextTick();
    expect(tabs[focusTarget ? expected : 2]?.getAttribute("data-state")).toBe("active");
  } finally {
    app.unmount();
    target.remove();
    vi.unstubAllGlobals();
  }
});
