// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, type App } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import MessageBrowser from "./MessageBrowser.vue";
import TopicsPanel from "./TopicsPanel.vue";

const api = vi.hoisted(() => ({ mqPeekMessages: vi.fn(), mqListTopicsPage: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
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
