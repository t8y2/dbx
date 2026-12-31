// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import MqttAdminConsole from "@/components/mqtt/MqttAdminConsole.vue";
import type { MqttBrokerInfo, MqttSavedTopic, MqttSubscriptionStatus } from "@/types/mqtt";

const { mqttGetBrokerInfoMock, mqttListTopicsMock, mqttListSavedTopicConfigsMock, mqttListSubscriptionStatusesMock, mqttSubscribeMock, mqttUnsubscribeMock, mqttSaveTopicConfigMock, mqttGetMessagesMock } = vi.hoisted(() => ({
  mqttGetBrokerInfoMock: vi.fn(),
  mqttListTopicsMock: vi.fn(),
  mqttListSavedTopicConfigsMock: vi.fn(),
  mqttListSubscriptionStatusesMock: vi.fn(),
  mqttSubscribeMock: vi.fn(),
  mqttUnsubscribeMock: vi.fn(),
  mqttSaveTopicConfigMock: vi.fn(),
  mqttGetMessagesMock: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: vi.fn() }));
vi.mock("@/lib/backend/api", () => ({
  mqttGetBrokerInfo: mqttGetBrokerInfoMock,
  mqttListTopics: mqttListTopicsMock,
  mqttListSavedTopicConfigs: mqttListSavedTopicConfigsMock,
  mqttListSubscriptionStatuses: mqttListSubscriptionStatusesMock,
  mqttGetMessages: mqttGetMessagesMock,
  mqttSubscribe: mqttSubscribeMock,
  mqttUnsubscribe: mqttUnsubscribeMock,
  mqttSaveTopicConfig: mqttSaveTopicConfigMock,
  mqttDeleteTopicConfig: vi.fn(),
  mqttClearMessages: vi.fn(),
  mqttDeleteMessage: vi.fn(),
  mqttMessageRetentionMinutes: vi.fn(async () => 0),
}));

const mountedApps: App[] = [];
const brokerInfo: MqttBrokerInfo = {
  brokerUrl: "mqtt://emqx.local:1883",
  clientId: "dbx-test",
  connected: true,
  protocolVersion: "5.0",
  subscriptionCount: 1,
};

function savedTopic(topic: string, enabled: boolean): MqttSavedTopic {
  return { topic, qos: "atmostonce", enabled, noLocal: false };
}

async function mountConsole() {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(MqttAdminConsole, { connectionId: "mqtt-connection-1" });
  mountedApps.push(app);
  app.use(i18n);
  app.mount(container);
  await vi.waitFor(() => expect(container.querySelector("[data-mqtt-subscription-row]")).not.toBeNull());
  return container;
}

