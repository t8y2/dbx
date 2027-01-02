import { beforeEach, describe, expect, it, vi } from "vitest";
import { useComponentUpdates } from "@/composables/useComponentUpdates";
import type { McpServerStatus } from "@/lib/backend/tauri";
import { beginMcpStatusRequest, canInstallCliMcp, createMcpStatusRefresh, isLatestMcpStatusRequest, mcpUpdateAvailability, windowsMcpCmd } from "@/lib/mcp/mcpUpdateStatus";

const api = vi.hoisted(() => ({
  checkMcpServerStatus: vi.fn<() => Promise<McpServerStatus>>(),
  installMcpServer: vi.fn<(version?: string) => Promise<string>>(),
  installNativeMcpServer: vi.fn(),
  listInstalledAgents: async () => [],
  jdbcPluginStatus: async () => null,
  listPlugins: async () => [],
  fetchPluginMarketplaceCatalogs: async () => [],
}));

vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { autoUpdateMcp: true } }) }));
vi.mock("@/i18n", () => ({
  currentLocale: () => "en",
  default: { global: { t: (key: string, args?: { target: string; actual: string }) => (args ? `${key} ${args.target} ${args.actual}` : key) } },
}));
vi.mock("@/lib/updates/updatePreviewMock", () => ({ isUpdatePreviewMockEnabled: () => false }));
vi.mock("@/lib/plugins/pluginMarketplace", () => ({ buildMarketplacePluginListings: () => [] }));

function status(overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    installed: true,
    installation_source: "native",
    npm_available: false,
    npm_installed: false,
    node_path: null,
    node_version: null,
    current_version: "0.4.154",
    latest_version: "0.4.155",
    update_available: true,
    bin_path: null,
    native_bin_path: null,
    script_path: null,
    data_dir: null,
    install_command: "",
    update_command: "",
    uninstall_command: "",
    error: null,
    ...overrides,
  };
}

describe("MCP update compatibility", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(["win32-x64", "win32-arm64"] as const)("allows native MCP installation for a CLI provider without npm on %s", (platform) => {
    const missing = status({ windows_native_platform: platform, installed: false, installation_source: null, current_version: null, update_available: false });
    expect(canInstallCliMcp(missing)).toBe(true);
    expect(canInstallCliMcp(status({ windows_native_platform: platform }))).toBe(true);
    expect(canInstallCliMcp(status({ windows_native_platform: platform, update_available: false }))).toBe(false);
  });

  it("keeps an unknown desktop status disabled and preserves the npm fallback", () => {
    expect(canInstallCliMcp(null)).toBe(false);
    expect(canInstallCliMcp(status({ windows_native_platform: null }))).toBe(false);
    expect(canInstallCliMcp(status({ npm_available: true, installation_source: "npm" }))).toBe(true);
    expect(canInstallCliMcp(status({ npm_available: true, update_available: false }))).toBe(false);
  });

  it("distinguishes offline or legacy versions from confirmed no-update states", () => {
    expect(mcpUpdateAvailability(status({ latest_version: null, update_available: false }))).toBeNull();
    expect(mcpUpdateAvailability(status({ current_version: null }))).toBeNull();
    expect(mcpUpdateAvailability(status({ installed: false, current_version: null }))).toBe(false);
    expect(mcpUpdateAvailability(status({ current_version: "0.4.155", update_available: false }))).toBe(false);
    expect(mcpUpdateAvailability(status())).toBe(true);
  });

  it("rejects an older status response after a newer request starts", () => {
    const before = beginMcpStatusRequest();
    const after = beginMcpStatusRequest();
    expect(isLatestMcpStatusRequest(before)).toBe(false);
    expect(isLatestMcpStatusRequest(after)).toBe(true);
  });

  it.each(["native", "npm", "homebrew"] as const)("calls the shared update API for %s without requesting explicit native migration", async (source) => {
    const current = status({ installation_source: source, npm_installed: source !== "homebrew", npm_available: source !== "homebrew" });
    api.checkMcpServerStatus.mockResolvedValueOnce(current).mockResolvedValue({ ...current, current_version: "0.4.155", update_available: false });
    api.installMcpServer.mockResolvedValue("Updated");
    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("mcp");
    expect(result).toMatchObject({ mcp: true, failed: [] });
    expect(api.installMcpServer).toHaveBeenCalledTimes(1);
    expect(api.installNativeMcpServer).not.toHaveBeenCalled();
    expect(updates.mcpStatus.value).toMatchObject({ installation_source: source, current_version: "0.4.155" });
    expect(updates.mcpUpdateAvailable.value).toBe(false);
  });

  it("shares a manual and automatic update and ignores an older in-flight refresh", async () => {
    let finishOldCheck!: (value: McpServerStatus) => void;
    const pending = new Promise<McpServerStatus>((resolve) => {
      finishOldCheck = resolve;
    });
    api.checkMcpServerStatus
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(status())
      .mockResolvedValue(status({ current_version: "0.4.155", update_available: false }));
    api.installMcpServer.mockResolvedValue("Updated");
    const updates = useComponentUpdates({ isDesktop: true });
    const oldRefresh = updates.refresh();
    await Promise.resolve();
    expect(api.checkMcpServerStatus).toHaveBeenCalledTimes(1);
    const results = await Promise.all([updates.installCategory("mcp"), updates.autoUpdateEnabledComponents()]);
    expect(results.map((result) => result.mcp)).toEqual([true, true]);
    expect(api.installMcpServer).toHaveBeenCalledTimes(1);
    finishOldCheck(status());
    await oldRefresh;
    expect(updates.mcpStatus.value?.current_version).toBe("0.4.155");
    expect(updates.mcpUpdateAvailable.value).toBe(false);
  });

  it("skips automatic installation when the latest version is unknown", async () => {
    api.checkMcpServerStatus.mockResolvedValue(status({ latest_version: null, update_available: false }));
    const updates = useComponentUpdates({ isDesktop: true });
    expect((await updates.autoUpdateEnabledComponents()).mcp).toBe(false);
    expect(api.installMcpServer).not.toHaveBeenCalled();
    expect(updates.mcpStatus.value?.current_version).toBe("0.4.154");
  });

  it("releases a failed automatic update so a manual retry can succeed", async () => {
    api.checkMcpServerStatus.mockResolvedValue(status());
    api.installMcpServer.mockRejectedValue(new Error("file in use"));
    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.autoUpdateEnabledComponents();
    expect(result).toMatchObject({ mcp: false, failed: ["MCP: file in use"] });
    expect(api.installMcpServer).toHaveBeenCalledTimes(1);
    expect(updates.mcpUpdateAvailable.value).toBe(true);
    expect(updates.updating.value).toBe(false);

    api.installMcpServer.mockResolvedValueOnce("Updated");
    api.checkMcpServerStatus.mockResolvedValueOnce(status()).mockResolvedValue(status({ current_version: "0.4.155", update_available: false }));
    const retry = await updates.installCategory("mcp");
    expect(retry).toMatchObject({ mcp: true, failed: [] });
    expect(api.installMcpServer).toHaveBeenCalledTimes(2);
    expect(updates.mcpUpdateAvailable.value).toBe(false);
    expect(updates.mcpStatus.value?.current_version).toBe("0.4.155");
  });

  it("does not invoke desktop commands on the web", async () => {
    const updates = useComponentUpdates({ isDesktop: false });
    await updates.installCategory("mcp");
    await updates.autoUpdateEnabledComponents();
    expect(api.checkMcpServerStatus).not.toHaveBeenCalled();
    expect(api.installMcpServer).not.toHaveBeenCalled();
    expect(api.installNativeMcpServer).not.toHaveBeenCalled();
  });
});

