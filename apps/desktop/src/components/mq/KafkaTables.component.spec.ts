// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import KafkaConsumerGroupsPanel from "./KafkaConsumerGroupsPanel.vue";
import KafkaMessagesPanel from "./KafkaMessagesPanel.vue";

const api = vi.hoisted(() => ({ mqGetKafkaConsumerGroupSnapshot: vi.fn(), mqGetTopicStats: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/errorUtils", () => ({ formatError: String }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({ default: () => null }));
vi.mock("./MessageBrowser.vue", () => ({ default: () => null }));
vi.mock("./SendMessagePanel.vue", () => ({ default: () => null }));
vi.mock("./shared/RocketMqTopicSelect.vue", () => ({ default: () => null }));

const host = document.createElement("div");
let app: App;
afterEach(() => {
  app.unmount();
  host.remove();
  vi.resetAllMocks();
});

async function render() {
  await Promise.resolve();
  await nextTick();
  await nextTick();
}

const groups = Array.from({ length: 1000 }, (_, index) => ({
  groupId: "group-" + index,
  lagAvailable: true,
  totalLag: index,
  state: "Stable",
  topics: ["queue-" + index],
  memberCount: 1,
  partitions: index === 999 ? Array.from({ length: 2000 }, (_, partition) => ({ topic: "orders", partition, currentOffset: partition, endOffset: partition + 10, lag: 10 })) : [],
}));
const partitionStats = Array.from({ length: 2000 }, (_, partition) => ({ partition, beginOffset: partition, endOffset: partition + 10, messageCount: 10 })).reverse();

function mount(panel: App) {
  app = panel;
  document.body.append(host);
  app.mount(host);
  return render();
}

it("limits rendered groups and partitions while preserving sorting, filtering and topic navigation", async () => {
  api.mqGetKafkaConsumerGroupSnapshot.mockResolvedValue({ groups });
  const navigate = vi.fn();
  await mount(createApp(KafkaConsumerGroupsPanel, { connectionId: "c", onNavigateSubscriptions: navigate }));
  expect(host.querySelector("tr[data-group-id]")?.getAttribute("data-group-id")).toBe("group-999");
  expect(host.querySelector(".mq-result-count")?.textContent).toBe("1000 / 1000");
  expect(host.querySelectorAll("tbody tr").length).toBeLessThan(50);

  // happy-dom has no layout. Supply the same scroll geometry as the real pane.
  const viewport = host.querySelector<HTMLElement>(".partition-table-wrap")!;
  const body = viewport.querySelector("tbody")!;
  const height = parseFloat(body.style.getPropertyValue("--row-height")) * 2000;
  Object.defineProperty(viewport, "clientHeight", { value: 240 });
  body.getBoundingClientRect = () => new DOMRect(0, -viewport.scrollTop, 800, height);
  viewport.scrollTop = height - 240;
  viewport.dispatchEvent(new Event("scroll"));
  await vi.waitFor(() => expect(body.querySelector('tr[aria-rowindex="2001"]')).not.toBeNull());
  const last = body.querySelector<HTMLTableRowElement>('tr[aria-rowindex="2001"]')!;
  expect(last.cells[1].textContent).toBe("1999");
  expect(last.cells[4].textContent).toBe((1999).toLocaleString());
  expect(last.cells[5].textContent).toBe((2009).toLocaleString());
  expect(body.querySelectorAll("tr").length).toBeLessThan(30);
  last.querySelector("button")!.click();
  expect(navigate).toHaveBeenCalledWith("orders");

  host.querySelector<HTMLElement>('[data-group-id="group-998"]')!.click();
  await render();
  expect(host.querySelector(".detail-empty")?.textContent).toBe("mqKafkaConsumerGroups.noCommittedOffsets");
  const search = host.querySelector("input")!;
  search.value = "absent";
  search.dispatchEvent(new Event("input"));
  await render();
  expect(host.querySelector(".panel-placeholder")?.textContent).toBe("mqKafkaConsumerGroups.noMatches");
  search.value = "QUEUE-0";
  search.dispatchEvent(new Event("input"));
  await render();
  expect(host.querySelector(".detail-header h4")?.textContent).toBe("group-0");
  expect(host.querySelector(".mq-result-count")?.textContent).toBe("1 / 1000");
});

function messageProps() {
  return reactive({ connectionId: "c", tenant: "tenant", namespace: "ns", topic: { name: "orders", shortName: "orders", persistent: true, partitioned: true } });
}

it("fetches offsets on first expansion, reuses them on reopen and supports explicit refresh", async () => {
  api.mqGetTopicStats.mockResolvedValue({ raw: { partitionStats } });
  const props = messageProps();
  await mount(createApp({ render: () => h(KafkaMessagesPanel, props) }));
  const toggle = host.querySelector<HTMLButtonElement>(".topic-actions button")!;
  expect(api.mqGetTopicStats).not.toHaveBeenCalled();
  expect(host.querySelector("tbody")).toBeNull();
  toggle.click();
  await render();
  expect(host.querySelector("tbody td")?.textContent).toBe("0");
  expect(host.querySelectorAll("tbody tr").length).toBeLessThan(30);
  toggle.click();
  await render();
  toggle.click();
  await render();
  expect(api.mqGetTopicStats).toHaveBeenCalledTimes(1);
  api.mqGetTopicStats.mockResolvedValueOnce({ raw: { partitionStats: [] } });
  host.querySelector<HTMLButtonElement>(".section-heading button")!.click();
  await render();
  expect(host.querySelector(".section-empty")?.textContent).toBe("mqMonitoring.noKafkaPartitionMetrics");
});

it("invalidates in-flight results when changing topics while the details are collapsed", async () => {
  let finish!: (result: unknown) => void;
  api.mqGetTopicStats
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ raw: { partitionStats: [{ partition: 42 }] } });
  const props = messageProps();
  await mount(createApp({ render: () => h(KafkaMessagesPanel, props) }));
  const toggle = host.querySelector<HTMLButtonElement>(".topic-actions button")!;
  toggle.click();
  await render();
  expect(host.querySelector(".section-empty")?.textContent).toBe("common.loading");
  toggle.click();
  props.topic.shortName = "payments";
  await render();
  expect(api.mqGetTopicStats).toHaveBeenCalledTimes(1);
  toggle.click();
  await render();
  expect(api.mqGetTopicStats).toHaveBeenLastCalledWith("c", expect.objectContaining({ topic: "payments" }));
  finish({ raw: { partitionStats } });
  await render();
  expect(host.querySelector("tbody td")?.textContent).toBe("42");
});
