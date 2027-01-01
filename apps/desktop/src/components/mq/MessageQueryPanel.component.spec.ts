// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import Panel from "./MessageQueryPanel.vue";

const { view, send, copy, confirm } = vi.hoisted(() => ({ view: vi.fn(), send: vi.fn(), copy: vi.fn(), confirm: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard: copy }));
vi.mock("@/lib/backend/api", () => ({
  mqViewMessage: view,
  mqSendMessage: send,
  mqQueryMessagesByTopic: async () => ({ messages: [{ messageId: "M1" }] }),
}));
vi.mock("@/composables/useMqMutationGuard", () => ({ useMqMutationGuard: () => ({ confirmMqWrite: confirm }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (k: string) => k }) }));
vi.mock("./RocketMqTraceDetailDialog.vue", () => ({ default: () => null }));
vi.mock("./shared/RocketMqTopicSelect.vue", () => ({
  default: {
    setup(_: unknown, { emit }: { emit: (name: string, value: string) => void }) {
      return () => h("button", { class: "choose", onClick: () => emit("update:modelValue", "orders") });
    },
  },
}));

it("closes a pending detail from the footer and ignores stale replies after another view", async () => {
  const host = document.createElement("div");
  const app = createApp(Panel, { connectionId: "c", tenant: "t", namespace: "n" });
  const click = async (selector: string) => {
    host.querySelector<HTMLButtonElement>(selector)!.click();
    await Promise.resolve();
    await nextTick();
  };
  let finish!: (value: unknown) => void;
  const slow = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  view.mockReturnValueOnce(slow).mockResolvedValueOnce({ message: { messageId: "current", payloadText: "x".repeat(50000) } });
  app.mount(host);
  try {
    await click(".choose");
    await click(".filter-actions button");
    await click(".operation-cell button");
    await click(".dialog-footer button");
    expect(host.querySelector(".dialog")).toBeNull();
    await click(".operation-cell button");
    finish({ message: { messageId: "stale" } });
    await Promise.resolve();
    await nextTick();
    expect(host.querySelector(".dialog")?.textContent).toContain("current");
    await click(".dialog-footer button");
    expect(host.querySelector(".dialog")).toBeNull();
  } finally {
    app.unmount();
  }
});

it("keeps clipboard and resend callbacks scoped to the opened detail, including delayed confirmation", async () => {
  const host = document.createElement("div");
  const app = createApp(Panel, { connectionId: "c", tenant: "t", namespace: "n" });
  const click = async (selector: string) => {
    host.querySelector<HTMLButtonElement>(selector)!.click();
    await Promise.resolve();
    await nextTick();
  };
  view.mockResolvedValue({ message: { messageId: "M1", payloadText: "body" } });
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  copy.mockReturnValueOnce(pending);
  send.mockReturnValueOnce(pending.then(() => ({})));
  confirm.mockResolvedValueOnce(true).mockReturnValueOnce(pending.then(() => true));
  app.mount(host);
  try {
    await click(".choose");
    await click(".filter-actions button");
    await click(".operation-cell button");
    await click(".dialog .mq-btn-sm");
    await click(".dialog-footer .mq-btn-primary");
    expect(send).toHaveBeenCalledTimes(1);
    await click(".dialog-footer button");
    await click(".operation-cell button");
    await click(".dialog-footer .mq-btn-primary");
    expect(confirm).toHaveBeenCalledTimes(2);
    await click(".dialog-footer button");
    await click(".operation-cell button");
    complete();
    await pending;
    await Promise.resolve();
    await nextTick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".dialog .panel-success")).toBeNull();
    expect(host.querySelector(".dialog .mq-btn-sm")?.textContent).toContain("common.copy");
  } finally {
    app.unmount();
  }
});
