// @vitest-environment happy-dom
import { createApp, h, nextTick, reactive } from "vue";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import * as api from "@/lib/backend/api";
import MessageBrowser from "./MessageBrowser.vue";

const sample = [1, 2].map((position) => ({ position, headers: {}, properties: {}, payloadBase64: "", payloadText: "record-" + position, publishTime: String(1000 * position) }));
const start = "2026-12-02T09:20:01";
const end = "2026-12-02T09:20:07";

async function setup() {
  const peek = vi.spyOn(api, "mqPeekMessages").mockResolvedValue({ messages: sample, incomplete: false });
  const host = document.body.appendChild(document.createElement("div"));
  const topic = reactive({ tenant: "default", namespace: "default", topic: "events", persistent: true });
  const app = createApp({ render: () => h(MessageBrowser, { connectionId: "test", mqSystemKind: "kafka", kafkaTable: true, topic }) });
  const root = app.use(createPinia()).use(i18n).mount(host);
  onTestFinished(() => {
    app.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  const state = (root.$.subTree.component as unknown as { setupState: { kafkaStartPosition: string; kafkaMessageDisplayOrder: string } }).setupState;
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  async function input(id: string, value: string) {
    const field = find(id) as HTMLInputElement;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
  }
  state.kafkaStartPosition = "timestamp";
  await nextTick();
  await input("kafka-peek-start-timestamp", start);
  await input("kafka-peek-end-timestamp", end);
  await input("peek-count", "2");
  const load = () => find("kafka-load-messages")!.click();
  return { state, topic, peek, load, input, find };
}

it("labels a bounded Kafka time window even when the agent did not stop early", async () => {
  const { peek, find, input, load, state } = await setup();
  expect(find("kafka-window-summary")).toBeNull();
  load();
  await vi.waitFor(() => expect(find("kafka-window-limit")).toBeTruthy());
  expect(peek).toHaveBeenCalledWith("test", expect.objectContaining({ topic: "events" }), "__dbx_kafka_viewer__", 2, { startPosition: "timestamp", timestamp: Date.parse(start), endTimestamp: Date.parse(end), sortOrder: "newest" });
  const summary = () => find("kafka-window-summary")!.textContent!;
  expect(summary()).toContain(i18n.global.t("mqMessages.newestFirst"));
  expect(find("peek-incomplete")).toBeNull();
  await input("peek-count", "10");
  state.kafkaMessageDisplayOrder = "oldest";
  await nextTick();
  expect(find("kafka-window-changed")).toBeTruthy();
  expect(summary()).toContain(i18n.global.t("mqMessages.newestFirst"));
  expect(summary()).not.toContain("10");
  expect(peek).toHaveBeenCalledTimes(1);
  load();
  await vi.waitFor(() => expect(summary()).toContain(i18n.global.t("mqMessages.oldestFirst")));
  expect(peek.mock.calls[1]![3]).toBe(10);
  expect(peek.mock.calls[1]![4]?.sortOrder).toBe("oldest");
  expect(find("kafka-window-limit")).toBeNull();
  expect(find("kafka-window-changed")).toBeNull();
});

it("keeps the scan warning independent of the limit and clears the summary after switching topics", async () => {
  const { peek, find, input, load, topic } = await setup();
  peek.mockResolvedValueOnce({ messages: sample, incomplete: true, scannedCount: 9 });
  await input("peek-count", "200");
  await input("kafka-peek-keyword", "  record  ");
  await input("kafka-peek-end-timestamp", "");
  load();
  await vi.waitFor(() => expect(find("kafka-window-summary")?.textContent).toContain("100"));
  expect(peek.mock.calls[0]![3]).toBe(100);
  expect(peek.mock.calls[0]![4]).not.toHaveProperty("endTimestamp");
  expect(find("kafka-window-limit")).toBeNull();
  expect(find("kafka-window-changed")).toBeNull();
  expect(find("peek-incomplete")).toBeTruthy();
  expect(find("kafka-keyword-summary")).toBeTruthy();
  await input("kafka-peek-partition", "0");
  expect(find("kafka-window-changed")).toBeTruthy();
  await input("kafka-peek-partition", "");
  expect(find("kafka-window-changed")).toBeNull();
  await input("kafka-peek-start-timestamp", end);
  expect(find("kafka-window-changed")).toBeTruthy();
  topic.topic = "payments";
  await nextTick();
  expect(find("kafka-window-summary")).toBeNull();
  expect(find("peek-incomplete")).toBeNull();
  expect(peek).toHaveBeenCalledTimes(1);
});

it("uses the direction sent before an in-flight change and never labels an invalid or non-window read", async () => {
  const { peek, find, state, input, load } = await setup();
  let done!: (result: { messages: typeof sample; incomplete: boolean }) => void;
  peek.mockReturnValueOnce(new Promise((resolve) => (done = resolve)));
  load();
  state.kafkaMessageDisplayOrder = "oldest";
  await nextTick();
  done({ messages: [], incomplete: false });
  await vi.waitFor(() => expect(find("kafka-window-changed")).toBeTruthy());
  expect(find("kafka-window-summary")?.textContent).toContain(i18n.global.t("mqMessages.newestFirst"));
  expect(find("kafka-window-limit")).toBeNull();
  await input("kafka-peek-end-timestamp", "2026-12-02T08:10:00");
  load();
  await nextTick();
  expect(find("kafka-window-summary")).toBeNull();
  expect(peek).toHaveBeenCalledTimes(1);
  state.kafkaStartPosition = "latest";
  await nextTick();
  load();
  await nextTick();
  expect(peek.mock.calls[1]![4]).toEqual({ startPosition: "latest" });
  expect(find("kafka-window-summary")).toBeNull();
});
