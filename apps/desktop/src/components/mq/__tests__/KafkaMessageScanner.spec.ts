// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, type App } from "vue";

const backend = vi.hoisted(() => ({
  mqScanKafkaMessages: vi.fn(),
  mqCancelKafkaScan: vi.fn(),
  mqKafkaKeyPartition: vi.fn(),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/backend/api", () => backend);
vi.mock("@/components/ui/select", async () => (await import("./selectStub")).createSelectStub());
vi.mock("@lucide/vue", async () => {
  const { defineComponent, h } = await import("vue");
  const Icon = defineComponent({ name: "Icon", setup: () => () => h("i") });
  return { Copy: Icon, RefreshCw: Icon, Search: Icon };
});

import KafkaMessageScanner from "@/components/mq/KafkaMessageScanner.vue";

const TOPIC_REF = {
  tenant: "_flat_mq",
  namespace: "_flat_mq",
  topic: "orders",
  persistent: true,
  partitioned: true,
};

const PARTITION_ROWS = [
  { partition: 0, beginOffset: 0, endOffset: 50, messageCount: 50 },
  { partition: 1, beginOffset: 0, endOffset: 50, messageCount: 50 },
];

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushUi() {
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
}

async function mountScanner() {
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(KafkaMessageScanner, {
    connectionId: "mq-1",
    topic: TOPIC_REF,
    partitionRows: PARTITION_ROWS,
  });
  app.mount(root);
  await flushUi();
  return root;
}

beforeEach(() => {
  vi.useFakeTimers();
  backend.mqScanKafkaMessages.mockReset().mockResolvedValue({
    scanId: "scan_1",
    topic: "orders",
    totalScanned: 200,
    matched: 2,
    truncated: false,
    cancelled: false,
    warnings: [],
    elapsedMs: 42,
    messages: [
      {
        partition: 0,
        offset: 10,
        timestamp: 1_700_000_000_010,
        key: "ord-1",
        keyIsBinary: false,
        headers: { traceId: "t1" },
        headerEntries: [{ key: "traceId", value: "t1", isBinary: false }],
        payloadBase64: "",
        payloadText: '{"amount":350,"status":"FAILED"}',
        size: 32,
        valueTruncated: false,
      },
      {
        partition: 1,
        offset: 20,
        timestamp: 1_700_000_000_005,
        key: "ord-2",
        keyIsBinary: false,
        headers: {},
        headerEntries: [],
        payloadBase64: "",
        payloadText: '{"amount":120,"status":"FAILED"}',
        size: 32,
        valueTruncated: false,
      },
    ],
    partitionRanges: [
      { partition: 0, fromOffset: 0, toOffset: 50 },
      { partition: 1, fromOffset: 0, toOffset: 50 },
    ],
    skippedNonUtf8Key: 0,
    servedFromCache: true,
    cacheSummary: {
      enabled: true,
      eligible: true,
      reason: "",
      hitMessages: 180,
      fetchedMessages: 20,
      evicted: 0,
      totalEntries: 200,
      totalBytes: 6400,
      physicalBytes: 8192,
      maxEntries: 200_000,
      maxBytes: 52_428_800,
    },
  });
  backend.mqCancelKafkaScan.mockReset().mockResolvedValue(true);
  backend.mqKafkaKeyPartition.mockReset().mockResolvedValue({
    topic: "orders",
    key: "ord-1",
    partition: 1,
    partitionCount: 2,
    algorithm: "murmur2 (Kafka default)",
  });
});

afterEach(() => {
  vi.useRealTimers();
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
});

describe("KafkaMessageScanner", () => {
  it("sends three-layer filter parameters and filters results locally by partition chip without rescanning", async () => {
    const el = await mountScanner();
    el.querySelector<HTMLButtonElement>('[data-testid="kafka-last-preset-500"]')?.click();
    const keyInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-filter-key"]')!;
    keyInput.value = "ord-1";
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    const kwInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-filter-keyword"]')!;
    kwInput.value = "FAILED AND NOT health";
    kwInput.dispatchEvent(new Event("input", { bubbles: true }));
    const exprInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-filter-expr"]')!;
    exprInput.value = ".amount > 100";
    exprInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();

    el.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]')?.click();
    await flushUi();

    expect(backend.mqScanKafkaMessages).toHaveBeenCalledTimes(1);
    const [, req] = backend.mqScanKafkaMessages.mock.calls[0];
    expect(req.topic).toBe("orders");
    expect(req.lastPerPartition).toBe(500);
    expect(req.maxResultMessages).toBe(10_000);
    expect(req.filter).toEqual({
      key: "ord-1",
      keyRegex: undefined,
      keyword: "FAILED AND NOT health",
      ignoreCase: true,
      expr: ".amount > 100",
    });

    // Both partitions initially rendered
    expect(el.querySelectorAll('[data-testid="kafka-message-results"] tbody tr')).toHaveLength(2);

    // Clicking P0 chip narrows table locally without issuing another scan
    el.querySelector<HTMLButtonElement>('[data-testid="kafka-result-part-0"]')?.click();
    await flushUi();
    expect(el.querySelectorAll('[data-testid="kafka-message-results"] tbody tr')).toHaveLength(1);
    expect(backend.mqScanKafkaMessages).toHaveBeenCalledTimes(1);
  });

  it("supports explicit key-partition narrowing switch and cooperative cancellation", async () => {
    let finishScan!: (res: unknown) => void;
    backend.mqScanKafkaMessages.mockReturnValueOnce(new Promise((resolve) => (finishScan = resolve)));

    const el = await mountScanner();
    const keySwitch = el.querySelector<HTMLInputElement>('[data-testid="kafka-key-partition-switch"]')!;
    expect(keySwitch.disabled).toBe(true);

    const keyInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-filter-key"]')!;
    keyInput.value = "ord-1";
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();
    expect(keySwitch.disabled).toBe(false);

    keySwitch.checked = true;
    keySwitch.dispatchEvent(new Event("change", { bubbles: true }));
    await flushUi();
    vi.advanceTimersByTime(300);
    await flushUi();
    expect(backend.mqKafkaKeyPartition).toHaveBeenCalledWith("mq-1", "orders", "ord-1");

    // Start scan then cancel cooperatively
    el.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]')?.click();
    await flushUi();

    const cancelBtn = el.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-cancel"]')!;
    expect(cancelBtn).not.toBeNull();
    cancelBtn.click();
    await flushUi();
    expect(backend.mqCancelKafkaScan).toHaveBeenCalledTimes(1);
    const [, sentReq] = backend.mqScanKafkaMessages.mock.calls[0];
    expect(sentReq.keyPartition).toBe(true);
    expect(backend.mqCancelKafkaScan).toHaveBeenCalledWith("mq-1", sentReq.clientScanId);

    finishScan({
      scanId: "scan_c",
      topic: "orders",
      totalScanned: 50,
      matched: 0,
      truncated: true,
      cancelled: true,
      warnings: ["cancelled"],
      elapsedMs: 120,
      messages: [],
      partitionRanges: [],
      skippedNonUtf8Key: 0,
      servedFromCache: false,
    });
    await flushUi();
    expect(el.querySelector('[data-testid="kafka-scan-warnings"]')?.textContent).toContain("mqMessages.kafkaWarnCancelled");
  });

  it("cancels in-flight scan, resets loading, and ignores stale results when topic changes", async () => {
    let resolveStaleScan!: (value: unknown) => void;
    backend.mqScanKafkaMessages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleScan = resolve;
        }),
    );

    const { createApp: createVueApp, h, reactive } = await import("vue");
    const KafkaMessageScanner = (await import("../KafkaMessageScanner.vue")).default;
    const state = reactive({
      topic: { tenant: "_kafka", namespace: "_kafka", topic: "orders", persistent: true },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const localApp = createVueApp({
      render: () =>
        h(KafkaMessageScanner, {
          connectionId: "mq-1",
          topic: state.topic,
          partitionRows: [{ partition: 0, beginOffset: 0, endOffset: 100, messageCount: 100 }],
        }),
    });
    localApp.mount(host);
    await flushUi();

    host.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]')?.click();
    await flushUi();
    expect(host.querySelector('[data-testid="kafka-scan-cancel"]')).not.toBeNull();
    const [, firstReq] = backend.mqScanKafkaMessages.mock.calls[0];

    // Switch topic mid-scan.
    state.topic = { tenant: "_kafka", namespace: "_kafka", topic: "payments", persistent: true };
    await flushUi();

    expect(backend.mqCancelKafkaScan).toHaveBeenCalledWith("mq-1", firstReq.clientScanId);
    expect(host.querySelector('[data-testid="kafka-scan-cancel"]')).toBeNull();

    // Late response for "orders" must be ignored.
    resolveStaleScan({
      scanId: "scan_stale",
      topic: "orders",
      totalScanned: 10,
      matched: 1,
      truncated: false,
      cancelled: false,
      warnings: [],
      elapsedMs: 50,
      messages: [
        {
          partition: 0,
          offset: 1,
          timestamp: 1_700_000_000_000,
          key: "stale-key",
          keyIsBinary: false,
          headers: {},
          headerEntries: [],
          payloadBase64: "",
          payloadText: '{"stale":true}',
          size: 14,
          valueTruncated: false,
        },
      ],
      partitionRanges: [],
      skippedNonUtf8Key: 0,
      servedFromCache: false,
    });
    await flushUi();

    expect(host.textContent).not.toContain("stale-key");
    localApp.unmount();
    host.remove();
  });

  it("handles numeric inputs in offsetRange and timeWindow modes without trim TypeError", async () => {
    const el = await mountScanner();

    // 1. offsetRange mode with numeric inputs
    el.querySelector<HTMLButtonElement>('[data-slot="select-item"][data-value="offsetRange"]')?.click();
    await flushUi();

    const offsetFromInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-scan-offset-from"]')!;
    const offsetToInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-scan-offset-to"]')!;
    offsetFromInput.value = "10";
    offsetFromInput.dispatchEvent(new Event("input", { bubbles: true }));
    offsetToInput.value = "50";
    offsetToInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();

    el.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]')?.click();
    await flushUi();

    expect(backend.mqScanKafkaMessages).toHaveBeenLastCalledWith(
      "mq-1",
      expect.objectContaining({
        mode: "offsetRange",
        offsetFrom: 10,
        offsetTo: 50,
      }),
    );

    // 2. timeWindow mode with numeric tail limit input
    el.querySelector<HTMLButtonElement>('[data-slot="select-item"][data-value="timeWindow"]')?.click();
    await flushUi();

    const sinceInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-scan-since"]')!;
    const untilInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-scan-until"]')!;
    const tailInput = el.querySelector<HTMLInputElement>('[data-testid="kafka-scan-window-tail"]')!;
    sinceInput.value = "2026-12-06T10:00:00";
    sinceInput.dispatchEvent(new Event("input", { bubbles: true }));
    untilInput.value = "2026-12-06T11:00:00";
    untilInput.dispatchEvent(new Event("input", { bubbles: true }));
    tailInput.value = "25";
    tailInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushUi();

    el.querySelector<HTMLButtonElement>('[data-testid="kafka-scan-run"]')?.click();
    await flushUi();

    expect(backend.mqScanKafkaMessages).toHaveBeenLastCalledWith(
      "mq-1",
      expect.objectContaining({
        mode: "timeWindow",
        lastPerPartition: 25,
      }),
    );
  });
});
