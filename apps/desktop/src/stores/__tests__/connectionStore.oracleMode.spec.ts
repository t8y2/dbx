import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

describe("Oracle connection mode after a successful connect", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("@/lib/backend/api");
  });

  it.each([false, true])("syncs only a matching saved connection (changed target: %s)", async (changedTarget) => {
    const config = {
      id: "remember-oracle",
      name: "Oracle",
      db_type: "oracle",
      host: "db.example.test",
      port: 1521,
      database: "ORCL",
      username: "tester",
      password: "",
      oracle_connection_type: "service_name",
    } as ConnectionConfig;
    const loadConnections = vi.fn();
    const connectDbWithInfo = vi.fn();
    vi.doMock("@/lib/backend/api", () => ({
      connectDbWithInfo,
      loadConnections,
      connectionDatabaseInfo: vi.fn().mockResolvedValue(undefined),
      connectionIdentifierQuote: vi.fn().mockResolvedValue(undefined),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      loadSchemaCache: vi.fn().mockResolvedValue(null),
    }));
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    await store.addConnection(config);
    connectDbWithInfo.mockImplementation(async () => {
      if (changedTarget) store.connections[0] = { ...store.connections[0], host: "other.example.test" };
      return { id: config.id, oracleConnectVariant: "descriptor_sid" };
    });
    await store.connect(config);
    expect(connectDbWithInfo).toHaveBeenCalledOnce();
    expect(loadConnections).not.toHaveBeenCalled();
    expect(store.getConfig(config.id)?.oracle_connection_type).toBe(changedTarget ? "service_name" : "descriptor_sid");
    expect(store.getConfig(config.id)?.host).toBe(changedTarget ? "other.example.test" : config.host);
  });
});
