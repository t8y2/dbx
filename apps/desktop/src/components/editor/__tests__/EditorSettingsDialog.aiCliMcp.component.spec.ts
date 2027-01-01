// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { expect, it, vi } from "vitest";
import { defaultWebSearchConfig } from "@/lib/ai/webSearchConfig";
import type { McpServerStatus } from "@/lib/backend/tauri";
import EditorSettingsDialog from "../EditorSettingsDialog.vue";

const api = vi.hoisted(() => ({
  checkMcpServerStatus: vi.fn<() => Promise<McpServerStatus>>(),
  installNativeMcpServer: vi.fn<(version?: string) => Promise<string>>(),
  installMcpServer: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => ({ connections: [] }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tabs: [] }) }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/backend/platform", () => ({ getPlatform: () => "windows", isWindows: () => true, isMacOS: () => false }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: async () => {} }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@/lib/backend/tauri", () => ({}));
vi.mock("@/lib/backend/api", () => ({
  ...api,
  checkMcpKeychainAccess: async () => "not_applicable",
  loadMcpGlobalPolicy: async () => ({}),
  loadMcpAccessPolicy: async () => null,
  loadMcpHttpServerSettings: async () => ({ host: "localhost", path: "/mcp", allowedHosts: [], allowedOrigins: [] }),
  mcpHttpServerStatus: async () => null,
  listPlugins: async () => [],
  loadAiConfigs: async () => [{ id: "cli", name: "CLI", provider: "codex-cli", model: "", isDefault: true }],
  loadAiChatSelection: async () => null,
  loadDesktopSettings: async () => null,
  loadPromptTemplates: async () => [],
  getAiGlobalCustomInstructions: async () => "",
  loadMaxAgentTurns: async () => 20,
  loadMaxRetries: async () => 3,
  loadWebSearchConfig: async () => defaultWebSearchConfig(),
  loadHistoryRetentionLimit: async () => 1000,
  saveHistoryRetentionLimit: vi.fn(),
  loadMcpHistoryRetentionLimit: async () => 1000,
  saveMcpHistoryRetentionLimit: vi.fn(),
  webdavPasswordStatus: async () => ({ hasSavedPassword: false }),
  webdavSyncSecretsStatus: async () => ({ enabled: false, hasSavedPassphrase: false }),
  s3SecretStatus: async () => ({ hasSavedSecret: false }),
  snippetTokenStatus: async () => ({ hasSavedToken: false }),
  snippetPassphraseStatus: async () => ({ hasSavedPassphrase: false }),
  snippetSyncSettings: async () => ({}),
}));

const missing: McpServerStatus = {
  windows_native_platform: "win32-x64",
  installed: false,
  installation_source: null,
  npm_available: false,
  npm_installed: false,
  node_path: null,
  node_version: null,
  current_version: null,
  latest_version: "0.4.155",
  update_available: false,
  bin_path: null,
  native_bin_path: null,
  script_path: null,
  data_dir: null,
  install_command: "",
  update_command: "",
  uninstall_command: "",
  error: null,
};
const installed: McpServerStatus = { ...missing, installed: true, installation_source: "native", current_version: missing.latest_version };

async function withCliSettings(test: (host: HTMLElement, button: (key: string) => HTMLButtonElement) => Promise<void>) {
  vi.stubGlobal("fetch", vi.fn());
  const app = createApp({ render: () => h(EditorSettingsDialog, { variant: "page", initialTab: "ai" }) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false }));
  const host = document.createElement("div");
  document.body.append(host);
  const button = (key: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-settings-search-id="ai"] button')).find((el) => el.textContent?.trim() === key)!;
  try {
    app.mount(host);
    await vi.waitFor(() => expect(button("common.edit")).toBeDefined());
    button("common.edit").click();
    await vi.waitFor(() => expect(api.checkMcpServerStatus).toHaveBeenCalledOnce());
    await test(host, button);
    expect(api.installMcpServer).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    app.unmount();
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  }
}

it("blocks installation while checking status and keeps an install failure visible when refreshing removes support", async () => {
  let finishCheck!: (status: McpServerStatus) => void;
  api.checkMcpServerStatus.mockImplementation(
    () =>
      new Promise((resolve) => {
        finishCheck = resolve;
      }),
  );
  api.installNativeMcpServer.mockRejectedValueOnce(new Error("file in use"));
  await withCliSettings(async (host, button) => {
    const install = () => button("settings.mcpInstallButton");
    expect(install().disabled).toBe(true);
    install().click();
    expect(api.installNativeMcpServer).not.toHaveBeenCalled();
    finishCheck(missing);
    await vi.waitFor(() => expect(install().disabled).toBe(false));
    install().click();
    const error = () => host.querySelector('[role="alert"]')?.textContent;
    await vi.waitFor(() => expect(error()).toContain("file in use"));

    button("settings.mcpRefresh").click();
    await nextTick();
    expect(install().disabled).toBe(true);
    expect(error()).toContain("file in use");
    finishCheck({ ...missing, windows_native_platform: null });
    await vi.waitFor(() => expect(button("settings.mcpRefresh").disabled).toBe(false));
    expect(install().disabled).toBe(true);
    expect(error()).toContain("file in use");
    install().click();
    expect(api.installNativeMcpServer).toHaveBeenCalledOnce();
  });
});

it("shows a failed verification alongside the refresh error and clears it after a successful retry", async () => {
  api.checkMcpServerStatus.mockResolvedValueOnce(missing).mockRejectedValueOnce(new Error("status unavailable")).mockResolvedValueOnce(missing).mockResolvedValueOnce(installed);
  api.installNativeMcpServer.mockResolvedValue("Installed");
  await withCliSettings(async (host, button) => {
    const install = () => button("settings.mcpInstallButton");
    await vi.waitFor(() => expect(install().disabled).toBe(false));
    install().click();
    await vi.waitFor(() => expect(host.textContent).toContain("status unavailable"));
    expect(install().disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("settings.mcpVersionMismatch");
    install().click();
    expect(api.installNativeMcpServer).toHaveBeenCalledOnce();

    button("settings.mcpRefresh").click();
    await vi.waitFor(() => expect(install().disabled).toBe(false));
    expect(host.textContent).not.toContain("status unavailable");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("settings.mcpVersionMismatch");
    install().click();
    await vi.waitFor(() => expect(host.textContent).toContain("settings.mcpReady"));
    expect(api.installNativeMcpServer).toHaveBeenCalledTimes(2);
    expect(api.installNativeMcpServer).toHaveBeenLastCalledWith(missing.latest_version);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

it("allows dismissing a version mismatch even when the refreshed status hides the action", async () => {
  api.checkMcpServerStatus.mockResolvedValueOnce(missing).mockResolvedValueOnce({ ...installed, current_version: "0.4.154" });
  api.installNativeMcpServer.mockResolvedValueOnce("Installed");
  await withCliSettings(async (host, button) => {
    await vi.waitFor(() => expect(button("settings.mcpInstallButton").disabled).toBe(false));
    button("settings.mcpInstallButton").click();
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("settings.mcpVersionMismatch"));
    expect(button("settings.mcpInstallButton")).toBeUndefined();
    expect(button("settings.mcpUpdateButton")).toBeUndefined();
    host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    await nextTick();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
