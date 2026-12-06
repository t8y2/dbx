// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, watch, type App } from "vue";

const backend = vi.hoisted(() => ({
  mqListTopics: vi.fn(),
  mqListTopicsPage: vi.fn(),
  mqCreateTopic: vi.fn(),
  mqDeleteTopic: vi.fn(),
  mqUpdatePartitions: vi.fn(),
  mqGetClusterInfo: vi.fn(),
  mqGetTopicMessageCounts: vi.fn(),
}));

let visibleTopicLimit = Infinity;

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/backend/api", () => backend);

vi.mock("vue-virtual-scroller", () => ({
  RecycleScroller: defineComponent({
    props: { items: { type: Array, default: () => [] }, emitUpdate: Boolean },
    emits: ["update"],
    setup(props, { slots, emit }) {
      watch(
        () => props.items,
        (items) => {
          if (props.emitUpdate) emit("update", 0, Math.min(items.length, visibleTopicLimit), 0, 0);
        },
        { immediate: true },
      );
      return () =>
        h(
          "div",
          (props.items as unknown[]).flatMap((item) => slots.default?.({ item }) ?? []),
        );
    },
  }),
}));

vi.mock("@/composables/useMqMutationGuard", () => ({
  useMqMutationGuard: () => ({ confirmMqWrite: vi.fn().mockResolvedValue(true) }),
}));

vi.mock("@/components/mq/rocketmq/RocketMqTopicDialogs.vue", () => ({
  default: defineComponent({ setup: () => () => h("div") }),
}));

vi.mock("@/components/mq/SendMessagePanel.vue", () => ({
  default: defineComponent({ setup: () => () => h("div") }),
}));

vi.mock("@/components/mq/ExchangesPanel.vue", () => ({
  default: defineComponent({ setup: () => () => h("div") }),
}));

vi.mock("@/components/mq/shared/MqTypeFilterBar.vue", () => ({
  default: defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  }),
}));

vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({
  default: defineComponent({ setup: () => () => h("div") }),
}));

import TopicsPanel from "@/components/mq/TopicsPanel.vue";

let app: App<Element> | null = null;
let root: HTMLDivElement | null = null;

async function flushUi() {
  await Promise.resolve();
  await Promise.resolve();
  await nextTick();
}

async function mountRabbitMqPanel() {
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(TopicsPanel, {
    connectionId: "rabbit-1",
    tenant: "_rabbitmq",
    namespace: "/",
    mqSystemKind: "rabbitmq",
  });
  app.mount(root);
  await flushUi();
  return root;
}

async function mountRabbitMqAllVhostsPanel() {
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(TopicsPanel, {
    connectionId: "rabbit-1",
    tenant: "_rabbitmq",
    namespace: "*",
    mqSystemKind: "rabbitmq",
    supportsExchanges: true,
  });
  app.mount(root);
  await flushUi();
  return root;
}

async function mountKafkaPanel() {
  root = document.createElement("div");
  document.body.appendChild(root);
  app = createApp(TopicsPanel, {
    connectionId: "kafka-1",
    tenant: "_flat_mq",
    namespace: "_flat_mq",
    mqSystemKind: "kafka",
    isFlatMqCluster: true,
  });
  app.mount(root);
  await flushUi();
  return root;
}

function rowNames(container: ParentNode): string[] {
  return [...container.querySelectorAll<HTMLElement>(".topic-name-text")].map((item) => item.textContent ?? "");
}

beforeEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  Object.values(backend).forEach((mock) => mock.mockReset());
  visibleTopicLimit = Infinity;
  backend.mqGetTopicMessageCounts.mockResolvedValue({});
  backend.mqListTopicsPage.mockResolvedValue({
    items: [
      {
        name: "alpha",
        shortName: "alpha",
        partitioned: false,
        persistent: true,
        messageCount: 4,
        messagesReady: 3,
        messagesUnacked: 1,
        queueType: "quorum",
        state: "running",
        autoDelete: true,
        consumerCount: 2,
        arguments: { "x-queue-type": "quorum", "x-message-ttl": 60000, "x-dead-letter-exchange": "dlx" },
        publishRate: 12.5,
        deliverRate: 11.8,
        ackRate: 11.2,
      },
      {
        name: "beta",
        shortName: "beta",
        partitioned: false,
        persistent: true,
        messageCount: 12,
        messagesReady: 12,
        messagesUnacked: 0,
        // No queue type, no arguments, and no message_stats sample:
        // type stays unknown, rates render as "-" (never fabricated zeros).
      },
    ],
    page: 1,
    pageSize: 100,
    totalCount: 2,
    hasMore: false,
  });
});

