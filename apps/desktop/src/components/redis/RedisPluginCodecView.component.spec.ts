// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App, type VNode } from "vue";
import { createI18n } from "vue-i18n";
import { createPinia } from "pinia";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import * as storage from "@/lib/backend/safeStorage";
import { REDIS_PLUGIN_CODEC_KIND } from "@/lib/redis/redisPluginCodec";
import RedisPluginCodecView from "./RedisPluginCodecView.vue";
import RedisValueViewer from "./RedisValueViewer.vue";

const redisGetValue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ listPlugins: vi.fn(), invokePlugin: vi.fn(), redisGetValue, redisSetTtl: vi.fn(), redisSetExpireAt: vi.fn() }));
vi.mock("@/lib/common/shikiJsonHighlighter", () => ({ createShikiJsonHighlighter: async () => undefined }));
vi.mock("@/stores/connectionStore", () => ({ useConnectionStore: () => undefined }));
vi.mock("./RedisJsonEditor.vue", () => ({ default: () => null }));

const codec = {
  manifest: { id: "demo", name: "Demo", drivers: [], entrypoints: { backend: { executable: "codec" } }, capabilities: [{ id: "sample", label: "Sample", kind: REDIS_PLUGIN_CODEC_KIND }] },
  compatibility: { compatible: true },
};
const preference = "dbx-redis-plugin-codec:one";
const codecKey = JSON.stringify(["demo", "sample"]);
let app: App;

function mountView(render: () => VNode) {
  document.body.innerHTML = "<div></div>";
  app = createApp({ render });
  app.use(createPinia());
  app.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.body.firstElementChild!);
}

async function mount(connectionId = "one") {
  const props = reactive({ connectionId, rawBase64: "AP+A", context: { db: 1, keyRaw: "cQ==", redisType: "string" } });
  mountView(() => h(RedisPluginCodecView, props));
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')).toBeNull());
  return props;
}

const button = (label: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
const decode = () => button(en.redis.pluginCodecDecode);
const pin = () => document.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
const enter = (node: Element) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.mocked(api.listPlugins).mockResolvedValue([codec]);
  vi.mocked(api.invokePlugin).mockResolvedValue({ format: "text", value: "preview" });
});

afterEach(() => {
  app.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  localStorage.removeItem(preference);
  localStorage.removeItem("dbx-redis-plugin-codec:two");
  vi.resetAllMocks();
});

it("decodes a manual selection once and saves only the plugin and codec IDs on opt-in", async () => {
  const props = await mount();
  enter(document.querySelector('[role="combobox"]')!);
  await vi.waitFor(() => expect(document.querySelector('[role="option"]')).not.toBeNull());
  enter(document.querySelector('[role="option"]')!);
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toBe("preview"));
  expect(api.invokePlugin).toHaveBeenCalledExactlyOnceWith("demo", "redis/codec/decode", { rawBase64: "AP+A", codecId: "sample", context: { db: 1, keyRaw: "cQ==", redisType: "string" } }, 10000);
  expect(localStorage.getItem(preference)).toBeNull();
  pin().click();
  expect(localStorage.getItem(preference)).toBe(codecKey);
  props.rawBase64 = "Yg==";
  await nextTick();
  expect(document.querySelector("pre")).toBeNull();
  expect(api.invokePlugin).toHaveBeenCalledTimes(1);
});

it("only preselects a remembered compatible codec on its own connection, including collection details", async () => {
  localStorage.setItem(preference, codecKey);
  const props = await mount("two");
  expect(decode().disabled).toBe(true);
  props.connectionId = "one";
  props.context.redisType = "hash";
  await nextTick();
  expect(decode().disabled).toBe(false);
  expect(api.invokePlugin).not.toHaveBeenCalled();
  decode().click();
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toBe("preview"));
  pin().click();
  expect(localStorage.getItem(preference)).toBeNull();
  props.connectionId = "two";
  await nextTick();
  expect(decode().disabled).toBe(true);
  expect(document.querySelector("pre")).toBeNull();
  expect(api.invokePlugin).toHaveBeenCalledTimes(1);
});

it("clears the save warning when forgetting or remembering the codec succeeds on retry", async () => {
  localStorage.setItem(preference, codecKey);
  await mount();
  vi.spyOn(storage, "safeLocalStorageRemove").mockImplementationOnce(() => false);
  pin().click();
  await nextTick();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(en.redis.pluginCodecSaveFailed);
  expect(pin().getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem(preference)).toBe(codecKey);
  pin().click();
  await nextTick();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(pin().getAttribute("aria-pressed")).toBe("false");
  expect(localStorage.getItem(preference)).toBeNull();

  vi.spyOn(storage, "safeLocalStorageSet").mockImplementationOnce(() => false);
  pin().click();
  await nextTick();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(en.redis.pluginCodecSaveFailed);
  expect(pin().getAttribute("aria-pressed")).toBe("false");
  expect(localStorage.getItem(preference)).toBeNull();
  pin().click();
  await nextTick();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(pin().getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem(preference)).toBe(codecKey);
  expect(api.invokePlugin).not.toHaveBeenCalled();
});

