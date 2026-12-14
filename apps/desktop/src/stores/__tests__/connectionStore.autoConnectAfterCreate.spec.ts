import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";

function mysqlConnection(id: string): ConnectionConfig {
  return {
    id,
    name: id,
    db_type: "mysql",
    driver_profile: "mysql",
    driver_label: "MySQL",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    connect_timeout_secs: 10,
    query_timeout_secs: 30,
  } as ConnectionConfig;
}

const connectDb = vi.fn();

describe("connectionStore auto-connect after create", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    connectDb.mockResolvedValue(undefined);
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
    vi.doMock("@/lib/backend/api", () => ({
      connectDb,
      listDatabases: vi.fn().mockResolvedValue([]),
      saveConnections: vi.fn().mockResolvedValue(undefined),
      saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
      saveEditorSettings: vi.fn().mockResolvedValue(undefined),
      loadEditorSettings: vi.fn().mockResolvedValue(null),
      deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
      checkConnectionHealth: vi.fn().mockResolvedValue(true),
    }));
    setActivePinia(createPinia());
  });

  async function stores() {
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const { useSettingsStore } = await import("@/stores/settingsStore");
    return { connectionStore: useConnectionStore(), settingsStore: useSettingsStore() };
  }

  it.each([1, 2])("only saves copies when pasting %i connections in all mode", async (count) => {
    const { connectionStore, settingsStore } = await stores();
    settingsStore.editorSettings.autoConnectAfterCreateMode = "all";
    const ids = ["first", "second"].slice(0, count);
    for (const id of ids) await connectionStore.addConnection(mysqlConnection(id));
    expect(connectionStore.copyConnectionsToTreeClipboard(ids)).toBe(count);
    expect(await connectionStore.pasteConnectionClipboard()).toBe(count);
    expect(connectionStore.connections.map((config) => config.name)).toEqual(expect.arrayContaining(ids.map((id) => `${id} (Copy)`)));
    expect(connectDb).not.toHaveBeenCalled();
  });
});
