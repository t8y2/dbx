// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import MessageBrowser from "./MessageBrowser.vue";
import SendMessagePanel from "./SendMessagePanel.vue";
import SubscriptionsPanel from "./SubscriptionsPanel.vue";
import TopicsPanel from "./TopicsPanel.vue";

const api = vi.hoisted(() => ({ mqPeekMessages: vi.fn(), mqListTopicsPage: vi.fn(), mqListTopics: vi.fn(), mqSendMessage: vi.fn(), mqListSubscriptions: vi.fn(), mqClearBacklog: vi.fn(), mqDeleteSubscription: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/composables/useMqMutationGuard", () => ({ useMqMutationGuard: () => ({ confirmMqWrite: async () => true }) }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: () => null }));
vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: { props: ["items"], template: '<div><slot v-for="item in items" :key="item.id" :item="item" /></div>' },
}));

const host = document.createElement("div");
const topic = { tenant: "_rabbitmq", namespace: "north", topic: "events", persistent: true, partitioned: false };
let app: App;
function mount(application: App) {
  app = application;
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  document.body.append(host);
  app.mount(host);
}
afterEach(() => {
  app.unmount();
  host.remove();
  vi.resetAllMocks();
});

it("does not confuse RabbitMQ delivery tags with offsets on repeated previews", async () => {
  let tag = 41;
  api.mqPeekMessages.mockImplementation(async () => ({
    messages: [{ position: 1, messageId: String(tag++), exchange: "orders", key: "orders.created", redelivered: tag > 42, payloadText: "same", payloadBase64: btoa("same"), headers: {}, properties: {} }],
    incomplete: false,
  }));
  mount(createApp({ render: () => h(MessageBrowser, { connectionId: "mq", topic, mqSystemKind: "rabbitmq" }) }));
  const load = host.querySelector<HTMLButtonElement>(".message-browser-header button")!;
  load.click();
  await vi.waitFor(() => expect(host.querySelector(".message-payload")?.textContent).toBe("same"));
  const meta = () => host.querySelector(".message-meta")!.textContent!;
  expect(meta()).not.toContain("41");
  expect(meta()).toContain("orders.created");
  expect(host.querySelector(".peek-advanced-toggle")).toBeNull();
  expect(host.textContent).not.toContain(en.mqMessages.peekDefaultHint);
  expect(host.textContent).toContain(en.mqMessages.rabbitmqPeekHint);
  expect(meta()).not.toContain(en.mqMessages.rabbitmqRedelivered);
  load.click();
  await vi.waitFor(() => expect(meta()).toContain(en.mqMessages.rabbitmqRedelivered));
  expect(meta()).not.toContain("42");
  expect(api.mqPeekMessages).toHaveBeenCalledTimes(2);
  expect(api.mqPeekMessages).toHaveBeenLastCalledWith("mq", topic, expect.any(String), 20, {});
});

it("opens consumers for the clicked queue in its own virtual host without opening messages", async () => {
  const queues = ["north", "south"].map((namespace) => ({ name: "events", shortName: "events", namespace, persistent: true, partitioned: false, consumerCount: 2 }));
  api.mqListTopicsPage.mockResolvedValue({ items: queues, page: 1, pageSize: 100, totalCount: queues.length, hasMore: false });
  const navigate = vi.fn();
  const selectTopic = vi.fn();
  mount(createApp({ render: () => h(TopicsPanel, { connectionId: "mq", tenant: "_rabbitmq", namespace: "*", mqSystemKind: "rabbitmq", supportsSubscriptions: true, onNavigateTab: navigate, onTopicSelected: selectTopic }) }));
  await vi.waitFor(() => expect(host.querySelectorAll("[data-testid=rabbitmq-consumers]")).toHaveLength(2));
  const buttons = host.querySelectorAll<HTMLButtonElement>("[data-testid=rabbitmq-consumers] button");
  expect(buttons).toHaveLength(2);
  buttons[1]!.click();
  expect(navigate).toHaveBeenCalledWith({ tab: "subscriptions", topic: queues[1] });
  expect(selectTopic).not.toHaveBeenCalled();
});

it("retains the selected queue when another virtual host lists the same name first", async () => {
  const queues = ["north", "south"].map((namespace) => ({ name: "events", shortName: "events", namespace, persistent: true, partitioned: false }));
  api.mqListTopics.mockResolvedValue(queues);
  api.mqPeekMessages.mockResolvedValue({ messages: [], incomplete: false });
  api.mqSendMessage.mockResolvedValue({});
  mount(createApp({ render: () => h(SendMessagePanel, { connectionId: "mq", tenant: "_rabbitmq", namespace: "*", mqSystemKind: "rabbitmq", topic: queues[1], isFlatMqCluster: true, supportsPeekMessages: true, supportsListTopics: true }) }));
  await vi.waitFor(() => expect(host.querySelector(".message-browser-header button")).not.toBeNull());
  host.querySelector<HTMLButtonElement>(".message-browser-header button")!.click();
  await vi.waitFor(() => expect(api.mqPeekMessages).toHaveBeenCalledOnce());
  expect(api.mqPeekMessages.mock.calls[0]?.[1]).toMatchObject({ namespace: "south", topic: "events" });
  expect(api.mqSendMessage).not.toHaveBeenCalled();
  const content = host.querySelector("textarea")!;
  content.value = "sample";
  content.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  host.querySelector<HTMLButtonElement>(".btn-primary")!.click();
  await vi.waitFor(() => expect(api.mqSendMessage).toHaveBeenCalledOnce());
  expect(api.mqSendMessage.mock.calls[0]?.[1]).toMatchObject({ namespace: "south", topic: "events", payloadText: "sample" });
});

