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

function sqlServerNativeConnectionWithDisabledEncryption(): ConnectionConfig {
  return {
    id: "sqlserver-1",
    name: "SQL Server",
    db_type: "sqlserver",
    driver_profile: "sqlserver",
    driver_label: "SQL Server",
    host: "127.0.0.1",
    port: 1433,
    username: "sa",
    password: "secret",
    database: "master",
    url_params: "sqlserverEncryption=disabled",
    ssl: false,
    ssh_enabled: false,
    read_only: false,
    one_time: false,
    transport_layers: [],
    agent_java_options: [],
  };
}

describe("connectionStore SQL Server legacy compatibility", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    let attempt = 0;
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: vi.fn(async (command: string) => (command === "reserve_connection_attempt" ? ++attempt : undefined)),
    }));
  });

  it("migrates historical disabled-encryption configs and installs the legacy component", async () => {
    const connectDb = vi.fn().mockResolvedValue("sqlserver-1");
    const installAgent = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      installAgent,
      isAgentInstalled: vi.fn().mockResolvedValue(false),
      listInstalledAgents: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.connect(sqlServerNativeConnectionWithDisabledEncryption());

    expect(installAgent).toHaveBeenCalledWith("sqlserver-legacy");
    expect(connectDb).toHaveBeenCalledTimes(1);
    expect(connectDb).toHaveBeenCalledWith(
      expect.objectContaining({
        driver_profile: "sqlserver-legacy",
        driver_label: "SQL Server legacy compatibility component",
        url_params: "",
      }),
      expect.any(Number),
    );
  });

  it("reconnects persisted legacy profiles without reinstalling an installed component", async () => {
    const connectDb = vi.fn().mockResolvedValue("sqlserver-1");
    const installAgent = vi.fn().mockResolvedValue(undefined);
    const config = sqlServerNativeConnectionWithDisabledEncryption();
    config.driver_profile = "sqlserver-legacy";
    config.driver_label = "SQL Server legacy compatibility component";
    config.url_params = "";

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      installAgent,
      isAgentInstalled: vi.fn().mockResolvedValue(true),
      listInstalledAgents: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.connect(config);

    expect(installAgent).not.toHaveBeenCalled();
    expect(connectDb).toHaveBeenCalledOnce();
    expect(connectDb).toHaveBeenCalledWith(expect.objectContaining({ driver_profile: "sqlserver-legacy" }), expect.any(Number));
  });

  it("does not install or retry legacy after a TLS error followed by SQL Server 18456", async () => {
    const connectDb = vi.fn().mockRejectedValue(new Error("TLS negotiation failed\nSQL Server error 18456: Login failed"));
    const installAgent = vi.fn().mockResolvedValue(undefined);
    const config = sqlServerNativeConnectionWithDisabledEncryption();
    config.url_params = "";

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      installAgent,
      isAgentInstalled: vi.fn().mockResolvedValue(false),
      listInstalledAgents: vi.fn().mockResolvedValue([]),
    }));

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await expect(store.connect(config)).rejects.toThrow("18456");

    expect(connectDb).toHaveBeenCalledOnce();
    expect(installAgent).not.toHaveBeenCalled();
  });

  it.each(["connect", "reconnect"])("rejects imported Windows + legacy authentication before looking up or installing drivers on %s", async (operation) => {
    const connectDb = vi.fn();
    const installAgent = vi.fn();
    const isAgentInstalled = vi.fn().mockResolvedValue(false);
    const config = {
      ...sqlServerNativeConnectionWithDisabledEncryption(),
      driver_profile: "sqlserver-legacy",
      url_params: "sqlserverAuth=windows",
      password: "",
      save_password: false,
    };

    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
    vi.doMock("@/lib/backend/api", () => ({ connectDb, installAgent, isAgentInstalled, listInstalledAgents: vi.fn().mockResolvedValue([]) }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    store.connections.push(config);

    const attempt = operation === "connect" ? store.connect(config) : store.ensureConnected(config.id, { forceReconnect: true, allowPasswordPrompt: false });
    await expect(attempt).rejects.toThrow(/Windows/);
    expect(isAgentInstalled).not.toHaveBeenCalled();
    expect(installAgent).not.toHaveBeenCalled();
    expect(connectDb).not.toHaveBeenCalled();
  });
});
