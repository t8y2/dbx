// @vitest-environment happy-dom
import { it, expect, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import type { PluginCenterFocus } from "@/lib/plugins/pluginCenterNavigation";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { TooltipProvider } from "reka-ui";
import Center from "./PluginContributionsPanel.vue";
const { catalog, toast, repositories, save, installed } = vi.hoisted(() => ({ installed: vi.fn(async (): Promise<unknown[]> => []), catalog: vi.fn(), toast: vi.fn(), repositories: vi.fn(async (): Promise<unknown[]> => []), save: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  listPlugins: installed,
  listPluginTrustedKeys: async () => [],
  listPluginRepositories: repositories,
  savePluginRepository: save,
  fetchPluginMarketplaceCatalogs: catalog,
}));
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

it.each(["overlap", "offline", "unmount"])("isolates catalog completion from installed navigation during %s", async (scenario) => {
  let rejectStartup!: (reason: Error) => void;
  catalog
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStartup = reject;
        }),
    )
    .mockResolvedValue([]);
  const repo = { id: "test", name: "Test", enabled: true, managed: false, catalogUrl: "https://example.invalid/catalog", kind: "custom" };
  repositories.mockResolvedValueOnce([repo]);
  installed.mockResolvedValueOnce([{ manifest: { id: "sample", name: "Sample", version: "1.0.0", permissions: [], drivers: [], contributions: [] }, compatibility: { compatible: true } }]);
  save.mockResolvedValue([{ ...repo, enabled: false }]);
  toast.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json([])),
  );
  const target = document.createElement("div");
  document.body.append(target);
  const focus = ref<PluginCenterFocus>({});
  const app = createApp({ render: () => h(TooltipProvider, {}, { default: () => h(Center, { focusTarget: focus.value }) }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": {} }, missingWarn: false, fallbackWarn: false }));
  let mounted = true;
  try {
    app.mount(target);
    await vi.waitFor(() => expect(catalog).toHaveBeenCalledOnce());
    if (scenario === "overlap") {
      // Changing repositories starts a second refresh even if the initial catalog is pending.
      focus.value = { section: "settings" };
      const disable = () => Array.from(target.querySelectorAll("button")).find((b) => b.textContent?.trim() === "pluginPlatform.disable");
      await vi.waitFor(() => expect(disable()?.disabled).toBe(false));
      disable()!.click();
      await vi.waitFor(() => expect(catalog).toHaveBeenCalledTimes(2));
      focus.value = {};
      await nextTick();
    }
    if (scenario === "unmount") {
      app.unmount();
      mounted = false;
    }
    rejectStartup(new Error("offline catalog"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (scenario === "offline") {
      expect(toast).toHaveBeenCalledWith("offline catalog", 5000);
      expect(target.textContent).toContain("Sample");
      expect(target.textContent).toContain("pluginPlatform.updateCheckUnavailable");
      expect(target.querySelectorAll('[role="tab"]')[1]?.getAttribute("data-state")).toBe("active");
      target.querySelector<HTMLButtonElement>('button[aria-label="pluginPlatform.refresh"]')!.click();
      await vi.waitFor(() => expect(catalog).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(target.textContent).not.toContain("pluginPlatform.updateCheckUnavailable"));
    } else {
      expect(toast).not.toHaveBeenCalledWith("offline catalog", 5000);
      expect(target.textContent).not.toContain("pluginPlatform.updateCheckUnavailable");
    }
  } finally {
    if (mounted) app.unmount();
    target.remove();
    vi.unstubAllGlobals();
  }
});
