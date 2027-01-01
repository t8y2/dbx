// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { loadDesktopSettings } from "@/lib/backend/api";
import { DEFAULT_DESKTOP_SETTINGS } from "@/stores/settingsStore";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

// 设置页初始化只使用本地草稿，不访问桌面服务或同步账户。
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [] }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tabs: [] }) }));
vi.mock("@/lib/backend/api", () => ({
  listPlugins: async () => [],
  loadAiConfigs: async () => [],
  loadAiConfig: async () => null,
  loadAiProviderConfigs: async () => ({}),
  loadAiChatSelection: async () => null,
  loadDesktopSettings: vi.fn(async () => null),
  loadHistoryRetentionLimit: async () => 1000,
  loadMcpHistoryRetentionLimit: async () => 1000,
  saveHistoryRetentionLimit: vi.fn(),
  saveMcpHistoryRetentionLimit: vi.fn(),
  loadMcpGlobalPolicy: async () => ({}),
  loadMcpAccessPolicy: async () => null,
  loadMcpHttpServerSettings: async () => ({ host: "", path: "", allowedHosts: [], allowedOrigins: [] }),
  mcpHttpServerStatus: async () => ({}),
  loadWebMcpHttpStatus: async () => ({ enabled: false, allowedHosts: [], allowedOrigins: [] }),
  webdavSyncSecretsStatus: async () => ({ enabled: false, hasSavedPassphrase: false }),
  snippetTokenStatus: async () => ({ hasSavedToken: false }),
  snippetPassphraseStatus: async () => ({ hasSavedPassphrase: false }),
  snippetSyncSettings: async () => ({}),
}));

const generalDefaults = {
  "minimize-to-tray-on-start": DEFAULT_DESKTOP_SETTINGS.minimize_to_tray_on_start,
  "show-tray-icon": DEFAULT_DESKTOP_SETTINGS.show_tray_icon,
  "quit-on-close": DEFAULT_DESKTOP_SETTINGS.quit_on_close,
  "debug-logging-enabled": DEFAULT_DESKTOP_SETTINGS.debug_logging_enabled,
};

async function withSettings(test: (host: HTMLElement) => Promise<void>) {
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: "general" }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  try {
    app.mount(host);
    // 等待桌面设置回填结束，避免初始化覆盖用户刚切换的开关。
    await vi.waitFor(() => expect(loadDesktopSettings).toHaveResolved());
    await test(host);
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.mocked(loadDesktopSettings).mockClear();
  }
}

function button(host: HTMLElement, key: string) {
  return Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.trim() === key);
}

async function clickButton(host: HTMLElement, key: string) {
  button(host, key)!.click();
  await nextTick();
}

async function editGeneral(host: HTMLElement) {
  // 关闭托盘图标后，启动时最小化开关会被禁用，需先修改它的草稿。
  for (const id of Object.keys(generalDefaults)) {
    host.querySelector<HTMLButtonElement>(`#${id}`)!.click();
    await nextTick();
  }
}

function expectGeneral(host: HTMLElement, state: "edited" | "default") {
  for (const [id, value] of Object.entries(generalDefaults)) {
    expect(host.querySelector(`#${id}`)?.getAttribute("aria-checked"), id).toBe(String(state === "default" ? value : !value));
  }
}

async function editTitle(host: HTMLElement) {
  const title = host.querySelector<HTMLInputElement>("#main-window-title")!;
  title.value = "Local profile";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
}

it("keeps tray, startup, close and debug logging drafts when resetting appearance", async () => {
  vi.stubGlobal("__TAURI__", {});
  await withSettings(async (host) => {
    expectGeneral(host, "default");
    expect(button(host, "settings.apply")!.disabled).toBe(true);
    await editGeneral(host);
    expectGeneral(host, "edited");
    await clickButton(host, "settings.appearanceTab");
    await editTitle(host);
    await clickButton(host, "settings.resetDefaults");
    expect(host.querySelector<HTMLInputElement>("#main-window-title")!.value).toBe("");
    await clickButton(host, "settings.generalTab");
    expectGeneral(host, "edited");
    expect(host.querySelector<HTMLButtonElement>("#minimize-to-tray-on-start")!.disabled).toBe(true);
    expect(button(host, "settings.apply")!.disabled).toBe(false);
    await clickButton(host, "settings.resetDefaults");
    expectGeneral(host, "default");
    expect(button(host, "settings.apply")!.disabled).toBe(true);
  });
});

it("resets only general switches and keeps an unapplied appearance draft", async () => {
  vi.stubGlobal("__TAURI__", {});
  await withSettings(async (host) => {
    await clickButton(host, "settings.appearanceTab");
    await editTitle(host);
    await clickButton(host, "settings.generalTab");
    await editGeneral(host);
    expectGeneral(host, "edited");
    await clickButton(host, "settings.resetDefaults");
    expectGeneral(host, "default");
    expect(host.querySelector<HTMLButtonElement>("#minimize-to-tray-on-start")!.disabled).toBe(false);
    expect(button(host, "settings.apply")!.disabled).toBe(false);
    await clickButton(host, "settings.appearanceTab");
    expect(host.querySelector<HTMLInputElement>("#main-window-title")!.value).toBe("Local profile");
  });
});

it("keeps transfer available without desktop switches or a general reset button on web", async () => {
  await withSettings(async (host) => {
    expect(host.querySelector('[data-settings-search-id="general-transfer"]')).not.toBeNull();
    for (const id of Object.keys(generalDefaults)) {
      expect(host.querySelector(`#${id}`)).toBeNull();
    }
    expect(button(host, "settings.resetDefaults")).toBeUndefined();
    expect(button(host, "settings.apply")).toBeDefined();
    await clickButton(host, "settings.appearanceTab");
    expect(button(host, "settings.resetDefaults")).toBeDefined();
  });
});