describe("Windows native MCP installation", () => {
  const windows = status({ windows_native_platform: "win32-x64" });
  beforeEach(() => vi.resetAllMocks());

  it("offers a version-pinned x64 CMD command only for safe release identifiers", () => {
    expect(windowsMcpCmd(windows)).toContain("install-mcp.cmd 0.4.155");
    expect(windowsMcpCmd(status())).toBeUndefined();
    expect(windowsMcpCmd({ ...windows, windows_native_platform: "win32-arm64" })).toBeUndefined();
    for (const latest_version of [null, "0.4.155 && echo x", "latest", "0.4.155-beta", "0.04.155", "1.0.1000000"]) {
      expect(windowsMcpCmd({ ...windows, latest_version })).toBeUndefined();
    }
  });

  it.each(["0.4.154", null])("rejects an apparent success when the refreshed version is %s", async (current_version) => {
    api.checkMcpServerStatus.mockResolvedValueOnce(windows).mockResolvedValue({ ...windows, current_version });
    api.installMcpServer.mockResolvedValue("Updated");
    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("mcp");
    expect(api.installMcpServer).toHaveBeenCalledWith("0.4.155");
    expect(result.mcp).toBe(false);
    expect(result.failed[0]).toContain("settings.mcpVersionMismatch 0.4.155");
    expect(updates.mcpInstallError.value).toBeTruthy();
  });

  it("retains diagnostics until retry and verifies the original target even if latest moves", async () => {
    api.checkMcpServerStatus.mockResolvedValue(windows);
    api.installMcpServer.mockRejectedValueOnce(new Error("SHA512 mismatch")).mockResolvedValueOnce("Updated");
    const updates = useComponentUpdates({ isDesktop: true });
    await updates.autoUpdateEnabledComponents();
    expect(updates.mcpInstallError.value).toContain("SHA512");
    api.checkMcpServerStatus.mockResolvedValueOnce(windows).mockResolvedValue({ ...windows, current_version: "0.4.155", latest_version: "0.4.156" });
    const result = await updates.installCategory("mcp");
    expect(result.mcp).toBe(true);
    expect(updates.mcpInstallError.value).toBe("");
    expect(updates.mcpUpdateAvailable.value).toBe(true);
  });
});

it("waits for a new status after an overlapping manual refresh", async () => {
  let finish!: () => void;
  const load = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  const { refreshMcpStatus, refreshAfterInstall } = createMcpStatusRefresh(load);
  const first = refreshMcpStatus();
  expect(refreshMcpStatus()).toBe(first);
  const verification = refreshAfterInstall();
  expect(load).toHaveBeenCalledTimes(1);
  finish();
  await verification;
  expect(load).toHaveBeenCalledTimes(2);
});
