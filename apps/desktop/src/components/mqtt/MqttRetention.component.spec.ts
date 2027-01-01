// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import MqttAdminConsole from "@/components/mqtt/MqttAdminConsole.vue";
import type { MqttBrokerInfo, MqttMessage } from "@/types/mqtt";

const { copyToClipboardMock, mqttClearMessagesMock, mqttGetMessagesMock, mqttMessageRetentionMinutesMock } = vi.hoisted(() => ({
  copyToClipboardMock: vi.fn(),
  mqttClearMessagesMock: vi.fn(),
  mqttGetMessagesMock: vi.fn(),
  mqttMessageRetentionMinutesMock: vi.fn(),
}));

vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: copyToClipboardMock }));

vi.mock("@/lib/backend/api", () => ({
  mqttGetBrokerInfo: vi.fn(async (): Promise<MqttBrokerInfo> => ({
    brokerUrl: "mqtt://localhost:1883",
    clientId: "dbx-test",
    connected: true,
    protocolVersion: "5.0",
    subscriptionCount: 1,
  })),
  mqttListTopics: vi.fn(async () => [["device/status", "atmostonce"]]),
  mqttListSavedTopicConfigs: vi.fn(async () => [{ topic: "device/status", qos: "atmostonce", enabled: true, noLocal: false }]),
  mqttGetMessages: mqttGetMessagesMock,
  mqttMessageRetentionMinutes: mqttMessageRetentionMinutesMock,
  mqttSubscribe: vi.fn(),
  mqttUnsubscribe: vi.fn(),
  mqttSaveTopicConfig: vi.fn(),
  mqttDeleteTopicConfig: vi.fn(),
  mqttClearMessages: mqttClearMessagesMock,
}));

const mountedApps: App[] = [];

function messageAt(payload: string, receivedAtMs: number): MqttMessage {
  return {
    topic: `device/${payload}`,
    payloadBase64: btoa(payload),
    payloadText: payload,
    qos: 0,
    retain: false,
    receivedAtMs,
    direction: "received",
  };
}

async function mountConsole(initialTopic = "device/status") {
  const container = document.createElement("div");
  document.body.append(container);
  const app = createApp(MqttAdminConsole, {
    connectionId: "mqtt-connection-1",
    initialTopic,
  });
  mountedApps.push(app);
  app.use(i18n);
  app.mount(container);
  await settleConsole();
  return container;
}

async function settleConsole() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
}

function payloadToggles(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="mqtt-message-payload-toggle"]'));
}

function payloads(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-testid="mqtt-message-payload"]'));
}

async function click(element: Element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await nextTick();
}

beforeEach(() => {
  mqttGetMessagesMock.mockReset().mockResolvedValue([]);
  copyToClipboardMock.mockReset().mockResolvedValue(undefined);
  mqttMessageRetentionMinutesMock.mockReset().mockResolvedValue(0);
  mqttClearMessagesMock.mockReset().mockResolvedValue(undefined);
  i18n.global.locale.value = "en";
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
});