it("reports a failed plugin refresh until a successful refresh without decoding again", async () => {
  localStorage.setItem(preference, codecKey);
  await mount();
  decode().click();
  await vi.waitFor(() => expect(document.querySelector("pre")?.textContent).toBe("preview"));

  vi.mocked(api.listPlugins).mockRejectedValueOnce(new Error("sample list unavailable"));
  button(en.redis.pluginCodecRefresh).click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("sample list unavailable"));
  expect(document.querySelector('[role="status"]')).toBeNull();
  expect(document.querySelector("pre")?.textContent).toBe("preview");
  expect(button(en.redis.pluginCodecRefresh).disabled).toBe(false);
  pin().click();
  await nextTick();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("sample list unavailable");

  button(en.redis.pluginCodecRefresh).click();
  await nextTick();
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')).toBeNull());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(decode().disabled).toBe(false);
  expect(document.querySelector("pre")?.textContent).toBe("preview");
  expect(api.listPlugins).toHaveBeenCalledTimes(3);
  expect(api.invokePlugin).toHaveBeenCalledTimes(1);
});

it("allows clearing a missing plugin without choosing another decoder", async () => {
  localStorage.setItem(preference, codecKey);
  vi.mocked(api.listPlugins).mockResolvedValueOnce([]);
  await mount();
  expect(decode().disabled).toBe(true);
  expect(pin().getAttribute("aria-pressed")).toBe("true");
  pin().click();
  expect(localStorage.getItem(preference)).toBeNull();
  expect(api.invokePlugin).not.toHaveBeenCalled();
});

it("discards delayed replies after the key changes and retains the raw input on failure", async () => {
  localStorage.setItem(preference, codecKey);
  const props = await mount();
  let complete!: () => void;
  vi.mocked(api.invokePlugin).mockReturnValueOnce(new Promise((resolve) => (complete = () => resolve({ format: "text", value: "previous" }))));
  decode().click();
  props.context.keyRaw = "Yg==";
  await nextTick();
  expect(decode().disabled).toBe(false);
  expect(api.invokePlugin).toHaveBeenCalledTimes(1);
  vi.mocked(api.invokePlugin).mockRejectedValueOnce(new Error("sample failed"));
  decode().click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain("sample failed"));
  complete();
  await nextTick();
  await nextTick();
  expect(document.querySelector("pre")).toBeNull();
  expect(props.rawBase64).toBe("AP+A");
  expect(api.invokePlugin).toHaveBeenCalledTimes(2);
});

it.each([
  { kind: "string", change: { connectionId: "two" } },
  { kind: "string", change: { db: 2 } },
  { kind: "string", change: { keyRaw: btoa("other-key") } },
  { kind: "list", change: { connectionId: "two" } },
  { kind: "list", change: { db: 2 } },
  { kind: "list", change: { keyRaw: btoa("other-key") } },
])("closes the $kind plugin panel and waits for fresh data when a same-name key changes to $change", async ({ kind, change }) => {
  const props = reactive({ connectionId: "one", db: 1, keyDisplay: "sample", keyRaw: btoa("sample") });
  const value = (text: string) => {
    const content = { encoding: "utf8", display: text, raw_base64: btoa(text) };
    return {
      key_display: props.keyDisplay,
      key_raw: props.keyRaw,
      redis_type: kind,
      ttl: -1,
      data: kind === "string" ? { kind, content } : { kind, items: [{ index: 0, value: content }], total: 1 },
    };
  };
  redisGetValue.mockResolvedValueOnce(value("previous"));
  localStorage.setItem(preference, codecKey);
  localStorage.setItem("dbx-redis-plugin-codec:two", codecKey);
  mountView(() => h(RedisValueViewer, props));

  const entry = () => button(en.redis.pluginCodecLabel);
  const panel = () => document.querySelector("[data-redis-plugin-codec]");
  const openMember = async (text: string) => {
    const row = () => document.querySelector<HTMLElement>("[data-redis-value-row]");
    await vi.waitFor(() => expect(row()?.textContent).toContain(text));
    row()!.click();
  };
  if (kind === "list") await openMember("previous");
  await vi.waitFor(() => expect(entry()?.disabled).toBe(false));
  entry().click();
  await vi.waitFor(() => expect(decode()?.disabled).toBe(false));
  expect(panel()).not.toBeNull();

  Object.assign(props, change);
  await nextTick();
  expect(panel()).toBeNull();
  expect(entry().disabled).toBe(true);
  entry().click();
  await nextTick();
  expect(panel()).toBeNull();
  expect(api.listPlugins).toHaveBeenCalledTimes(1);

  if (kind === "list") {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector("[data-redis-member-detail]")).toBeNull());
  }
  redisGetValue.mockResolvedValueOnce(value("current"));
  document.querySelector<HTMLButtonElement>("[data-redis-value-refresh]")!.click();
  if (kind === "list") await openMember("current");
  await vi.waitFor(() => expect(entry()?.disabled).toBe(false));
  expect(redisGetValue).toHaveBeenLastCalledWith(props.connectionId, props.db, props.keyRaw, expect.anything());
  expect(panel()).toBeNull();
  entry().click();
  await vi.waitFor(() => expect(decode()?.disabled).toBe(false));
  expect(api.invokePlugin).not.toHaveBeenCalled();
  decode().click();
  expect(api.invokePlugin).toHaveBeenCalledExactlyOnceWith("demo", "redis/codec/decode", { rawBase64: btoa("current"), codecId: "sample", context: { db: props.db, keyRaw: props.keyRaw, redisType: kind } }, 10000);
});
