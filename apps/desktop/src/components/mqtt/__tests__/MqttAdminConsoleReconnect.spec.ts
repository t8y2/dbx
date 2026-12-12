// @vitest-environment happy-dom

import { createPinia, setActivePinia, type Pinia } from "pinia";
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { loadLocaleMessages } from "@/i18n";
import MqttAdminConsole from "@/components/mqtt/MqttAdminConsole.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import type { MqttBrokerInfo, MqttConnectionConfig, MqttSavedTopic } from "@/types/mqtt";

const { mqttGetBrokerInfoMock, mqttListTopicsMock, mqttListSavedTopicConfigsMock, mqttGetMessagesMock, mqttSubscribeMock, mqttUnsubscribeMock, mqttSaveTopicConfigMock, mqttDeleteTopicConfigMock, mqttClearMessagesMock, mqttDeleteMessageMock } = vi.hoisted(() => ({
  mqttGetBrokerInfoMock: vi.fn(),
  mqttListTopicsMock: vi.fn(),
  mqttListSavedTopicConfigsMock: vi.fn(),
  mqttGetMessagesMock: vi.fn(),
  mqttSubscribeMock: vi.fn(),
  mqttUnsubscribeMock: vi.fn(),
  mqttSaveTopicConfigMock: vi.fn(),
  mqttDeleteTopicConfigMock: vi.fn(),
  mqttClearMessagesMock: vi.fn(),
  mqttDeleteMessageMock: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
  connectDb: vi.fn().mockResolvedValue("mqtt-conn-1"),
  connectionDatabaseInfo: vi.fn().mockResolvedValue(null),
  connectionIdentifierQuote: vi.fn().mockResolvedValue(undefined),
  deleteSchemaCachePrefix: vi.fn().mockResolvedValue(undefined),
  disconnectDb: vi.fn().mockResolvedValue(undefined),
  listDatabases: vi.fn().mockResolvedValue([]),
  loadSchemaCache: vi.fn().mockResolvedValue(null),
  saveConnections: vi.fn().mockResolvedValue(undefined),
  saveSchemaCache: vi.fn().mockResolvedValue(undefined),
  saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
  mqttGetBrokerInfo: mqttGetBrokerInfoMock,
  mqttListTopics: mqttListTopicsMock,
  mqttListSavedTopicConfigs: mqttListSavedTopicConfigsMock,
  mqttGetMessages: mqttGetMessagesMock,
  mqttSubscribe: mqttSubscribeMock,
  mqttUnsubscribe: mqttUnsubscribeMock,
  mqttSaveTopicConfig: mqttSaveTopicConfigMock,
  mqttDeleteTopicConfig: mqttDeleteTopicConfigMock,
  mqttClearMessages: mqttClearMessagesMock,
  mqttDeleteMessage: mqttDeleteMessageMock,
}));

const mountedApps: App[] = [];

