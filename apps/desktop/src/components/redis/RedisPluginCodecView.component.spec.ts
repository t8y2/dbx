// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import { REDIS_PLUGIN_CODEC_KIND } from "@/lib/redis/redisPluginCodec";
import RedisPluginCodecView from "./RedisPluginCodecView.vue";

vi.mock("@/lib/backend/api", () => ({ listPlugins: vi.fn(), invokePlugin: vi.fn() }));

const codec = {
  manifest: { id: "demo", name: "Demo", drivers: [], entrypoints: { backend: { executable: "codec" } }, capabilities: [{ id: "sample", label: "Sample", kind: REDIS_PLUGIN_CODEC_KIND }] },
  compatibility: { compatible: true },
};
const preference = "dbx-redis-plugin-codec:one";
const codecKey = JSON.stringify(["demo", "sample"]);
let app: App;

async function mount(connectionId = "one") {
  const props = reactive({ connectionId, rawBase64: "AP+A", context: { db: 1, keyRaw: "cQ==", redisType: "string" } });
  document.body.innerHTML = "<div></div>";
  app = createApp({ render: () => h(RedisPluginCodecView, props) }).use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  app.mount(document.body.firstElementChild!);
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')).toBeNull());
  return props;
}

const decode = () => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === en.redis.pluginCodecDecode)!;
const pin = () => document.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
const enter = (node: Element) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.mocked(api.listPlugins).mockResolvedValue([codec]);
  vi.mocked(api.invokePlugin).mockResolvedValue({ format: "text", value: "preview" });
});

afterEach(() => {
  app.unmount();
  document.body.innerHTML = "";
  localStorage.removeItem(preference);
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
