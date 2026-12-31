// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import ElasticsearchIndexMetadataDialog from "../ElasticsearchIndexMetadataDialog.vue";

const mocks = vi.hoisted(() => ({
  metadata: vi.fn(),
  createTab: vi.fn(),
  connectedIds: new Set<string>(),
  readOnly: false,
}));
vi.mock("@/lib/backend/api", () => ({ elasticsearchGetIndexMetadata: mocks.metadata }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ createTab: mocks.createTab }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ connectedIds: mocks.connectedIds, getConfig: () => ({ id: "es-demo", db_type: "elasticsearch", read_only: mocks.readOnly }) }),
}));
vi.mock("@/components/redis/RedisJsonEditor.vue", () => ({ default: { props: ["modelValue"], template: "<pre>{{ modelValue }}</pre>" } }));

let app: App;
function settings(index: string, replicas: unknown = "1", auto?: string) {
  return { [index]: { settings: { index: { number_of_replicas: replicas, number_of_shards: "3", auto_expand_replicas: auto } } } };
}
async function mount(index = "events") {
  const state = reactive({ index, open: true });
  app = createApp({ render: () => h(ElasticsearchIndexMetadataDialog, { ...state, connectionId: "es-demo", kind: "settings", "onUpdate:open": (open) => (state.open = open) }) });
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.createElement("div"));
  await nextTick();
  await nextTick();
  return state;
}
const input = () => document.querySelector<HTMLInputElement>("#es-replicas");
beforeEach(() => {
  mocks.readOnly = false;
  mocks.connectedIds.add("es-demo");
});
afterEach(() => {
  app.unmount();
  document.body.replaceChildren();
  vi.resetAllMocks();
});

it("opens a replica-only draft for the selected index and never executes it", async () => {
  mocks.metadata.mockResolvedValue(settings("events"));
  const state = await mount();
  await vi.waitFor(() => expect(input()?.value).toBe("1"));
  const field = input()!;
  const button = field.closest("form")!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  for (const value of ["1", "", "-1", "1.5", "0"]) {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(button.disabled).toBe(value !== "0");
  }
  expect(mocks.createTab).not.toHaveBeenCalled();
  button.click();
  await nextTick();
  expect(mocks.metadata).toHaveBeenCalledExactlyOnceWith("es-demo", "events", "settings");
  expect(mocks.createTab).toHaveBeenCalledExactlyOnceWith("es-demo", "default", "PUT /events/_settings", "query", undefined, 'PUT /events/_settings\n{\n  "index": {\n    "number_of_replicas": 0\n  }\n}', undefined, { forceNew: true });
  expect(state.open).toBe(false);
});

it.each([
  ["alias", settings("events")],
  ["events*", settings("events*")],
  ["events", { ...settings("events"), ...settings("other") }],
  ["events", settings("events", "1", "0-all")],
  ["events", settings("events", null)],
  ["events", settings("events", "1.5")],
  ["events", settings("events", "")],
] as const)("keeps unsafe or ambiguous settings for %s view-only", async (index, metadata) => {
  mocks.metadata.mockResolvedValue(metadata);
  await mount(index);
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toContain("number_of_replicas"));
  expect(input()).toBeNull();
});

it("does not offer a draft on read-only connections", async () => {
  mocks.readOnly = true;
  mocks.metadata.mockResolvedValue(settings("events"));
  await mount();
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toContain("number_of_replicas"));
  expect(input()).toBeNull();
});

it("ignores a response for the previous index that arrives after a switch", async () => {
  let finish!: (reply: unknown) => void;
  mocks.metadata
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(settings("current", 2, "false"));
  const state = await mount();
  state.index = "current";
  await vi.waitFor(() => expect(input()?.value).toBe("2"));
  finish(settings("events"));
  await Promise.resolve();
  await nextTick();
  expect(input()?.value).toBe("2");
});
