// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

const backend = vi.hoisted(() => ({
  mqListTopics: vi.fn(),
  mqGetTopicStats: vi.fn(),
  mqPeekMessages: vi.fn(),
  mqSendMessage: vi.fn(),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/backend/api", () => backend);
vi.mock("@/composables/useMqMutationGuard", () => ({
  useMqMutationGuard: () => ({ confirmMqWrite: vi.fn().mockResolvedValue(true) }),
}));
vi.mock("@/components/ui/select", async () => (await import("./selectStub")).createSelectStub());
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ name: "Icon", setup: () => () => h("i") });
  return { Copy: Icon, RefreshCw: Icon, Search: Icon };
});

import KafkaMessagesPanel from "@/components/mq/KafkaMessagesPanel.vue";

const TOPIC = { name: "events", shortName: "events", persistent: true, partitioned: true, partitions: 2 };
const STATS = {
  msgRateIn: 0,
  msgRateOut: 0,
  msgThroughputIn: 0,
  msgThroughputOut: 0,
  storageSize: 0,
  backlogSize: 0,
  msgInCounter: 12,
  msgOutCounter: 0,
  subscriptionCount: 0,
  producerCount: 0,
  raw: {
    partitionStats: [
      { partition: 1, beginOffset: 4, endOffset: 10, messageCount: 6 },
      { partition: 0, beginOffset: 2, endOffset: 8, messageCount: 6 },
    ],
  },
};

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushUi() {
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
}

async function mountPanel(onTopicSelected = vi.fn(), topic: typeof TOPIC | null = TOPIC) {
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(KafkaMessagesPanel, {
    connectionId: "mq-1",
    tenant: "_flat_mq",
    namespace: "_flat_mq",
    topic: topic ?? undefined,
    canSendMessage: true,
    onTopicSelected,
  });
  app.mount(root);
  await flushUi();
  return root;
}

async function selectTopic(panel: HTMLElement, name: string) {
  const trigger = panel.querySelector<HTMLButtonElement>(".topic-combobox-trigger");
  if (!trigger) throw new Error("Topic selector trigger not found");
  trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await flushUi();
  const option = [...panel.querySelectorAll<HTMLButtonElement>(".topic-combobox-option")].find((button) => button.textContent?.trim() === name);
  if (!option) throw new Error(`Topic option ${name} not found`);
  option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await flushUi();
}

beforeEach(() => {
  backend.mqListTopics.mockReset().mockResolvedValue([TOPIC, { ...TOPIC, name: "payments", shortName: "payments" }]);
  backend.mqGetTopicStats.mockReset().mockResolvedValue(STATS);
  backend.mqPeekMessages.mockReset().mockResolvedValue([]);
  backend.mqSendMessage.mockReset().mockResolvedValue({ topic: TOPIC.shortName, partition: 0, offset: 1 });
});

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
});

