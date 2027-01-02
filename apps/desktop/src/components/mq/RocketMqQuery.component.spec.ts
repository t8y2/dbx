// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App, type Component } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import TopicsPanel from "./TopicsPanel.vue";
import RocketMqMessagesPanel from "./RocketMqMessagesPanel.vue";

const api = vi.hoisted(() => ({ mqGetClusterInfo: vi.fn(), mqPeekMessages: vi.fn(), mqListTopics: vi.fn(), mqQueryMessagesByTopic: vi.fn(), mqQueryMessagesByKey: vi.fn(), mqViewMessage: vi.fn(), mqSendMessage: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
const confirmMqWrite = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useMqMutationGuard", () => ({ useMqMutationGuard: () => ({ confirmMqWrite }) }));

const host = document.createElement("div");
let app: App;
afterEach(() => {
  app?.unmount();
  host.remove();
  vi.resetAllMocks();
});

function mount(panel: Component) {
  const props = reactive({ connectionId: "first", tenant: "rocketmq", namespace: "default", mqSystemKind: "rocketmq" as const, supportsBrokerAdmin: undefined as boolean | undefined });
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
  props.supportsBrokerAdmin = true;
  await nextTick();
  expect(api.mqGetClusterInfo).toHaveBeenCalledTimes(1);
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

it("keeps dead-letter peeks independent from the topic's date fields", async () => {
  api.mqListTopics.mockResolvedValueOnce([{ name: "%DLQ%orders", shortName: "%DLQ%orders", messageType: "DLQ" }]);
  api.mqPeekMessages.mockResolvedValue({ messages: [{ messageId: "dead-letter", publishTime: "1", properties: {}, headers: {} }] });
  mount(RocketMqMessagesPanel);
  await vi.waitFor(() => expect(dates()).toHaveLength(0));
  host.querySelector<HTMLButtonElement>(".query-filters .btn-primary")!.click();
  await vi.waitFor(() => expect(host.querySelector("tbody")?.textContent).toContain("dead-letter"));
  expect(api.mqQueryMessagesByTopic).not.toHaveBeenCalled();
});

it("drops a late error and its loading state after switching connections", async () => {
  let fail!: (error: Error) => void;
  api.mqQueryMessagesByTopic.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
  const props = await queryTopic();
  props.connectionId = "second";
  const query = () => host.querySelector<HTMLButtonElement>(".query-filters .btn-primary")!;
  await vi.waitFor(() => expect(query().disabled).toBe(false));
  let done!: (result: unknown) => void;
  api.mqQueryMessagesByTopic.mockImplementationOnce(() => new Promise((resolve) => (done = resolve)));
  query().click();
  await vi.waitFor(() => expect(api.mqQueryMessagesByTopic).toHaveBeenCalledTimes(2));
  fail(new Error("old-broker-error"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(query().disabled).toBe(true);
  expect(host.textContent).not.toContain("old-broker-error");
  done({ messages: [{ msgId: "new", timestamp: Date.parse(begin) }] });
  await vi.waitFor(() => expect(host.querySelector("tbody")?.textContent).toContain("new"));
});

const viewDetails = () => host.querySelector<HTMLButtonElement>(".operation-cell .btn-sm");
const resend = () => host.querySelector<HTMLButtonElement>(".dialog-footer .mq-btn-primary");
const order = (connectionId: string) => ({ msgId: "order-id", topic: "orders", payloadText: `order-${connectionId}` });

function pendingResponse(value: unknown, outcome = "success") {
  let finish!: () => void;
  const promise = new Promise((resolve, reject) => {
    finish = () => (outcome === "success" ? resolve(value) : reject(new Error("old-broker-error")));
  });
  return { promise, finish };
}

async function requestFirstOrder() {
  api.mqQueryMessagesByTopic.mockImplementation(async (id: string) => ({ messages: [order(id)] }));
  api.mqViewMessage.mockImplementation(async (id: string) => ({ message: order(id) }));
  confirmMqWrite.mockResolvedValue(true);
  const props = await queryTopic();
  await vi.waitFor(() => expect(viewDetails()?.disabled).toBe(false));
  viewDetails()!.click();
  return props;
}

async function switchAndRequestSecondOrder(props: ReturnType<typeof mount>) {
  props.connectionId = "second";
  await nextTick();
  expect(host.querySelector(".dialog-overlay")).toBeNull();
  const query = host.querySelector<HTMLButtonElement>(".query-filters .btn-primary")!;
  await vi.waitFor(() => expect(query.disabled).toBe(false));
  query.click();
  await vi.waitFor(() => expect(viewDetails()?.disabled).toBe(false));
  viewDetails()!.click();
}

it("closes the old details and ignores a resend confirmation after switching connections", async () => {
  const confirmation = pendingResponse(true);
  confirmMqWrite.mockReturnValueOnce(confirmation.promise);
  const props = await requestFirstOrder();
  await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
  resend()!.click();
  expect(confirmMqWrite).toHaveBeenCalledTimes(1);
  await switchAndRequestSecondOrder(props);
  await vi.waitFor(() => expect(host.querySelector(".detail-payload")?.textContent).toBe("order-second"));
  confirmation.finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(api.mqSendMessage).not.toHaveBeenCalled();

  api.mqSendMessage.mockResolvedValue({ topic: "orders", offset: 1 });
  resend()!.click();
  await vi.waitFor(() => expect(host.querySelector(".panel-success")).not.toBeNull());
  expect(api.mqSendMessage).toHaveBeenCalledTimes(1);
  expect(api.mqSendMessage).toHaveBeenCalledWith("second", expect.objectContaining({ topic: "orders", payloadText: "order-second" }));
});

it.each([
  ["connectionId", "success"],
  ["connectionId", "error"],
  ["namespace", "success"],
  ["tenant", "success"],
] as const)("ignores a late detail after changing %s (%s)", async (field, outcome) => {
  const oldDetails = pendingResponse({ message: order("first") }, outcome);
  api.mqViewMessage.mockReturnValueOnce(oldDetails.promise);
  const props = await requestFirstOrder();
  expect(api.mqViewMessage).toHaveBeenCalledWith("first", expect.objectContaining({ topic: "orders" }), "order-id");
  props[field] = "second";
  await nextTick();
  oldDetails.finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  resend()?.click();
  await nextTick();
  expect(api.mqSendMessage).not.toHaveBeenCalled();
  expect(host.querySelector(".dialog-overlay")).toBeNull();
});

it("keeps the new connection's details loading when the old request finishes", async () => {
  const oldDetails = pendingResponse({ message: order("first") });
  const newDetails = pendingResponse({ message: order("second") });
  api.mqViewMessage.mockReturnValueOnce(oldDetails.promise).mockReturnValueOnce(newDetails.promise);
  const props = await requestFirstOrder();
  await switchAndRequestSecondOrder(props);
  expect(api.mqViewMessage).toHaveBeenLastCalledWith("second", expect.objectContaining({ topic: "orders" }), "order-id");
  oldDetails.finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(viewDetails()?.disabled).toBe(true);
  expect(host.querySelector(".dialog-overlay")).toBeNull();
  newDetails.finish();
  await vi.waitFor(() => expect(host.querySelector(".detail-payload")?.textContent).toBe("order-second"));
  expect(viewDetails()?.disabled).toBe(false);
});

it.each(["success", "error"])("isolates a late resend %s from an ongoing resend on the new connection", async (outcome) => {
  const oldSend = pendingResponse({ topic: "orders", offset: 1 }, outcome);
  api.mqSendMessage.mockReturnValueOnce(oldSend.promise);
  const props = await requestFirstOrder();
  await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
  resend()!.click();
  await vi.waitFor(() => expect(api.mqSendMessage).toHaveBeenCalledWith("first", expect.objectContaining({ payloadText: "order-first" })));
  await switchAndRequestSecondOrder(props);
  await vi.waitFor(() => expect(resend()?.disabled).toBe(false));
  const newSend = pendingResponse({ topic: "orders", offset: 2 });
  api.mqSendMessage.mockReturnValueOnce(newSend.promise);
  resend()!.click();
  await vi.waitFor(() => expect(api.mqSendMessage).toHaveBeenCalledTimes(2));
  oldSend.finish();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(resend()?.disabled).toBe(true);
  expect(host.querySelector(".panel-success, .panel-error")).toBeNull();
  newSend.finish();
  await vi.waitFor(() => expect(host.querySelector(".panel-success")).not.toBeNull());
  expect(resend()?.disabled).toBe(false);
});