function row(container: HTMLElement, topic: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-mqtt-subscription-row="${topic}"]`)!;
}

beforeEach(() => {
  i18n.global.locale.value = "en";
  vi.clearAllMocks();
  mqttGetBrokerInfoMock.mockResolvedValue(brokerInfo);
  mqttListTopicsMock.mockResolvedValue([["telemetry", "atmostonce"]]);
  mqttListSavedTopicConfigsMock.mockResolvedValue([savedTopic("downlink", false), savedTopic("telemetry", true)]);
  mqttListSubscriptionStatusesMock.mockResolvedValue([
    { topic: "downlink", status: "rejected", error: "订阅主题“downlink”失败：NotAuthorized" },
    { topic: "telemetry", status: "subscribed" },
  ] satisfies MqttSubscriptionStatus[]);
  mqttGetMessagesMock.mockResolvedValue([]);
  mqttSubscribeMock.mockResolvedValue(undefined);
  mqttUnsubscribeMock.mockResolvedValue(undefined);
  mqttSaveTopicConfigMock.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("MQTT subscription status #17589", () => {
  it("marks a rejected topic red with the broker error and keeps the toggle off", async () => {
    const container = await mountConsole();
    const rejectedRow = row(container, "downlink");
    expect(rejectedRow.textContent).toContain("Rejected");
    expect(rejectedRow.className).toContain("text-destructive");
    const status = rejectedRow.querySelector<HTMLElement>('[data-mqtt-subscription-status="rejected"]')!;
    expect(status.getAttribute("title")).toContain("NotAuthorized");
    expect(status.className).toContain("text-destructive");
    const toggle = rejectedRow.querySelector<HTMLButtonElement>('[data-mqtt-subscription-toggle="downlink"]')!;
    expect(toggle.title).toBe("Enable subscription");

    const activeRow = row(container, "telemetry");
    expect(activeRow.textContent).toContain("Subscribed");
    expect(activeRow.querySelector<HTMLButtonElement>('[data-mqtt-subscription-toggle="telemetry"]')!.title).toBe("Disable subscription");
  });

  it("disables from the saved intent and re-enables a rejected topic with a real subscribe request", async () => {
    mqttListSavedTopicConfigsMock.mockResolvedValue([savedTopic("downlink", true), savedTopic("telemetry", true)]);
    mqttListSubscriptionStatusesMock.mockResolvedValue([
      { topic: "downlink", status: "pending" },
      { topic: "telemetry", status: "subscribed" },
    ] satisfies MqttSubscriptionStatus[]);
    const container = await mountConsole();

    row(container, "downlink").querySelector<HTMLButtonElement>('[data-mqtt-subscription-toggle="downlink"]')!.click();
    await vi.waitFor(() => expect(mqttUnsubscribeMock).toHaveBeenCalledWith("mqtt-connection-1", "downlink"));
    expect(mqttSubscribeMock).not.toHaveBeenCalled();
    await nextTick();

    mqttListSavedTopicConfigsMock.mockResolvedValue([savedTopic("downlink", false), savedTopic("telemetry", true)]);
    mqttListSubscriptionStatusesMock.mockResolvedValue([
      { topic: "downlink", status: "rejected", error: "订阅主题“downlink”失败：NotAuthorized" },
      { topic: "telemetry", status: "subscribed" },
    ] satisfies MqttSubscriptionStatus[]);
    // Manual refresh renders the auto-disabled rejected row, then the toggle retries it.
    const refresh = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Refresh")!;
    refresh.click();
    await vi.waitFor(() => expect(row(container, "downlink").textContent).toContain("Rejected"));
    row(container, "downlink").querySelector<HTMLButtonElement>('[data-mqtt-subscription-toggle="downlink"]')!.click();
    await vi.waitFor(() => expect(mqttSubscribeMock).toHaveBeenCalledWith("mqtt-connection-1", "downlink", "atmostonce", false));
    // Re-enabling must not pre-save enabled=true: a refused SUBSCRIBE would strand the row Pending.
    expect(mqttSaveTopicConfigMock).not.toHaveBeenCalled();
  });

  it("polls broker state back to connected after a rejection even when no topic is enabled", async () => {
    mqttGetBrokerInfoMock.mockReset();
    mqttGetBrokerInfoMock.mockResolvedValueOnce({ ...brokerInfo, connected: false, subscriptionCount: 0 });
    mqttGetBrokerInfoMock.mockResolvedValue(brokerInfo);
    mqttListTopicsMock.mockResolvedValue([]);
    mqttListSavedTopicConfigsMock.mockResolvedValue([savedTopic("downlink", false), savedTopic("telemetry", false)]);
    mqttListSubscriptionStatusesMock.mockResolvedValue([
      { topic: "downlink", status: "rejected", error: "订阅主题“downlink”失败：NotAuthorized" },
      { topic: "telemetry", status: "disabled" },
    ] satisfies MqttSubscriptionStatus[]);
    const container = await mountConsole();
    expect(container.textContent).toContain("Disconnected");

    await vi.waitFor(() => expect(container.textContent).toContain("Connected"), { timeout: 3000 });
    expect(mqttGetBrokerInfoMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
