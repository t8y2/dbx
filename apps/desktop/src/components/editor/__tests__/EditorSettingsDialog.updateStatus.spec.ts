// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadEditorSettings: async () => ({ completionAutoActivationDelayMs: 500 }),
    saveEditorSettings: async () => undefined,
    loadHistoryRetentionLimit: async () => 5000,
    loadMcpHistoryRetentionLimit: async () => 5000,
    loadMcpGlobalPolicy: async () => null,
    loadDesktopSettings: async () => null,
    loadAiConfigs: async () => [],
    loadAiConfig: async () => null,
    loadAiProviderConfigs: async () => ({}),
    loadAiChatSelection: async () => null,
    webdavSyncSecretsStatus: async () => ({}),
    snippetSavedTokenStatus: async () => ({}),
    snippetSyncSettings: async () => ({}),
    getAppSupportInfo: async () => {
      throw new Error("unavailable in tests");
    },
    listInstalledAgentsLocal: async () => [],
    checkMcpServerStatus: async () => {
      throw new Error("unavailable in tests");
    },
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
  localStorage.clear();
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  document.body.innerHTML = "";
  app = undefined;
});

type AppUpdateProps = { appUpdateAvailable?: boolean; appUpdateVersion?: string };

async function mountUpdateSettings(props: AppUpdateProps = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSettingsStore();
  await store.initEditorSettings();
  await store.initDesktopSettings();
  host = document.createElement("div");
  document.body.append(host);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(TooltipProvider, () =>
          h(EditorSettingsDialog, {
            variant: "page",
            open: true,
            initialTab: "updates",
            "onUpdate:open": () => undefined,
            ...props,
          }),
        ),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await settle();
  return { store };
}

/** The DBX tile in the update-status grid (its first row is the client label). */
async function dbxTileText(): Promise<string> {
  const label = i18n.global.t("settings.updateClient");
  const tile = Array.from(host.querySelectorAll<HTMLElement>("button")).find((button) => button.querySelector(".font-medium")?.textContent?.trim() === label);
  expect(tile, label).toBeTruthy();
  tile!.focus();
  await settle();
  const hint = document.getElementById(tile!.getAttribute("aria-describedby") ?? "");
  return [tile!.textContent, hint?.textContent].join(" ").replace(/\s+/g, " ").trim();
}

describe("DBX update status tile (#16630)", () => {
  it("does not claim up to date before any check result exists", async () => {
    // 报者场景：更新日志已经列出 0.6.78，但这一次检查没有任何结果。
    // 旧实现把“没有结果”直接渲染成“已是最新”。
    await mountUpdateSettings();

    expect(await dbxTileText()).not.toContain(i18n.global.t("settings.upToDate"));
  });

  it("shows the offered version when a check found a newer release", async () => {
    await mountUpdateSettings({ appUpdateAvailable: true, appUpdateVersion: "0.6.78" });

    expect(await dbxTileText()).toContain("0.6.78");
  });

  it("keeps saying up to date once a finished check found nothing newer", async () => {
    await mountUpdateSettings({ appUpdateAvailable: false, appUpdateVersion: "0.6.77" });

    expect(await dbxTileText()).toContain(i18n.global.t("settings.upToDate"));
  });

  it("names the ignored version instead of claiming up to date", async () => {
    const { store } = await mountUpdateSettings({ appUpdateAvailable: false, appUpdateVersion: "0.6.78" });
    store.editorSettings.ignoredUpdateVersion = "0.6.78";
    await settle();

    expect(await dbxTileText()).toContain(i18n.global.t("updates.versionIgnored", { version: "0.6.78" }));
    expect(await dbxTileText()).not.toContain(i18n.global.t("settings.upToDate"));
  });
});
