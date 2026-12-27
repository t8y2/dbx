// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { kafkaDeletePreview } from "@/lib/mq/kafkaTopicStats";
import KafkaMessagesPanel from "./KafkaMessagesPanel.vue";

const api = vi.hoisted(() => ({ mqGetTopicStats: vi.fn(), mqDeleteKafkaRecords: vi.fn(), mqListTopics: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/errorUtils", () => ({ formatError: String }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string, params?: { topic: string }) => (params?.topic ? key + " " + params.topic : key) }) }));
vi.mock("./SendMessagePanel.vue", () => ({ default: () => null }));
vi.mock("./MessageBrowser.vue", () => ({
  default: defineComponent({
    setup(_, { expose }) {
      expose({ refresh: api.refresh });
      return () => null;
    },
  }),
}));
vi.mock("@/components/editor/DangerConfirmDialog.vue", () => ({
  default: defineComponent({
    props: { open: Boolean, message: String, confirmDisabled: Boolean, loading: Boolean },
    emits: ["confirm", "update:open"],
    setup(props, { slots, emit }) {
      return () => (props.open ? h("section", [props.message, slots.options?.(), h("button", { class: "cancel", onClick: () => emit("update:open", false) }), h("button", { class: "confirm", disabled: props.confirmDisabled || props.loading, onClick: () => emit("confirm") })]) : null);
    },
  }),
}));

const raw = {
  name: "orders",
  topicId: "kafka-id",
  connectionGeneration: "7",
  partitions: 3,
  partitionStats: [
    { partition: 2, beginOffset: 4, endOffset: 4 },
    { partition: 1, beginOffset: 2, endOffset: "9007199254740993" },
    { partition: 0, beginOffset: 0, endOffset: 10 },
  ],
};
const host = document.createElement("div");
let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  host.remove();
  vi.resetAllMocks();
});

async function render() {
  await Promise.resolve();
  await nextTick();
  await nextTick();
}

async function mount(internal = false) {
  const topic = { name: "orders", shortName: "orders", persistent: true, partitioned: true, internal };
  const props = reactive({ connectionId: "c", connectionRevision: 1, tenant: "kafka", namespace: "ns", topic, readOnly: false, confirmWrite: vi.fn().mockResolvedValue(true) });
  api.mqListTopics.mockResolvedValue([topic, { ...topic, name: "payments", shortName: "payments" }]);
  api.mqGetTopicStats.mockResolvedValue({ raw });
  document.body.append(host);
  app = createApp({ render: () => h(KafkaMessagesPanel, props) });
  app.mount(host);
  await render();
  return props;
}

const action = () => host.querySelector<HTMLButtonElement>('[data-testid="kafka-delete-records"]');
const confirm = () => host.querySelector<HTMLButtonElement>(".confirm")!;

it("reviews all nonempty ranges without rounding 64-bit offsets, guards and refreshes once", async () => {
  const props = await mount();
  action()!.click();
  await render();
  expect(host.textContent).toContain("deleteRecordsWarning orders");
  expect(host.textContent).toContain("9007199254740993");
  expect(api.mqDeleteKafkaRecords).not.toHaveBeenCalled();
  confirm().click();
  confirm().click();
  await render();
  expect(props.confirmWrite).toHaveBeenCalledTimes(1);
  expect(api.mqDeleteKafkaRecords).toHaveBeenCalledExactlyOnceWith("c", {
    topic: "orders",
    topicId: "kafka-id",
    connectionGeneration: "7",
    partitionCount: 3,
    ranges: [
      { partition: 0, beginOffset: "0", beforeOffset: "10" },
      { partition: 1, beginOffset: "2", beforeOffset: "9007199254740993" },
    ],
  });
  expect(api.mqGetTopicStats).toHaveBeenCalledTimes(2);
  expect(api.refresh).toHaveBeenCalledTimes(1);
});

it("requires an exact exclusive cutoff, invalidates a failed preview and reloads both views on partial failure", async () => {
  await mount();
  api.mqDeleteKafkaRecords.mockRejectedValue(new Error("denied"));
  action()!.click();
  await render();
  const select = host.querySelector("select")!;
  select.value = "1";
  select.dispatchEvent(new Event("change"));
  await render();
  const input = host.querySelector<HTMLInputElement>("section input")!;
  expect(input.value).toBe("9007199254740993");
  for (const value of ["", "2", "2.7", "-1", "3e1", "9007199254740994", "4"]) {
    input.value = value;
    input.dispatchEvent(new Event("input"));
    await render();
    expect(confirm().disabled).toBe(value !== "4");
  }
  confirm().click();
  await render();
  expect(api.mqDeleteKafkaRecords).toHaveBeenCalledExactlyOnceWith("c", expect.objectContaining({ ranges: [{ partition: 1, beginOffset: "2", beforeOffset: "4" }] }));
  expect(confirm().disabled).toBe(true);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("denied");
  expect(api.refresh).toHaveBeenCalledTimes(1);
  expect(api.mqGetTopicStats).toHaveBeenCalledTimes(2);
});

it("cannot submit after cancellation, production guard rejection, topic changes or a read-only transition", async () => {
  const props = await mount();
  action()!.click();
  await render();
  host.querySelector<HTMLButtonElement>(".cancel")!.click();
  await render();
  expect(props.confirmWrite).not.toHaveBeenCalled();
  action()!.click();
  await render();
  props.confirmWrite.mockResolvedValueOnce(false);
  confirm().click();
  await render();
  let approve!: (approved: boolean) => void;
  props.confirmWrite.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        approve = resolve;
      }),
  );
  confirm().click();
  await render();
  props.topic = { ...props.topic, shortName: "payments", name: "payments" };
  await render();
  approve(true);
  await render();
  expect(confirm()).toBeNull();
  props.readOnly = true;
  await render();
  expect(action()).toBeNull();
  expect(api.mqDeleteKafkaRecords).not.toHaveBeenCalled();
});

