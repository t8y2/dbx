import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { MqttConnectionConfig } from "@/types/mqtt";

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function mqttConnection(): ConnectionConfig {
  return {
    id: "mqtt-1",
    name: "test-mqtt",
    db_type: "mqtt",
    host: "127.0.0.1",
    port: 1883,
    user: "",
    password: "",
    database: "",
    readonly: false,
    read_only: false,
    ssl_mode: "disabled",
    color: "#888",
    external_config: {
      host: "127.0.0.1",
      port: 1883,
      clientId: "dbx-mqtt-test",
      protocolVersion: "v5",
      transport: "tcp",
      tls: false,
      tlsSkipVerify: false,
      auth: { kind: "none" },
      keepAliveSecs: 60,
      connectTimeoutSecs: 30,
      maxPacketSizeBytes: 16 * 1024 * 1024,
      savedTopics: [],
    } satisfies MqttConnectionConfig,
  } as ConnectionConfig;
}

function mockApi(overrides: Record<string, unknown> = {}) {
  const mocks = {
    checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
    connectDb: vi.fn().mockImplementation(async (config: ConnectionConfig) => config.id),
    connectionDatabaseInfo: vi.fn().mockResolvedValue(null),
    connectionIdentifierQuote: vi.fn().mockResolvedValue(undefined),
    deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
    disconnectDb: vi.fn().mockResolvedValue(undefined),
    listDatabases: vi.fn().mockResolvedValue([]),
    loadSchemaCache: vi.fn().mockResolvedValue(null),
    saveConnections: vi.fn().mockResolvedValue(undefined),
    saveSchemaCache: vi.fn().mockResolvedValue(undefined),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  vi.doMock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));
  vi.doMock("@/lib/backend/api", () => mocks);
  return mocks;
}

describe("connectionStore MQTT sidebar tree", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
  });

  it("stores a stable i18n key for the MQTT console node", async () => {
    mockApi();

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = mqttConnection();
    const node: TreeNode = {
      id: connection.id,
      label: connection.name,
      type: "connection",
      connectionId: connection.id,
      isExpanded: false,
      children: [],
    };

    store.connections = [connection];
    store.connectedIds.add(connection.id);
    store.treeNodes = [node];

    await store.refreshTreeNode(node);

    expect(node.children).toHaveLength(1);
    expect(node.children?.[0]).toMatchObject({
      id: `${connection.id}:mqtt-topic:__console__`,
      type: "mqtt-topic",
      label: "connection.mqttConsoleTitle",
    });
  });

  it("updates an existing MQTT tab title across locale changes and reopen", async () => {
    mockApi();

    const { default: i18n, setLocale } = await import("@/i18n");
    const { tabDisplayTitle } = await import("@/lib/tabs/tabPresentation");
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const { useQueryStore } = await import("@/stores/queryStore");
    const connectionStore = useConnectionStore();
    const queryStore = useQueryStore();
    connectionStore.connections = [mqttConnection()];
    const translate = (key: string) => i18n.global.t(key);

    await setLocale("en");
    const originalTabId = queryStore.openMqttAdmin("mqtt-1");
    const originalTab = queryStore.tabs.find((candidate) => candidate.id === originalTabId);

    expect(originalTab?.title).toBe("connection.mqttConsoleTitle");
    expect(originalTab && tabDisplayTitle(originalTab, translate)).toBe("test-mqtt - MQTT Console");

    await setLocale("zh-CN");
    const reusedTabId = queryStore.openMqttAdmin("mqtt-1");

    expect(reusedTabId).toBe(originalTabId);
    expect(queryStore.tabs).toHaveLength(1);
    expect(originalTab && tabDisplayTitle(originalTab, translate)).toBe("test-mqtt - MQTT 控制台");

    queryStore.closeTab(originalTabId, { force: true });
    const reopenedTabId = queryStore.openMqttAdmin("mqtt-1");
    const reopenedTab = queryStore.tabs.find((candidate) => candidate.id === reopenedTabId);

    expect(reopenedTabId).not.toBe(originalTabId);
    expect(reopenedTab?.title).toBe("connection.mqttConsoleTitle");
    expect(reopenedTab && tabDisplayTitle(reopenedTab, translate)).toBe("test-mqtt - MQTT 控制台");
  });

  it("reopens an MQTT connection with synced savedTopics after disconnect without restart (#16107)", async () => {
    const mocks = mockApi();

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const connection = mqttConnection();
    store.connections = [connection];

    await store.ensureConnected(connection.id);
    expect(mocks.connectDb).toHaveBeenCalledTimes(1);
    expect((mocks.connectDb.mock.calls[0]?.[0]?.external_config as MqttConnectionConfig | undefined)?.savedTopics).toEqual([]);

    const addedTopic = {
      topic: "sensors/+/temp",
      alias: "温度传感器",
      qos: "atleastonce" as const,
      noLocal: true,
      enabled: true,
    };
    store.syncMqttSavedTopics(connection.id, [addedTopic]);

    await store.disconnect(connection.id);
    expect(store.connectedIds.has(connection.id)).toBe(false);

    await store.ensureConnected(connection.id);
    expect(mocks.connectDb).toHaveBeenCalledTimes(2);
    expect((mocks.connectDb.mock.calls[1]?.[0]?.external_config as MqttConnectionConfig | undefined)?.savedTopics).toEqual([addedTopic]);

    // Deleting all topics also propagates to subsequent reconnects instead of resurrecting stale entries.
    store.syncMqttSavedTopics(connection.id, []);
    await store.disconnect(connection.id);
    await store.ensureConnected(connection.id);
    expect(mocks.connectDb).toHaveBeenCalledTimes(3);
    expect((mocks.connectDb.mock.calls[2]?.[0]?.external_config as MqttConnectionConfig | undefined)?.savedTopics).toEqual([]);
  });

  it("preserves synced savedTopics across non-broker edits without invalidating connection fingerprint (#16107)", async () => {
    mockApi();

    const { useConnectionStore } = await import("@/stores/connectionStore");
    const store = useConnectionStore();
    const initial = mqttConnection();
    store.connections = [initial];
    store.connectedIds.add(initial.id);

    const fingerprintBefore = connectionConfigFingerprint(store.getConfig(initial.id)!);
    const savedTopic = {
      topic: "devices/status/#",
      alias: "",
      qos: "atmostonce" as const,
      noLocal: false,
      enabled: true,
    };
    store.syncMqttSavedTopics(initial.id, [savedTopic]);

    const fingerprintAfter = connectionConfigFingerprint(store.getConfig(initial.id)!);
    expect(fingerprintAfter).toBe(fingerprintBefore);

    // Simulate saving ConnectionDialog with a stale savedTopics snapshot while only editing a non-broker field.
    await store.updateConnection({
      ...initial,
      note: "EMQX 5.4.0",
      external_config: {
        ...(initial.external_config as MqttConnectionConfig),
        savedTopics: [],
      },
    });

    expect((store.getConfig(initial.id)?.external_config as MqttConnectionConfig | undefined)?.savedTopics).toEqual([savedTopic]);
    expect(store.connectedIds.has(initial.id)).toBe(true);
  });
});
