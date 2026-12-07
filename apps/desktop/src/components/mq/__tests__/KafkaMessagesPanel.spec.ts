// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

const backend = vi.hoisted(() => ({
  mqListTopics: vi.fn(),
  mqGetTopicStats: vi.fn(),
  mqPeekMessages: vi.fn(),
  mqSendMessage: vi.fn(),
  mqScanKafkaMessages: vi.fn(),
  mqCancelKafkaScan: vi.fn(),
  mqKafkaKeyPartition: vi.fn(),
  mqKafkaCacheStats: vi.fn(),
  mqKafkaCacheUpdateConfig: vi.fn(),
  mqKafkaCacheClear: vi.fn(),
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
  return { Copy: Icon, RefreshCw: Icon, Search: Icon, Trash2: Icon };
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

function emptyScanResult(topic = "events") {
  return {
    scanId: "scan_empty",
    topic,
    totalScanned: 0,
    matched: 0,
    truncated: false,
    cancelled: false,
    warnings: [],
    elapsedMs: 5,
    messages: [],
    partitionRanges: [],
    skippedNonUtf8Key: 0,
    servedFromCache: false,
  };
}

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
  backend.mqScanKafkaMessages.mockReset().mockResolvedValue(emptyScanResult());
  backend.mqCancelKafkaScan.mockReset().mockResolvedValue(true);
  backend.mqKafkaKeyPartition.mockReset().mockResolvedValue({ topic: "events", key: "k", partition: 0, partitionCount: 2, algorithm: "murmur2" });
  backend.mqKafkaCacheStats.mockReset().mockResolvedValue({
    enabled: true,
    totalEntries: 0,
    totalBytes: 0,
    physicalBytes: 4096,
    maxEntries: 200_000,
    maxBytes: 52_428_800,
    totalHits: 0,
    totalFetches: 0,
    totalEvicted: 0,
    topicCount: 0,
    corruptFiles: 0,
  });
  backend.mqKafkaCacheUpdateConfig.mockReset();
  backend.mqKafkaCacheClear.mockReset().mockResolvedValue({
    freedBytes: 4096,
    physicalBytesBefore: 4096,
    physicalBytesAfter: 0,
    removedCorruptFiles: 0,
  });
});

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
});