function createMqttConnection(id = "mqtt-conn-1"): ConnectionConfig {
  return {
    id,
    name: "EMQX Local",
    db_type: "mqtt",
    host: "127.0.0.1",
    port: 1883,
    username: "",
    password: "",
    database: "",
    external_config: {
      host: "127.0.0.1",
      port: 1883,
      clientId: "dbx-emqx-client",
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

async function settleConsole() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
}

async function mountConsole(pinia: Pinia, connectionId = "mqtt-conn-1") {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(MqttAdminConsole, { connectionId });
  mountedApps.push(app);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  await settleConsole();
  return container;
}

async function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settleConsole();
}

async function openNewSubscriptionDialog(container: HTMLElement) {
  const button = Array.from(container.querySelectorAll("button")).find((candidate) => candidate.textContent?.includes("新建订阅"));
  expect(button).toBeTruthy();
  button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await settleConsole();
}

async function saveSubscriptionDialog() {
  const saveText = i18n.global.t("common.save");
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((candidate) => candidate.textContent?.trim() === saveText);
  expect(button).toBeTruthy();
  button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await settleConsole();
  await settleConsole();
}

beforeEach(async () => {
  mqttGetBrokerInfoMock.mockReset();
  mqttListTopicsMock.mockReset();
  mqttListSavedTopicConfigsMock.mockReset();
  mqttGetMessagesMock.mockReset().mockResolvedValue([]);
  mqttSubscribeMock.mockReset();
  mqttUnsubscribeMock.mockReset();
  mqttSaveTopicConfigMock.mockReset();
  mqttDeleteTopicConfigMock.mockReset();
  mqttClearMessagesMock.mockReset();
  mqttDeleteMessageMock.mockReset();
  await loadLocaleMessages("zh-CN");
  i18n.global.locale.value = "zh-CN";
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("MqttAdminConsole reconnect topic persistence (issue #16107)", () => {
  it("syncs added subscriptions to connectionStore and reloads them automatically after disconnect and reconnect", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const connectionStore = useConnectionStore();
    const connection = createMqttConnection();
    connectionStore.connections = [connection];
    connectionStore.connectedIds.add(connection.id);

    let savedTopicsState: MqttSavedTopic[] = [];
    let activeTopicsState: [string, string][] = [];

    mqttGetBrokerInfoMock.mockImplementation(async (): Promise<MqttBrokerInfo> => ({
      brokerUrl: "mqtt://127.0.0.1:1883",
      clientId: "dbx-emqx-client",
      connected: connectionStore.connectedIds.has(connection.id),
      protocolVersion: "MQTT 5.0",
      subscriptionCount: activeTopicsState.length,
    }));
    mqttListTopicsMock.mockImplementation(async () => activeTopicsState);
    mqttListSavedTopicConfigsMock.mockImplementation(async () => savedTopicsState);
    mqttSaveTopicConfigMock.mockImplementation(async (_connectionId: string, topic: string, qos: MqttSavedTopic["qos"], noLocal: boolean, enabled: boolean, alias: string) => {
      savedTopicsState = [{ topic, qos, noLocal, enabled, alias }];
    });
    mqttSubscribeMock.mockImplementation(async (_connectionId: string, topic: string, qos?: string | null) => {
      activeTopicsState = [[topic, qos ?? "atmostonce"]];
    });

    const container = await mountConsole(pinia, connection.id);
    expect(container.textContent).toContain(i18n.global.t("connection.mqttNoSavedSubscriptions"));

    await openNewSubscriptionDialog(container);
    const topicInput = document.querySelector<HTMLInputElement>('[role="dialog"] input:not([type="checkbox"])');
    expect(topicInput).not.toBeNull();
    await setInputValue(topicInput!, "factory/+/telemetry");
    await saveSubscriptionDialog();

    expect(container.textContent).toContain("telemetry");
    expect((connectionStore.getConfig(connection.id)?.external_config as MqttConnectionConfig | undefined)?.savedTopics).toEqual([
      {
        topic: "factory/+/telemetry",
        alias: "",
        qos: "atmostonce",
        noLocal: false,
        enabled: true,
      },
    ]);

    // Simulate closing the MQTT connection while the console tab remains mounted.
    activeTopicsState = [];
    connectionStore.connectedIds.delete(connection.id);
    await settleConsole();
    expect(container.textContent).toContain(i18n.global.t("connection.mqttDisconnected"));
    expect(container.textContent).toContain("telemetry");

    // Simulate reopening the MQTT connection: console must automatically refresh and restore active status.
    mqttListSavedTopicConfigsMock.mockClear();
    activeTopicsState = [["factory/+/telemetry", "atmostonce"]];
    connectionStore.connectedIds.add(connection.id);
    await settleConsole();
    await settleConsole();

    expect(mqttListSavedTopicConfigsMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(i18n.global.t("connection.mqttConnected"));
    expect(container.textContent).toContain(i18n.global.t("connection.mqttSubscriptionStatusActive"));
  });

  it("refreshes pending restored subscriptions during polling until SUBACK activates them", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const connectionStore = useConnectionStore();
    const connection = createMqttConnection();
    connectionStore.connections = [connection];
    connectionStore.connectedIds.add(connection.id);

    let activeTopicsState: [string, string][] = [];
    mqttGetBrokerInfoMock.mockImplementation(async (): Promise<MqttBrokerInfo> => ({
      brokerUrl: "mqtt://127.0.0.1:1883",
      clientId: "dbx-emqx-client",
      connected: true,
      protocolVersion: "MQTT 5.0",
      subscriptionCount: activeTopicsState.length,
    }));
    mqttListSavedTopicConfigsMock.mockResolvedValue([
      {
        topic: "sensors/temp",
        alias: "",
        qos: "atleastonce",
        noLocal: false,
        enabled: true,
      },
    ]);
    mqttListTopicsMock.mockImplementation(async () => activeTopicsState);

    const container = await mountConsole(pinia, connection.id);
    expect(container.textContent).toContain(i18n.global.t("connection.mqttSubscriptionStatusPending"));
    expect(mqttListTopicsMock).toHaveBeenCalledTimes(1);

    // Broker finishes SUBACK for the restored topic before the next poll tick.
    activeTopicsState = [["sensors/temp", "atleastonce"]];
    await vi.advanceTimersByTimeAsync(1000);
    await settleConsole();

    expect(mqttListTopicsMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(i18n.global.t("connection.mqttSubscriptionStatusActive"));

    // Once all enabled subscriptions are active, steady-state polling does not issue extra topic-list calls.
    mqttListTopicsMock.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    await settleConsole();
    expect(mqttListTopicsMock).not.toHaveBeenCalled();
  });
});
