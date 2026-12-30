// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, nextTick } from "vue";
import MessageBrowser from "./MessageBrowser.vue";

const peek = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ mqPeekMessages: peek }));
vi.mock("./KafkaMessageResults.vue", () => ({ default: () => null }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string, params?: { matched?: number }) => params?.matched ?? key }) }));

it("explains local filtering and matches headers without another Kafka read", async () => {
  peek.mockResolvedValue([{ headers: { trace: "Blue" }, payloadText: "A" }, { payloadText: "B" }]);
  const host = document.createElement("div");
  const app = createApp(MessageBrowser, { connectionId: "demo", topic: { tenant: "", namespace: "", topic: "orders", persistent: true }, mqSystemKind: "kafka", kafkaTable: true });
  app.mount(host);
  try {
    expect(host.querySelector('[aria-label="mqMessages.filterLoadedHelp"]')).toBeNull();
    host.querySelector<HTMLButtonElement>('[data-testid="kafka-load-empty"]')!.click();
    await Promise.resolve();
    await nextTick();
    const row = host.querySelector('[data-testid="kafka-message-filter"]')!;
    expect(row.querySelector('button[aria-label="mqMessages.filterLoadedHelp"]')).toBeTruthy();
    const input = row.querySelector("input")!;
    input.value = "BLUE";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    expect(row.querySelector('[role="status"], [aria-live]')?.textContent).toBe("1");
    expect(peek).toHaveBeenCalledTimes(1);
  } finally {
    app.unmount();
  }
});
