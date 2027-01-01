import { beforeEach, describe, expect, it, vi } from "vitest";
import { useComponentUpdates } from "@/composables/useComponentUpdates";
import type { AgentDriverInfo, AgentUpdateBlocker } from "@/lib/backend/tauri";

const api = vi.hoisted(() => ({
  listInstalledAgents: vi.fn(),
  jdbcPluginStatus: vi.fn(),
  checkMcpServerStatus: vi.fn(),
  listPlugins: vi.fn(),
  fetchPluginMarketplaceCatalogs: vi.fn(),
  checkAgentUpdateBlockers: vi.fn(),
  upgradeAllAgents: vi.fn(),
  listenAgentInstallProgress: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => api);
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings: { autoUpdateDrivers: false, autoUpdateJdbc: false, autoUpdateMcp: false, autoUpdatePlugins: false } }),
}));
vi.mock("@/i18n", () => ({
  currentLocale: () => "en",
  default: { global: { t: (key: string) => key } },
}));
vi.mock("@/lib/updates/updatePreviewMock", () => ({ isUpdatePreviewMockEnabled: () => false }));
vi.mock("@/lib/plugins/pluginMarketplace", () => ({
  buildMarketplacePluginListings: () => [],
  markPluginRequiresNewerDbx: vi.fn(),
  parsePluginIncompatibility: vi.fn(),
  pluginSourceChange: () => false,
}));

function driver(dbType: string, label: string, updateAvailable = true): AgentDriverInfo {
  return {
    db_type: dbType,
    label,
    version: "2.0.0",
    size: 1024,
    installed: true,
    installed_version: updateAvailable ? "1.0.0" : "2.0.0",
    update_available: updateAvailable,
    jre: "21",
    jre_installed: true,
  };
}

function blocker(dbType: string, label: string, connection = "生产库", connectionId = "conn-1"): AgentUpdateBlocker {
  return { db_type: dbType, label, connections: [connection], connection_ids: [connectionId] };
}

describe("driver batch updates with open connections", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.jdbcPluginStatus.mockResolvedValue(null);
    api.checkMcpServerStatus.mockResolvedValue(null);
    api.listPlugins.mockResolvedValue([]);
    api.fetchPluginMarketplaceCatalogs.mockResolvedValue([]);
    api.listenAgentInstallProgress.mockResolvedValue(() => undefined);
  });

  it("updates the unblocked drivers and reports the blocked ones", async () => {
    api.listInstalledAgents.mockResolvedValueOnce([driver("oracle", "Oracle"), driver("dameng", "Dameng")]).mockResolvedValue([driver("oracle", "Oracle"), driver("dameng", "Dameng", false)]);
    api.checkAgentUpdateBlockers.mockResolvedValue([blocker("oracle", "Oracle")]);
    api.upgradeAllAgents.mockResolvedValue({ upgraded: 1, cancelled: 0, failed: [] });

    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("drivers");

    expect(api.upgradeAllAgents).toHaveBeenCalledTimes(1);
    expect(api.upgradeAllAgents.mock.calls[0][1]).toEqual(["dameng"]);
    expect(result.drivers).toBe(1);
    expect(result.skippedDrivers).toBe(1);
    expect(result.blockedDrivers).toEqual([blocker("oracle", "Oracle")]);
    // After refresh the blocked driver is still offered for update.
    expect(updates.driverUpdateCount.value).toBe(1);
  });

  it("does not start a batch when every updatable driver is blocked", async () => {
    api.listInstalledAgents.mockResolvedValue([driver("oracle", "Oracle")]);
    api.checkAgentUpdateBlockers.mockResolvedValue([blocker("oracle", "Oracle")]);

    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("drivers");

    expect(api.upgradeAllAgents).not.toHaveBeenCalled();
    expect(result.drivers).toBe(0);
    expect(result.skippedDrivers).toBe(1);
    expect(result.blockedDrivers).toHaveLength(1);
  });

  it("retries only the previously blocked drivers when driver targets are given", async () => {
    api.listInstalledAgents.mockResolvedValue([driver("oracle", "Oracle"), driver("dameng", "Dameng"), driver("mysql", "MySQL")]);
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    api.upgradeAllAgents.mockResolvedValue({ upgraded: 1, cancelled: 0, failed: [] });

    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("drivers", { driverTargets: ["oracle"] });

    // Failed drivers or newly available updates that refreshed into the list are outside the confirmed scope.
    expect(api.checkAgentUpdateBlockers).toHaveBeenCalledWith(["oracle"]);
    expect(api.upgradeAllAgents).toHaveBeenCalledTimes(1);
    expect(api.upgradeAllAgents.mock.calls[0][1]).toEqual(["oracle"]);
    expect(result.drivers).toBe(1);
  });

  it("skips the whole batch when an older backend reports blockers without connection ids", async () => {
    api.listInstalledAgents.mockResolvedValue([driver("oracle", "Oracle"), driver("dameng", "Dameng")]);
    api.checkAgentUpdateBlockers.mockResolvedValue([{ db_type: "oracle", label: "Oracle", connections: ["生产库"] }]);

    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("drivers");

    // Old backends ignore the db_types filter, so a partial batch would fail as a whole.
    expect(api.upgradeAllAgents).not.toHaveBeenCalled();
    expect(result.skippedDrivers).toBe(1);
    expect(result.blockedDrivers).toHaveLength(1);
  });

  it("keeps the legacy call shape when the whole updatable batch is being updated", async () => {
    api.listInstalledAgents.mockResolvedValue([driver("oracle", "Oracle"), driver("dameng", "Dameng")]);
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    api.upgradeAllAgents.mockResolvedValue({ upgraded: 2, cancelled: 0, failed: [] });

    const updates = useComponentUpdates({ isDesktop: true });
    await updates.installCategory("drivers");

    expect(api.upgradeAllAgents).toHaveBeenCalledTimes(1);
    expect(api.upgradeAllAgents.mock.calls[0][1]).toBeUndefined();
  });

  it("keeps the explicit filter when a recovery target covers the whole updatable list", async () => {
    api.listInstalledAgents.mockResolvedValue([driver("oracle", "Oracle")]);
    api.checkAgentUpdateBlockers.mockResolvedValue([]);
    api.upgradeAllAgents.mockResolvedValue({ upgraded: 1, cancelled: 0, failed: [] });

    const updates = useComponentUpdates({ isDesktop: true });
    await updates.installCategory("drivers", { driverTargets: ["oracle"] });

    // The backend re-reads the registry; an omitted filter could pull in drivers beyond the confirmed scope.
    expect(api.upgradeAllAgents.mock.calls[0][1]).toEqual(["oracle"]);
  });

  it("does nothing when none of the retry targets is updatable anymore", async () => {
    api.listInstalledAgents.mockResolvedValue([driver("mysql", "MySQL")]);

    const updates = useComponentUpdates({ isDesktop: true });
    const result = await updates.installCategory("drivers", { driverTargets: ["oracle"] });

    expect(api.checkAgentUpdateBlockers).not.toHaveBeenCalled();
    expect(api.upgradeAllAgents).not.toHaveBeenCalled();
    expect(result.drivers).toBe(0);
    expect(result.blockedDrivers).toEqual([]);
  });
});
