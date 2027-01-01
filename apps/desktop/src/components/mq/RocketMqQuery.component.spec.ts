// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import TopicsPanel from "./TopicsPanel.vue";
import RocketMqMessagesPanel from "./RocketMqMessagesPanel.vue";

const api = vi.hoisted(() => ({ mqGetClusterInfo: vi.fn(), mqListTopics: vi.fn(), mqQueryMessagesByTopic: vi.fn(), mqQueryMessagesByKey: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);

const host = document.createElement("div");
let app: App;
afterEach(() => {
  app?.unmount();
  host.remove();
  vi.resetAllMocks();
});

function mount(panel: typeof TopicsPanel | typeof RocketMqMessagesPanel) {
  const props = reactive({ connectionId: "first", tenant: "rocketmq", namespace: "default", mqSystemKind: "rocketmq" as const, supportsBrokerAdmin: true });
  api.mqListTopics.mockResolvedValue([{ name: "orders", shortName: "orders", persistent: true }]);
  app = createApp({ render: () => h(panel, props) });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "zh-CN", missingWarn: false, fallbackWarn: false, messages: {} }));
  app.mount(document.body.appendChild(host));
  return props;
}

it("requests cluster details once per RocketMQ connection and respects broker capability changes", async () => {
  api.mqGetClusterInfo.mockResolvedValue({ clusterId: "demo", brokers: [] });
  const props = mount(TopicsPanel);
  await nextTick();
  expect(api.mqListTopics).toHaveBeenCalledTimes(1);
  expect(api.mqGetClusterInfo.mock.calls).toEqual([["first"]]);
  props.namespace = "another";
  await nextTick();
  expect(api.mqGetClusterInfo).toHaveBeenCalledTimes(1);
  props.connectionId = "second";
  props.supportsBrokerAdmin = false;
  await nextTick();
  expect(api.mqGetClusterInfo).toHaveBeenCalledTimes(1);
  props.supportsBrokerAdmin = true;
  await nextTick();
  expect(api.mqGetClusterInfo.mock.calls).toEqual([["first"], ["second"]]);
});

const begin = "2026-09-02T00:00";
const end = "2026-09-03T00:00";
const dates = () => host.querySelectorAll<HTMLInputElement>("input[type=datetime-local]");
const mode = (n: number) => host.querySelectorAll<HTMLButtonElement>(".query-tab")[n]!.click();
const set = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

async function queryTopic() {
  const props = mount(RocketMqMessagesPanel);
  await vi.waitFor(() => expect(host.querySelector<HTMLButtonElement>(".topic-combobox-trigger")?.disabled).toBe(false));
  set(dates()[0]!, begin);
  set(dates()[1]!, end);
  host.querySelector(".topic-combobox-trigger")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await nextTick();
  const input = host.querySelector<HTMLInputElement>(".topic-combobox-input")!;
  set(input, "orders");
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(api.mqQueryMessagesByTopic).toHaveBeenCalledTimes(1));
  return props;
}

it("shows only messages in the requested inclusive storage time range and clears them on edits", async () => {
  api.mqQueryMessagesByTopic.mockResolvedValue({
    messages: [
      { msgId: "older", storeTimestamp: Date.parse(begin) - 1 },
      { msgId: "start", storeTimestamp: Date.parse(begin) },
      { msgId: "end", timestamp: Date.parse(end) },
      { msgId: "later", timestamp: Date.parse(end) + 1 },
    ],
  });
  await queryTopic();
  expect(api.mqQueryMessagesByTopic).toHaveBeenCalledWith("first", expect.objectContaining({ topic: "orders" }), Date.parse(begin), Date.parse(end), 32);
  await vi.waitFor(() => expect(host.querySelector("tbody")?.textContent).toContain("start"));
  expect(Array.from(host.querySelectorAll<HTMLTableRowElement>("tbody tr"), (row) => row.cells[0]?.textContent)).toEqual(["start", "end"]);
  set(dates()[0]!, "2026-09-02T03:00");
  await nextTick();
  expect(host.querySelector("tbody")).toBeNull();
  expect(api.mqQueryMessagesByTopic).toHaveBeenCalledTimes(1);
});

it("does not render a late key result in the dated topic view", async () => {
  api.mqQueryMessagesByTopic.mockResolvedValue({ messages: [] });
  await queryTopic();
  let release!: (result: unknown) => void;
  api.mqQueryMessagesByKey.mockImplementation(() => new Promise((resolve) => (release = resolve)));
  mode(1);
  await nextTick();
  set(host.querySelector<HTMLInputElement>(".query-filters input[type=text]")!, "order");
  host.querySelector<HTMLButtonElement>(".query-filters .btn-primary")!.click();
  await vi.waitFor(() => expect(api.mqQueryMessagesByKey).toHaveBeenCalledTimes(1));
  mode(0);
  await nextTick();
  release({ messages: [{ msgId: "old-key-match", timestamp: Date.parse(begin) - 1000 }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.querySelector("tbody")).toBeNull();
});
