// @vitest-environment happy-dom

import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { setLocale } from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import EditorSettingsDialog from "@/components/editor/EditorSettingsDialog.vue";
import type { AiConfigItem, DiscoveredCodexRuntime } from "@/types/ai";

const backend = vi.hoisted(() => ({
  configs: [] as AiConfigItem[],
  runtimes: [] as DiscoveredCodexRuntime[],
  discoverCalls: 0,
}));

vi.mock("@/lib/backend/tauriRuntime", () => ({
  isTauriRuntime: () => true,
}));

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
    loadAiConfigs: async () => backend.configs,
    loadAiConfig: async () => null,
    loadAiProviderConfigs: async () => ({}),
    loadAiChatSelection: async () => null,
    loadPromptTemplates: async () => [],
    getAiGlobalCustomInstructions: async () => "",
    loadMaxAgentTurns: async () => 20,
    loadMaxRetries: async () => 3,
    checkMcpServerStatus: async () => ({
      installed: true,
      installation_source: "native",
      npm_available: true,
      npm_installed: false,
      node_path: null,
      node_version: null,
      current_version: "1.0.0",
      latest_version: "1.0.0",
      update_available: false,
      bin_path: String.raw`C:\Users\Alice\.dbx\bin\dbx-mcp.exe`,
      native_bin_path: String.raw`C:\Users\Alice\.dbx\bin\dbx-mcp.exe`,
      script_path: null,
      data_dir: null,
      install_command: "",
      update_command: "",
      uninstall_command: "",
      error: null,
    }),
    aiDiscoverCodexRuntimes: async () => {
      backend.discoverCalls += 1;
      return backend.runtimes;
    },
    webdavSyncSecretsStatus: async () => ({}),
    snippetSavedTokenStatus: async () => ({}),
    snippetSyncSettings: async () => ({}),
  };
});

let app: App | undefined;
let host: HTMLElement;

const desktopRuntime: DiscoveredCodexRuntime = {
  path: String.raw`C:\Users\Alice\AppData\Local\OpenAI\Codex\bin\abc123\codex.exe`,
  source: "desktop-app",
  label: "ChatGPT / Codex Desktop",
  recommended: true,
};

const wslRuntime: DiscoveredCodexRuntime = {
  path: "wsl://Ubuntu-24.04/home/alice/.nvm/versions/node/v22.14.0/bin/codex",
  source: "wsl",
  label: "WSL2 (Ubuntu-24.04)",
  distro: "Ubuntu-24.04",
  isDefaultDistro: true,
};

async function settle() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

beforeEach(async () => {
  backend.configs = [
    {
      id: "cfg-codex-16807",
      name: "Codex 本地",
      provider: "codex-cli",
      apiKey: "",
      authMethod: "bearer",
      endpoint: "",
      model: "default",
      apiStyle: "completions",
      codexCliPath: undefined,
    },
  ];
  backend.runtimes = [desktopRuntime, wslRuntime];
  backend.discoverCalls = 0;
  localStorage.clear();
  await setLocale("zh-CN");
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  document.body.innerHTML = "";
  app = undefined;
});

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === text);
}

async function openCodexEditForm() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSettingsStore();
  await store.initEditorSettings();
  await store.initDesktopSettings();
  await store.reloadAiConfigs();
  host = document.createElement("div");
  document.body.append(host);
  const dialogProps = reactive({ open: false, initialTab: "ai" });
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(EditorSettingsDialog, {
          variant: "page",
          ...dialogProps,
          "onUpdate:open": (value: boolean) => {
            dialogProps.open = value;
          },
        }),
    }),
  );
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  await settle();
  dialogProps.open = true;
  await settle();

  buttonWithText("编辑")?.click();
  await settle();
}

describe("Codex runtime auto-discovery in AI settings (#16807)", () => {
  it("lists Windows ChatGPT/Codex Desktop and WSL2 runtimes and applies selection in one click", async () => {
    await openCodexEditForm();

    const panel = host.querySelector("[data-testid='codex-discovered-runtimes']") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(backend.discoverCalls).toBe(1);
    expect(panel.textContent).toContain("ChatGPT / Codex 桌面端");
    expect(panel.textContent).toContain("推荐");
    expect(panel.textContent).toContain("WSL2 · Ubuntu-24.04");
    expect(panel.textContent).toContain("默认发行版");
    expect(panel.textContent).toContain(desktopRuntime.path);
    expect(panel.textContent).toContain(wslRuntime.path);

    const cliPathInput = host.querySelector("input[placeholder='codex']") as HTMLInputElement;
    expect(cliPathInput).toBeTruthy();
    expect(cliPathInput.value).toBe("");

    // Select Desktop app runtime
    const useButtons = [...panel.querySelectorAll("button")].filter((btn) => btn.textContent?.trim() === "使用");
    expect(useButtons).toHaveLength(2);
    useButtons[0]!.click();
    await settle();
    expect(cliPathInput.value).toBe(desktopRuntime.path);
    expect(panel.textContent).toContain("已选择");

    // Switch to WSL2 runtime
    const remainingUse = [...panel.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "使用");
    remainingUse?.click();
    await settle();
    expect(cliPathInput.value).toBe(wslRuntime.path);

    // Clear back to auto mode
    const autoButton = [...panel.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "恢复自动");
    autoButton?.click();
    await settle();
    expect(cliPathInput.value).toBe("");

    // Refresh triggers another discovery probe
    const refreshButton = [...panel.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "重新检测");
    refreshButton?.click();
    await settle();
    expect(backend.discoverCalls).toBe(2);
  });

  it("shows an inline validation error for malformed wsl:// targets", async () => {
    await openCodexEditForm();

    const cliPathInput = host.querySelector("input[placeholder='codex']") as HTMLInputElement;
    cliPathInput.value = "wsl://-bad/codex";
    cliPathInput.dispatchEvent(new Event("input"));
    await settle();

    expect(host.textContent).toContain("WSL2 Codex 目标格式无效");
  });
});
