// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, h, nextTick, reactive } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import KafkaMessagesPanel from "./KafkaMessagesPanel.vue";

const api = vi.hoisted(() => ({ mqListTopics: vi.fn(), mqPeekMessages: vi.fn() }));

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  ...api,
}));

const topics = Array.from({ length: 5000 }, (_, i) => ({ name: "orders-" + i, shortName: "orders-" + i, persistent: true, partitioned: true }));
const result = (payloadText: string) => ({ messages: [{ messageId: "33", properties: { partition: "1" }, payloadText }], incomplete: false });

async function mountPanel() {
  api.mqListTopics.mockReset().mockResolvedValue(topics);
  api.mqPeekMessages.mockReset().mockResolvedValue(result("current-order"));
  const host = document.createElement("div");
  document.body.append(host);
  const props = reactive({ connectionId: "warehouse", tenant: "kafka", namespace: "default", readOnly: true });
  const app = createApp({ render: () => h(KafkaMessagesPanel, props) })
    .use(createPinia())
    .use(i18n);
  app.mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
  });
  await nextTick();
  await nextTick();
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`[data-topic-name="${name}"]`);
  const search = () => host.querySelector<HTMLInputElement>(".topic-list input")!;
  return { host, props, button, search };
}

it("reuses the topic request and only reads the explicitly clicked topic from a large filtered list", async () => {
  const { host, button, search } = await mountPanel();
  expect(api.mqListTopics).toHaveBeenCalledOnce();
  expect(api.mqPeekMessages).not.toHaveBeenCalled();
  expect(search()).not.toBeNull();
  expect(host.querySelectorAll("[data-topic-name]").length).toBeLessThan(50);
  search().value = "ORDERS-4999";
  search().dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(button("orders-4999")).not.toBeNull());
  expect(api.mqPeekMessages).not.toHaveBeenCalled();
  button("orders-4999")!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("current-order"));
  expect(button("orders-4999")?.getAttribute("aria-pressed")).toBe("true");
  expect(api.mqListTopics).toHaveBeenCalledOnce();
  expect(api.mqPeekMessages).toHaveBeenCalledOnce();
  expect(api.mqPeekMessages).toHaveBeenCalledWith("warehouse", { topic: "orders-4999", tenant: "kafka", namespace: "default", persistent: true, partitioned: true }, "__dbx_kafka_viewer__", 20, { startPosition: "latest" });
});

it("does not display a late response after selecting a different topic", async () => {
  const { host, button } = await mountPanel();
  const old = Promise.withResolvers<ReturnType<typeof result>>();
  api.mqPeekMessages.mockReturnValueOnce(old.promise);
  await vi.waitFor(() => expect(button("orders-0")).not.toBeNull());
  button("orders-0")!.click();
  await vi.waitFor(() => expect(api.mqPeekMessages).toHaveBeenCalledOnce());
  button("orders-1")!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("current-order"));
  old.resolve(result("old-order"));
  await nextTick();
  await nextTick();
  expect(host.textContent).not.toContain("old-order");
  expect(button("orders-1")?.getAttribute("aria-pressed")).toBe("true");
  expect(api.mqPeekMessages).toHaveBeenCalledTimes(2);
});
