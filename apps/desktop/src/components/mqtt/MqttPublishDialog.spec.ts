// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import Panel from "./MqttPublishDialog.vue";
import messages from "@/i18n/locales/en";
import { mqttPublish } from "@/lib/backend/api";
import { loadPublishHistory, rememberPublish, removePublishHistory } from "@/lib/mqtt/mqttPublishHistory";

vi.mock("@/lib/backend/api", () => ({ mqttPublish: vi.fn() }));
let app: App | undefined;
let host: HTMLElement;
const settle = async () => {
  await nextTick();
  await Promise.resolve();
  await nextTick();
};
function mount(connectionId = "broker-a") {
  host = document.createElement("div");
  document.body.append(host);
  const props = reactive({ connectionId });
  app = createApp(Panel, props);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: messages } }));
  app.mount(host);
  return props;
}
async function setTopic(value: string) {
  const input = host.querySelector<HTMLInputElement>("input:not([type=checkbox])");
  input!.value = value;
  input!.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}
async function publish() {
  host.querySelector<HTMLButtonElement>(".publish-btn")!.click();
  await settle();
}
beforeEach(() => {
  localStorage.clear();
  vi.mocked(mqttPublish).mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MQTT publish history", () => {
  it("keeps the latest 50 distinct settings in oldest-to-newest order, and isolates connections", () => {
    for (let i = 0; i < 52; i++) rememberPublish("a", { topic: `topic/${i}`, qos: 0, retain: false });
    expect(loadPublishHistory("a")).toHaveLength(50);
    expect(loadPublishHistory("a")[0].topic).toBe("topic/2");
    rememberPublish("a", { topic: "topic/2", qos: 0, retain: false });
    expect(loadPublishHistory("a").slice(-1)[0]?.topic).toBe("topic/2");
    expect(loadPublishHistory("a")[0].topic).toBe("topic/3");
    rememberPublish("a", { topic: "topic/2", qos: 1, retain: true });
    expect(loadPublishHistory("a").slice(-2)).toEqual([
      { topic: "topic/2", qos: 0, retain: false },
      { topic: "topic/2", qos: 1, retain: true },
    ]);
    expect(loadPublishHistory("b")).toEqual([]);
    removePublishHistory("a", { topic: "topic/2", qos: 0, retain: false });
    expect(loadPublishHistory("a").slice(-1)[0]).toEqual({ topic: "topic/2", qos: 1, retain: true });
  });

  it("ignores corrupt storage and invalid entries", () => {
    localStorage.setItem("dbx-mqtt-publish-history:a", "bad json");
    expect(loadPublishHistory("a")).toEqual([]);
    localStorage.setItem("dbx-mqtt-publish-history:a", JSON.stringify([null, {}, { topic: "#", qos: 0, retain: false }, { topic: "ok", qos: 3, retain: false }, { topic: "ok", qos: 1, retain: true }]));
    expect(loadPublishHistory("a")).toEqual([{ topic: "ok", qos: 1, retain: true }]);
  });

  it("records only successful publishes and snapshots settings before awaiting the broker", async () => {
    mount();
    await setTopic("failed");
    vi.mocked(mqttPublish).mockRejectedValueOnce(new Error("offline"));
    await publish();
    expect(loadPublishHistory("broker-a")).toEqual([]);
    let finish!: () => void;
    vi.mocked(mqttPublish).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await setTopic("sent");
    await publish();
    await setTopic("unsent draft");
    finish();
    await settle();
    expect(loadPublishHistory("broker-a")).toEqual([{ topic: "sent", qos: 0, retain: false }]);
  });

  it("restores Topic, QoS and retain without publishing, and deletes a history entry", async () => {
    rememberPublish("broker-a", { topic: "old", qos: 0, retain: false });
    rememberPublish("broker-a", { topic: "new", qos: 2, retain: true });
    mount();
    host.querySelector<HTMLButtonElement>('[aria-label="Publish history (last 50)"]')!.click();
    await settle();
    let entries = document.querySelectorAll<HTMLButtonElement>("[data-history-entry]");
    expect([...entries].map((entry) => entry.title)).toEqual(["old", "new"]);
    entries[1].click();
    await settle();
    expect(host.querySelector<HTMLInputElement>("input")!.value).toBe("new");
    expect(host.querySelector(".segment-item.active")!.textContent?.trim()).toBe("QoS 2");
    expect(host.querySelector<HTMLInputElement>('[type="checkbox"]')!.checked).toBe(true);
    expect(mqttPublish).not.toHaveBeenCalled();
    host.querySelector<HTMLButtonElement>('[aria-label="Publish history (last 50)"]')!.click();
    await settle();
    document.querySelector<HTMLButtonElement>('[aria-label="Delete publish history: new"]')!.click();
    await settle();
    entries = document.querySelectorAll<HTMLButtonElement>("[data-history-entry]");
    expect([...entries].map((entry) => entry.title)).toEqual(["old"]);
    expect(loadPublishHistory("broker-a")).toEqual([{ topic: "old", qos: 0, retain: false }]);
  });

  it("keeps publishing usable when history storage cannot be written", async () => {
    mount();
    await setTopic("allowed");
    vi.stubGlobal("localStorage", {
      getItem: localStorage.getItem.bind(localStorage),
      setItem() {
        throw new Error("quota exceeded");
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await publish();
    expect(mqttPublish).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".publish-success")).not.toBeNull();
    expect(host.querySelector(".publish-error")).toBeNull();
    expect(loadPublishHistory("broker-a")).toEqual([]);
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Publish history (last 50)"]')!.disabled).toBe(true);
  });
  it("keeps existing history visible when deleting it cannot be persisted", () => {
    const entry = { topic: "keep", qos: 1 as const, retain: false };
    rememberPublish("broker-a", entry);
    vi.stubGlobal("localStorage", {
      getItem: localStorage.getItem.bind(localStorage),
      setItem() {
        throw new Error("quota exceeded");
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(removePublishHistory("broker-a", entry)).toEqual([entry]);
    expect(rememberPublish("broker-a", { topic: "unsaved", qos: 0, retain: false })).toEqual([entry]);
    expect(loadPublishHistory("broker-a")).toEqual([entry]);
  });
});
