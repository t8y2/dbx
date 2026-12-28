// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";

vi.mock("@/lib/backend/api", () => ({
  mqGetKafkaConsumerGroupSnapshot: vi.fn(async () => ({
    groups: [
      {
        groupId: "DPF-ODS-computer-engine-topic-group-with-a-very-long-name",
        state: "Stable",
        memberCount: 2,
        topics: ["DPF-ODS-computer-engine-topic"],
        totalLag: 84,
        lagAvailable: true,
        partitions: [],
      },
    ],
  })),
  mqDeleteSubscription: vi.fn(),
}));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({
  default: { render: () => null },
}));

import KafkaConsumerGroupsPanel from "../KafkaConsumerGroupsPanel.vue";

const STORAGE_KEY = "dbx-mq-kafka-consumer-group-column-widths";
const messages = {
  mqKafkaConsumerGroups: {
    title: "Consumer Groups",
    searchPlaceholder: "Search group or topic",
    refresh: "Refresh",
    refreshing: "Refreshing...",
    loading: "Loading consumer groups...",
    empty: "No consumer groups",
    noMatches: "No matching consumer groups",
    groupId: "Group ID",
    state: "State",
    members: "Members",
    topics: "Topics",
    totalLag: "Total lag",
    partialData: "Some metrics are unavailable",
    partitionDetail: "Partition lag details",
    deleteGroup: "Delete Group",
    noCommittedOffsets: "No committed offsets or assigned partitions",
    topic: "Topic",
    openTopicSubscriptions: "Open subscriptions for {topic}",
    partition: "Partition",
    consumerHost: "Consumer host",
    leaderHost: "Leader host",
    committedOffset: "Committed offset",
    logEndOffset: "Log end offset",
    lag: "Lag",
  },
  nacos: { resizeColumn: "Drag to resize column" },
};

let app: App | undefined;
let host: HTMLElement | undefined;

async function flush() {
  await Promise.resolve();
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

async function mountPanel() {
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en: messages } });
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(KafkaConsumerGroupsPanel, { connectionId: "kafka-1" }) });
  app.use(i18n);
  app.mount(host);
  await flush();
  return host;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
});

describe("KafkaConsumerGroupsPanel", () => {
  it("shows the full consumer group id in a floating tooltip when the name is truncated", async () => {
    const root = await mountPanel();
    const groupLabel = root.querySelector<HTMLElement>(".group-id-text")!;
    const fullName = "DPF-ODS-computer-engine-topic-group-with-a-very-long-name";
    Object.defineProperty(groupLabel, "scrollWidth", { configurable: true, value: 420 });
    Object.defineProperty(groupLabel, "clientWidth", { configurable: true, value: 180 });
    vi.spyOn(groupLabel, "matches").mockImplementation((selector) => selector === ":hover");

    expect(groupLabel.textContent).toBe(fullName);
    groupLabel.parentElement!.dispatchEvent(new MouseEvent("mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await nextTick();

    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(fullName);
  });

  it("does not show a tooltip when the consumer group id already fits", async () => {
    const root = await mountPanel();
    const groupLabel = root.querySelector<HTMLElement>(".group-id-text")!;
    Object.defineProperty(groupLabel, "scrollWidth", { configurable: true, value: 180 });
    Object.defineProperty(groupLabel, "clientWidth", { configurable: true, value: 180 });
    vi.spyOn(groupLabel, "matches").mockImplementation((selector) => selector === ":hover");

    groupLabel.parentElement!.dispatchEvent(new MouseEvent("mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await nextTick();

    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("renders a drag handle for every consumer group column", async () => {
    const root = await mountPanel();
    const headers = Array.from(root.querySelectorAll<HTMLElement>("table[data-testid='kafka-consumer-groups-table'] th[data-column]"));

    expect(headers.map((header) => header.dataset.column)).toEqual(["groupId", "state", "members", "topics", "totalLag"]);
    expect(headers.every((header) => header.querySelector("[data-column-resize-handle]") !== null)).toBe(true);
  });

  it("resizes a column by dragging its handle and persists the widths", async () => {
    const root = await mountPanel();
    const headers = Array.from(root.querySelectorAll<HTMLElement>("th[data-column]"));
    const measured: Record<string, number> = { groupId: 300, state: 110, members: 110, topics: 240, totalLag: 120 };
    for (const header of headers) {
      const width = measured[header.dataset.column ?? ""] ?? 0;
      header.getBoundingClientRect = () => ({ width }) as DOMRect;
    }
    const handle = headers[0].querySelector<HTMLElement>("[data-column-resize-handle]")!;

    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 400 }));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 450 }));
    await nextTick();
    const cols = Array.from(root.querySelectorAll<HTMLElement>("colgroup col"));
    expect(cols.map((col) => col.style.width)).toEqual(["350px", "110px", "110px", "240px", "120px"]);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 450 }));

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")).toEqual({ groupId: 350, state: 110, members: 110, topics: 240, totalLag: 120 });
    expect(root.querySelector<HTMLElement>("table[data-testid='kafka-consumer-groups-table']")?.style.width).toBe("930px");
  });

  it("clamps dragged column widths to the column minimum", async () => {
    const root = await mountPanel();
    const header = root.querySelector<HTMLElement>("th[data-column='groupId']")!;
    const handle = header.querySelector<HTMLElement>("[data-column-resize-handle]")!;

    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 400 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: -1000 }));
    await nextTick();

    expect(root.querySelector<HTMLElement>("colgroup col")?.style.width).toBe("160px");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").groupId).toBe(160);
  });

  it("restores saved column widths and ignores corrupt stored values", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ groupId: 420, state: 20, topics: "bad" }));
    const root = await mountPanel();
    const cols = Array.from(root.querySelectorAll<HTMLElement>("colgroup col"));

    expect(cols.map((col) => col.style.width)).toEqual(["420px", "80px", "110px", "240px", "120px"]);
  });
});
