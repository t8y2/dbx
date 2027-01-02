// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { setLocale } from "@/i18n";
import EditorSettingsDialog from "@/components/editor/EditorSettingsDialog.vue";
import type { SettingsSearchEntry } from "@/lib/settings/settingsSearch";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadEditorSettings: async () => null,
    saveEditorSettings: async () => undefined,
    loadHistoryRetentionLimit: async () => 5000,
    loadMcpHistoryRetentionLimit: async () => 5000,
    loadMcpGlobalPolicy: async () => null,
    loadDesktopSettings: async () => null,
    loadAiConfigs: async () => [],
    loadAiConfig: async () => null,
    loadAiProviderConfigs: async () => ({}),
    loadAiChatSelection: async () => null,
    loadPromptTemplates: async () => [],
    getAiGlobalCustomInstructions: async () => "",
    loadMaxAgentTurns: async () => 20,
    loadMaxRetries: async () => 3,
    webdavSyncSecretsStatus: async () => ({}),
    snippetSavedTokenStatus: async () => ({}),
    snippetSyncSettings: async () => ({}),
    loadWebSearchConfig: async () => null,
  };
});

let app: App | undefined;
let host: HTMLElement;

async function settle() {
  for (let i = 0; i < 14; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe("EditorSettingsDialog deep-link navigation", () => {
  beforeEach(async () => {
    localStorage.clear();
    await setLocale("zh-CN");
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    app?.unmount();
    host?.remove();
    document.body.innerHTML = "";
    app = undefined;
    vi.restoreAllMocks();
  });

  it("navigates directly to a setting item on initial mount without focusing the settings search input", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    host = document.createElement("div");
    document.body.append(host);

    const initialTab = ref("formatter");
    const initialSearchEntry = ref<SettingsSearchEntry | null>({
      id: "formatter-json",
      category: "formatter",
      title: "JSON",
      description: "",
      categoryLabel: "SQL 格式化",
      targetId: "formatter-json",
      route: { formatterMode: "json" },
    });
    const navigationRequestId = ref(1);

    app = createApp(
      defineComponent({
        setup: () => () =>
          h(EditorSettingsDialog, {
            variant: "page",
            open: true,
            initialTab: initialTab.value,
            initialSearchEntry: initialSearchEntry.value,
            navigationRequestId: navigationRequestId.value,
            "onUpdate:open": () => {},
          }),
      }),
    );
    app.use(pinia);
    app.use(i18n);
    app.mount(host);
    await settle();

    const searchInput = host.querySelector<HTMLInputElement>("[data-settings-global-search]");
    expect(document.activeElement).not.toBe(searchInput);
    const activeTabButton = host.querySelector<HTMLButtonElement>(".settings-category-button--active");
    expect(activeTabButton?.textContent?.trim()).toBe("SQL 格式化");
    const formatterJsonAnchor = host.querySelector<HTMLElement>('[data-settings-search-id="formatter-json"]');
    expect(formatterJsonAnchor).not.toBeNull();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();

    // Navigating to a shortcut setting while already mounted switches tab and pre-fills the shortcut filter.
    initialTab.value = "shortcuts";
    initialSearchEntry.value = {
      id: "shortcut-executeSql",
      category: "shortcuts",
      title: "执行 SQL",
      description: "",
      categoryLabel: "快捷键",
      targetId: "shortcuts",
      shortcutId: "executeSql",
    };
    navigationRequestId.value = 2;
    await settle();

    const activeShortcutTabButton = host.querySelector<HTMLButtonElement>(".settings-category-button--active");
    expect(activeShortcutTabButton?.textContent?.trim()).toBe("快捷键");
    const highlighted = host.querySelector(".settings-search-highlight-breathe");
    expect(highlighted).not.toBeNull();
  });
});