describe("KafkaMessagesPanel", () => {
  it("keeps topic selection, partition offsets, and newest-message browsing together", async () => {
    const panel = await mountPanel();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(1);
    await expect.poll(() => backend.mqGetTopicStats.mock.calls.length).toBeGreaterThan(0);
    await flushUi();

    const overview = panel.querySelector('[data-testid="kafka-partition-overview"]');
    expect((overview as HTMLElement).style.display).toBe("none");
    const partitionButton = panel.querySelector<HTMLButtonElement>(".topic-actions button");
    partitionButton?.click();
    await flushUi();
    expect(partitionButton?.getAttribute("aria-expanded")).toBe("true");
    expect((overview as HTMLElement).style.display).not.toBe("none");
    expect(overview?.textContent).toContain("mqMonitoring.tableBeginOffset");
    expect(overview?.textContent).toContain("mqMonitoring.tableLogEndOffset");
    expect(overview?.querySelector("button.btn-sm")?.textContent?.trim()).toBe("common.refresh");
    expect(overview?.textContent).toContain("10");
    expect(panel.querySelector('[data-testid="message-browser"]')).not.toBeNull();
    expect(panel.querySelector<HTMLElement>(".send-message-panel")?.style.display).toBe("none");
    expect(panel.querySelector<HTMLInputElement>(".send-message-panel .topic-input")?.value).toBe("events");
    expect(backend.mqListTopics).toHaveBeenCalledTimes(1);

    const loadButton = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-load-messages"]');
    if (!loadButton) throw new Error("Load messages button not found");
    loadButton.click();
    await flushUi();

    expect(backend.mqPeekMessages).toHaveBeenCalledWith("mq-1", expect.objectContaining({ topic: "events" }), "__dbx_kafka_viewer__", 20, { startPosition: "latest" });
  });

  it("opens the topic picker from the empty message pane before any topic is selected", async () => {
    const panel = await mountPanel(vi.fn(), null);
    const choose = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-select-topic"]')!;
    expect(choose.textContent).toContain("mqMessages.selectTopicBeforeLoad");
    choose.click();
    await flushUi();

    const option = panel.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(option.textContent?.trim()).toBe("events");
    option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await flushUi();
    expect(panel.querySelector('[data-testid="kafka-select-topic"]')).toBeNull();
    expect(panel.querySelector('[data-testid="kafka-load-empty"]')).not.toBeNull();
  });

  it("loads from the initial empty area and distinguishes a successful empty read", async () => {
    const panel = await mountPanel();
    const empty = () => panel.querySelector<HTMLButtonElement>('[data-testid="kafka-load-empty"]');
    expect(empty()?.textContent).not.toContain("mqMessages.noMessages");
    empty()?.click();
    await flushUi();

    expect(backend.mqPeekMessages).toHaveBeenCalledTimes(1);
    expect(empty()?.textContent).toContain("mqMessages.noMessages");
    expect(empty()?.textContent).toContain("mqMessages.loadMessages");
  });

  it("handles the Kafka load shortcut locally and ignores key repeats and unrelated controls", async () => {
    const panel = await mountPanel();
    const empty = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-load-empty"]')!;
    const modifier = empty.getAttribute("aria-keyshortcuts") === "Meta+R" ? { metaKey: true } : { ctrlKey: true };
    const shortcut = (repeat = false) => new KeyboardEvent("keydown", { ...modifier, key: "r", bubbles: true, cancelable: true, repeat });
    const unrelated = panel.querySelector<HTMLButtonElement>(".topic-actions button")!;
    const outsideEvent = shortcut();
    unrelated.dispatchEvent(outsideEvent);
    expect(outsideEvent.defaultPrevented).toBe(false);
    expect(backend.mqPeekMessages).not.toHaveBeenCalled();

    const repeatedEvent = shortcut(true);
    empty.dispatchEvent(repeatedEvent);
    expect(repeatedEvent.defaultPrevented).toBe(true);
    expect(backend.mqPeekMessages).not.toHaveBeenCalled();

    const loadEvent = shortcut();
    empty.dispatchEvent(loadEvent);
    expect(loadEvent.defaultPrevented).toBe(true);
    expect(backend.mqPeekMessages).toHaveBeenCalledTimes(1);
    await flushUi();
  });

  it("keeps the first message load when the topic list fills in partition metadata", async () => {
    let finishTopics!: (topics: (typeof TOPIC)[]) => void;
    backend.mqListTopics.mockReturnValueOnce(new Promise<(typeof TOPIC)[]>((resolve) => (finishTopics = resolve)));
    let finishPeek!: (messages: unknown[]) => void;
    backend.mqPeekMessages.mockReturnValueOnce(new Promise<unknown[]>((resolve) => (finishPeek = resolve)));
    const panel = await mountPanel();
    panel.querySelector<HTMLButtonElement>('[data-testid="kafka-load-empty"]')?.click();
    finishTopics([TOPIC]);
    await flushUi();
    finishPeek([{ position: 1, messageId: "0", properties: { partition: "0" }, headers: {}, payloadText: "first message", payloadBase64: "" }]);
    await flushUi();

    expect(panel.querySelector('[data-testid="kafka-message-value"]')?.textContent).toBe("first message");
  });

  it("selects Kafka records by partition and offset and preserves the original JSON text", async () => {
    const json = '{"id":9223372036854775807,"id":2,"label":"demo"}';
    backend.mqPeekMessages.mockResolvedValue([
      { position: 1, messageId: "8", key: "json-key", properties: { partition: "0" }, headers: { source: "demo" }, publishTime: "20", payloadBase64: "", payloadText: json },
      { position: 2, messageId: "8", key: "text-key", properties: { partition: "1" }, headers: {}, publishTime: "10", payloadBase64: "", payloadText: "plain text" },
    ]);
    const panel = await mountPanel();
    const loadButton = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-load-messages"]');
    loadButton?.click();
    await flushUi();

    const results = panel.querySelector('[data-testid="kafka-message-results"]')!;
    const value = () => results.querySelector('[data-testid="kafka-message-value"]')?.textContent;
    const detailTabs = Array.from(results.querySelectorAll('[role="tab"]'));
    expect(detailTabs.map((tab) => tab.textContent?.trim())).toEqual(["mqMessages.tableKey", "mqMessages.kafkaValue", "mqMessages.messageHeaders 1"]);
    expect(detailTabs[1]?.getAttribute("aria-selected")).toBe("true");
    const rows = results.querySelectorAll<HTMLTableRowElement>("tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0].dataset.selected).toBe("true");
    expect(value()).toBe('{\n  "id": 9223372036854775807,\n  "id": 2,\n  "label": "demo"\n}');
    results.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')?.click();
    await flushUi();
    expect(value()).toBe(json);
    const payload = results.querySelector<HTMLElement>('[data-testid="kafka-message-value"]')!;
    expect(payload.tabIndex).toBe(0);
    const selectAll = new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true });
    payload.dispatchEvent(selectAll);
    expect(selectAll.defaultPrevented).toBe(true);
    expect(window.getSelection()?.toString()).toBe(json);
    window.getSelection()?.removeAllRanges();

    rows[1].click();
    await flushUi();
    expect(rows[1].dataset.selected).toBe("true");
    expect(value()).toBe("plain text");

    const filter = panel.querySelector<HTMLInputElement>('[data-testid="kafka-message-filter-input"]')!;
    filter.value = "json-key";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();
    expect(results.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(value()).toBe(json);
  });

  it("keeps message browsing available when partition stats fail", async () => {
    backend.mqGetTopicStats.mockRejectedValueOnce(new Error("stats unavailable"));
    const panel = await mountPanel();
    await expect.poll(() => panel.textContent).toContain("stats unavailable");

    expect(panel.querySelector('[data-testid="message-browser"]')).not.toBeNull();
  });

  it("keeps the user's selected topic across list refreshes and refresh failures", async () => {
    const onTopicSelected = vi.fn();
    const panel = await mountPanel(onTopicSelected);
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(1);
    await selectTopic(panel, "payments");
    await expect.poll(() => backend.mqGetTopicStats.mock.calls.some((call) => call[1]?.topic === "payments")).toBe(true);
    await expect.poll(() => onTopicSelected.mock.calls.some((call) => call[0]?.shortName === "payments")).toBe(true);
    expect(panel.querySelector<HTMLInputElement>(".send-message-panel .topic-input")?.value).toBe("payments");
    expect(backend.mqListTopics).toHaveBeenCalledTimes(1);

    const refreshButton = panel.querySelector<HTMLButtonElement>(".topic-selector .mq-btn-icon");
    if (!refreshButton) throw new Error("Topic refresh button not found");
    refreshButton.click();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(2);
    expect(panel.querySelector(".committed-value")?.textContent).toBe("payments");

    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    backend.mqListTopics.mockRejectedValueOnce(new Error("list unavailable"));
    refreshButton.click();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(3);
    expect(panel.querySelector(".committed-value")?.textContent).toBe("payments");
    expect(panel.querySelector('[data-testid="message-browser"]')).not.toBeNull();
    warning.mockRestore();
  });

  it("keeps the topic toolbar outside the scrolling content area (issue #6267)", async () => {
    const panel = await mountPanel();
    const panelRoot = panel.querySelector<HTMLElement>(".kafka-messages-panel");
    const toolbar = panelRoot?.querySelector<HTMLElement>(".panel-toolbar");
    const content = panelRoot?.querySelector<HTMLElement>(".kafka-messages-content");

    expect(panelRoot).not.toBeNull();
    expect(toolbar).not.toBeNull();
    expect(content).not.toBeNull();
    // The toolbar must not live inside the scroll container so topic refresh
    // stays reachable after scrolling; it must also precede it in layout order.
    expect(content!.contains(toolbar!)).toBe(false);
    const children = [...panelRoot!.children].map((child) => child.className);
    expect(children.indexOf("panel-toolbar")).toBeLessThan(children.indexOf("kafka-messages-content"));
  });
});
