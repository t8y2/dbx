import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function pgConnection(id: string): ConnectionConfig {
  return { id, name: id, db_type: "postgres", host: "127.0.0.1", port: 5432, username: "postgres", password: "", database: "app", read_only: false } as ConnectionConfig;
}

const ORA_NO_LISTENER = "Agent RPC error: ORA-12541: TNS:no listener";

async function setup() {
  const checkConnectionHealth = vi.fn().mockResolvedValue(undefined);
  const connectDb = vi
    .fn()
    .mockRejectedValueOnce(new Error(ORA_NO_LISTENER))
    .mockImplementation(async (config: ConnectionConfig) => config.id);
  const disconnectDb = vi.fn().mockResolvedValue(undefined);

  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => ({
    checkConnectionHealth,
    connectDb,
    disconnectDb,
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    deleteTableVGroupsForConnection: vi.fn().mockResolvedValue(undefined),
    listInstalledAgents: vi.fn().mockResolvedValue([]),
    listInstalledAgentsLocal: vi.fn().mockResolvedValue([]),
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSchemaCache: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
  }));

  const { useConnectionStore } = await import("@/stores/connectionStore");
  const store = useConnectionStore();
  store.connections = [pgConnection("conn-a")];
  return { store, connectDb, disconnectDb };
}