it.each(["events", "missing"])("waits for a unique RabbitMQ virtual host for the typed queue %s", async (name) => {
  const queues = ["north", "south"].map((namespace) => ({ name: "events", shortName: "events", namespace, persistent: true, partitioned: false }));
  api.mqListTopics.mockResolvedValue(queues);
  mount(createApp({ render: () => h(SendMessagePanel, { connectionId: "mq", tenant: "_rabbitmq", namespace: "*", mqSystemKind: "rabbitmq", isFlatMqCluster: true, supportsPeekMessages: true, supportsListTopics: true }) }));
  await vi.waitFor(() => expect(host.querySelector("datalist option")).not.toBeNull());
  const input = host.querySelector<HTMLInputElement>(".topic-input")!;
  input.value = name;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const content = host.querySelector("textarea")!;
  content.value = "sample";
  content.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(host.textContent).toContain(en.mqAdmin.selectNamespaceToWrite);
  expect(host.querySelector(".message-browser")).toBeNull();
  expect(host.querySelector<HTMLButtonElement>(".btn-primary")!.disabled).toBe(true);
  expect(api.mqPeekMessages).not.toHaveBeenCalled();
  expect(api.mqSendMessage).not.toHaveBeenCalled();
});

it("does not keep routing to the previous queue while a different virtual host loads", async () => {
  const queue = { name: "events", shortName: "events", namespace: "north", persistent: true, partitioned: false };
  const namespace = ref("*");
  let finish!: (items: unknown[]) => void;
  api.mqListTopics
    .mockResolvedValueOnce([queue])
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce([{ ...queue, namespace: "south" }]);
  api.mqPeekMessages.mockResolvedValue({ messages: [], incomplete: false });
  mount(createApp({ render: () => h(SendMessagePanel, { connectionId: "mq", tenant: "_rabbitmq", namespace: namespace.value, mqSystemKind: "rabbitmq", isFlatMqCluster: true, supportsPeekMessages: true, supportsListTopics: true }) }));
  await vi.waitFor(() => expect(host.querySelector("datalist option")).not.toBeNull());
  const input = host.querySelector<HTMLInputElement>(".topic-input")!;
  input.value = "events";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(host.querySelector(".message-browser")).not.toBeNull();
  namespace.value = "west";
  await nextTick();
  expect(host.querySelector(".message-browser")).toBeNull();
  namespace.value = "south";
  await vi.waitFor(() => expect(host.querySelector(".message-browser")).not.toBeNull());
  finish([{ ...queue, namespace: "west" }]);
  await Promise.resolve();
  await nextTick();
  host.querySelector<HTMLButtonElement>(".message-browser-header button")!.click();
  await vi.waitFor(() => expect(api.mqPeekMessages).toHaveBeenCalledOnce());
  expect(api.mqPeekMessages.mock.calls[0]?.[1]).toMatchObject({ namespace: "south", topic: "events" });
});

it.each(["rabbitmq", "pulsar"] as const)("limits %s subscription actions to the supported scope", async (mqSystemKind) => {
  const queue = { name: "events", shortName: "events", namespace: "south", persistent: true, partitioned: false };
  const subscriptions = ["alpha", "beta"].map((name) => ({ name, subType: "consumer", msgBacklog: 0, msgRateOut: 0, consumers: [{ address: "192.0.2.1" }] }));
  api.mqListSubscriptions.mockResolvedValue(subscriptions);
  api.mqPeekMessages.mockResolvedValue({ messages: [], incomplete: false });
  mount(createApp({ render: () => h(SubscriptionsPanel, { connectionId: "mq", topic: queue, tenant: "_rabbitmq", namespace: "south", mqSystemKind, supportsPeekMessages: true, supportsClearBacklog: true }) }));
  await vi.waitFor(() => expect(host.querySelectorAll("tbody tr")).toHaveLength(2));
  const actions = Array.from(host.querySelectorAll<HTMLElement>("td.actions"));
  expect(actions).toHaveLength(2);
  for (const row of actions) {
    if (mqSystemKind === "rabbitmq") {
      expect(row.querySelectorAll("button")).toHaveLength(1);
      expect(row.textContent).toContain(en.mqSubscriptions.peek);
    } else {
      expect(row.textContent).toContain(en.mqSubscriptions.clearBacklog);
      expect(row.textContent).toContain(en.mqSubscriptions.delete);
    }
  }
  if (mqSystemKind === "rabbitmq") {
    actions[1]!.querySelector("button")!.click();
    await vi.waitFor(() => expect(api.mqPeekMessages).toHaveBeenCalledOnce());
    expect(api.mqPeekMessages.mock.calls[0]?.[1]).toMatchObject({ namespace: "south", topic: "events" });
  }
  expect(api.mqClearBacklog).not.toHaveBeenCalled();
  expect(api.mqDeleteSubscription).not.toHaveBeenCalled();
});
