import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { runSidebarSearchTasks } from "@/components/sidebar/sidebarSearchTaskRunner";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function postgresConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "pg-1",
    name: "Postgres",
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    username: "postgres",
    password: "",
    database: "app",
    read_only: false,
    ...overrides,
  } as ConnectionConfig;
}

describe("connectionStore timeout recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("times out connected health checks and falls back to reconnect", async () => {
    const checkConnectionHealth = vi.fn(() => new Promise(() => undefined));
    const connectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth,
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    const ensure = store.ensureConnected(connection.id);
    await vi.advanceTimersByTimeAsync(5001);
    await ensure;

    expect(checkConnectionHealth).toHaveBeenCalledWith(connection.id);
    expect(connectDb).toHaveBeenCalledWith(connection, expect.any(Number));
    expect(store.connectedIds.has(connection.id)).toBe(true);
  }, 10_000);

  it("does not block pure navigation on a connected health check", async () => {
    const checkConnectionHealth = vi.fn(() => new Promise(() => undefined));
    const connectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth,
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection();
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await store.ensureConnected(connection.id, { verifyHealth: false });

    expect(checkConnectionHealth).not.toHaveBeenCalled();
    expect(connectDb).not.toHaveBeenCalled();
    expect(store.connectedIds.has(connection.id)).toBe(true);
  });

  it.each(["failure", "success", "timeout"] as const)("ignores an older health check %s after disconnect", async (outcome) => {
    let resolveHealth!: () => void;
    let rejectHealth!: (error: Error) => void;
    const checkConnectionHealth = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          resolveHealth = resolve;
          rejectHealth = reject;
        }),
    );
    const connectDb = vi.fn().mockResolvedValue("pg-1");
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth,
      connectDb,
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));
    const { useConnectionStore, CONNECTION_ATTEMPT_CANCELLED_MESSAGE } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection();
    store.connections = [connection];
    store.connectedIds.add(connection.id);
    const ensure = store.ensureConnected(connection.id).catch((error) => error);
    await store.disconnect(connection.id);
    if (outcome === "failure") rejectHealth(new Error("pool closed"));
    else if (outcome === "success") resolveHealth();
    else await vi.advanceTimersByTimeAsync(5001);
    expect(await ensure).toEqual(new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE));
    expect(connectDb).not.toHaveBeenCalled();
    expect(store.connectedIds.has(connection.id)).toBe(false);
    // An explicit reconnect still works after the stale probe has been discarded.
    await store.ensureConnected(connection.id);
    expect(connectDb).toHaveBeenCalledTimes(1);
    expect(store.connectedIds.has(connection.id)).toBe(true);
  });

  it("does not reconnect for queued sidebar object loads after disconnect", async () => {
    let finishTables!: (tables: []) => void;
    const listTables = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          finishTables = resolve;
        }),
    );
    const connectDb = vi.fn().mockResolvedValue("pg-1");
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      connectDb,
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      listTables,
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection();
    const groups: TreeNode[] = ["TABLE", "VIEW"].map((kind) => ({
      id: `${connection.id}:app:public:__${kind.toLowerCase()}s`,
      label: kind,
      type: kind === "TABLE" ? "group-tables" : "group-views",
      connectionId: connection.id,
      database: "app",
      schema: "public",
      children: [],
    }));
    store.connections = [connection];
    store.connectedIds.add(connection.id);
    store.treeNodes = [{ id: connection.id, label: connection.name, type: "connection", connectionId: connection.id, children: groups }];
    const queued = runSidebarSearchTasks(
      groups.map((node) => () => store.loadObjectGroupChildren(node, { force: true })),
      1,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(listTables).toHaveBeenCalledTimes(1);
    await store.disconnect(connection.id);
    finishTables([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectDb).not.toHaveBeenCalled();
    await queued;
    expect(listTables).toHaveBeenCalledTimes(1);
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.treeNodes[0].children).toEqual([]);
  });

  it("normalizes missing keepalive interval to 30 seconds", async () => {
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.addConnection(postgresConnection({ keepalive_interval_secs: undefined }));

    expect(store.connections[0]?.keepalive_interval_secs).toBe(30);
  });

  it.each([undefined, false, true])("loads persisted editor settings before startup migrations (%s user visibility)", async (legacyVisible) => {
    const callOrder: string[] = [];
    const loadEditorSettings = vi.fn(async () => {
      callOrder.push("settings");
      return {
        sidebarShowUserAdmin: legacyVisible,
        appLayout: "separated",
        uiFontFamily: "persisted-font",
        snippets: [{ id: "persisted", label: "Persisted", prefix: "persisted", body: "SELECT 42", enabled: true }],
        globalConnectTimeoutSecs: 7,
        connectTimeoutInheritConnectionIds: ["persisted"],
        globalQueryTimeoutSecs: 12,
        queryTimeoutInheritConnectionIds: ["persisted"],
        timeoutInheritanceMigrationVersion: 2,
        executeModeDefaultVersion: 1,
      };
    });
    const loadConnections = vi.fn(async () => {
      callOrder.push("connections");
      return [postgresConnection({ id: "persisted", connect_timeout_secs: 7, query_timeout_secs: 12 })];
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings,
      loadConnections,
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings,
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    await useConnectionStore().initFromDisk();

    expect(callOrder).toEqual(["settings", "connections"]);
    expect(loadConnections).toHaveBeenCalledWith(legacyVisible !== false);
    expect(saveEditorSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        appLayout: "separated",
        uiFontFamily: "persisted-font",
        snippets: [expect.objectContaining({ id: "persisted", body: "SELECT 42" })],
      }),
    );
  });

  it("does not load connections when persisted editor settings cannot be read", async () => {
    const loadConnections = vi.fn().mockResolvedValue([postgresConnection()]);
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      loadEditorSettings: vi.fn().mockRejectedValue(new Error("settings unavailable")),
      loadConnections,
      saveEditorSettings,
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    await expect(useConnectionStore().initFromDisk()).rejects.toThrow("settings unavailable");
    expect(loadConnections).not.toHaveBeenCalled();
    expect(saveEditorSettings).not.toHaveBeenCalled();
  });

  it("retries a failed visibility migration with the original legacy opt-out", async () => {
    const loadConnections = vi.fn().mockRejectedValueOnce(new Error("migration failed")).mockResolvedValue([]);
    vi.doMock("@/lib/backend/api", () => ({
      loadEditorSettings: vi.fn().mockResolvedValue({ sidebarShowUserAdmin: false }),
      loadConnections,
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await expect(store.initFromDisk()).rejects.toThrow("migration failed");
    await store.initFromDisk();
    expect(loadConnections.mock.calls).toEqual([[false], [false]]);
  });

  it("migrates legacy timeout defaults to global inheritance and preserves custom overrides", async () => {
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi
        .fn()
        .mockResolvedValue([postgresConnection({ id: "default", connect_timeout_secs: 10, query_timeout_secs: 30 }), postgresConnection({ id: "custom", connect_timeout_secs: 45, query_timeout_secs: 300 }), postgresConnection({ id: "inherited", connect_timeout_secs: 60, query_timeout_secs: 60 })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections,
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({
      globalConnectTimeoutSecs: 7,
      connectTimeoutInheritConnectionIds: ["inherited"],
      globalQueryTimeoutSecs: 12,
      queryTimeoutInheritConnectionIds: ["inherited"],
    });

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    expect(store.getConfig("default")).toMatchObject({ connect_timeout_secs: 7, connect_timeout_inherit: true, query_timeout_secs: 12, query_timeout_inherit: true });
    expect(store.getConfig("custom")).toMatchObject({ connect_timeout_secs: 45, connect_timeout_inherit: false, query_timeout_secs: 300, query_timeout_inherit: false });
    expect(store.getConfig("inherited")).toMatchObject({ connect_timeout_secs: 7, connect_timeout_inherit: true, query_timeout_secs: 12, query_timeout_inherit: true });
    expect(settingsStore.editorSettings.connectTimeoutInheritConnectionIds).toEqual(["default", "inherited"]);
    expect(settingsStore.editorSettings.queryTimeoutInheritConnectionIds).toEqual(["default", "inherited"]);
    expect(settingsStore.editorSettings.timeoutInheritanceMigrationVersion).toBe(2);
    expect(saveConnections).not.toHaveBeenCalled();
  });

  it("keeps a persisted global query timeout over a stale backup when upgrading", async () => {
    // Reproduces #10024: the user saved a 60s global query timeout, but the
    // timeout-inheritance migration re-sourced the global value from a stale
    // localStorage backup (30s) on the first launch of the new build, resetting
    // the saved setting. The persisted blob already carries the value, so it must
    // win over the backup.
    localStorage.setItem(
      "dbx-timeout-inheritance-backup-v1",
      JSON.stringify({
        version: 1,
        globalConnectTimeoutSecs: 10,
        globalQueryTimeoutSecs: 30,
        connectSnapshots: {},
        querySnapshots: {},
      }),
    );
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue({
        globalConnectTimeoutSecs: 20,
        globalQueryTimeoutSecs: 60,
        timeoutInheritanceMigrationVersion: 1,
      }),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection({ id: "custom", connect_timeout_secs: 45, query_timeout_secs: 300 })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings,
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settingsStore = useSettingsStore();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    await useConnectionStore().initFromDisk();

    expect(settingsStore.editorSettings.globalQueryTimeoutSecs).toBe(60);
    expect(settingsStore.editorSettings.globalConnectTimeoutSecs).toBe(20);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining({ globalQueryTimeoutSecs: 60, globalConnectTimeoutSecs: 20 }));
  });

  it("still recovers an absent global query timeout from the backup after a downgrade", async () => {
    // The migration must keep recovering the global value from the backup when
    // the persisted settings predate the setting entirely (no global keys on
    // disk) — the case the backup precedence was originally written for.
    localStorage.setItem(
      "dbx-timeout-inheritance-backup-v1",
      JSON.stringify({
        version: 1,
        globalConnectTimeoutSecs: 7,
        globalQueryTimeoutSecs: 12,
        connectSnapshots: { inherited: 7 },
        querySnapshots: { inherited: 12 },
      }),
    );
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue({ timeoutInheritanceMigrationVersion: 1 }),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection({ id: "inherited", connect_timeout_secs: 7, query_timeout_secs: 12 })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settingsStore = useSettingsStore();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    await useConnectionStore().initFromDisk();

    expect(settingsStore.editorSettings.globalQueryTimeoutSecs).toBe(12);
    expect(settingsStore.editorSettings.queryTimeoutInheritConnectionIds).toContain("inherited");
  });

  it("does not reclassify local default-valued overrides after migration", async () => {
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection({ id: "local", connect_timeout_secs: 10, query_timeout_secs: 30 })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ timeoutInheritanceMigrationVersion: 2 });

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    expect(store.getConfig("local")).toMatchObject({ connect_timeout_secs: 10, connect_timeout_inherit: false, query_timeout_secs: 30, query_timeout_inherit: false });
  });

  it("preserves timeout inheritance across downgrade when snapshots are unchanged", async () => {
    localStorage.setItem(
      "dbx-timeout-inheritance-backup-v1",
      JSON.stringify({
        version: 1,
        globalConnectTimeoutSecs: 7,
        globalQueryTimeoutSecs: 12,
        connectSnapshots: { inherited: 7 },
        querySnapshots: { inherited: 12 },
      }),
    );
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection({ id: "inherited", connect_timeout_secs: 7, query_timeout_secs: 12 })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    expect(store.getConfig("inherited")).toMatchObject({ connect_timeout_secs: 7, connect_timeout_inherit: true, query_timeout_secs: 12, query_timeout_inherit: true });
  });

  it("keeps timeout values changed by a downgraded version as local overrides", async () => {
    localStorage.setItem(
      "dbx-timeout-inheritance-backup-v1",
      JSON.stringify({
        version: 1,
        globalConnectTimeoutSecs: 7,
        globalQueryTimeoutSecs: 12,
        connectSnapshots: { inherited: 7 },
        querySnapshots: { inherited: 12 },
      }),
    );
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection({ id: "inherited", connect_timeout_secs: 20, query_timeout_secs: 45 })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({
      globalConnectTimeoutSecs: 7,
      connectTimeoutInheritConnectionIds: ["inherited"],
      globalQueryTimeoutSecs: 12,
      queryTimeoutInheritConnectionIds: ["inherited"],
      timeoutInheritanceMigrationVersion: 2,
    });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    expect(store.getConfig("inherited")).toMatchObject({ connect_timeout_secs: 20, connect_timeout_inherit: false, query_timeout_secs: 45, query_timeout_inherit: false });
    expect(settingsStore.editorSettings.connectTimeoutInheritConnectionIds).toEqual([]);
    expect(settingsStore.editorSettings.queryTimeoutInheritConnectionIds).toEqual([]);
  });

  it("exports effective timeouts and keeps proxy credentials only in encrypted files", async () => {
    const encryptConfig = vi.fn().mockResolvedValue({ encrypted: true });
    const click = vi.fn();
    const proxyParams = "?https_proxy=http://fixture-user:fixture-secret@proxy.test:8080;no_proxy=localhost";
    const NativeUrl = globalThis.URL;
    class TestUrl extends NativeUrl {
      static createObjectURL = vi.fn((_blob: Blob) => "blob:test");
      static revokeObjectURL = vi.fn();
    }
    vi.stubGlobal("document", { createElement: vi.fn(() => ({ click, href: "", download: "" })) });
    vi.stubGlobal("URL", TestUrl);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/configCrypto", () => ({ encryptConfig }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection({ id: "inherited", connect_timeout_secs: 99, connect_timeout_inherit: true, query_timeout_secs: 99, query_timeout_inherit: true, url_params: proxyParams })]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settingsStore = useSettingsStore();
    settingsStore.updateEditorSettings({ globalConnectTimeoutSecs: 7, globalQueryTimeoutSecs: 12 });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();
    await store.exportConnectionsToFile({ mode: "plaintext" });
    const plaintext = await TestUrl.createObjectURL.mock.calls[0][0].text();
    expect(JSON.parse(plaintext).connections[0].url_params).toBe("?https_proxy=http://proxy.test:8080;no_proxy=localhost");
    expect(plaintext).not.toContain("fixture-secret");
    await store.exportConnectionsToFile({ mode: "encrypted", passphrase: "test-passphrase" });

    const exported = JSON.parse(encryptConfig.mock.calls[0]?.[0] as string);
    expect(exported.connections[0]).toMatchObject({
      connect_timeout_secs: 7,
      connect_timeout_inherit: true,
      query_timeout_secs: 12,
      query_timeout_inherit: true,
      url_params: proxyParams,
    });
    expect(click).toHaveBeenCalledTimes(2);
  });

  it("applies global write, idle-disconnect, and keepalive values only to inheriting connections", async () => {
    const saveConnections = vi.fn().mockResolvedValue({
      timeouts: [{ id: "inherited", write_timeout_secs: 45, idle_disconnect_secs: 600, keepalive_interval_secs: 20 }],
    });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([
        postgresConnection({
          id: "inherited",
          write_timeout_secs: 0,
          write_timeout_inherit: true,
          idle_disconnect_secs: 0,
          idle_disconnect_inherit: true,
          keepalive_interval_secs: 30,
          keepalive_interval_inherit: true,
        }),
        postgresConnection({
          id: "local",
          write_timeout_secs: 9,
          write_timeout_inherit: false,
          idle_disconnect_secs: 120,
          idle_disconnect_inherit: false,
          keepalive_interval_secs: 15,
          keepalive_interval_inherit: false,
        }),
      ]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections,
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();
    await store.applyGlobalTimeouts({ writeTimeoutSecs: 45, idleDisconnectSecs: 600, keepaliveIntervalSecs: 20 });

    expect(store.getConfig("inherited")).toMatchObject({
      write_timeout_secs: 45,
      write_timeout_inherit: true,
      idle_disconnect_secs: 600,
      idle_disconnect_inherit: true,
      keepalive_interval_secs: 20,
      keepalive_interval_inherit: true,
    });
    expect(store.getConfig("local")).toMatchObject({
      write_timeout_secs: 9,
      write_timeout_inherit: false,
      idle_disconnect_secs: 120,
      idle_disconnect_inherit: false,
      keepalive_interval_secs: 15,
      keepalive_interval_inherit: false,
    });
    expect(saveConnections).toHaveBeenCalledExactlyOnceWith([], [], {
      refreshTimeoutIds: ["inherited", "local"],
      refreshTimeoutValues: {
        write_timeout_secs: 45,
        idle_disconnect_secs: 600,
        keepalive_interval_secs: 20,
      },
    });
  });

  it("does not write a browser's older inherited timeout during reload or adopt its delayed acknowledgement", async () => {
    type Result = import("@/types/database").ConnectionSaveResult;
    let finishRefresh!: (result: Result) => void;
    const saveConnections = vi.fn().mockImplementation(
      () =>
        new Promise<Result>((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const original = postgresConnection({
      id: "shared",
      host: "original.example.test",
      edit_revision: "window-a",
      connect_timeout_inherit: false,
      query_timeout_inherit: true,
      query_timeout_secs: 30,
    });
    const latest = { ...original, host: "latest.example.test", edit_revision: "window-b", query_timeout_secs: 60 };
    const loadConnections = vi.fn().mockResolvedValueOnce([original]).mockResolvedValue([latest]);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue({ globalQueryTimeoutSecs: 30, timeoutInheritanceMigrationVersion: 2 }),
      loadConnections,
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections,
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();
    expect(saveConnections).not.toHaveBeenCalled();
    const refresh = store.applyGlobalTimeouts({ queryTimeoutSecs: 45 });
    await store.reloadFromDisk();
    finishRefresh({ timeouts: [{ id: "shared", query_timeout_secs: 45 }] });
    await refresh;

    expect(saveConnections).toHaveBeenCalledExactlyOnceWith([], [], {
      refreshTimeoutIds: ["shared"],
      refreshTimeoutValues: { query_timeout_secs: 45 },
    });
    expect(store.getConfig("shared")).toMatchObject({ host: "latest.example.test", edit_revision: "window-b", query_timeout_secs: 60 });
  });

  it("sends the browser's legacy inheritance only for an explicit global change and renews its revision", async () => {
    const old = postgresConnection({ id: "legacy", edit_revision: "first", query_timeout_secs: 30 });
    let finishFirst!: (result: import("@/types/database").ConnectionSaveResult) => void;
    const saveConnections = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        timeouts: [{ id: "legacy", query_timeout_secs: 90, edit_revision: "third" }],
      });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      loadEditorSettings: vi.fn().mockResolvedValue({ timeoutInheritanceMigrationVersion: 2, queryTimeoutInheritConnectionIds: ["legacy"] }),
      loadConnections: vi.fn().mockResolvedValue([old]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections,
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();
    expect(saveConnections).not.toHaveBeenCalled();
    expect(store.getConfig("legacy")).toMatchObject({ query_timeout_secs: 30, query_timeout_inherit: true });
    const first = store.applyGlobalTimeouts({ queryTimeoutSecs: 60 });
    await vi.waitFor(() => expect(saveConnections).toHaveBeenCalledTimes(1));
    const second = store.applyGlobalTimeouts({ queryTimeoutSecs: 90 });
    await Promise.resolve();
    expect(saveConnections).toHaveBeenCalledTimes(1);
    finishFirst({ timeouts: [{ id: "legacy", query_timeout_secs: 60, edit_revision: "second" }] });
    await Promise.all([first, second]);

    expect(saveConnections.mock.calls.map(([, , options]) => options.browserLegacyTimeoutInheritance.legacy.revision)).toEqual(["first", "second"]);
    expect(saveConnections.mock.calls[0][2].browserLegacyTimeoutInheritance.legacy.inheritance).toMatchObject({ query_timeout_inherit: true, write_timeout_inherit: false });
    expect(store.getConfig("legacy")).toMatchObject({ query_timeout_secs: 90, edit_revision: "third" });
  });

  it("keeps a local deletion and addition when a previously read connection list arrives later", async () => {
    const old = postgresConnection({ id: "old", edit_revision: "original", connect_timeout_inherit: false, query_timeout_inherit: false });
    let resolveRead!: (rows: ConnectionConfig[]) => void;
    const loadConnections = vi
      .fn()
      .mockResolvedValueOnce([old])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRead = resolve;
          }),
      );
    const saveConnections = vi.fn().mockImplementation(async (rows: ConnectionConfig[]) => ({
      connections: rows.map((row) => ({ ...row, edit_revision: "accepted" })),
    }));
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      deleteTableVGroupsForConnection: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue({ timeoutInheritanceMigrationVersion: 2 }),
      loadConnections,
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections,
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      savePinnedTreeNodeIds: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();
    const reloading = store.reloadFromDisk();
    await vi.waitFor(() => expect(loadConnections).toHaveBeenCalledTimes(2));
    await store.removeConnections(["old"]);
    await store.addConnection(postgresConnection({ id: "new" }));
    resolveRead([old]);
    await reloading;

    expect(store.getConfig("old")).toBeUndefined();
    expect(store.getConfig("new")).toMatchObject({ id: "new", edit_revision: "accepted" });
    expect(saveConnections).toHaveBeenCalledTimes(2);
  });

  it("defaults missing write/idle-disconnect/keepalive inherit flags to false for existing connections", async () => {
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue({
        globalWriteTimeoutSecs: 99,
        globalIdleDisconnectSecs: 700,
        globalKeepaliveIntervalSecs: 5,
      }),
      loadConnections: vi.fn().mockResolvedValue([
        postgresConnection({
          id: "legacy",
          write_timeout_secs: 12,
          idle_disconnect_secs: 180,
          keepalive_interval_secs: 40,
        }),
      ]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    expect(store.getConfig("legacy")).toMatchObject({
      write_timeout_secs: 12,
      write_timeout_inherit: false,
      idle_disconnect_secs: 180,
      idle_disconnect_inherit: false,
      keepalive_interval_secs: 40,
      keepalive_interval_inherit: false,
    });
  });

  it("reports cancellation when the native export save dialog is dismissed", async () => {
    const save = vi.fn().mockResolvedValue(null);
    const writeTextFile = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
    vi.doMock("@tauri-apps/plugin-dialog", () => ({ save }));
    vi.doMock("@tauri-apps/plugin-fs", () => ({ writeTextFile }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection()]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    await expect(store.exportConnectionsToFile({ mode: "plaintext" })).resolves.toBe("cancelled");
    expect(writeTextFile).not.toHaveBeenCalled();
  });

  it("fails the export when writing the file fails instead of reporting success", async () => {
    const save = vi.fn().mockResolvedValue("/home/user/dbx-connections.json");
    const writeTextFile = vi.fn().mockRejectedValue(new Error("disk full"));
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
    vi.doMock("@tauri-apps/plugin-dialog", () => ({ save }));
    vi.doMock("@tauri-apps/plugin-fs", () => ({ writeTextFile }));
    vi.doMock("@/lib/backend/api", () => ({
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      loadConnections: vi.fn().mockResolvedValue([postgresConnection()]),
      loadPinnedTreeNodeIds: vi.fn().mockResolvedValue([]),
      loadSidebarLayout: vi.fn().mockResolvedValue(null),
      loadTableVGroups: vi.fn().mockResolvedValue({}),
      loadTunnelProfiles: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.initFromDisk();

    await expect(store.exportConnectionsToFile({ mode: "plaintext" })).rejects.toThrow("disk full");
    expect(writeTextFile).toHaveBeenCalledOnce();
  });

  it("clears connection node loading when health check timeout forces reconnect failure", async () => {
    const checkConnectionHealth = vi.fn(() => new Promise(() => undefined));
    const connectDb = vi.fn().mockRejectedValue(new Error("reconnect failed"));

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth,
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    const node: TreeNode = {
      id: connection.id,
      label: connection.name,
      type: "connection",
      connectionId: connection.id,
      isLoading: true,
      children: [],
    };
    store.connections = [connection];
    store.connectedIds.add(connection.id);
    store.treeNodes = [node];

    const ensure = store.ensureConnected(connection.id).catch((error) => error);
    await vi.advanceTimersByTimeAsync(5001);
    const error = await ensure;

    expect(error).toBeInstanceOf(Error);
    expect(node.isLoading).toBe(false);
  }, 10_000);

  it("cancels an in-flight connection without leaving connected or loading state", async () => {
    const connectDb = vi.fn(() => new Promise(() => undefined));
    const disconnectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      listInstalledAgents: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { CONNECTION_ATTEMPT_CANCELLED_MESSAGE, useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 1 });
    const node: TreeNode = {
      id: connection.id,
      label: connection.name,
      type: "connection",
      connectionId: connection.id,
      isLoading: false,
      children: [],
    };
    store.connections = [connection];
    store.treeNodes = [node];

    const ensure = store.ensureConnected(connection.id).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);

    expect(store.connectingIds.has(connection.id)).toBe(true);
    expect(node.isLoading).toBe(true);

    await expect(store.cancelConnecting(connection.id)).resolves.toBe(true);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, expect.any(Number));
    expect(store.connectingIds.has(connection.id)).toBe(false);
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toBeUndefined();
    expect(node.isLoading).toBe(false);

    await vi.advanceTimersByTimeAsync(3001);
    const error = await ensure;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(store.connectingIds.has(connection.id)).toBe(false);
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toBeUndefined();
    expect(node.isLoading).toBe(false);
  }, 10_000);

  it("uses a shared SSH profile timeout and cleans up a late backend success", async () => {
    let resolveConnect!: (connectionId: string) => void;
    const connectDb = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const disconnectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      listInstalledAgents: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useTunnelProfileStore } = await import("@/stores/tunnelProfileStore");
    const { useConnectionStore } = await import("@/stores/connectionStore");
    useTunnelProfileStore().profiles = [
      {
        type: "ssh",
        id: "slow-bastion",
        host: "bastion.example.com",
        port: 22,
        user: "dbx",
        connect_timeout_secs: 1,
      },
    ];
    const store = useConnectionStore();
    const connection = postgresConnection({
      connect_timeout_secs: 1,
      transport_layers: [
        {
          type: "ssh",
          id: "connection-hop",
          profile_id: "slow-bastion",
          host: "",
          port: 22,
          user: "root",
          connect_timeout_secs: 4,
        },
      ],
    });
    store.connections = [connection];

    let settled = false;
    const connect = store.connect(connection).catch((error) => error);
    void connect.finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await connect;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("timed out after 5s");

    resolveConnect(connection.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id);
    expect(store.connectedIds.has(connection.id)).toBe(false);
  }, 10_000);

  it("allows reconnecting the same connection while a scoped cancel is pending", async () => {
    let resolveDisconnect!: () => void;
    const pendingConnect = new Promise<string>(() => undefined);
    let connectCallCount = 0;
    const connectDb = vi.fn(() => {
      connectCallCount += 1;
      return connectCallCount === 1 ? pendingConnect : Promise.resolve("pg-1");
    });
    const disconnectDb = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDisconnect = resolve;
        }),
    );

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      listInstalledAgents: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 1 });
    store.connections = [connection];
    store.treeNodes = [
      {
        id: connection.id,
        label: connection.name,
        type: "connection",
        connectionId: connection.id,
        isLoading: false,
        children: [],
      },
    ];

    const firstEnsure = store.ensureConnected(connection.id).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectDb).toHaveBeenCalledTimes(1);
    const firstAttempt = connectDb.mock.calls[0]?.[1];

    const cancel = store.cancelConnecting(connection.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, firstAttempt);

    const reconnect = store.ensureConnected(connection.id);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb.mock.calls[1]?.[1]).not.toBe(firstAttempt);

    resolveDisconnect();
    await cancel;
    await reconnect;

    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(store.connectedIds.has(connection.id)).toBe(true);
    expect(store.connectionErrors[connection.id]).toBeUndefined();

    await vi.advanceTimersByTimeAsync(3001);
    await firstEnsure;
  }, 10_000);

  it("starts a fresh root metadata load after canceling a pending connection", async () => {
    let connectCallCount = 0;
    const connectDb = vi.fn(() => {
      connectCallCount += 1;
      return connectCallCount === 1 ? new Promise<string>(() => undefined) : Promise.resolve("pg-1");
    });
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    const listDatabases = vi.fn().mockResolvedValue([{ name: "app" }]);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      listDatabases,
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];
    store.treeNodes = [
      {
        id: connection.id,
        label: connection.name,
        type: "connection",
        connectionId: connection.id,
        isLoading: false,
        children: [],
      },
    ];

    void store.loadDatabases(connection.id).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectDb).toHaveBeenCalledTimes(1);
    const firstAttempt = connectDb.mock.calls[0]?.[1];

    await expect(store.cancelConnecting(connection.id)).resolves.toBe(true);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, firstAttempt);
    expect(store.treeNodes[0]?.isLoading).toBe(false);

    await store.loadDatabases(connection.id);

    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb.mock.calls[1]?.[1]).not.toBe(firstAttempt);
    expect(listDatabases).toHaveBeenCalledTimes(1);
    expect(store.connectedIds.has(connection.id)).toBe(true);
    expect(store.treeNodes[0]?.isExpanded).toBe(true);
  }, 10_000);

  it("allows reconnecting the same connection while a scoped disconnect is pending", async () => {
    let resolveDisconnect!: () => void;
    const connectDb = vi.fn().mockResolvedValue("pg-1");
    const disconnectDb = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDisconnect = resolve;
        }),
    );

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];
    store.treeNodes = [
      {
        id: connection.id,
        label: connection.name,
        type: "connection",
        connectionId: connection.id,
        isLoading: true,
        isExpanded: true,
        children: [],
      },
    ];

    await store.connect(connection);
    expect(store.connectedIds.has(connection.id)).toBe(true);
    const firstAttempt = connectDb.mock.calls[0]?.[1];

    const disconnect = store.disconnect(connection.id);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, firstAttempt);
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.treeNodes[0]?.isLoading).toBe(false);
    expect(store.treeNodes[0]?.isExpanded).toBe(false);

    await store.connect(connection);
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb.mock.calls[1]?.[1]).not.toBe(firstAttempt);
    expect(store.connectedIds.has(connection.id)).toBe(true);

    resolveDisconnect();
    await disconnect;

    expect(store.connectedIds.has(connection.id)).toBe(true);
    expect(store.connectionErrors[connection.id]).toBeUndefined();
  }, 10_000);

  it("keeps a newer reconnect error when an older scoped disconnect finishes later", async () => {
    let resolveDisconnect!: () => void;
    let connectCallCount = 0;
    const connectDb = vi.fn(() => {
      connectCallCount += 1;
      return connectCallCount === 1 ? Promise.resolve("pg-1") : Promise.reject(new Error("reconnect failed"));
    });
    const disconnectDb = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDisconnect = resolve;
        }),
    );

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      listInstalledAgents: vi.fn().mockResolvedValue([]),
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];

    await store.connect(connection);
    const firstAttempt = connectDb.mock.calls[0]?.[1];

    const disconnect = store.disconnect(connection.id);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, firstAttempt);

    await expect(store.connect(connection)).rejects.toThrow("reconnect failed");
    expect(store.connectionErrors[connection.id]).toBe("reconnect failed");

    resolveDisconnect();
    await disconnect;

    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toBe("reconnect failed");
  }, 10_000);

  it("scopes a normal disconnect to the active connection attempt when one is running", async () => {
    let resolveConnect!: (connectionId: string) => void;
    const connectDb = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const disconnectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSchemaCache: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { CONNECTION_ATTEMPT_CANCELLED_MESSAGE, useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];

    const connect = store.connect(connection).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);
    const activeAttempt = connectDb.mock.calls[0]?.[1];

    await store.disconnect(connection.id);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, activeAttempt);
    expect(store.connectedIds.has(connection.id)).toBe(false);

    resolveConnect(connection.id);
    await vi.advanceTimersByTimeAsync(1);
    const error = await connect;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(disconnectDb).toHaveBeenLastCalledWith(connection.id, activeAttempt);
    expect(store.connectedIds.has(connection.id)).toBe(false);
  }, 10_000);

  it("cleans up backend state when a cancelled connection later succeeds", async () => {
    let resolveConnect!: (connectionId: string) => void;
    const connectDb = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const disconnectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { CONNECTION_ATTEMPT_CANCELLED_MESSAGE, useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];

    const ensure = store.ensureConnected(connection.id).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);
    const attempt = connectDb.mock.calls[0]?.[1];

    await expect(store.cancelConnecting(connection.id)).resolves.toBe(true);
    expect(disconnectDb).toHaveBeenCalledTimes(1);
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, attempt);

    resolveConnect(connection.id);
    await vi.advanceTimersByTimeAsync(1);
    const error = await ensure;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(disconnectDb).toHaveBeenCalledTimes(2);
    expect(disconnectDb).toHaveBeenLastCalledWith(connection.id, attempt);
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toBeUndefined();
  }, 10_000);

  it("keeps errors from earlier cancelled attempts hidden after a second cancel", async () => {
    let rejectFirstConnect!: (error: Error) => void;
    let rejectSecondConnect!: (error: Error) => void;
    let connectCallCount = 0;
    const connectDb = vi.fn(() => {
      connectCallCount += 1;
      return new Promise<string>((_, reject) => {
        if (connectCallCount === 1) {
          rejectFirstConnect = reject;
        } else {
          rejectSecondConnect = reject;
        }
      });
    });
    const disconnectDb = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      disconnectDb,
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    }));

    const { CONNECTION_ATTEMPT_CANCELLED_MESSAGE, useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ connect_timeout_secs: 10 });
    store.connections = [connection];

    const firstEnsure = store.ensureConnected(connection.id).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectDb).toHaveBeenCalledTimes(1);
    await expect(store.cancelConnecting(connection.id)).resolves.toBe(true);

    const secondEnsure = store.ensureConnected(connection.id).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1);
    expect(connectDb).toHaveBeenCalledTimes(2);
    await expect(store.cancelConnecting(connection.id)).resolves.toBe(true);

    rejectFirstConnect(new Error("first connection failed after cancel"));
    const firstError = await firstEnsure;
    expect(firstError).toBeInstanceOf(Error);
    expect(firstError.message).toContain(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(store.connectionErrors[connection.id]).toBeUndefined();

    rejectSecondConnect(new Error("second connection failed after cancel"));
    const secondError = await secondEnsure;
    expect(secondError).toBeInstanceOf(Error);
    expect(secondError.message).toContain(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    expect(store.connectionErrors[connection.id]).toBeUndefined();
  }, 10_000);
});
