// @vitest-environment happy-dom
import { createApp, h, nextTick, ref } from "vue";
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

it("lets users reactivate compact headers while menu-only mode is active and preserves the previous preference", async () => {
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: "data" }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: { en: { settings: { hideColumnHeaderActions: "Use menu", compactColumnHeaderActionsConflict: "Enabling turns off {setting}" } } } }));
  const host = document.createElement("div");
  document.body.append(host);
  try {
    app.mount(host);
    const compact = () => host.querySelector<HTMLButtonElement>("#compact-column-header-actions")!;
    const hide = () => host.querySelector<HTMLButtonElement>("#hide-column-header-actions")!;
    const hint = () => document.getElementById(compact().getAttribute("aria-describedby")!)?.textContent?.trim();
    await vi.waitFor(() => expect(compact()?.getAttribute("aria-checked")).toBe("true"));
    compact().click();
    await nextTick();
    hide().click();
    await nextTick();
    expect(compact().disabled).toBe(false);
    expect(hint()).toBe("Enabling turns off Use menu");
    expect(compact().getAttribute("aria-checked")).toBe("false");
    compact().click();
    await nextTick();
    expect(hide().getAttribute("aria-checked")).toBe("false");
    expect(compact().getAttribute("aria-checked")).toBe("true");
    hide().click();
    await nextTick();
    expect(compact().getAttribute("aria-checked")).toBe("false");
    hide().click();
    await nextTick();
    expect(hint()).toBe("settings.compactColumnHeaderActionsDescription");
    expect(compact().disabled).toBe(false);
    expect(compact().getAttribute("aria-checked")).toBe("true");
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
  }
});
