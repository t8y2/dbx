import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";

function postgresConnection(id: string): ConnectionConfig {
  return {
    id,
    name: "PostgreSQL",
    db_type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    username: "postgres",
    password: "",
    database: "app",
  };
}

function pluginConnection(id: string, pluginId: string): ConnectionConfig {
  return {
    ...postgresConnection(id),
    name: "Plugin connection",
    db_type: "plugin",
    plugin_id: pluginId,
    plugin_connection_provider: "connection",
    plugin_connection_type: "ssh",
  };
}

async function settlePluginTabClose() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("queryStore plugin tab close connection lifecycle", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    setActivePinia(createPinia());
  });

  it("opens a native query and only releases its temporary connection after the last referencing tab closes", async () => {
    const queryStore = useQueryStore();
    const connections = useConnectionStore();
    const disconnect = vi.spyOn(api, "disconnectDb").mockResolvedValue();
    const id = "plugin-temporary-test";
    const saved = postgresConnection("saved");
    connections.connections = [saved];
    try {
      const tab = queryStore.openPluginTemporaryQuery({
        ...postgresConnection(id),
        name: "Sample MySQL",
        db_type: "mysql",
        port: 3306,
        read_only: true,
        one_time: true,
        save_password: false,
      });
      expect(queryStore.activeTabId).toBe(tab);
      expect(queryStore.tabs.find(({ id }) => id === tab)).toMatchObject({ connectionId: id, mode: "query" });

      const second = queryStore.createTab(id, "app");
      queryStore.closeTab(tab);
      await settlePluginTabClose();
      expect(connections.getConfig(id)?.read_only).toBe(true);
      expect(disconnect).not.toHaveBeenCalled();

      queryStore.closeTab(second);
      await vi.waitFor(() => expect(connections.getConfig(id)).toBeUndefined());
      expect(disconnect).toHaveBeenCalledExactlyOnceWith(id);
      expect(connections.getConfig(saved.id)).toMatchObject(saved);
    } finally {
      disconnect.mockRestore();
    }
  });

  it("keeps a host-owned PostgreSQL connection and SQL tab when its plugin tab closes", async () => {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [postgresConnection("conn-host")];
    const disconnectSpy = vi.spyOn(connectionStore, "disconnect").mockResolvedValue();

    const sqlTabId = queryStore.createTab("conn-host", "app", "Query 1", "query");
    const pluginTabId = queryStore.openPluginWorkbench("io.dbx.ssh", "workbench", {
      connectionId: "conn-host",
      context: { connectionId: "conn-host" },
    });

    queryStore.closeTab(pluginTabId);
    await settlePluginTabClose();

    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(queryStore.tabs.some((tab) => tab.id === sqlTabId)).toBe(true);
  });

  it("never disconnects a host-owned connection after its last plugin consumer closes", async () => {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [postgresConnection("conn-host")];
    const disconnectSpy = vi.spyOn(connectionStore, "disconnect").mockResolvedValue();

    const workbenchId = queryStore.openPluginWorkbench("io.dbx.ssh", "workbench", {
      connectionId: "conn-host",
      context: { connectionId: "conn-host" },
    });
    const filesystemId = queryStore.openPluginFilesystem("io.dbx.ssh", "fs", {
      connectionId: "conn-host",
      rootUri: "sftp:/",
    });

    queryStore.closeTab(workbenchId);
    await settlePluginTabClose();
    expect(disconnectSpy).not.toHaveBeenCalled();

    queryStore.closeTab(filesystemId);
    await settlePluginTabClose();
    expect(disconnectSpy).not.toHaveBeenCalled();
  });

  it("disconnects a plugin-owned connection when its last owner tab closes", async () => {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [pluginConnection("conn-plugin", "io.dbx.ssh")];
    const disconnectSpy = vi.spyOn(connectionStore, "disconnect").mockResolvedValue();

    const pluginTabId = queryStore.openPluginWorkbench("io.dbx.ssh", "workbench", {
      connectionId: "conn-plugin",
      context: { connectionId: "conn-plugin" },
    });

    queryStore.closeTab(pluginTabId);
    await vi.waitFor(() => expect(disconnectSpy).toHaveBeenCalledTimes(1));
    // 系统侧释放：不写"用户已关闭"标记，否则用户重新打开该插件页签会连不上。
    expect(disconnectSpy).toHaveBeenCalledWith("conn-plugin", { markClosedByUser: false });
  });

  it("waits for the last plugin-owned workbench and filesystem tab before disconnecting", async () => {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [pluginConnection("conn-plugin", "io.dbx.ssh")];
    const disconnectSpy = vi.spyOn(connectionStore, "disconnect").mockResolvedValue();

    const workbenchId = queryStore.openPluginWorkbench("io.dbx.ssh", "workbench", {
      connectionId: "conn-plugin",
      context: { connectionId: "conn-plugin" },
    });
    const filesystemId = queryStore.openPluginFilesystem("io.dbx.ssh", "fs", {
      connectionId: "conn-plugin",
      rootUri: "sftp:/",
    });

    queryStore.closeTab(workbenchId);
    await settlePluginTabClose();
    expect(disconnectSpy).not.toHaveBeenCalled();

    queryStore.closeTab(filesystemId);
    await vi.waitFor(() => expect(disconnectSpy).toHaveBeenCalledTimes(1));
    expect(disconnectSpy).toHaveBeenCalledWith("conn-plugin", { markClosedByUser: false });
  });

  it("does not let another plugin disconnect a plugin-owned connection it only borrows", async () => {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [pluginConnection("conn-plugin", "io.dbx.owner")];
    const disconnectSpy = vi.spyOn(connectionStore, "disconnect").mockResolvedValue();

    const borrowedTabId = queryStore.openPluginWorkbench("io.dbx.borrower", "workbench", {
      connectionId: "conn-plugin",
      context: { connectionId: "conn-plugin" },
    });

    queryStore.closeTab(borrowedTabId);
    await settlePluginTabClose();

    expect(disconnectSpy).not.toHaveBeenCalled();
  });

  it("does not disconnect a non-plugin connection when a regular tab closes", async () => {
    const queryStore = useQueryStore();
    const connectionStore = useConnectionStore();
    connectionStore.connections = [postgresConnection("pg-1")];
    const disconnectSpy = vi.spyOn(connectionStore, "disconnect").mockResolvedValue();

    const id = queryStore.createTab("pg-1", "app", "Query 1", "query");
    queryStore.closeTab(id);

    await settlePluginTabClose();
    expect(disconnectSpy).not.toHaveBeenCalled();
  });
});
