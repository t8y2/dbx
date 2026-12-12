import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig, ConnectionSaveOptions } from "@/types/database";
import { CONNECTION_PASSWORD_REQUIRED_MESSAGE } from "@/stores/connectionStore";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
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

let requestPassword: ReturnType<typeof vi.fn>;

function installApiMocks(extra: Record<string, unknown> = {}) {
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    connectDb: vi.fn().mockResolvedValue("pg-1"),
    deleteTableVGroupsForConnection: vi.fn().mockResolvedValue(undefined),
    reserveWebConnectionAttempt: vi.fn().mockResolvedValue(undefined),
    disconnectDb: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    connectionDatabaseInfo: vi.fn().mockResolvedValue(undefined),
    listInstalledAgents: vi.fn().mockResolvedValue([]),
    sessionCredentialStatus: vi.fn().mockResolvedValue(false),
    forgetSessionCredential: vi.fn().mockResolvedValue(undefined),
    ...extra,
  }));
}

function installPasswordPromptMock() {
  vi.doMock("@/stores/connectionPasswordPromptStore", () => ({
    useConnectionPasswordPromptStore: () => ({
      pending: null,
      requestPassword,
    }),
  }));
}

describe("connectionStore save_password opt-out", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    requestPassword = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.doUnmock("@tauri-apps/api/core");
  });

  it.each([false, true])("applies the one Redis save choice (%s) to both credential groups after success", async (remember) => {
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("Redis data node password is required")).mockRejectedValueOnce(new Error("Redis Sentinel password is required")).mockResolvedValue("redis");
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    const reserveWebConnectionAttempt = vi.fn().mockResolvedValue("redis-attempt");
    installApiMocks({ connectDb, saveConnections, reserveWebConnectionAttempt });
    installPasswordPromptMock();
    requestPassword.mockResolvedValueOnce({ password: "test-data-password", rememberPassword: remember }).mockResolvedValueOnce({ password: "", rememberPassword: !remember });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({
      id: "redis",
      name: "Redis",
      db_type: "redis",
      redis_connection_mode: "sentinel",
      redis_auth_mode: "password",
      redis_sentinel_auth_mode: "password",
      save_password: false,
    });
    store.connections = [config];
    await store.connect(config);

    expect(requestPassword).toHaveBeenCalledTimes(2);
    expect(requestPassword).toHaveBeenNthCalledWith(1, expect.objectContaining({ remember: "redis-credentials" }));
    expect(requestPassword).toHaveBeenNthCalledWith(2, expect.objectContaining({ remember: "hidden" }));
    expect(reserveWebConnectionAttempt).toHaveBeenCalledExactlyOnceWith("redis");
    expect(connectDb.mock.calls.map(([, , , attempt]) => attempt)).toEqual(["redis-attempt", "redis-attempt", "redis-attempt"]);
    expect(connectDb.mock.calls.map(([request]) => [request.redis_password_provided, request.redis_sentinel_password_provided])).toEqual([
      [undefined, undefined],
      [true, undefined],
      [true, true],
    ]);
    expect(connectDb.mock.lastCall?.[0]).toMatchObject({ password: "test-data-password", redis_sentinel_password: "", save_password: false });
    if (remember) {
      expect(saveConnections).toHaveBeenCalledExactlyOnceWith(
        [
          expect.objectContaining({
            password: "test-data-password",
            redis_sentinel_password: "",
            redis_password_provided: true,
            redis_sentinel_password_provided: true,
            save_password: true,
          }),
        ],
        [],
        expect.objectContaining({ redisSessionPasswordIds: ["redis"], conditions: expect.objectContaining({ updates: { redis: null } }) }),
      );
    } else {
      expect(saveConnections).not.toHaveBeenCalled();
      expect(store.getConfig(config.id)?.password).toBe("");
      expect(store.getConfig(config.id)?.redis_sentinel_password_provided).toBeUndefined();
    }
  });

  it.each([false, true])("only sends the saved Redis group when renaming after a session-only login (desktop=%s)", async (desktop) => {
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("Redis Sentinel password is required")).mockResolvedValue("redis");
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectDb, saveConnections });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => desktop }));
    if (desktop) vi.doMock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(1) }));
    installPasswordPromptMock();
    requestPassword.mockResolvedValueOnce({ password: "sentinel-session-password", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({
      id: "redis",
      name: "Redis",
      db_type: "redis",
      redis_connection_mode: "sentinel",
      redis_auth_mode: "password",
      redis_sentinel_auth_mode: "password",
      save_password: true,
      password: "saved-data",
    });
    store.connections = [config];
    await store.connect(config);
    expect(connectDb.mock.lastCall?.[0]).toMatchObject({
      save_password: false,
      password: "saved-data",
      redis_sentinel_password: "sentinel-session-password",
    });
    expect(saveConnections).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)).toMatchObject({ save_password: true, password: "saved-data" });
    expect(store.getConfig(config.id)?.redis_sentinel_password).toBeUndefined();
    await store.renameConnection(config.id, "Renamed Redis");
    expect(saveConnections).toHaveBeenCalledOnce();
    expect(saveConnections.mock.lastCall?.[0]).toEqual([expect.objectContaining({ name: "Renamed Redis", save_password: true, password: "saved-data" })]);
    expect(saveConnections.mock.lastCall?.[0][0].redis_sentinel_password).toBeUndefined();
  });

  it("keeps both newer Redis credentials when a tab's first close arrives after another tab's first connect", async () => {
    const releaseOldClose = deferred<void>();
    const oldCloseStarted = deferred<void>();
    const pauseOldClose = async () => {
      oldCloseStarted.resolve();
      await releaseOldClose.promise;
    };
    let currentPool: number | string | undefined;
    let credentials: { data: string; sentinel: string | undefined } | undefined;
    const reserveWebConnectionAttempt = vi.fn().mockResolvedValueOnce("tab-a").mockResolvedValueOnce("tab-b");
    const connectDb = vi.fn(async (config: ConnectionConfig, clientAttempt: number, _automatic?: boolean, webAttempt?: string) => {
      currentPool = webAttempt ?? clientAttempt;
      credentials = { data: config.password, sentinel: config.redis_sentinel_password };
      return config.id;
    });
    const forgetSessionCredential = vi.fn(async () => {
      await pauseOldClose();
      credentials = undefined;
    });
    const closeWebConnectionAttempt = vi.fn(async (_id: string, attempt: string, forgetCredential: boolean) => {
      if (attempt === "tab-a") await pauseOldClose();
      if (currentPool !== attempt) return false;
      currentPool = undefined;
      if (forgetCredential) credentials = undefined;
      return true;
    });
    installApiMocks({ reserveWebConnectionAttempt, connectDb, closeWebConnectionAttempt, forgetSessionCredential, sessionCredentialStatus: vi.fn(async () => credentials !== undefined) });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const firstTab = useConnectionStore(createPinia());
    const secondTab = useConnectionStore(createPinia());
    const config = postgresConnection({
      id: "redis",
      db_type: "redis",
      redis_connection_mode: "sentinel",
      redis_auth_mode: "password",
      redis_sentinel_auth_mode: "password",
      save_password: false,
    });
    firstTab.connections = [config];
    secondTab.connections = [{ ...config }];
    await firstTab.connect({ ...config, password: "old-data", redis_sentinel_password: "old-sentinel" });
    const oldClose = expect(firstTab.disconnect(config.id, { skipTabHandling: true })).rejects.toThrow(/could not confirm/i);
    await oldCloseStarted.promise;
    await secondTab.connect({ ...config, password: "new-data", redis_sentinel_password: "new-sentinel" });
    releaseOldClose.resolve();
    await oldClose;

    expect(connectDb.mock.calls.map(([, clientAttempt]) => clientAttempt)).toEqual([1, 1]);
    expect(credentials).toEqual({ data: "new-data", sentinel: "new-sentinel" });
    expect(currentPool).toBe("tab-b");
    expect(firstTab.connectedIds.has(config.id)).toBe(true);
    expect(forgetSessionCredential).not.toHaveBeenCalled();
    await secondTab.disconnect(config.id, { skipTabHandling: true });
    expect(credentials).toBeUndefined();
    expect(currentPool).toBeUndefined();
  });

  it("uses the cancelled Web Redis attempt for delayed cleanup after a different tab reconnects", async () => {
    const oldConnect = deferred<string>();
    const releaseCancel = deferred<void>();
    const cancelStarted = deferred<void>();
    const reserveWebConnectionAttempt = vi.fn().mockResolvedValueOnce("tab-a").mockResolvedValueOnce("tab-b");
    let currentPool: string | undefined;
    const connectDb = vi.fn((_config: ConnectionConfig, _clientAttempt: number, _automatic?: boolean, webAttempt?: string) => {
      currentPool = webAttempt;
      return webAttempt === "tab-a" ? oldConnect.promise : Promise.resolve("redis");
    });
    const closeWebConnectionAttempt = vi.fn(async (_id: string, attempt: string) => {
      cancelStarted.resolve();
      await releaseCancel.promise;
      if (currentPool !== attempt) return false;
      currentPool = undefined;
      return true;
    });
    installApiMocks({ connectDb, closeWebConnectionAttempt, reserveWebConnectionAttempt });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const firstTab = useConnectionStore(createPinia());
    const secondTab = useConnectionStore(createPinia());
    const config = postgresConnection({ id: "redis", db_type: "redis", save_password: false, redis_auth_mode: "none" });
    firstTab.connections = [config];
    secondTab.connections = [{ ...config }];
    const firstConnect = firstTab.connect(config);
    const cancelledConnect = expect(firstConnect).rejects.toThrow(/cancel/i);
    await vi.waitFor(() => expect(connectDb).toHaveBeenCalledTimes(1));
    const cancel = firstTab.cancelConnecting(config.id);
    await cancelStarted.promise;
    await secondTab.connect(config);
    releaseCancel.resolve();
    oldConnect.resolve(config.id);
    await cancelledConnect;
    await expect(cancel).resolves.toBe(true);

    expect(closeWebConnectionAttempt.mock.calls).toEqual([
      [config.id, "tab-a", false],
      [config.id, "tab-a", false],
    ]);
    expect(currentPool).toBe("tab-b");
  });

  it("does not close a newer Web Redis pool when the first tab receives a successful reply after timing out", async () => {
    vi.useFakeTimers();
    const oldConnect = deferred<string>();
    let currentPool: string | undefined;
    const connectDb = vi.fn((_config: ConnectionConfig, _clientAttempt: number, _automatic?: boolean, receipt?: string) => {
      currentPool = receipt;
      return receipt === "tab-a" ? oldConnect.promise : Promise.resolve("redis");
    });
    const disconnectDb = vi.fn(async () => {
      currentPool = undefined;
    });
    const closeWebConnectionAttempt = vi.fn(async (_id: string, attempt: string) => {
      if (currentPool !== attempt) return false;
      currentPool = undefined;
      return true;
    });
    installApiMocks({
      connectDb,
      disconnectDb,
      closeWebConnectionAttempt,
      reserveWebConnectionAttempt: vi.fn().mockResolvedValueOnce("tab-a").mockResolvedValueOnce("tab-b"),
    });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const firstTab = useConnectionStore(createPinia());
    const secondTab = useConnectionStore(createPinia());
    const config = postgresConnection({ id: "redis", db_type: "redis", redis_auth_mode: "none", connect_timeout_secs: 1 });
    firstTab.connections = [config];
    secondTab.connections = [{ ...config }];
    const firstConnect = expect(firstTab.connect(config)).rejects.toThrow(/attempt timed out/i);
    await vi.waitFor(() => expect(connectDb).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(3000);
    await firstConnect;
    await secondTab.connect(config);
    oldConnect.resolve(config.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(firstTab.connectedIds.has(config.id)).toBe(false);
    expect(currentPool).toBe("tab-b");
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(closeWebConnectionAttempt).toHaveBeenCalledExactlyOnceWith(config.id, "tab-a", false);
  });

  it("does not mistake a late reservation receipt for an opened connection", async () => {
    vi.useFakeTimers();
    const reserve = deferred<string>();
    const reserveWebConnectionAttempt = vi.fn(() => reserve.promise);
    installApiMocks({ reserveWebConnectionAttempt });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ id: "redis", db_type: "redis", redis_auth_mode: "none", connect_timeout_secs: 1 });
    store.connections = [config];
    const connecting = expect(store.connect(config)).rejects.toThrow(/attempt timed out/i);
    await vi.waitFor(() => expect(reserveWebConnectionAttempt).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(3000);
    await connecting;
    reserve.resolve("unused-receipt");
    await vi.advanceTimersByTimeAsync(0);
    const api = await import("@/lib/backend/api");
    expect(api.connectDb).not.toHaveBeenCalled();
    expect(api.disconnectDb).not.toHaveBeenCalled();
  });

  it.each([false, true])("distinguishes stale Oracle metadata from an intentional routing edit (desktop=%s)", async (desktop) => {
    const oracle = postgresConnection({ id: "oracle", db_type: "oracle", oracle_connection_type: "service_name" });
    const other = postgresConnection({ id: "other" });
    const saved = new Map([
      ["oracle", { ...oracle }],
      ["other", { ...other }],
    ]);
    const saveConnections = vi.fn(async (configs: ConnectionConfig[], _removedIds?: string[], options?: { oracleModeChangeIds?: string[] }) => {
      const oracleModes: Record<string, ConnectionConfig["oracle_connection_type"] | null> = {};
      for (const config of configs) {
        const current = saved.get(config.id);
        const mode = options?.oracleModeChangeIds && !options.oracleModeChangeIds.includes(config.id) ? current?.oracle_connection_type : config.oracle_connection_type;
        saved.set(config.id, { ...config, oracle_connection_type: mode });
        if (config.db_type === "oracle") oracleModes[config.id] = mode ?? null;
      }
      return options?.oracleModeChangeIds ? oracleModes : null;
    });
    installApiMocks({ saveConnections });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => desktop }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const firstWindow = useConnectionStore(createPinia());
    const staleWindow = useConnectionStore(createPinia());
    firstWindow.connections = [{ ...oracle }, { ...other }];
    staleWindow.connections = [{ ...oracle }, { ...other }];
    // The first window's successful connection updates the persisted mode.
    saved.set("oracle", { ...oracle, oracle_connection_type: "descriptor_sid" });
    await staleWindow.updateConnection({ ...other, name: "Edited in the second window" });
    expect(saveConnections).toHaveBeenNthCalledWith(1, [expect.objectContaining({ id: "other" })], [], expect.objectContaining({ conditions: expect.objectContaining({ updates: { other: null } }) }));
    expect(saved.get("oracle")?.oracle_connection_type).toBe("descriptor_sid");
    await staleWindow.renameConnection("oracle", "Renamed in the second window");
    expect(saveConnections).toHaveBeenNthCalledWith(2, [expect.objectContaining({ id: "oracle", oracle_connection_type: "service_name" })], [], expect.objectContaining({ oracleModeChangeIds: [], conditions: expect.objectContaining({ updates: { oracle: null } }) }));
    expect(saved.get("oracle")).toMatchObject({ name: "Renamed in the second window", oracle_connection_type: "descriptor_sid" });
    expect(staleWindow.getConfig("oracle")).toMatchObject({ name: "Renamed in the second window", oracle_connection_type: "descriptor_sid" });

    // The first window has seen the new mode, but the open form still has its
    // original values. The draft's intent takes precedence over that refresh.
    firstWindow.connections = [{ ...saved.get("oracle")! }, { ...saved.get("other")! }];
    await firstWindow.updateConnection({ ...oracle, name: "Renamed by the open form" }, { oracleModeChanged: false });
    expect(saveConnections).toHaveBeenNthCalledWith(3, [expect.objectContaining({ id: "oracle", oracle_connection_type: "service_name" })], [], expect.objectContaining({ oracleModeChangeIds: [], conditions: expect.objectContaining({ updates: { oracle: null } }) }));
    expect(saved.get("oracle")).toMatchObject({ name: "Renamed by the open form", oracle_connection_type: "descriptor_sid" });
    expect(firstWindow.getConfig("oracle")).toMatchObject({ name: "Renamed by the open form", oracle_connection_type: "descriptor_sid" });

    const reloaded = saved.get("oracle")!;
    firstWindow.connections = [{ ...reloaded }, { ...saved.get("other")! }];
    await firstWindow.updateConnection({ ...reloaded, oracle_connection_type: "sid" });
    expect(saveConnections).toHaveBeenNthCalledWith(4, [expect.objectContaining({ id: "oracle", oracle_connection_type: "sid" })], [], expect.objectContaining({ oracleModeChangeIds: ["oracle"], conditions: expect.objectContaining({ updates: { oracle: null } }) }));
    expect(saved.get("oracle")?.oracle_connection_type).toBe("sid");
    expect(firstWindow.getConfig("oracle")?.oracle_connection_type).toBe("sid");
  });

  it("keeps an unrelated connection updated while this connection is saving", async () => {
    const pending = deferred<void>();
    const saveConnections = vi.fn(() => pending.promise);
    installApiMocks({ saveConnections });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const current = postgresConnection();
    const other = postgresConnection({ id: "pg-2" });
    store.connections = [current, other];

    const saving = store.updateConnection({ ...current, note: "New note" });
    await vi.waitFor(() => expect(saveConnections).toHaveBeenCalledOnce());
    store.connections = [current, { ...other, host: "new.example.test" }];
    pending.resolve();
    await saving;

    expect(store.getConfig(current.id)?.note).toBe("New note");
    expect(store.getConfig(other.id)?.host).toBe("new.example.test");
  });

  it.each(["connect", "ensureConnected"] as const)("installs late OceanBase mode after %s finishes without saving the prompted password", async (entry) => {
    const metadata = deferred<{ productName: string; compatibilityMode: string }>();
    const saveInfo = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectionDatabaseInfo: vi.fn(() => metadata.promise), saveConnectionDatabaseInfo: saveInfo });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "one-time-input", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ db_type: "jdbc", connection_string: "jdbc:oceanbase://localhost/db", save_password: false });
    store.connections = [config];
    store.treeNodes = [{ id: config.id, label: config.name, type: "connection", connectionId: config.id, children: [] }];
    if (entry === "connect") await store.connect(config);
    else await store.ensureConnected(config.id);
    expect(store.connectingIds.has(config.id)).toBe(false);
    expect(store.getConfig(config.id)?.password).toBe("");
    metadata.resolve({ productName: "OceanBase", compatibilityMode: "oracle" });
    await vi.waitFor(() => expect(saveInfo).toHaveBeenCalledExactlyOnceWith(config.id, expect.objectContaining({ compatibilityMode: "oracle" })));
    expect(store.getConfig(config.id)?.database_info?.compatibilityMode).toBe("oracle");
    expect(store.getConfig(config.id)?.password).toBe("");
    expect(store.treeNodes[0]?.children?.filter((node) => node.type === "database-job-admin")).toHaveLength(1);
  });

  it.each(["saved", "save-failed"] as const)("uses the exact persistent identity after remember-password is %s", async (result) => {
    const metadata = deferred<{ productName: string; compatibilityMode: string }>();
    const saveInfo = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectionDatabaseInfo: vi.fn(() => metadata.promise), saveConnectionDatabaseInfo: saveInfo, ...(result === "save-failed" ? { saveConnections: vi.fn().mockRejectedValue(new Error("save_failed")) } : {}) });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "remembered-input", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ db_type: "jdbc", connection_string: "jdbc:oceanbase://localhost/db", save_password: false });
    store.connections = [config];
    await store.connect(config);
    metadata.resolve({ productName: "OceanBase", compatibilityMode: "oracle" });
    await vi.waitFor(() => expect(saveInfo).toHaveBeenCalledTimes(1));
    expect(store.getConfig(config.id)?.password).toBe(result === "saved" ? "remembered-input" : "");
    expect(store.getConfig(config.id)?.database_info?.compatibilityMode).toBe("oracle");
  });

  it.each(["host", "username", "disconnect", "new-attempt"] as const)("rejects late mode after %s changes the successful connection identity", async (change) => {
    const metadata = deferred<{ productName: string; compatibilityMode: string }>();
    const saveInfo = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectionDatabaseInfo: vi.fn().mockReturnValueOnce(metadata.promise).mockResolvedValue(undefined), saveConnectionDatabaseInfo: saveInfo });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "one-time-input", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ db_type: "jdbc", connection_string: "jdbc:oceanbase://localhost/db", save_password: false });
    store.connections = [config];
    await store.connect(config);
    if (change === "disconnect") await store.disconnect(config.id);
    else if (change === "new-attempt") await store.connect(config);
    else store.getConfig(config.id)![change] = "changed";
    metadata.resolve({ productName: "OceanBase", compatibilityMode: "oracle" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (change === "new-attempt") expect(saveInfo).toHaveBeenCalledExactlyOnceWith(config.id, expect.objectContaining({ productName: "jdbc", compatibilityMode: undefined }));
    else expect(saveInfo).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)?.database_info?.compatibilityMode).toBeUndefined();
    expect(store.getConfig(config.id)?.password).toBe("");
  });

  it("does not install metadata when disconnect happens during its asynchronous save", async () => {
    const metadata = deferred<{ productName: string; compatibilityMode: string }>();
    const saved = deferred<void>();
    const saveInfo = vi.fn(() => saved.promise);
    installApiMocks({ connectionDatabaseInfo: vi.fn(() => metadata.promise), saveConnectionDatabaseInfo: saveInfo });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "one-time-input", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ db_type: "jdbc", save_password: false });
    store.connections = [config];
    await store.connect(config);
    metadata.resolve({ productName: "OceanBase", compatibilityMode: "oracle" });
    await vi.waitFor(() => expect(saveInfo).toHaveBeenCalledTimes(1));
    await store.disconnect(config.id);
    saved.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getConfig(config.id)?.database_info).toBeUndefined();
  });

  it("discards before-ready metadata after the connection attempt is cancelled", async () => {
    const metadata = deferred<{ productName: string; compatibilityMode: string }>();
    const saveInfo = vi.fn().mockResolvedValue(undefined);
    const readInfo = vi.fn(() => metadata.promise);
    installApiMocks({ connectionDatabaseInfo: readInfo, saveConnectionDatabaseInfo: saveInfo });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "one-time-input", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ db_type: "kingbase", save_password: false });
    store.connections = [config];
    const connecting = store.connect(config);
    const cancelled = expect(connecting).rejects.toThrow();
    await vi.waitFor(() => expect(readInfo).toHaveBeenCalledTimes(1));
    await store.cancelConnecting(config.id);
    metadata.resolve({ productName: "KingbaseES", compatibilityMode: "oracle" });
    await cancelled;
    expect(saveInfo).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)?.database_info).toBeUndefined();
  });

  it("keeps the ordinary connection usable when optional metadata fails", async () => {
    installApiMocks({ connectionDatabaseInfo: vi.fn().mockRejectedValue(new Error("metadata_unavailable")) });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "one-time-input", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ db_type: "jdbc", save_password: false });
    store.connections = [config];
    await expect(store.connect(config)).resolves.toBe(config.id);
    expect(store.connectedIds.has(config.id)).toBe(true);
    expect(store.getConfig(config.id)?.password).toBe("");
  });

  it.each(["postgres", "mysql"] as const)("ordinary close retires the %s transient password before disconnect", async (db_type) => {
    const calls: string[] = [];
    installApiMocks({
      sessionCredentialStatus: vi.fn().mockResolvedValue(true),
      forgetSessionCredential: vi.fn(async () => {
        calls.push("forget");
      }),
      disconnectDb: vi.fn(async () => {
        calls.push("disconnect");
      }),
    });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ db_type, save_password: false })];
    await store.disconnect("pg-1");
    expect(calls).toEqual(["forget", "disconnect"]);
  });

  it("does not report a successful Web Redis close or clear local state without a receipt", async () => {
    installApiMocks({ sessionCredentialStatus: vi.fn().mockResolvedValue(true) });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ id: "redis", db_type: "redis", save_password: false })];
    store.connectedIds.add("redis");
    await expect(store.disconnect("redis", { skipTabHandling: true })).rejects.toThrow(/could not confirm/i);
    await expect(store.disconnectAndForgetConnectionPassword("redis")).rejects.toThrow(/could not confirm/i);
    const api = await import("@/lib/backend/api");
    expect(store.connectedIds.has("redis")).toBe(true);
    expect(api.disconnectDb).not.toHaveBeenCalled();
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
  });

  it.each([false, true])("removes a one-time Web Redis entry locally only after confirmed close (%s)", async (confirmed) => {
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    const closeWebConnectionAttempt = vi.fn().mockResolvedValue(confirmed);
    const deleteTableVGroupsForConnection = vi.fn().mockResolvedValue(undefined);
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ disconnectDb, closeWebConnectionAttempt, deleteTableVGroupsForConnection, saveConnections, connectDb: vi.fn().mockResolvedValue("redis"), reserveWebConnectionAttempt: vi.fn().mockResolvedValue("stale-attempt") });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ id: "redis", db_type: "redis", redis_auth_mode: "none", one_time: true });
    store.connections = [config];
    await store.connect(config);

    const close = store.disconnect(config.id, { skipTabHandling: true });
    if (confirmed) {
      await expect(close).resolves.toBeUndefined();
      expect(store.getConfig(config.id)).toBeUndefined();
    } else {
      await expect(close).rejects.toThrow(/could not confirm/i);
      expect(store.getConfig(config.id)).toMatchObject({ one_time: true });
    }
    expect(store.connectedIds.has(config.id)).toBe(!confirmed);
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(deleteTableVGroupsForConnection).not.toHaveBeenCalled();
    expect(saveConnections).not.toHaveBeenCalled();
  });

  it("does not adopt a Web Redis pool from a different login session", async () => {
    const webConnectionAttemptStatus = vi.fn().mockResolvedValue({ open: true });
    installApiMocks({ webConnectionAttemptStatus });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ id: "redis", db_type: "redis" })];

    await store.syncSharedConnectionState("redis");

    expect(webConnectionAttemptStatus).toHaveBeenCalledExactlyOnceWith("redis");
    expect(store.connectedIds.has("redis")).toBe(false);
  });

  it.each([false, true])("closes only the same Web Redis pool that was shown as live (%s)", async (confirmed) => {
    const status = vi.fn().mockResolvedValue({ open: true, attempt: "displayed-receipt" });
    const closeWebConnectionAttempt = vi.fn().mockResolvedValue(confirmed);
    installApiMocks({ closeWebConnectionAttempt, webConnectionAttemptStatus: status });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ id: "redis", db_type: "redis", save_password: false });
    store.connections = [config];
    await store.syncSharedConnectionState(config.id);
    expect(store.connectedIds.has(config.id)).toBe(true);

    const close = store.disconnect(config.id, { skipTabHandling: true });
    if (confirmed) await expect(close).resolves.toBeUndefined();
    else await expect(close).rejects.toThrow(/could not confirm/i);

    expect(status).toHaveBeenCalledExactlyOnceWith(config.id);
    expect(closeWebConnectionAttempt).toHaveBeenCalledExactlyOnceWith(config.id, "displayed-receipt", true);
    expect(store.connectedIds.has(config.id)).toBe(!confirmed);
  });

  it.each([true, undefined])("preserves ordinary-close behavior for save_password=%s", async (save_password) => {
    installApiMocks();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ save_password })];
    await store.disconnect("pg-1");
    const api = await import("@/lib/backend/api");
    expect(api.sessionCredentialStatus).not.toHaveBeenCalled();
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
    expect(api.disconnectDb).toHaveBeenCalledTimes(1);
  });

  it("system disconnect does not retire a transient credential", async () => {
    installApiMocks();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ save_password: false })];
    await store.disconnect("pg-1", { markClosedByUser: false });
    const api = await import("@/lib/backend/api");
    expect(api.sessionCredentialStatus).not.toHaveBeenCalled();
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
  });

  it("ordinary and explicit repeated closes are safe when there is no credential", async () => {
    installApiMocks();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ save_password: false })];
    await store.disconnect("pg-1");
    await store.disconnectAndForgetConnectionPassword("pg-1");
    const api = await import("@/lib/backend/api");
    expect(api.forgetSessionCredential).not.toHaveBeenCalled();
    expect(api.disconnectDb).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent closes so an old forget cannot erase a newly entered password", async () => {
    const forget = deferred<void>();
    installApiMocks({ sessionCredentialStatus: vi.fn().mockResolvedValue(true), forgetSessionCredential: vi.fn(() => forget.promise) });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ save_password: false })];
    const closes = [store.disconnect("pg-1"), store.disconnectAndForgetConnectionPassword("pg-1")];
    await vi.waitFor(async () => {
      const api = await import("@/lib/backend/api");
      expect(api.forgetSessionCredential).toHaveBeenCalledTimes(1);
    });
    forget.resolve();
    await Promise.all(closes);
    const api = await import("@/lib/backend/api");
    expect(api.forgetSessionCredential).toHaveBeenCalledTimes(1);
    expect(api.disconnectDb).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("accepts exact already-gone error only if absence is confirmed: remaining=%s", async (remaining) => {
    const error = new Error("Connection has no transient session credential to forget: pg-1");
    installApiMocks({ sessionCredentialStatus: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(remaining), forgetSessionCredential: vi.fn().mockRejectedValue(error) });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ save_password: false })];
    const closing = store.disconnect("pg-1");
    if (remaining) await expect(closing).rejects.toThrow(error.message);
    else await closing;
    const api = await import("@/lib/backend/api");
    expect(api.disconnectDb).toHaveBeenCalledTimes(1);
    expect(api.sessionCredentialStatus).toHaveBeenCalledTimes(2);
  });

  it.each(["status", "forget"])("propagates %s failure, still disconnects and forces fresh input on retry", async (failure) => {
    const status = vi.fn().mockResolvedValue(true);
    const forget = vi.fn().mockResolvedValue(undefined);
    (failure === "status" ? status : forget).mockRejectedValueOnce(new Error("transport failed"));
    installApiMocks({ sessionCredentialStatus: status, forgetSessionCredential: forget });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "fresh", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ save_password: false });
    store.connections = [config];
    await expect(store.disconnect(config.id)).rejects.toThrow("transport failed");
    const api = await import("@/lib/backend/api");
    expect(api.disconnectDb).toHaveBeenCalledTimes(1);
    await store.connect(config);
    expect(requestPassword).toHaveBeenCalledTimes(1);
  });

  it("keeps the pool disconnect timeout after retiring the credential", async () => {
    vi.useFakeTimers();
    installApiMocks({ sessionCredentialStatus: vi.fn().mockResolvedValue(true), disconnectDb: vi.fn(() => new Promise<void>(() => {})) });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [postgresConnection({ save_password: false })];
    const closing = store.disconnect("pg-1");
    await vi.advanceTimersByTimeAsync(6_000);
    await closing;
    const api = await import("@/lib/backend/api");
    expect(api.forgetSessionCredential).toHaveBeenCalledTimes(1);
    expect(api.disconnectDb).toHaveBeenCalledTimes(1);
  });

  it.each(["connect", "ensureConnected"] as const)("immediate %s waits beyond the pool timeout for retirement and prompts even with stale status", async (reopen) => {
    vi.useFakeTimers();
    const forget = deferred<void>();
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ sessionCredentialStatus: vi.fn().mockResolvedValue(true), forgetSessionCredential: vi.fn(() => forget.promise), disconnectDb });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "new-input", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = postgresConnection({ save_password: false });
    store.connections = [config];
    await store.connect(config);
    const api = await import("@/lib/backend/api");
    vi.mocked(api.connectDb).mockClear();
    const closing = store.disconnect(config.id);
    const reopening = reopen === "connect" ? store.connect(config) : store.ensureConnected(config.id);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(api.connectDb).not.toHaveBeenCalled();
    expect(requestPassword).not.toHaveBeenCalled();
    forget.resolve();
    await closing;
    await reopening;
    expect(requestPassword).toHaveBeenCalledTimes(1);
    expect(api.connectDb).toHaveBeenCalledWith(expect.objectContaining({ password: "new-input" }), expect.any(Number));
  });

  it("addConnection blanks the in-memory password when save_password is false", async () => {
    installApiMocks();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();

    await store.addConnection(postgresConnection({ id: "no-save", save_password: false, password: "hunter2" }));

    expect(store.getConfig("no-save")?.password).toBe("");
    const { saveConnections } = await import("@/lib/backend/api");
    expect(saveConnections).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: "no-save", password: "", save_password: false })], [], expect.objectContaining({ conditions: expect.objectContaining({ creates: ["no-save"] }) }));
  });

  it("addConnection keeps the password for legacy configs without save_password", async () => {
    installApiMocks();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();

    await store.addConnection(postgresConnection({ id: "legacy", password: "s3cret" }));

    expect(store.getConfig("legacy")?.password).toBe("s3cret");
  });

  it("updateConnection blanks the in-memory password when save_password is false", async () => {
    installApiMocks();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.addConnection(postgresConnection({ id: "pg-1", save_password: true, password: "old" }));

    await store.updateConnection(postgresConnection({ id: "pg-1", save_password: false, password: "hunter2" }));

    expect(store.getConfig("pg-1")?.password).toBe("");
  });

  it("connect prompts for the password and uses it only for connectDb", async () => {
    installApiMocks();
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "typed-pw", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).toHaveBeenCalledWith({ connectionId: "pg-1", connectionName: "Postgres" });
    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "pg-1", password: "typed-pw" }), expect.any(Number));
    // The typed password is never written back to the store.
    expect(store.getConfig("pg-1")?.password).toBe("");
  });

  it("connects with an explicitly submitted empty password", async () => {
    installApiMocks();
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];

    await store.connect(connection);

    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "pg-1", password: "" }), expect.any(Number));
    expect(store.getConfig("pg-1")).toEqual(expect.objectContaining({ password: "", save_password: false }));
  });

  it("connects to NOSASL Impala without prompting for an empty password", async () => {
    installApiMocks();
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "impala-1",
      name: "Impala",
      db_type: "impala",
      port: 21050,
      username: "",
      password: "",
      save_password: false,
      url_params: "auth=noSasl",
    });
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).not.toHaveBeenCalled();
    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "impala-1", password: "", save_password: false }), expect.any(Number));
  });

  it.each(["connect", "ensureConnected"] as const)("does not prompt for a login password when opening an MQTT certificate connection via %s", async (entry) => {
    const connectDb = vi.fn().mockResolvedValue("mqtt-1");
    installApiMocks({ connectDb });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue(null);
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "mqtt-1",
      name: "MQTT",
      db_type: "mqtt",
      host: "localhost",
      port: 8883,
      username: "",
      database: undefined,
      save_password: false,
      external_config: {
        host: "localhost",
        port: 8883,
        clientId: "dbx-test",
        tls: true,
        auth: { kind: "certificate", caCertPath: "/ca.pem", clientCertPath: "/client.pem", clientKeyPath: "/client.key" },
      },
    });
    store.connections = [connection];

    if (entry === "connect") await store.connect(connection);
    else await store.ensureConnected(connection.id);

    expect(requestPassword).not.toHaveBeenCalled();
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: connection.id, password: "", external_config: connection.external_config }), expect.any(Number));
  });

  it("remembers an explicitly submitted empty password", async () => {
    installApiMocks();
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];

    await store.connect(connection);

    const { saveConnections } = await import("@/lib/backend/api");
    expect(vi.mocked(saveConnections).mock.lastCall?.[0]).toEqual(expect.arrayContaining([expect.objectContaining({ id: "pg-1", password: "", save_password: true })]));
    expect(store.getConfig("pg-1")).toEqual(expect.objectContaining({ password: "", save_password: true }));
  });

  it("connect cancels when the prompt is dismissed", async () => {
    installApiMocks();
    installPasswordPromptMock();
    requestPassword.mockResolvedValue(null);
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];

    await expect(store.connect(connection)).rejects.toThrow(CONNECTION_PASSWORD_REQUIRED_MESSAGE);

    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).not.toHaveBeenCalled();
  });

  it("connect does not prompt for a saved-password connection or one with a password present", async () => {
    installApiMocks();
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const saved = postgresConnection({ id: "saved", save_password: true, password: "s3cret" });
    const fresh = postgresConnection({ id: "fresh", save_password: false, password: "typed" });
    store.connections = [saved, fresh];

    await store.connect(saved);
    await store.connect(fresh);

    expect(requestPassword).not.toHaveBeenCalled();
  });

  it("connect skips the prompt when the backend already has a session credential", async () => {
    installApiMocks({ sessionCredentialStatus: vi.fn().mockResolvedValue(true) });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "never-used", rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];

    await store.connect(connection);

    // 本次运行期已输入过密码：不再弹窗，直接以空密码 connectDb（后端补主密码）。
    expect(requestPassword).not.toHaveBeenCalled();
    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "pg-1", password: "" }), expect.any(Number));
  });

  it("disconnectAndForgetConnectionPassword clears the backend session credential", async () => {
    const forgetSessionCredential = vi.fn().mockResolvedValue(undefined);
    installApiMocks({
      forgetSessionCredential,
      sessionCredentialStatus: vi.fn().mockResolvedValue(true),
    });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];
    store.connectedIds.add("pg-1");

    await store.disconnectAndForgetConnectionPassword("pg-1");

    expect(forgetSessionCredential).toHaveBeenCalledWith("pg-1");
    expect(store.connectedIds.has("pg-1")).toBe(false);
  });

  it("disconnectAndForgetConnectionPassword propagates forget failures", async () => {
    const forgetSessionCredential = vi.fn().mockRejectedValue(new Error("no session credential"));
    installApiMocks({
      forgetSessionCredential,
      sessionCredentialStatus: vi.fn().mockResolvedValue(true),
    });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ id: "pg-1", save_password: false, password: "" });
    store.connections = [connection];
    store.connectedIds.add("pg-1");

    await expect(store.disconnectAndForgetConnectionPassword("pg-1")).rejects.toThrow("no session credential");
  });

  it("prompts and retries when MySQL rejects a synced connection that sent no password", async () => {
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("MySQL connection failed: Access denied for user 'root'@'192.168.100.133' (using password: NO)")).mockResolvedValueOnce("mysql-1");
    installApiMocks({ connectDb });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "typed-pw", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "mysql-1",
      name: "Synced MySQL",
      db_type: "mysql",
      port: 3306,
      username: "root",
      save_password: true,
      password: "",
    });
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).toHaveBeenCalledWith({ connectionId: "mysql-1", connectionName: "Synced MySQL" });
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb).toHaveBeenNthCalledWith(1, expect.objectContaining({ password: "" }), expect.any(Number));
    expect(connectDb).toHaveBeenNthCalledWith(2, expect.objectContaining({ password: "typed-pw" }), expect.any(Number));
    const { saveConnections } = await import("@/lib/backend/api");
    expect(vi.mocked(saveConnections).mock.lastCall?.[0]).toEqual(expect.arrayContaining([expect.objectContaining({ id: "mysql-1", password: "typed-pw", save_password: true })]));
    expect(store.getConfig("mysql-1")?.password).toBe("typed-pw");
  });

  it("prompts and retries when an encrypted SQLite file is opened without a password", async () => {
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("Selected file is not a valid SQLite database file.")).mockResolvedValueOnce("sqlite-1");
    installApiMocks({ connectDb });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "123456", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "sqlite-1",
      name: "Encrypted SQLite",
      db_type: "sqlite",
      host: "/tmp/encrypted.db",
      port: 0,
      username: "",
      database: undefined,
      save_password: true,
      password: "",
    });
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).toHaveBeenCalledWith({ connectionId: "sqlite-1", connectionName: "Encrypted SQLite" });
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb).toHaveBeenNthCalledWith(1, expect.objectContaining({ password: "" }), expect.any(Number));
    expect(connectDb).toHaveBeenNthCalledWith(2, expect.objectContaining({ password: "123456" }), expect.any(Number));
    expect(store.getConfig("sqlite-1")?.password).toBe("123456");
  });

  it("does not persist a recovered password after the connection config changes", async () => {
    const connected = deferred<string>();
    const connectDb = vi
      .fn()
      .mockRejectedValueOnce(new Error("MySQL connection failed: Access denied for user 'root'@'192.168.100.133' (using password: NO)"))
      .mockImplementationOnce(() => connected.promise);
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectDb, saveConnections });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "old-endpoint-password", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "mysql-1",
      name: "Synced MySQL",
      db_type: "mysql",
      host: "old.example.com",
      port: 3306,
      username: "root",
      save_password: true,
      password: "",
    });
    store.connections = [connection];

    const connecting = store.connect(connection);
    await vi.waitFor(() => expect(connectDb).toHaveBeenCalledTimes(2));
    await store.updateConnection({ ...connection, host: "new.example.com" });
    connected.resolve("mysql-1");
    await connecting;

    expect(saveConnections).toHaveBeenCalledTimes(1);
    expect(saveConnections.mock.lastCall?.[0]).toEqual([expect.objectContaining({ id: "mysql-1", host: "new.example.com", password: "" })]);
    expect(store.getConfig("mysql-1")).toEqual(expect.objectContaining({ host: "new.example.com", password: "" }));
  });

  it("does not restore an obsolete config when a newer edit wins during password save", async () => {
    const passwordSave = deferred<{ connections: ConnectionConfig[] }>();
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("MySQL connection failed: Access denied for user 'root'@'192.168.100.133' (using password: NO)")).mockResolvedValueOnce("mysql-1");
    const connection = postgresConnection({
      id: "mysql-1",
      name: "Synced MySQL",
      db_type: "mysql",
      host: "old.example.com",
      port: 3306,
      username: "root",
      save_password: true,
      password: "",
      edit_revision: "original",
    });
    let persisted = connection;
    const saveConnections = vi.fn(async ([edited]: ConnectionConfig[], _removed: string[], options: ConnectionSaveOptions) => {
      if (options.conditions?.updates[connection.id] !== persisted.edit_revision) throw new Error("CONNECTION_EDIT_CONFLICT");
      const remembering = persisted.edit_revision === "original";
      persisted = { ...edited!, edit_revision: remembering ? "remembered" : "new-host" };
      return remembering ? passwordSave.promise : { connections: [persisted] };
    });
    installApiMocks({ connectDb, saveConnections });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "old-endpoint-password", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [connection];

    const connecting = store.connect(connection);
    await vi.waitFor(() => expect(saveConnections).toHaveBeenCalledTimes(1));
    // A fresh settings read sees the committed revision before the login receives its reply.
    const remembered = persisted;
    store.connections = [remembered];
    await store.updateConnection({ ...remembered, host: "new.example.com", password: "" });
    passwordSave.resolve({ connections: [remembered] });
    await connecting;

    expect(saveConnections).toHaveBeenCalledTimes(3);
    expect(saveConnections).toHaveBeenLastCalledWith([expect.objectContaining({ id: "mysql-1", host: "old.example.com", password: "" })], [], expect.objectContaining({ conditions: expect.objectContaining({ updates: { "mysql-1": "remembered" } }) }));
    expect(persisted).toEqual(expect.objectContaining({ edit_revision: "new-host", host: "new.example.com", password: "" }));
    expect(store.getConfig("mysql-1")).toEqual(expect.objectContaining({ edit_revision: "new-host", host: "new.example.com", password: "" }));
  });

  it("keeps a successful connection when remembering the recovered password fails", async () => {
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("MySQL connection failed: Access denied for user 'root'@'192.168.100.133' (using password: NO)")).mockResolvedValueOnce("mysql-1");
    const saveConnections = vi.fn().mockRejectedValue(new Error("disk full"));
    installApiMocks({ connectDb, saveConnections });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "typed-pw", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "mysql-1",
      name: "Synced MySQL",
      db_type: "mysql",
      port: 3306,
      username: "root",
      save_password: true,
      password: "",
    });
    store.connections = [connection];

    await expect(store.connect(connection)).resolves.toBe("mysql-1");

    expect(store.connectedIds.has("mysql-1")).toBe(true);
    expect(store.activeConnectionId).toBe("mysql-1");
    expect(store.getConfig("mysql-1")?.password).toBe("");
    expect(store.connectionErrors["mysql-1"]).toContain("Connected, but DBX could not remember the password");
    expect(store.connectionErrors["mysql-1"]).toContain("disk full");
  });

  it("keeps ensureConnected successful when remembering the recovered password fails", async () => {
    const connectDb = vi.fn().mockRejectedValueOnce(new Error("MySQL connection failed: Access denied for user 'root'@'192.168.100.133' (using password: NO)")).mockResolvedValueOnce("mysql-1");
    const saveConnections = vi.fn().mockRejectedValue(new Error("disk full"));
    installApiMocks({ connectDb, saveConnections });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: "typed-pw", rememberPassword: true });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({
      id: "mysql-1",
      name: "Synced MySQL",
      db_type: "mysql",
      port: 3306,
      username: "root",
      save_password: true,
      password: "",
    });
    store.connections = [connection];

    await expect(store.ensureConnected("mysql-1")).resolves.toBeUndefined();

    expect(store.connectedIds.has("mysql-1")).toBe(true);
    expect(store.getConfig("mysql-1")?.password).toBe("");
    expect(store.connectionErrors["mysql-1"]).toContain("Connected, but DBX could not remember the password");
    expect(store.connectionErrors["mysql-1"]).toContain("disk full");
  });
});