afterEach(() => {
  app?.unmount();
  app = null;
  root?.remove();
  root = null;
  vi.useRealTimers();
});

describe("TopicsPanel optional management capabilities", () => {
  it("disables create/delete and avoids Broker discovery when unsupported", async () => {
    backend.mqListTopics.mockResolvedValue([{ name: "TopicA", shortName: "TopicA", persistent: true, partitioned: false, messageType: "NORMAL" }]);
    root = document.createElement("div");
    document.body.append(root);
    app = createApp(TopicsPanel, { connectionId: "proxy", tenant: "_flat_mq", namespace: "_flat_mq", mqSystemKind: "rocketmq", supportsCreateTopic: false, supportsDeleteTopic: false, supportsTopicStats: false, supportsBrokerAdmin: false });
    app.mount(root);
    await flushUi();
    expect(backend.mqGetClusterInfo).not.toHaveBeenCalled();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.find((button) => button.textContent?.includes("mqTopics.createTopic"))?.disabled).toBe(true);
    expect(buttons.find((button) => button.textContent?.trim() === "mqTopics.delete")?.disabled).toBe(true);
  });
});

describe("TopicsPanel RabbitMQ queue messages", () => {
  it("shows ready message counts and toggles descending and ascending sorting", async () => {
    const panel = await mountRabbitMqPanel();

    expect([...panel.querySelectorAll<HTMLElement>('[data-testid="rabbitmq-message-count"]')].map((item) => item.textContent?.trim())).toEqual(["3", "12"]);
    expect(rowNames(panel)).toEqual(["alpha", "beta"]);

    const sortButton = panel.querySelector<HTMLButtonElement>('[data-testid="rabbitmq-message-sort"]');
    if (!sortButton) throw new Error("RabbitMQ message sort button not found");

    sortButton.click();
    await flushUi();
    expect(rowNames(panel)).toEqual(["beta", "alpha"]);
    expect(backend.mqListTopicsPage).toHaveBeenLastCalledWith("rabbit-1", { tenant: "_rabbitmq", namespace: "/" }, { includeNonPersistent: false }, expect.objectContaining({ page: 1, pageSize: 100, sort: "messagesReady", sortDescending: true }));

    sortButton.click();
    await flushUi();
    expect(rowNames(panel)).toEqual(["alpha", "beta"]);
  });

  it("shows queue type, state, features, consumers and message rates", async () => {
    const panel = await mountRabbitMqPanel();

    const rows = [...panel.querySelectorAll<HTMLElement>(".topic-name-text")].map((name) => name.closest(".topics-row"));
    const alpha = rows[0];
    if (!alpha) throw new Error("alpha row not found");

    // Queue type badge + state label.
    const typeCell = alpha.querySelector<HTMLElement>(".badge");
    expect(typeCell?.textContent?.trim()).toBe("quorum");
    expect(alpha.querySelector<HTMLElement>(".queue-state")?.textContent?.trim()).toBe("running");

    // Compact feature badges: D (durable) + AD (auto-delete) + TTL + DLX.
    const featureBadges = [...alpha.querySelectorAll<HTMLElement>('[data-testid="rabbitmq-features"] .feature-badge')].map((item) => item.textContent?.trim());
    expect(featureBadges).toEqual(["D", "AD", "TTL", "DLX"]);

    // Consumers column.
    expect(alpha.querySelector<HTMLElement>('[data-testid="rabbitmq-consumers"]')?.textContent?.trim()).toBe("2");

    // Rates: publish / deliver / ack.
    expect(alpha.querySelector<HTMLElement>('[data-testid="rabbitmq-rates"]')?.textContent?.trim()).toBe("12.50/11.80/11.20");
  });

  it("renders missing queue data as unknown type and dashed rates, never as zeros", async () => {
    const panel = await mountRabbitMqPanel();

    const rows = [...panel.querySelectorAll<HTMLElement>(".topic-name-text")].map((name) => name.closest(".topics-row"));
    const beta = rows[1];
    if (!beta) throw new Error("beta row not found");

    // No type and no x-queue-type: the label must not guess "classic".
    expect(beta.querySelector<HTMLElement>(".badge")?.textContent?.trim()).toBe("mqTopics.rabbitmqQueueTypeUnknown");

    // Durable remains visible; consumers and rates have no sample.
    expect(beta.querySelector<HTMLElement>('[data-testid="rabbitmq-features"]')?.textContent?.trim()).toBe("D");
    expect(beta.querySelector<HTMLElement>('[data-testid="rabbitmq-consumers"]')?.textContent?.trim()).toBe("-");
    expect(beta.querySelector<HTMLElement>('[data-testid="rabbitmq-rates"]')?.textContent?.trim()).toBe("-/-/-");
  });

  it("keeps per-queue vhosts separate in all-vhosts mode (#5984 regression guard)", async () => {
    backend.mqListTopicsPage.mockResolvedValue({
      items: [
        { name: "orders", shortName: "orders", partitioned: false, persistent: true, namespace: "/", messageCount: 3, messagesReady: 3 },
        { name: "orders", shortName: "orders", partitioned: false, persistent: true, namespace: "/staging", messageCount: 7, messagesReady: 7 },
      ],
      page: 1,
      pageSize: 100,
      totalCount: 2,
      hasMore: false,
    });
    const panel = await mountRabbitMqAllVhostsPanel();

    // Both rows are named "orders" but must stay distinct per virtual host;
    // the namespace column shows each queue's own vhost.
    const namespaceCells = [...panel.querySelectorAll<HTMLElement>(".topics-row .topics-col:nth-child(2)")].map((item) => item.textContent?.trim());
    expect(namespaceCells).toEqual(["/", "/staging"]);
    const counts = [...panel.querySelectorAll<HTMLElement>('[data-testid="rabbitmq-message-count"]')].map((item) => item.textContent?.trim());
    expect(counts).toEqual(["3", "7"]);
  });

  it("loads only the requested RabbitMQ page and keeps the total visible", async () => {
    backend.mqListTopicsPage
      .mockResolvedValueOnce({
        items: [{ name: "page-one", shortName: "page-one", partitioned: false, persistent: true }],
        page: 1,
        pageSize: 100,
        totalCount: 101,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [{ name: "page-two", shortName: "page-two", partitioned: false, persistent: true }],
        page: 2,
        pageSize: 100,
        totalCount: 101,
        hasMore: false,
      });
    const panel = await mountRabbitMqPanel();

    expect(rowNames(panel)).toEqual(["page-one"]);
    expect(panel.querySelector(".topic-count")?.textContent?.replace(/\s+/g, " ").trim()).toBe("1 / 101");
    const next = panel.querySelector<HTMLButtonElement>('[data-testid="mq-list-next"]');
    if (!next) throw new Error("next page button not found");
    next.click();
    await flushUi();

    expect(rowNames(panel)).toEqual(["page-two"]);
    expect(backend.mqListTopicsPage).toHaveBeenLastCalledWith("rabbit-1", { tenant: "_rabbitmq", namespace: "/" }, { includeNonPersistent: false }, expect.objectContaining({ page: 2, pageSize: 100 }));
  });

  it("debounces queue search into the bounded backend request", async () => {
    vi.useFakeTimers();
    const panel = await mountRabbitMqPanel();
    backend.mqListTopicsPage.mockClear();
    backend.mqListTopicsPage.mockResolvedValue({ items: [], page: 1, pageSize: 100, totalCount: 0, hasMore: false });

    const search = panel.querySelector<HTMLInputElement>(".topic-search");
    if (!search) throw new Error("topic search not found");
    search.value = "orders";
    search.dispatchEvent(new Event("input"));
    await nextTick();
    expect(backend.mqListTopicsPage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(250);
    await flushUi();
    expect(backend.mqListTopicsPage).toHaveBeenCalledWith("rabbit-1", { tenant: "_rabbitmq", namespace: "/" }, { includeNonPersistent: false }, expect.objectContaining({ page: 1, search: "orders" }));
  });

  it("keeps non-RabbitMQ providers on the legacy unbounded contract", async () => {
    backend.mqListTopics.mockResolvedValue([{ name: "orders", shortName: "orders", partitioned: false, persistent: true }]);
    const panel = await mountKafkaPanel();

    expect(rowNames(panel)).toEqual(["orders"]);
    expect(backend.mqListTopics).toHaveBeenCalledWith("kafka-1", { tenant: "_flat_mq", namespace: "_flat_mq" }, { includeNonPersistent: false });
    expect(backend.mqListTopicsPage).not.toHaveBeenCalled();
  });
});

describe("TopicsPanel column resizing", () => {
  it("updates the RabbitMQ header and virtual rows together without sorting", async () => {
    const panel = await mountRabbitMqPanel();
    expect(panel.querySelectorAll("[data-column-resize-handle]")).toHaveLength(7);
    const cell = panel.querySelector<HTMLElement>('[data-column="messages"]')!;
    vi.spyOn(cell, "getBoundingClientRect").mockReturnValue({ width: 90 } as DOMRect);
    const handle = cell.querySelector<HTMLElement>("[data-column-resize-handle]")!;
    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 100 }));
    document.dispatchEvent(new MouseEvent("mouseup", { clientX: 160 }));
    handle.click();
    await flushUi();
    const header = panel.querySelector<HTMLElement>(".topics-table-header")!;
    expect(header.style.gridTemplateColumns).toContain("150px 70px");
    for (const row of panel.querySelectorAll<HTMLElement>(".topics-row")) {
      expect(row.style.gridTemplateColumns).toBe(header.style.gridTemplateColumns);
    }
    expect(backend.mqListTopicsPage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem("dbx-mq-topic-column-widths:rabbitmq")!)).toEqual({ messages: 150 });
  });

  it("shows Kafka estimates and restores its saved name width", async () => {
    backend.mqListTopics.mockResolvedValue([
      { name: "inventory", shortName: "inventory", persistent: true, partitioned: true },
      { name: "empty", shortName: "empty", persistent: true, partitioned: true },
      { name: "unknown", shortName: "unknown", persistent: true, partitioned: true },
    ]);
    backend.mqGetTopicMessageCounts.mockResolvedValue({ inventory: 120, empty: 0 });
    localStorage.setItem("dbx-mq-topic-column-widths:kafka", '{"name":600}');
    const panel = await mountKafkaPanel();
    const countsByTopic = Object.fromEntries([...panel.querySelectorAll(".topics-row")].map((row) => [rowNames(row)[0], row.querySelector('[data-testid="kafka-message-count"]')?.textContent?.trim()]));
    expect(countsByTopic).toEqual({ inventory: "120", empty: "0", unknown: "-" });
    expect(panel.querySelector('[data-column="estimatedMessages"]')?.textContent?.trim()).toBe("mqTopics.messageCount (\u2248)");
    expect(panel.querySelectorAll("[data-column-resize-handle]")).toHaveLength(5);
    expect(panel.querySelector<HTMLElement>(".topics-table-header")!.style.gridTemplateColumns.startsWith("600px ")).toBe(true);
  });

  it("rounds Kafka estimates at the display thresholds", async () => {
    const examples = [
      { count: 4976, label: "4976" },
      { count: 9999, label: "9999" },
      { count: 10_000, label: "10k" },
      { count: 10_499, label: "10k" },
      { count: 10_500, label: "11k" },
      { count: 213_000, label: "213k" },
      { count: 999_499, label: "999k" },
      { count: 999_500, label: "1M" },
      { count: 1_000_000, label: "1M" },
      { count: 1_150_000, label: "1.2M" },
      { count: 9_949_999, label: "9.9M" },
      { count: 9_950_000, label: "10M" },
      { count: 10_499_999, label: "10M" },
      { count: 10_500_000, label: "11M" },
      { count: 26_400_000, label: "26M" },
      { count: 1_000_000_010, label: "1B" },
      { count: 1_000_000_000_000, label: "1T" },
      { count: 1_000_000_000_000_000, label: "1P" },
      { count: 9_223_372_036_854_775_808, label: "9.2E" },
    ];
    backend.mqListTopics.mockResolvedValue(examples.map(({ count }) => ({ name: String(count), shortName: String(count), persistent: true, partitioned: true })));
    backend.mqGetTopicMessageCounts.mockResolvedValue(Object.fromEntries(examples.map(({ count }) => [String(count), count])));
    const panel = await mountKafkaPanel();
    const cells = new Map([...panel.querySelectorAll(".topics-row")].map((row) => [rowNames(row)[0], row.querySelector('[data-testid="kafka-message-count"]')]));
    for (const { count, label } of examples) {
      const cell = cells.get(String(count));
      expect(cell?.textContent?.trim()).toBe(label);
      expect(cell?.getAttribute("title")).toBe(Number.isSafeInteger(count) ? count.toLocaleString() : null);
    }
  });

  it("keeps rows clickable while fetching only visible Kafka counts", async () => {
    visibleTopicLimit = 3;
    backend.mqListTopics.mockResolvedValue(
      ["slow", "orders", "empty", "offscreen"].map((name) => ({
        name,
        shortName: name,
        persistent: true,
        partitioned: true,
      })),
    );
    let finishCounts!: (counts: Record<string, number>) => void;
    backend.mqGetTopicMessageCounts.mockReturnValue(
      new Promise<Record<string, number>>((resolve) => {
        finishCounts = resolve;
      }),
    );
    const panel = await mountKafkaPanel();
    const counts = () => [...panel.querySelectorAll('[data-testid="kafka-message-count"]')].map((cell) => cell.textContent?.trim());

    expect(backend.mqGetTopicMessageCounts).toHaveBeenCalledExactlyOnceWith("kafka-1", ["slow", "orders", "empty"]);
    expect(counts()).toEqual(["-", "-", "-", "-"]);
    expect(panel.querySelector(".kafka-count-retry")).toBeNull();
    const orders = panel.querySelectorAll<HTMLElement>(".topics-row")[1];
    orders.click();
    await flushUi();
    expect(orders.classList.contains("selected")).toBe(true);

    finishCounts({ orders: 10_500, empty: 0 });
    await flushUi();
    expect(counts()).toEqual(["-", "11k", "0", "-"]);
    expect(backend.mqGetTopicMessageCounts).toHaveBeenCalledTimes(1);
  });

  it("retries only the unavailable Kafka count and keeps the other rows intact", async () => {
    backend.mqListTopics.mockResolvedValue(
      ["slow", "orders"].map((name) => ({
        name,
        shortName: name,
        persistent: true,
        partitioned: true,
      })),
    );
    let failRetry!: (error: Error) => void;
    backend.mqGetTopicMessageCounts
      .mockResolvedValueOnce({ orders: 120 })
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failRetry = reject;
        }),
      )
      .mockResolvedValueOnce({ slow: 0 });
    const panel = await mountKafkaPanel();
    const [slow, orders] = panel.querySelectorAll(".topics-row");
    const slowCount = slow.querySelector('[data-testid="kafka-message-count"]')!;
    const ordersCount = orders.querySelector('[data-testid="kafka-message-count"]')!;
    const retry = slowCount.querySelector<HTMLButtonElement>("button")!;

    expect(ordersCount.querySelector("button")).toBeNull();
    retry.click();
    await flushUi();
    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute("aria-busy")).toBe("true");
    expect(slow.classList.contains("selected")).toBe(false);
    retry.click();
    expect(backend.mqGetTopicMessageCounts).toHaveBeenCalledTimes(2);

    failRetry(new Error("Kafka offset request timed out"));
    await flushUi();
    expect(slowCount.textContent?.trim()).toBe("-");
    expect(retry.disabled).toBe(false);

    retry.click();
    await flushUi();
    expect(backend.mqGetTopicMessageCounts.mock.calls).toEqual([
      ["kafka-1", ["slow", "orders"]],
      ["kafka-1", ["slow"]],
      ["kafka-1", ["slow"]],
    ]);
    expect(backend.mqListTopics).toHaveBeenCalledTimes(1);
    expect(slowCount.textContent?.trim()).toBe("0");
    expect(slowCount.querySelector("button")).toBeNull();
    expect(ordersCount.textContent?.trim()).toBe("120");
  });
});
