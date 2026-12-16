import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function mysqlConnection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "mysql-exp-1",
    name: "MySQL Expired",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "STD7056",
    password: "OldExpiredPassword",
    database: "app",
    save_password: true,
    read_only: false,
    ...overrides,
  } as ConnectionConfig;
}

const EXPIRED_1862_ERROR = "MySQL connection failed: Server error: `ERROR 1862 (HY000): Your password has expired. To log in you must change it using a client that supports expired passwords.'";

const EXPIRED_1820_ERROR = "MySQL connection failed: Server error: `ERROR 1820 (HY000): You must reset your password using ALTER USER statement before executing this statement.'";

describe("connectionStore MySQL expired password flow", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function installBaseMocks(overrides: Record<string, unknown> = {}) {
    const connectDb = vi.fn();
    const changeExpiredPassword = vi.fn().mockResolvedValue(undefined);
    const saveConnections = vi.fn().mockResolvedValue(undefined);
    const requestPasswordReset = vi.fn();

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
      connectDb,
      changeExpiredPassword,
      disconnectDb: vi.fn().mockResolvedValue(undefined),
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadSchemaCache: vi.fn().mockResolvedValue(null),
      saveConnections,
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
      connectionDatabaseInfo: vi.fn().mockResolvedValue(undefined),
      connectionIdentifierQuote: vi.fn().mockResolvedValue("`"),
      listInstalledAgents: vi.fn().mockResolvedValue([]),
      sessionCredentialStatus: vi.fn().mockResolvedValue(false),
      forgetSessionCredential: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    }));
    vi.doMock("@/stores/expiredPasswordPromptStore", () => ({
      useExpiredPasswordPromptStore: () => ({
        pending: null,
        requestPasswordReset,
      }),
    }));

    return { connectDb, changeExpiredPassword, saveConnections, requestPasswordReset };
  }

  it.each([
    ["1862", EXPIRED_1862_ERROR],
    ["1820", EXPIRED_1820_ERROR],
  ] as const)("prompts for a new password on MySQL ERROR %s, resets it, updates saved credentials, and reconnects", async (_code, expiredError) => {
    const { connectDb, changeExpiredPassword, saveConnections, requestPasswordReset } = installBaseMocks();
    connectDb.mockRejectedValueOnce(new Error(expiredError)).mockResolvedValueOnce("mysql-exp-1");
    requestPasswordReset.mockImplementation(async (request: { onSubmit: (password: string) => Promise<void> }) => {
      await request.onSubmit("NewStrongPass#2026!");
      return { newPassword: "NewStrongPass#2026!", updateSavedPassword: true };
    });

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = mysqlConnection();
    store.connections = [config];

    const connectedId = await store.connect(config);

    expect(connectedId).toBe("mysql-exp-1");
    expect(requestPasswordReset).toHaveBeenCalledTimes(1);
    expect(changeExpiredPassword).toHaveBeenCalledWith(expect.objectContaining({ id: "mysql-exp-1", password: "OldExpiredPassword" }), "NewStrongPass#2026!");
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: "mysql-exp-1", password: "NewStrongPass#2026!" }), expect.any(Number));
    expect(saveConnections).toHaveBeenCalled();
    expect(store.getConfig("mysql-exp-1")?.password).toBe("NewStrongPass#2026!");
  });

  it("reconnects with the new password without overwriting saved credentials when updateSavedPassword is false", async () => {
    const { connectDb, changeExpiredPassword, saveConnections, requestPasswordReset } = installBaseMocks();
    connectDb.mockRejectedValueOnce(new Error(EXPIRED_1862_ERROR)).mockResolvedValueOnce("mysql-exp-1");
    requestPasswordReset.mockImplementation(async (request: { onSubmit: (password: string) => Promise<void> }) => {
      await request.onSubmit("TransientNew#2026!");
      return { newPassword: "TransientNew#2026!", updateSavedPassword: false };
    });

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = mysqlConnection();
    store.connections = [config];

    await store.connect(config);

    expect(changeExpiredPassword).toHaveBeenCalledTimes(1);
    expect(saveConnections).not.toHaveBeenCalled();
    expect(store.getConfig("mysql-exp-1")?.password).toBe("OldExpiredPassword");
  });

  it("re-throws the expired password error when the user cancels the dialog", async () => {
    const { connectDb, changeExpiredPassword, requestPasswordReset } = installBaseMocks();
    connectDb.mockRejectedValueOnce(new Error(EXPIRED_1862_ERROR));
    requestPasswordReset.mockResolvedValueOnce(null);

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = mysqlConnection();
    store.connections = [config];

    await expect(store.connect(config)).rejects.toThrow(/1862/);
    expect(changeExpiredPassword).not.toHaveBeenCalled();
    expect(connectDb).toHaveBeenCalledTimes(1);
  });

  it("prompts for a new password on Oracle ORA-28001, resets it, updates saved credentials, and reconnects", async () => {
    const { connectDb, changeExpiredPassword, saveConnections, requestPasswordReset } = installBaseMocks();
    connectDb.mockRejectedValueOnce(new Error("ORA-28001: The account has expired. The password must be changed.")).mockResolvedValueOnce("ora-exp-1");
    requestPasswordReset.mockImplementation(async (request: { onSubmit: (password: string) => Promise<void> }) => {
      await request.onSubmit("NewOraPass#2026!");
      return { newPassword: "NewOraPass#2026!", updateSavedPassword: true };
    });

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const config = mysqlConnection({ id: "ora-exp-1", name: "Oracle 23", db_type: "oracle", port: 1521, database: "FREEPDB1" });
    store.connections = [config];

    const connectedId = await store.connect(config);

    expect(connectedId).toBe("ora-exp-1");
    expect(requestPasswordReset).toHaveBeenCalledTimes(1);
    expect(changeExpiredPassword).toHaveBeenCalledWith(expect.objectContaining({ id: "ora-exp-1", db_type: "oracle" }), "NewOraPass#2026!");
    expect(connectDb).toHaveBeenCalledTimes(2);
    expect(connectDb).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: "ora-exp-1", password: "NewOraPass#2026!" }), expect.any(Number));
    expect(saveConnections).toHaveBeenCalled();
    expect(store.getConfig("ora-exp-1")?.password).toBe("NewOraPass#2026!");
  });
});
