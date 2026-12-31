// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import enMessages from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import RedisPubSubPanel from "./RedisPubSubPanel.vue";

vi.mock("@/lib/backend/api", () => ({ redisPubSubConnect: vi.fn(), redisPubSubPublish: vi.fn() }));

let app: App | undefined;

async function mount(connectionId: string, send = vi.fn<(value: string) => void>()) {
  app?.unmount();
  document.body.innerHTML = "<div></div>";
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en: enMessages } });
  app = createApp({ render: () => h(RedisPubSubPanel, { connectionId, db: 0 }) }).use(i18n);
  app.mount(document.body.firstElementChild!);
  await nextTick();
  const socket = { readyState: WebSocket.OPEN, send, close: vi.fn(), onopen: undefined } as unknown as WebSocket;
  vi.mocked(api.redisPubSubConnect).mockResolvedValueOnce(socket);
  const connect = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Connect");
  expect(connect).toBeDefined();
  connect!.click();
  await nextTick();
  socket.onopen?.(new Event("open"));
  await nextTick();
}

const inputs = () => [...document.querySelectorAll("input")];
async function offered(input: HTMLInputElement) {
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  await nextTick();
  const id = input.getAttribute("aria-controls");
  const entries = id ? [...(document.getElementById(id)?.querySelectorAll('[role="option"]') ?? [])].map((option) => option.textContent?.trim()) : [];
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await nextTick();
  return entries;
}

async function submit(input: HTMLInputElement, value: string, keyTarget = input) {
  input.value = value;
  input.dispatchEvent(new Event("input"));
  await nextTick();
  keyTarget.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await new Promise((resolve) => setTimeout(resolve));
}

async function publish(channel: string) {
  const [, , , message] = inputs();
  message.value = "hello";
  message.dispatchEvent(new Event("input"));
  await submit(inputs()[2], channel, message);
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.redisPubSubPublish)
    .mockReset()
    .mockResolvedValue(undefined as never);
});

afterEach(() => {
  app?.unmount();
  app = undefined;
});

it("offers the channels and patterns used before, newest first, after the panel is opened again", async () => {
  await mount("a");
  await submit(inputs()[0], "news");
  await submit(inputs()[1], "order:*");
  await publish("News");
  await publish("jobs");
  await submit(inputs()[0], " news ");
  await mount("a");
  // Subscribing and publishing share the channels; "news" and "News" are two channels in Redis.
  expect(await offered(inputs()[0])).toEqual(["jobs", "News", "news"]);
  expect(await offered(inputs()[2])).toEqual(["jobs", "News", "news"]);
  expect(await offered(inputs()[1])).toEqual(["order:*"]);

  await mount("b");
  expect(await offered(inputs()[0])).toEqual([]);
});

it("keeps the last 30 channels and leaves out one that could not be published to", async () => {
  await mount("a");
  for (let i = 1; i <= 31; i++) await publish(`c${i}`);
  await publish("c5");
  vi.mocked(api.redisPubSubPublish).mockRejectedValueOnce(new Error("refused"));
  await publish("broken");
  const input = inputs()[2];
  input.value = "";
  input.dispatchEvent(new Event("input"));
  await nextTick();
  const channels = await offered(input);
  expect(channels).toHaveLength(30);
  expect(channels.slice(0, 3)).toEqual(["c5", "c31", "c30"]);
  expect(channels[29]).toBe("c2");
});

it("starts empty when what is stored cannot be read", async () => {
  for (const stored of ["{", "[]", "null", '{"channel:a":[1,null]}', '{"channel:a":"x"}']) {
    localStorage.setItem("dbx-redis-channel-history", stored);
    await mount("a");
    expect(await offered(inputs()[0])).toEqual([]);
  }
});

it.each([
  [0, "channel", "subscribe", "channels", "news", "new"],
  [1, "pattern", "psubscribe", "patterns", "orders:*", "ord"],
] as const)("selects a saved %s input without sending the typed prefix", async (index, kind, type, field, saved, prefix) => {
  localStorage.setItem("dbx-redis-channel-history", JSON.stringify({ [kind + ":a"]: [saved] }));
  const send = vi.fn<(value: string) => void>();
  await mount("a", send);

  const input = inputs()[index];
  input.value = prefix;
  input.dispatchEvent(new Event("input"));
  await nextTick();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
  await nextTick();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await nextTick();
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe(saved);

  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await nextTick();
  expect(send).toHaveBeenNthCalledWith(1, JSON.stringify({ type, [field]: [saved] }));

  await submit(input, "new-unlisted");
  expect(send).toHaveBeenNthCalledWith(2, JSON.stringify({ type, [field]: ["new-unlisted"] }));
});