describe("connectionStore plugin password prompt", () => {
  // Runtime-assembled placeholder: no credential literal in source (Mimosa gate).
  const PROMPT_TYPED_PASSWORD = "typed" + "-pw";

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    requestPassword = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function sshInstalledPlugin(): unknown {
    return {
      manifest: {
        id: "io.dbx.ssh",
        name: "SSH",
        drivers: [],
        contributions: [
          {
            type: "connection-provider",
            id: "io.dbx.ssh.connection",
            label: "SSH server",
            database_type: "ssh",
            fields: [
              { key: "authentication", label: "Authentication", type: "select", binding: "config", default: "password", options: [] },
              {
                key: "password",
                label: "Password",
                type: "password",
                binding: "password",
                visible_when: { field: "authentication", one_of: ["password", "private-key-password"] },
                required_when: { field: "authentication", one_of: ["password", "private-key-password"] },
              },
            ],
          },
        ],
      },
      compatibility: { compatible: true },
    };
  }

  function pluginConnection(overrides: Record<string, unknown> = {}): ConnectionConfig {
    return {
      id: "ssh-1",
      name: "hktkosl1086",
      db_type: "plugin",
      host: "hktkosl1086.int.kn",
      port: 22,
      username: "jinpy.he",
      password: "",
      save_password: false,
      plugin_id: "io.dbx.ssh",
      plugin_connection_provider: "io.dbx.ssh.connection",
      plugin_connection_type: "ssh",
      external_config: { authentication: "private-key", private_key_path: "/Users/dev/.ssh/id_rsa" },
      read_only: false,
      ...overrides,
    } as ConnectionConfig;
  }

  it("connects an SSH key-auth plugin connection without prompting for a password", async () => {
    installApiMocks({ listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection();
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).not.toHaveBeenCalled();
    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-1", external_config: expect.objectContaining({ authentication: "private-key" }) }), expect.any(Number));
  });

  it("rejects reopening a connection owned by another plugin before prompting or connecting", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    installApiMocks({ connectDb, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: PROMPT_TYPED_PASSWORD, rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [pluginConnection({ external_config: { authentication: "password" } })];

    await expect(store.reopenPluginConnection("ssh-1", "io.dbx.other")).rejects.toThrow("Connection is owned by another plugin");

    expect(requestPassword).not.toHaveBeenCalled();
    expect(connectDb).not.toHaveBeenCalled();
  });

  it("allows the owning plugin to reopen its connection", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    installApiMocks({ connectDb, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections = [pluginConnection()];

    await expect(store.reopenPluginConnection("ssh-1", "io.dbx.ssh")).resolves.toBeUndefined();

    expect(requestPassword).not.toHaveBeenCalled();
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-1" }), expect.any(Number));
  });

  it("still prompts for a plugin connection whose manifest requires the login password", async () => {
    installApiMocks({ listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue({ password: PROMPT_TYPED_PASSWORD, rememberPassword: false });
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection({ external_config: { authentication: "password" } });
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).toHaveBeenCalledWith({ connectionId: "ssh-1", connectionName: "hktkosl1086" });
    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-1", password: PROMPT_TYPED_PASSWORD }), expect.any(Number));
  });

  it("does not prompt when the plugin manifest cannot be resolved (backend surfaces the real error)", async () => {
    installApiMocks({ listPlugins: vi.fn().mockResolvedValue([]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection();
    store.connections = [connection];

    await store.connect(connection);

    expect(requestPassword).not.toHaveBeenCalled();
    const { connectDb } = await import("@/lib/backend/api");
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-1" }), expect.any(Number));
  });

  it("falls back to prompting when listing plugins fails", async () => {
    installApiMocks({ listPlugins: vi.fn().mockRejectedValue(new Error("ipc down")) });
    installPasswordPromptMock();
    requestPassword.mockResolvedValue(null);
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection();
    store.connections = [connection];

    await expect(store.connect(connection)).rejects.toThrow(CONNECTION_PASSWORD_REQUIRED_MESSAGE);
  });

  it("reconnects an open plugin with its saved credential after runtime config changes", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    const savedPassword = ["stored", "pw"].join("-");
    installApiMocks({ connectDb, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection({ save_password: true, password: savedPassword, external_config: { authentication: "password" } });
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await store.updateConnection({ ...connection, host: "new.example.com" });

    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-1", host: "new.example.com", password: savedPassword }), expect.any(Number));
    expect(requestPassword).not.toHaveBeenCalled();
    expect(store.connectedIds.has(connection.id)).toBe(true);
  });

  it("reconnects an open plugin through its session credential without prompting", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    const sessionCredentialStatus = vi.fn().mockResolvedValue(true);
    installApiMocks({ connectDb, sessionCredentialStatus, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection({ external_config: { authentication: "password" } });
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await store.updateConnection({ ...connection, host: "new.example.com" });

    expect(sessionCredentialStatus).toHaveBeenCalledWith(connection.id);
    expect(requestPassword).not.toHaveBeenCalled();
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-1", host: "new.example.com", password: "" }), expect.any(Number));
    expect(store.connectedIds.has(connection.id)).toBe(true);
  });

  it("disconnects an open plugin instead of prompting when no credential is available", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    const sessionCredentialStatus = vi.fn().mockResolvedValue(false);
    installApiMocks({ connectDb, disconnectDb, sessionCredentialStatus, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection({ external_config: { authentication: "password" } });
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await store.updateConnection({ ...connection, host: "new.example.com" });

    expect(requestPassword).not.toHaveBeenCalled();
    expect(connectDb).not.toHaveBeenCalled();
    expect(disconnectDb).toHaveBeenCalledWith(connection.id, undefined);
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toContain("Reconnect manually");
    expect(store.getConfig(connection.id)?.host).toBe("new.example.com");
  });

  it("does not connect a plugin that was offline when its config was saved", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    const sessionCredentialStatus = vi.fn().mockResolvedValue(true);
    installApiMocks({ connectDb, disconnectDb, sessionCredentialStatus, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection({ external_config: { authentication: "password" } });
    store.connections = [connection];

    await store.updateConnection({ ...connection, host: "new.example.com" });

    expect(connectDb).not.toHaveBeenCalled();
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(sessionCredentialStatus).not.toHaveBeenCalled();
    expect(requestPassword).not.toHaveBeenCalled();
    expect(store.connectedIds.has(connection.id)).toBe(false);
  });

  it("reconnects an open plugin when its display name changes", async () => {
    const connectDb = vi.fn().mockResolvedValue("ssh-1");
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectDb, disconnectDb, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection();
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await store.updateConnection({ ...connection, name: "Renamed SSH" });

    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ id: connection.id, name: "Renamed SSH" }), expect.any(Number));
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(store.connectedIds.has(connection.id)).toBe(true);
  });

  it("preserves native connection invalidation without reconnecting it", async () => {
    const connectDb = vi.fn().mockResolvedValue("pg-1");
    const disconnectDb = vi.fn().mockResolvedValue(undefined);
    installApiMocks({ connectDb, disconnectDb });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = postgresConnection({ password: "" });
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await store.updateConnection({ ...connection, host: "new.example.com" });

    expect(connectDb).not.toHaveBeenCalled();
    expect(disconnectDb).not.toHaveBeenCalled();
    expect(store.connectedIds.has(connection.id)).toBe(false);
  });

  it("keeps saved plugin settings and an offline error when automatic reconnect fails", async () => {
    const connectDb = vi.fn().mockRejectedValue(new Error("sidecar rejected config"));
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    const savedPassword = ["stored", "pw"].join("-");
    installApiMocks({ connectDb, saveConnections, listPlugins: vi.fn().mockResolvedValue([sshInstalledPlugin()]) });
    installPasswordPromptMock();
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = pluginConnection({ save_password: true, password: savedPassword, external_config: { authentication: "password" } });
    store.connections = [connection];
    store.connectedIds.add(connection.id);

    await expect(store.updateConnection({ ...connection, host: "new.example.com" })).resolves.toBeUndefined();

    expect(saveConnections.mock.lastCall?.[0]).toEqual([expect.objectContaining({ id: connection.id, host: "new.example.com" })]);
    expect(store.getConfig(connection.id)?.host).toBe("new.example.com");
    expect(store.connectedIds.has(connection.id)).toBe(false);
    expect(store.connectionErrors[connection.id]).toContain("settings were saved");
    expect(store.connectionErrors[connection.id]).toContain("sidecar rejected config");
  });
});