describe("MQTT message retention and copying", () => {
  it("drills into received topics without replacing wildcard subscriptions or doubling repeated snapshots", async () => {
    const rows = [
      { ...messageAt("alpha", 1), topic: "device/alpha" },
      { ...messageAt("beta", 2), topic: "device/beta" },
      { ...messageAt("again", 3), topic: "device/alpha" },
      { ...messageAt("published", 4), topic: "device/sent", direction: "sent" },
    ];
    mqttGetMessagesMock.mockResolvedValue(rows);
    const container = await mountConsole("device/#");
    const tree = container.querySelector('[data-testid="mqtt-received-topics"]')!;
    expect(tree).not.toBeNull();
    await click(tree);
    const alpha = () => container.querySelector('button[title="device/alpha"]')!;
    expect(alpha().parentElement?.querySelector("[data-mqtt-message-count]")?.textContent).toBe("2");
    expect(container.querySelector('button[title="device/sent"]')).toBeNull();
    expect(mqttGetMessagesMock).toHaveBeenCalledTimes(1);
    await click(alpha());
    expect(payloads(container).map((element) => element.textContent)).toEqual(["alpha", "again"]);
    expect(container.querySelector('button[title="device/beta"]')).not.toBeNull();
    expect(mqttGetMessagesMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(mqttGetMessagesMock).toHaveBeenLastCalledWith("mqtt-connection-1", "device/#", 1000);
    expect(alpha().parentElement?.querySelector("[data-mqtt-message-count]")?.textContent).toBe("2");
    await click(alpha());
    expect(payloads(container)).toHaveLength(4);
    await click(container.querySelector('button[title="device"]')!);
    expect(alpha()).toBeNull();
    await click(tree);
    expect(container.querySelector('button[title="device/status"]')).not.toBeNull();
    await click(tree);
    expect(alpha()).toBeNull();
  });

  it("reveals matching deep paths for selection and restores the tree after clearing the search", async () => {
    const topic = "factory/line1/machine2/temp";
    mqttGetMessagesMock.mockResolvedValue([
      { ...messageAt("temperature", 1), topic },
      { ...messageAt("published", 2), topic, direction: "sent" },
      { ...messageAt("other", 3), topic: "factory/line1/machine2/power" },
    ]);
    const container = await mountConsole("factory/#");
    const tree = container.querySelector('[data-testid="mqtt-received-topics"]')!;
    await click(tree);
    const search = async (keyword: string) => {
      const input = tree.parentElement!.querySelector("input")!;
      input.value = keyword;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
    };
    const leaf = () => container.querySelector(`button[title="${topic}"]`);
    const parent = () => container.querySelector('button[title="factory/line1/machine2"]')!;
    expect(leaf()).toBeNull();
    await search("TEMP");
    expect(leaf()).not.toBeNull();
    expect(container.querySelector('button[title="factory/line1/machine2/power"]')).toBeNull();
    await click(leaf()!);
    expect(payloads(container).map((element) => element.textContent)).toEqual(["temperature", "published"]);
    for (const [direction, payload] of [
      ["received", "temperature"],
      ["sent", "published"],
    ]) {
      await click(container.querySelector(`[data-testid="mqtt-direction-filter-${direction}"]`)!);
      expect(payloads(container).map((element) => element.textContent)).toEqual([payload]);
      expect(leaf()?.parentElement?.querySelector("[data-mqtt-message-count]")?.textContent).toBe("1");
    }
    await search("");
    expect(leaf()).toBeNull();
    await click(parent());
    expect(leaf()).not.toBeNull();
    await search("machine2/temp");
    await click(parent());
    expect(leaf()).toBeNull();
    await search("temp");
    expect(leaf()).not.toBeNull();
    await search("");
    expect(leaf()).not.toBeNull();
    await search("missing branch");
    expect(parent()).toBeNull();
    await search("");
    expect(leaf()).not.toBeNull();
  });

  it("renders an empty MQTT level with one slash and preserves the exact topic", async () => {
    const topic = "factory//temp";
    mqttGetMessagesMock.mockResolvedValue([{ ...messageAt("temperature", 1), topic }]);
    const container = await mountConsole("factory/#");
    await click(container.querySelector('[data-testid="mqtt-received-topics"]')!);

    const emptyLevel = container.querySelector('button[title="factory/"]');
    expect(emptyLevel?.textContent?.trim()).toBe("/");
    await click(container.querySelector(`button[title="${topic}"]`)!);
    expect(payloads(container).map((element) => element.textContent)).toEqual(["temperature"]);
  });

  it("keeps a quiet topic selected after its last row leaves the history window", async () => {
    const quiet = { ...messageAt("quiet", 1), topic: "device/low" };
    const busy = { ...messageAt("busy", 2), topic: "device/high" };
    mqttGetMessagesMock.mockResolvedValueOnce([busy, quiet]).mockResolvedValue([busy]);
    const container = await mountConsole("device/#");
    await click(container.querySelector('[data-testid="mqtt-received-topics"]')!);
    const low = () => container.querySelector('button[title="device/low"]')!;
    await click(low());
    expect(payloads(container)[0]?.textContent).toBe("quiet");
    await vi.advanceTimersByTimeAsync(5000);
    expect(payloads(container)).toHaveLength(0);
    expect(low().parentElement?.querySelector("[data-mqtt-message-count]")?.textContent).toBe("0");
    await click(low());
    expect(payloads(container)[0]?.textContent).toBe("busy");
  });

  it("loads and saves a connection's retention, rejects invalid durations, and refreshes the visible history", async () => {
    const storedMessage = messageAt("expired-payload", 1_700_000_000_001);
    mqttGetMessagesMock.mockResolvedValueOnce([storedMessage]);
    mqttMessageRetentionMinutesMock.mockResolvedValueOnce(120).mockResolvedValueOnce(30);
    const container = await mountConsole();
    expect(payloads(container)[0]?.textContent).toBe("expired-payload");

    await click(container.querySelector('[data-testid="mqtt-message-retention"]')!);
    await settleConsole();
    const input = document.querySelector<HTMLInputElement>('[data-testid="mqtt-message-retention-minutes"]')!;
    expect(input).not.toBeNull();
    expect(input.value).toBe("120");
    expect(mqttMessageRetentionMinutesMock).toHaveBeenNthCalledWith(1, "mqtt-connection-1");

    const form = input.closest("form")!;
    const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    for (const value of ["", "-1", "0.5", "10081"]) {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expect(save.disabled).toBe(true);
    }
    input.value = "30";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(save.disabled).toBe(false);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settleConsole();

    expect(mqttMessageRetentionMinutesMock).toHaveBeenNthCalledWith(2, "mqtt-connection-1", 30);
    expect(mqttGetMessagesMock).toHaveBeenLastCalledWith("mqtt-connection-1", "device/status", 1000);
    expect(payloads(container)).toHaveLength(0);
  });

  it("lets users click the payload or copy a collapsed payload without switching topics", async () => {
    mqttGetMessagesMock.mockResolvedValueOnce([messageAt("copy-me", 1_700_000_000_001)]);
    const container = await mountConsole();
    await click(payloads(container)[0]);
    const pause = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "Pause");
    await click(pause!);
    await click(payloadToggles(container)[0]);
    await click(container.querySelector('[data-testid="mqtt-message-copy-payload"]')!);

    expect(copyToClipboardMock).toHaveBeenCalledWith("copy-me");
    expect(mqttGetMessagesMock).toHaveBeenCalledTimes(1);
  });
});
