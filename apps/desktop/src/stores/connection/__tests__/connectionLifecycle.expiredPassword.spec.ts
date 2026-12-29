import { ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const { backend, expiredPasswordPrompt } = vi.hoisted(() => ({
  backend: {
    connectDb: vi.fn(),
    connectDbWithInfo: vi.fn(),
    changeExpiredPassword: vi.fn(),
    disconnectDb: vi.fn(),
    isConnected: vi.fn(),
    hasSessionCredential: vi.fn(),
    listInstalledAgentsLocal: vi.fn(),
    listAgentDrivers: vi.fn(),
  },
  expiredPasswordPrompt: {
    requestPasswordReset: vi.fn(),
  },
}));

vi.mock("@/lib/backend/api", async (original) => ({ ...(await original<typeof import("@/lib/backend/api")>()), ...backend }));
vi.mock("@/stores/expiredPasswordPromptStore", () => ({ useExpiredPasswordPromptStore: () => expiredPasswordPrompt }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import { createConnectionLifecycle } from "@/stores/connection/connectionLifecycle";
import { createConnectionStatus } from "@/stores/connection/connectionStatus";

function defaultOracleConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "oracle-default-1",
    name: "Oracle Primary",
    db_type: "oracle",
    driver_profile: "oracle",
    driver_label: "Oracle",
    host: "127.0.0.1",
    port: 1521,
    username: "app_user",
    password: "expired-password",
    database: "FREEPDB1",
    oracle_connection_type: "service_name",
    save_password: true,
    ...overrides,
  };
}

function createHarness(initialConfig: ConnectionConfig) {
  const connections = ref<ConnectionConfig[]>([initialConfig]);
  const connectedIds = ref<Set<string>>(new Set());
  const activeConnectionId = ref<string | null>(null);
  const treeNodes = ref<TreeNode[]>([]);
  const getConfig = (id: string) => connections.value.find((c) => c.id === id);
  const status = createConnectionStatus(getConfig, vi.fn());
  const persistConnections = vi.fn().mockResolvedValue(undefined);
  const scheduleRelationalNavigationInitialization = vi.fn();
  const rebuildTreeNodes = vi.fn();
  const applyOracleConnectMode = vi.fn((_id: string, _mode: ConnectionConfig["oracle_connection_type"], fingerprint: string) => fingerprint);

  const lifecycle = createConnectionLifecycle({
    runConnectionConfigWrite: (_connectionId, write) => write(),
    scheduleRelationalNavigationInitialization,
    findConnectionNode: () => null,
    status,
    clearConnectionRootMetadataLoad: vi.fn(),
    getConfig,
    connectedIds,
    tunnelProfileStore: { profiles: [], profileById: () => undefined, init: vi.fn().mockResolvedValue(undefined) } as never,
    connections,
    persistConnections,
    rebuildTreeNodes,
    normalizeConnection: (config) => config,
    ensureSqlServerLegacyCompatibilityComponentInstalled: vi.fn().mockResolvedValue(undefined),
    syncMongoLegacyDriverFallback: vi.fn().mockResolvedValue(undefined),
    applyOracleConnectMode,
    refreshConnectedDatabaseInfo: vi.fn().mockResolvedValue(undefined),
    activeConnectionId,
    refreshConnectionIdentifierQuote: vi.fn().mockResolvedValue(undefined),
    refreshConnectionDatabaseModes: vi.fn().mockResolvedValue(undefined),
    treeNodes,
    clearEtcdAccessCapabilities: vi.fn(),
    clearSidebarStorageCaches: vi.fn(),
    clearPrimaryVisibleObjectNames: vi.fn(),
    clearConnectionIdentifierQuote: vi.fn(),
    invalidateCompletionCache: vi.fn(),
    forgetPagedTreeLists: vi.fn(),
    clearLoadedChildrenCache: vi.fn(),
    invalidateSidebarTableSearchIndexesForConnection: vi.fn().mockResolvedValue(undefined),
    invalidateConnectionMetadataLifetime: vi.fn(),
    settingsStore: { editorSettings: { globalConnectTimeoutSecs: 10 } } as never,
    removeConnection: vi.fn().mockResolvedValue(undefined),
    initFromDisk: vi.fn().mockResolvedValue(undefined),
    isSidebarSearchLoad: () => false,
    recordSidebarSearchConnectionFailure: vi.fn(),
  });

  return { lifecycle, connections, connectedIds, persistConnections, scheduleRelationalNavigationInitialization, applyOracleConnectMode, status };
}

beforeEach(() => {
  vi.clearAllMocks();
  backend.changeExpiredPassword.mockResolvedValue(undefined);
  backend.hasSessionCredential.mockResolvedValue(false);
  backend.disconnectDb.mockResolvedValue(undefined);
  backend.listInstalledAgentsLocal.mockResolvedValue([]);
  backend.listAgentDrivers.mockResolvedValue([]);
});

describe("connectionLifecycle Oracle expired password flow", () => {
  it("prompts, resets, retries via connectDbWithInfo, and preserves oracleConnectVariant for default Oracle connections", async () => {
    const config = defaultOracleConfig();
    const { lifecycle, connections, connectedIds, persistConnections, scheduleRelationalNavigationInitialization, applyOracleConnectMode } = createHarness(config);

    backend.connectDbWithInfo.mockRejectedValueOnce(new Error("Oracle connection failed: ORA-28001: the password has expired")).mockResolvedValueOnce({ id: config.id, oracleConnectVariant: "sid" });

    expiredPasswordPrompt.requestPasswordReset.mockImplementationOnce(async (req: { onSubmit: (pw: string) => Promise<void> }) => {
      await req.onSubmit("NewOraclePass_123!");
      return { newPassword: "NewOraclePass_123!", updateSavedPassword: true };
    });

    const connectedId = await lifecycle.connect(config);

    expect(connectedId).toBe(config.id);
    expect(backend.connectDb).not.toHaveBeenCalled();
    expect(backend.connectDbWithInfo).toHaveBeenCalledTimes(2);
    expect(backend.connectDbWithInfo.mock.calls[0]?.[0]).toMatchObject({ id: config.id, password: "expired-password" });
    expect(backend.connectDbWithInfo.mock.calls[1]?.[0]).toMatchObject({ id: config.id, password: "NewOraclePass_123!" });
    expect(backend.changeExpiredPassword).toHaveBeenCalledWith(expect.objectContaining({ id: config.id, db_type: "oracle", username: "app_user" }), "NewOraclePass_123!");
    expect(applyOracleConnectMode).toHaveBeenCalledWith(config.id, "sid", expect.any(String));
    expect(connectedIds.value.has(config.id)).toBe(true);
    expect(persistConnections).toHaveBeenCalledWith([expect.objectContaining({ id: config.id, password: "NewOraclePass_123!", save_password: true })]);
    expect(connections.value[0]?.password).toBe("NewOraclePass_123!");
    expect(scheduleRelationalNavigationInitialization).toHaveBeenCalledExactlyOnceWith(config.id);
  });

  it("propagates ORA-28001 when the user cancels the expired-password prompt on a default Oracle connection", async () => {
    const config = defaultOracleConfig();
    const { lifecycle, connectedIds, persistConnections, scheduleRelationalNavigationInitialization, status } = createHarness(config);

    backend.connectDbWithInfo.mockRejectedValueOnce(new Error("Oracle connection failed: ORA-28001: the password has expired"));
    expiredPasswordPrompt.requestPasswordReset.mockResolvedValueOnce(null);

    await expect(lifecycle.connect(config)).rejects.toThrow("ORA-28001");
    expect(backend.connectDbWithInfo).toHaveBeenCalledTimes(1);
    expect(backend.changeExpiredPassword).not.toHaveBeenCalled();
    expect(connectedIds.value.has(config.id)).toBe(false);
    expect(persistConnections).not.toHaveBeenCalled();
    expect(scheduleRelationalNavigationInitialization).not.toHaveBeenCalled();
    expect(status.connectionErrors.value[config.id]).toContain("ORA-28001");
  });
});