describe("KafkaMessagesPanel", () => {
  it("keeps topic selection, partition offsets, and enhanced Kafka scanning together", async () => {
    const panel = await mountPanel();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(1);
    await expect.poll(() => backend.mqGetTopicStats.mock.calls.length).toBeGreaterThan(0);
    await flushUi();

    const searchTab = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-tab-search"]');
    const sendTab = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-tab-send"]');
    const cacheTab = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-tab-cache"]');
    expect(searchTab).not.toBeNull();
    expect(sendTab).not.toBeNull();
    expect(cacheTab).not.toBeNull();

    const overview = panel.querySelector('[data-testid="kafka-partition-overview"]');
    expect((overview as HTMLElement).style.display).toBe("none");
    const partitionButton = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-toggle-partitions"]');
    partitionButton?.click();
    await flushUi();
    expect(partitionButton?.getAttribute("aria-expanded")).toBe("true");
    expect((overview as HTMLElement).style.display).not.toBe("none");
    expect(overview?.textContent).toContain("mqMonitoring.tableBeginOffset");
    expect(overview?.textContent).toContain("mqMonitoring.tableLogEndOffset");
    expect(overview?.textContent).toContain("10");
    expect(panel.querySelector('[data-testid="kafka-message-scanner"]')).not.toBeNull();
    const contentPanes = Array.from(panel.querySelectorAll<HTMLElement>(".kafka-messages-content"));
    const searchPane = contentPanes.find((el) => el.contains(panel.querySelector('[data-testid="kafka-message-scanner"]')));
    const sendPane = contentPanes.find((el) => el.contains(panel.querySelector(".send-message-panel")));
    const cachePane = contentPanes.find((el) => el.contains(panel.querySelector('[data-testid="kafka-cache-settings"]')));
    expect(searchPane?.style.display).not.toBe("none");
    expect(sendPane?.style.display).toBe("none");
    expect(cachePane?.style.display).toBe("none");

    expect(backend.mqKafkaCacheStats).not.toHaveBeenCalled();

    const scanButton = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]');
    if (!scanButton) throw new Error("Scan messages button not found");
    scanButton.click();
    await flushUi();

    expect(backend.mqScanKafkaMessages).toHaveBeenCalledWith("mq-1", expect.objectContaining({ topic: "events", mode: "last", lastPerPartition: 100, maxResultMessages: 10_000 }));

    sendTab?.click();
    await flushUi();
    expect(sendPane?.style.display).not.toBe("none");
    expect(searchPane?.style.display).toBe("none");
    expect(cachePane?.style.display).toBe("none");
    expect(panel.querySelector<HTMLInputElement>(".send-message-panel .topic-input")?.value).toBe("events");
    expect(panel.querySelector(".send-message-panel .browse-btn")).toBeNull();

    cacheTab?.click();
    await flushUi();
    expect(backend.mqKafkaCacheStats).toHaveBeenCalledTimes(1);
    const cacheSettings = panel.querySelector<HTMLElement>('[data-testid="kafka-cache-settings"]');
    expect(cachePane?.style.display).not.toBe("none");
    expect(searchPane?.style.display).toBe("none");
    const numberInputs = Array.from(cacheSettings?.querySelectorAll<HTMLInputElement>('input[type="number"]') ?? []);
    expect(numberInputs.map((input) => input.value)).toEqual(["200000", "50"]);

    // Switching back to search keeps topic list and scanner state without re-fetching topics.
    searchTab?.click();
    await flushUi();
    expect(searchPane?.style.display).not.toBe("none");
    expect(backend.mqListTopics).toHaveBeenCalledTimes(1);
  });

  it("handles the Mod+R scan shortcut only in the active search tab and ignores repeats and unrelated controls", async () => {
    const panel = await mountPanel();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(1);
    await flushUi();

    const emptyTrigger = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-empty-trigger"]')!;
    const modifier = emptyTrigger.getAttribute("aria-keyshortcuts") === "Meta+R" ? { metaKey: true } : { ctrlKey: true };
    const shortcut = (repeat = false) => new KeyboardEvent("keydown", { ...modifier, key: "r", bubbles: true, cancelable: true, repeat });

    // Unrelated control outside scanner does not trigger scan
    const unrelated = panel.querySelector<HTMLButtonElement>('[data-testid="kafka-toggle-partitions"]')!;
    const outsideEvent = shortcut();
    unrelated.dispatchEvent(outsideEvent);
    expect(outsideEvent.defaultPrevented).toBe(false);
    expect(backend.mqScanKafkaMessages).not.toHaveBeenCalled();

    // Key repeat is ignored while still preventing default browser reload
    const repeatedEvent = shortcut(true);
    emptyTrigger.dispatchEvent(repeatedEvent);
    expect(repeatedEvent.defaultPrevented).toBe(true);
    expect(backend.mqScanKafkaMessages).not.toHaveBeenCalled();

    // Active search tab triggers scan
    const loadEvent = shortcut();
    emptyTrigger.dispatchEvent(loadEvent);
    expect(loadEvent.defaultPrevented).toBe(true);
    expect(backend.mqScanKafkaMessages).toHaveBeenCalledTimes(1);
    await flushUi();

    // Switching to send or cache tab disables the search shortcut
    panel.querySelector<HTMLButtonElement>('[data-testid="kafka-tab-send"]')?.click();
    await flushUi();
    const sendTabEvent = shortcut();
    panel.querySelector(".send-message-panel")?.dispatchEvent(sendTabEvent);
    expect(sendTabEvent.defaultPrevented).toBe(false);
    expect(backend.mqScanKafkaMessages).toHaveBeenCalledTimes(1);

    panel.querySelector<HTMLButtonElement>('[data-testid="kafka-tab-cache"]')?.click();
    await flushUi();
    const cacheTabEvent = shortcut();
    panel.querySelector('[data-testid="kafka-cache-settings"]')?.dispatchEvent(cacheTabEvent);
    expect(cacheTabEvent.defaultPrevented).toBe(false);
    expect(backend.mqScanKafkaMessages).toHaveBeenCalledTimes(1);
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
    expect(panel.querySelector('[data-testid="kafka-scan-empty-trigger"]')).not.toBeNull();
  });

  it("selects Kafka records by partition and offset, preserves original JSON text, and filters locally", async () => {
    const json = '{"id":9223372036854775807,"id":2,"label":"demo"}';
    backend.mqScanKafkaMessages.mockResolvedValue({
      ...emptyScanResult(),
      totalScanned: 2,
      matched: 2,
      messages: [
        {
          partition: 0,
          offset: 8,
          timestamp: 20,
          key: "json-key",
          keyIsBinary: false,
          headers: { source: "demo" },
          headerEntries: [{ key: "source", value: "demo", isBinary: false }],
          payloadBase64: "",
          payloadText: json,
          size: json.length,
          valueTruncated: false,
        },
        {
          partition: 1,
          offset: 8,
          timestamp: 10,
          key: "text-key",
          keyIsBinary: false,
          headers: {},
          headerEntries: [],
          payloadBase64: "",
          payloadText: "plain text",
          size: 10,
          valueTruncated: false,
        },
      ],
    });
    const panel = await mountPanel();
    panel.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]')?.click();
    await flushUi();

    const results = panel.querySelector('[data-testid="kafka-message-results"]')!;
    const value = () => results.querySelector('[data-testid="kafka-message-value"]')?.textContent;
    const rows = results.querySelectorAll<HTMLTableRowElement>("tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0].dataset.selected).toBe("true");
    expect(value()).toBe('{\n  "id": 9223372036854775807,\n  "id": 2,\n  "label": "demo"\n}');
    results.querySelector<HTMLButtonElement>('button[aria-pressed="false"]')?.click();
    await flushUi();
    expect(value()).toBe(json);

    rows[1].click();
    await flushUi();
    expect(rows[1].dataset.selected).toBe("true");
    expect(value()).toBe("plain text");

    const filter = panel.querySelector<HTMLInputElement>('[data-testid="kafka-local-filter-input"]')!;
    filter.value = "json-key";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();
    expect(results.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(value()).toBe(json);
  });

  it("keeps message scanning available when partition stats fail", async () => {
    backend.mqGetTopicStats.mockRejectedValueOnce(new Error("stats unavailable"));
    const panel = await mountPanel();
    await expect.poll(() => panel.textContent).toContain("stats unavailable");

    expect(panel.querySelector('[data-testid="kafka-message-scanner"]')).not.toBeNull();
  });

  it("keeps the user's selected topic across list refreshes and refresh failures", async () => {
    const onTopicSelected = vi.fn();
    const panel = await mountPanel(onTopicSelected);
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(1);
    await selectTopic(panel, "payments");
    await expect.poll(() => backend.mqGetTopicStats.mock.calls.some((call) => call[1]?.topic === "payments")).toBe(true);
    await expect.poll(() => onTopicSelected.mock.calls.some((call) => call[0]?.shortName === "payments")).toBe(true);
    expect(panel.querySelector(".committed-value")?.textContent).toBe("payments");

    const refreshButton = panel.querySelector<HTMLButtonElement>(".topic-selector .mq-btn-icon");
    refreshButton?.click();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(2);
    expect(panel.querySelector(".committed-value")?.textContent).toBe("payments");

    backend.mqListTopics.mockRejectedValueOnce(new Error("refresh failed"));
    refreshButton?.click();
    await expect.poll(() => backend.mqListTopics.mock.calls.length).toBe(3);
    expect(panel.querySelector(".committed-value")?.textContent).toBe("payments");

    panel.querySelector<HTMLButtonElement>('[data-testid="kafka-tab-send"]')?.click();
    await flushUi();
    expect(panel.querySelector<HTMLInputElement>(".send-message-panel .topic-input")?.value).toBe("payments");
  });

  it("keeps the topic toolbar outside the scrolling content area (issue #6267)", async () => {
    const panel = await mountPanel();
    const panelRoot = panel.querySelector<HTMLElement>(".kafka-messages-panel");
    const toolbar = panelRoot?.querySelector<HTMLElement>(".panel-toolbar");
    const content = panelRoot?.querySelector<HTMLElement>(".kafka-messages-content");

    expect(panelRoot).not.toBeNull();
    expect(toolbar).not.toBeNull();
    expect(content).not.toBeNull();
    expect(content!.contains(toolbar!)).toBe(false);
    const children = [...panelRoot!.children].map((child) => child.className);
    expect(children.indexOf("panel-toolbar")).toBeLessThan(children.indexOf("kafka-messages-content"));
  });
});