describe("connectionStore: passive reconnect backoff", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("keeps manual profiles offline at startup until a deliberate connection succeeds", async () => {
    const { store, connectDb } = await setup();
    const { CONNECTION_CLOSED_BY_USER_MESSAGE } = await import("@/stores/connection/connectionLifecycle");
    store.connections.push(pgConnection("conn-b"));
    localStorage.setItem("dbx-manual-start:conn-a", "1");
    store.prepareStartupConnections();
    expect(store.isConnectionClosedByUser("conn-a")).toBe(true);
    expect(store.waitingForStartupOpen.has("conn-a")).toBe(true);
    expect(store.isConnectionClosedByUser("conn-b")).toBe(false);
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    await expect(store.listCompletionSchemas("conn-a", "app")).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    expect(connectDb).not.toHaveBeenCalled();
    await expect(store.ensureConnected("conn-a")).rejects.toThrow("ORA-12541");
    expect(store.isConnectionClosedByUser("conn-a")).toBe(true);
    await expect(store.ensureConnected("conn-a", { skipIfClosedByUser: true })).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    expect(connectDb).toHaveBeenCalledTimes(1);
    await store.ensureConnected("conn-b", { passive: true });
    await store.ensureConnected("conn-a");
    expect(store.isConnectionClosedByUser("conn-a")).toBe(false);
    expect(store.connectedIds.has("conn-a")).toBe(true);
    expect(connectDb.mock.calls.map(([config]) => config.id)).toEqual(["conn-a", "conn-b", "conn-a"]);
    expect(localStorage.getItem("dbx-manual-start:conn-a")).toBe("1");
    expect(store.waitingForStartupOpen.has("conn-a")).toBe(false);
    store.prepareStartupConnections();
    expect(store.isConnectionClosedByUser("conn-a")).toBe(false);
  }, 20_000);

  it("keeps the startup wait through a runtime profile edit and resumes only after a successful open", async () => {
    const { store, connectDb } = await setup();
    const { CONNECTION_CLOSED_BY_USER_MESSAGE } = await import("@/stores/connection/connectionLifecycle");
    localStorage.setItem("dbx-manual-start:conn-a", "1");
    store.prepareStartupConnections();
    await store.updateConnection({ ...store.connections[0], port: 5433 });
    expect(store.waitingForStartupOpen.has("conn-a")).toBe(true);
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    expect(connectDb).not.toHaveBeenCalled();
    await expect(store.ensureConnected("conn-a")).rejects.toThrow("ORA-12541");
    expect(store.waitingForStartupOpen.has("conn-a")).toBe(true);
    await store.ensureConnected("conn-a");
    expect(connectDb.mock.calls.map(([config]) => config.port)).toEqual([5433, 5433]);
    expect(store.connectedIds.has("conn-a")).toBe(true);
    expect(store.waitingForStartupOpen.has("conn-a")).toBe(false);
  }, 20_000);

  it("does not open a second connection for passive callers inside the backoff window", async () => {
    const { store, connectDb } = await setup();

    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("ORA-12541");
    expect(connectDb).toHaveBeenCalledTimes(1);
    expect(store.connectionErrors["conn-a"]).toContain("ORA-12541");

    // 面板轮询/自动刷新/页签恢复在退避窗口内必须复用同一次失败，不能再发起连接——
    // 否则第三方安全/零信任客户端会为每次连接各弹一个框。
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("ORA-12541");
    expect(connectDb).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("keeps completion reads passive after a failed connection, while respecting an explicit disconnect", async () => {
    const { store, connectDb } = await setup();
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("ORA-12541");
    await expect(store.listCompletionSchemas("conn-a", "app")).rejects.toThrow("ORA-12541");
    expect(connectDb).toHaveBeenCalledOnce();
    store.userClosedConnectionIds.add("conn-a");
    const { CONNECTION_CLOSED_BY_USER_MESSAGE } = await import("@/stores/connection/connectionLifecycle");
    await expect(store.listCompletionSchemas("conn-a", "app")).rejects.toThrow(CONNECTION_CLOSED_BY_USER_MESSAGE);
    expect(connectDb).toHaveBeenCalledOnce();
    await expect(store.ensureConnected("conn-a")).resolves.toBeUndefined();
    expect(connectDb).toHaveBeenCalledTimes(2);
  });

  it("never blocks a user-triggered ensureConnected", async () => {
    const { store, connectDb } = await setup();
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("ORA-12541");
    expect(connectDb).toHaveBeenCalledTimes(1);

    // 用户点侧栏连接/打开表等走非 passive 路径：必须真的再连一次，不能被后台退避拦住。
    await expect(store.ensureConnected("conn-a")).resolves.toBeUndefined();
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(store.connectedIds.has("conn-a")).toBe(true);
  }, 20_000);

  it("lets an explicit connect() through and clears the backoff on success", async () => {
    const { store, connectDb } = await setup();
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("ORA-12541");
    expect(connectDb).toHaveBeenCalledTimes(1);

    await store.connect(pgConnection("conn-a"));
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(store.connectedIds.has("conn-a")).toBe(true);

    // 成功后退避清空，被动路径恢复正常且不再被拦。
    await store.ensureConnected("conn-a", { passive: true, verifyHealth: false });
    expect(connectDb).toHaveBeenCalledTimes(2);
  }, 20_000);

  it("forceReconnect bypasses the backoff", async () => {
    const { store, connectDb } = await setup();
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("ORA-12541");
    expect(connectDb).toHaveBeenCalledTimes(1);

    await expect(store.ensureConnected("conn-a", { passive: true, forceReconnect: true })).resolves.toBeUndefined();
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(store.connectedIds.has("conn-a")).toBe(true);
  }, 20_000);

  it("stops passive reconnects after repeated failures until an explicit connect", async () => {
    const { store, connectDb } = await setup();
    connectDb.mockReset();
    connectDb.mockRejectedValue(new Error(ORA_NO_LISTENER));

    const start = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => start);
    try {
      // 退避序列 15s → 60s → 5min；每次都要等窗口过去才会再试一次。
      const passive = { passive: true };
      await expect(store.ensureConnected("conn-a", passive)).rejects.toThrow("ORA-12541");
      expect(connectDb).toHaveBeenCalledTimes(1);

      nowSpy.mockImplementation(() => start + 16_000);
      await expect(store.ensureConnected("conn-a", passive)).rejects.toThrow("ORA-12541");
      expect(connectDb).toHaveBeenCalledTimes(2);

      nowSpy.mockImplementation(() => start + 16_000 + 61_000);
      await expect(store.ensureConnected("conn-a", passive)).rejects.toThrow("ORA-12541");
      expect(connectDb).toHaveBeenCalledTimes(3);

      nowSpy.mockImplementation(() => start + 16_000 + 61_000 + 301_000);
      await expect(store.ensureConnected("conn-a", passive)).rejects.toThrow("ORA-12541");
      expect(connectDb).toHaveBeenCalledTimes(4);

      // 连续第 4 次失败后被动路径完全停止：再等一小时也不会再发起连接（不再弹框）。
      nowSpy.mockImplementation(() => start + 16_000 + 61_000 + 301_000 + 3_600_000);
      await expect(store.ensureConnected("conn-a", passive)).rejects.toThrow("ORA-12541");
      expect(connectDb).toHaveBeenCalledTimes(4);

      // 用户显式 connect() 清空退避，允许真的再试一次。
      await expect(store.connect(pgConnection("conn-a"))).rejects.toThrow("ORA-12541");
      expect(connectDb).toHaveBeenCalledTimes(5);
    } finally {
      nowSpy.mockRestore();
    }
  }, 20_000);

  it.each([
    "MySQL connection failed: Server error: ERROR 1045 (28000): Access denied for user 'root'@'10.0.0.1' (using password: YES)",
    "MySQL connection failed: Server error: ERROR 1044 (42000): Access denied for user 'app'@'%' to database 'prod'",
    "MySQL connection failed: Server error: ERROR 1129 (HY000): Host '10.0.0.1' is blocked because of many connection errors",
    "MySQL connection failed: Server error: ERROR 1698 (28000): Access denied for user 'root'@'localhost'",
    "MySQL connection failed: invalid peer certificate: UnknownIssuer",
  ])(
    "trips circuit breaker immediately with zero automatic retries on non-retryable error: %s",
    async (authError) => {
      const { store, connectDb } = await setup();
      connectDb.mockReset();
      connectDb.mockRejectedValue(new Error(authError));

      const start = Date.now();
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => start);
      try {
        // Explicit connect failure (yellow exclamation in sidebar) must also trip the passive circuit breaker.
        await expect(store.connect(pgConnection("conn-a"))).rejects.toThrow();
        expect(connectDb).toHaveBeenCalledTimes(1);

        // Even hours later, passive reconnects (polling, completion tables/schemas/databases) must NOT retry.
        nowSpy.mockImplementation(() => start + 24 * 3_600_000);
        await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow();
        await expect(store.listCompletionTables("conn-a", "app")).rejects.toThrow();
        await expect(store.listCompletionSchemas("conn-a", "app")).rejects.toThrow();
        await expect(store.listCompletionDatabases("conn-a")).rejects.toThrow();
        expect(connectDb).toHaveBeenCalledTimes(1);

        // Manual user reconnect resets cooldown and tries immediately.
        connectDb.mockResolvedValueOnce("conn-a");
        await expect(store.connect(pgConnection("conn-a"))).resolves.toBe("conn-a");
        expect(connectDb).toHaveBeenCalledTimes(2);
        expect(store.connectedIds.has("conn-a")).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    },
    20_000,
  );

  it.each(["SQL Server connection failed:", "SQL Server connection on routed address `worker.example.invalid:1433` failed:"])("stops passive attempts after a localized login rejection from %s", async (prefix) => {
    const { store, connectDb } = await setup();
    const sqlServer = { ...pgConnection("conn-a"), db_type: "sqlserver" as const, port: 1433 };
    store.connections = [sqlServer];
    const denied = prefix + " Token error: 用户登录失败。 (code: 18456, state: 8, class: 14)";
    connectDb.mockReset().mockRejectedValue(new Error(denied));
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("18456");
      now.mockReturnValue(start + 24 * 3_600_000);
      await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("18456");
      await expect(store.listCompletionTables("conn-a", "app")).rejects.toThrow("18456");
      expect(connectDb).toHaveBeenCalledTimes(1);
      connectDb.mockResolvedValueOnce("conn-a");
      await expect(store.connect(sqlServer)).resolves.toBe("conn-a");
      expect(connectDb).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it("allows a different default database under the same connection ID after 1044", async () => {
    const { store, connectDb } = await setup();
    const mysql = { ...pgConnection("conn-a"), db_type: "mysql" as const, port: 3306, database: "a" };
    store.connections = [mysql];
    connectDb.mockReset().mockRejectedValueOnce(new Error("ERROR 1044 (42000): Access denied for user 'app'@'%' to database 'a'")).mockResolvedValue("conn-a");

    await expect(store.connect(mysql)).rejects.toThrow("1044");
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("1044");
    expect(connectDb).toHaveBeenCalledTimes(1);
    store.connections = [{ ...mysql, database: "b" }];
    await expect(store.ensureConnected("conn-a", { passive: true })).resolves.toBeUndefined();
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb.mock.calls[1][0].database).toBe("b");
  }, 20_000);

  it("keeps repeated 1040 failures on a bounded cooldown and recovers without a manual retry", async () => {
    const { store, connectDb } = await setup();
    const mysql = { ...pgConnection("conn-a"), db_type: "mysql" as const, port: 3306 };
    store.connections = [mysql];
    connectDb.mockReset().mockRejectedValue(new Error("MySQL connection failed: Server error: ERROR 1040 (08004): Too many connections"));
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const request = attempt === 1 ? store.connect(mysql) : store.ensureConnected("conn-a", { passive: true });
        await expect(request).rejects.toThrow("1040");
        now += 14_999;
        await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("1040");
        await expect(store.listCompletionTables("conn-a", "app")).rejects.toThrow("1040");
        await expect(store.listCompletionSchemas("conn-a", "app")).rejects.toThrow("1040");
        await expect(store.listCompletionDatabases("conn-a")).rejects.toThrow("1040");
        expect(connectDb).toHaveBeenCalledTimes(attempt);
        now += 1;
      }
      connectDb.mockResolvedValueOnce("conn-a");
      await expect(store.ensureConnected("conn-a", { passive: true })).resolves.toBeUndefined();
      expect(connectDb).toHaveBeenCalledTimes(6);
      expect(store.connectedIds.has("conn-a")).toBe(true);
    } finally {
      clock.mockRestore();
    }
  }, 20_000);

  it.each(["explicit", "passive"])(
    "ignores a late %s handshake failure after credentials are edited",
    async (mode) => {
      const { store, connectDb } = await setup();
      const mysql = { ...pgConnection("conn-a"), db_type: "mysql" as const, port: 3306, password: "old" };
      store.connections = [mysql];
      let rejectOld!: (error: Error) => void;
      connectDb
        .mockReset()
        .mockImplementationOnce(
          () =>
            new Promise<string>((_, reject) => {
              rejectOld = reject;
            }),
        )
        .mockResolvedValue("conn-a");

      const pending = mode === "explicit" ? store.connect(mysql) : store.ensureConnected("conn-a", { passive: true });
      const cancelled = expect(pending).rejects.toThrow("cancelled");
      await vi.waitFor(() => expect(connectDb).toHaveBeenCalledTimes(1));
      await store.updateConnection({ ...mysql, password: "updated" });
      await store.ensureConnected("conn-a", { passive: true });
      expect(connectDb.mock.calls[1][0].password).toBe("updated");
      rejectOld(new Error("ERROR 1045 (28000): Access denied for user"));
      await cancelled;
      expect(store.connectionErrors["conn-a"]).toBeUndefined();
      expect(store.connectedIds.has("conn-a")).toBe(true);
      store.connectedIds.delete("conn-a");
      await expect(store.ensureConnected("conn-a", { passive: true })).resolves.toBeUndefined();
      expect(connectDb).toHaveBeenCalledTimes(3);
    },
    20_000,
  );

  it("deduplicates concurrent connect() and ensureConnected() into a single handshake", async () => {
    const { store, connectDb } = await setup();
    let releaseConnect!: (value: string) => void;
    connectDb.mockReset();
    connectDb.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releaseConnect = resolve;
        }),
    );

    const explicit = store.connect(pgConnection("conn-a"));
    const passiveA = store.ensureConnected("conn-a", { passive: true });
    const passiveB = store.ensureConnected("conn-a", { passive: true });
    await vi.waitFor(() => expect(connectDb).toHaveBeenCalledTimes(1));

    releaseConnect("conn-a");
    await Promise.all([explicit, passiveA, passiveB]);
    expect(connectDb).toHaveBeenCalledTimes(1);
    expect(store.connectedIds.has("conn-a")).toBe(true);
  }, 20_000);

  it("clears the auth circuit breaker when the user updates connection credentials", async () => {
    const { store, connectDb } = await setup();
    connectDb.mockReset();
    connectDb.mockRejectedValueOnce(new Error("MySQL connection failed: Server error: ERROR 1045 (28000): Access denied for user 'root'@'127.0.0.1'")).mockResolvedValue("conn-a");

    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("1045");
    expect(connectDb).toHaveBeenCalledTimes(1);
    await expect(store.ensureConnected("conn-a", { passive: true })).rejects.toThrow("1045");
    expect(connectDb).toHaveBeenCalledTimes(1);

    await store.updateConnection({ ...pgConnection("conn-a"), password: "fixed-password" });
    await expect(store.ensureConnected("conn-a", { passive: true })).resolves.toBeUndefined();
    expect(connectDb).toHaveBeenCalledTimes(2);
  }, 20_000);
});
