// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

const backend = vi.hoisted(() => ({ saved: null as unknown, saves: vi.fn() }));

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadEditorSettings: async () => backend.saved,
    saveEditorSettings: async (value: unknown) => {
      backend.saved = structuredClone(value);
      backend.saves(value);
    },
    loadHistoryRetentionLimit: async () => 5000,
    loadMcpHistoryRetentionLimit: async () => 5000,
    loadMcpGlobalPolicy: async () => null,
    loadWebMcpHttpStatus: async () => ({ enabled: false, allowedHosts: [], allowedOrigins: [] }),
    loadDesktopSettings: async () => null,
    saveDesktopSettings: async () => undefined,
    loadAiConfigs: async () => [],
    loadAiConfig: async () => null,
    loadAiProviderConfigs: async () => ({}),
    loadAiChatSelection: async () => null,
    webdavSyncSecretsStatus: async () => ({}),
    snippetTokenStatus: async () => ({ hasSavedToken: false }),
    snippetPassphraseStatus: async () => ({ hasSavedPassphrase: false }),
    snippetSyncSettings: async () => ({}),
    listPlugins: async () => [],
  };
});

let app: App | undefined;
let host: HTMLElement;

async function settle() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(() => {
  backend.saved = null;
  backend.saves.mockClear();
  localStorage.clear();
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  document.body.innerHTML = "";
});

async function mountPage(initialTab: "editor" | "appearance" = "editor", theme = initialTab === "appearance" ? "settings.appearanceThemeFonts" : undefined) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSettingsStore();
  await store.initEditorSettings();
  await store.initDesktopSettings();
  backend.saves.mockClear();
  const page = ref<{ requestClose(): void; applySettingsFromShortcut(): Promise<void> } | null>(null);
  const open = ref(true);
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(
    defineComponent({
      setup: () => () =>
        open.value
          ? h(EditorSettingsDialog, {
              ref: page,
              variant: "page",
              open: true,
              initialTab,
              "onUpdate:open": (value: boolean) => {
                open.value = value;
              },
            })
          : null,
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await settle();
  if (theme) {
    const themeTab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((item) => item.textContent?.trim() === i18n.global.t(theme));
    expect(themeTab).toBeDefined();
    themeTab!.focus();
    await settle();
    expect(themeTab!.getAttribute("aria-selected")).toBe("true");
  }
  const changeFontSize = async () => {
    const input = host.querySelector<HTMLInputElement>('[data-settings-search-id="appearance-typography-code"] input[type="number"]')!;
    input.value = "19";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
  };
  return { page, open, store, changeFontSize };
}

describe("Ctrl+S on the settings page (exposed apply entrypoint)", () => {
  // The shortcut means "save", not "save and quit": App.vue routes Ctrl+S here
  // while the settings page owns the window, so a dirty draft must be persisted
  // without closing the page (#13020).
  it("persists a dirty draft without closing the page", async () => {
    const { page, open, store, changeFontSize } = await mountPage("appearance");
    const originalFontSize = store.editorSettings.fontSize;
    expect(originalFontSize).not.toBe(19);
    await changeFontSize();

    await page.value!.applySettingsFromShortcut();
    await settle();

    expect(store.editorSettings.fontSize).toBe(19);
    expect(backend.saves).toHaveBeenCalled();
    expect(open.value).toBe(true);
    expect(host.querySelector<HTMLInputElement>('[data-settings-search-id="appearance-typography-code"] input[type="number"]')?.value).toBe("19");
  });

  it("resets one typography category without changing the others", async () => {
    const { page, store, changeFontSize } = await mountPage("appearance");
    await changeFontSize();
    const reading = host.querySelector<HTMLInputElement>('[data-settings-search-id="appearance-typography-reading"] input[type="number"]')!;
    reading.value = "17";
    reading.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const section = reading.closest("fieldset")!;
    section.querySelector<HTMLButtonElement>("button[aria-label]")!.click();
    await settle();
    await page.value!.applySettingsFromShortcut();
    await settle();
    expect(store.editorSettings).toMatchObject({ fontSize: 19, aiFontSize: 12, tableFontSize: 13, sidebarFontSize: 14 });
  });

  it("does nothing at all when there is no draft change", async () => {
    const { page, open } = await mountPage();

    await page.value!.applySettingsFromShortcut();
    await settle();

    expect(backend.saves).not.toHaveBeenCalled();
    expect(open.value).toBe(true);
  });
});

describe.each([
  { key: "showConnectionGroupPath" as const, toggleId: "editor-show-connection-group-path", defaultValue: false },
  { key: "batchColumnSelectionIncludeComments" as const, toggleId: "editor-batch-column-selection-include-comments", defaultValue: true },
])("$key setting", ({ key, toggleId, defaultValue }) => {
  it("applies both toggle values and reloads them when old settings have no field", async () => {
    backend.saved = {};
    const { store } = await mountPage("editor", key === "showConnectionGroupPath" ? "settings.editorThemeEditing" : "settings.editorThemeCompletion");
    const toggle = host.querySelector<HTMLButtonElement>(`#${toggleId}`)!;
    const apply = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === i18n.global.t("settings.apply"))!;

    expect(store.editorSettings[key]).toBe(defaultValue);
    expect(toggle.getAttribute("aria-checked")).toBe(String(defaultValue));
    expect(apply.disabled).toBe(true);

    for (const enabled of [!defaultValue, defaultValue]) {
      backend.saves.mockClear();
      toggle.click();
      await settle();
      expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
      expect(apply.disabled).toBe(false);
      expect(store.editorSettings[key]).toBe(!enabled);

      apply.click();
      await settle();
      expect(store.editorSettings[key]).toBe(enabled);
      expect(backend.saves).toHaveBeenCalledWith(expect.objectContaining({ [key]: enabled }));
      expect(apply.disabled).toBe(true);

      const reloadedStore = useSettingsStore(createPinia());
      await reloadedStore.initEditorSettings();
      expect(reloadedStore.editorSettings[key]).toBe(enabled);
    }
  });
});