it("does not offer record deletion for internal topics", async () => {
  await mount(true);
  expect(action()).toBeNull();
});

it("fails closed on legacy, incomplete, duplicate or unsafe previews", async () => {
  const [empty, large, first] = raw.partitionStats;
  for (const invalid of [
    { ...raw, connectionGeneration: undefined },
    { ...raw, topicId: undefined },
    { ...raw, name: "other" },
    { ...raw, partitions: 4 },
    { ...raw, partitionStats: [first, first, large] },
    { ...raw, partitionStats: [empty, large, { ...first, endOffset: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...raw, partitionStats: [empty, large, { ...first, endOffset: "9223372036854775808" }] },
  ])
    expect(kafkaDeletePreview("orders", invalid)).toBeUndefined();
  await mount();
  api.mqGetTopicStats.mockResolvedValueOnce({ raw: { ...raw, topicId: undefined } });
  action()!.click();
  await render();
  expect(confirm().disabled).toBe(true);
  expect(host.textContent).toContain("deleteRecordsUnavailable");
});

it.each(["read-only", "reconnect"])("ignores late stats and invalidates pending approvals on %s", async (change) => {
  const props = await mount();
  let finish!: (stats: { raw: typeof raw }) => void;
  api.mqGetTopicStats.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  action()!.click();
  await render();
  expect(confirm().disabled).toBe(true);
  host.querySelector<HTMLButtonElement>(".cancel")!.click();
  await render();
  action()!.click();
  await render();
  finish({ raw: { ...raw, name: "old" } });
  await render();
  expect(confirm().disabled).toBe(false);
  let approve!: (approved: boolean) => void;
  props.confirmWrite.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        approve = resolve;
      }),
  );
  confirm().click();
  await render();
  approve(true);
  if (change === "read-only") props.readOnly = true;
  else props.connectionRevision++;
  await render();
  expect(confirm()).toBeNull();
  expect(api.mqDeleteKafkaRecords).not.toHaveBeenCalled();
});
