// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import enMessages from "@/i18n/locales/en";
import * as api from "@/lib/backend/api";
import RedisPubSubPanel from "./RedisPubSubPanel.vue";

vi.mock("@/lib/backend/api", () => ({ redisPubSubConnect: vi.fn(), redisPubSubPublish: vi.fn() }));

let app: App | undefined;

async function mount(connectionId: string) {
  app?.unmount();
  document.body.innerHTML = "<div></div>";
  const i18n = createI18n({ legacy: false, locale: "en", messages: { en: enMessages } });
  app = createApp({ render: () => h(RedisPubSubPanel, { connectionId, db: 0 }) }).use(i18n);
  app.mount(document.body.firstElementChild!);
  await nextTick();
}

const inputs = () => [...document.querySelectorAll("input")];
const offered = (input: HTMLInputElement) => [...document.getElementById(input.getAttribute("list")!)!.querySelectorAll("option")].map((option) => option.value);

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
  expect(offered(inputs()[0])).toEqual(["jobs", "News", "news"]);
  expect(offered(inputs()[2])).toEqual(["jobs", "News", "news"]);
  expect(offered(inputs()[1])).toEqual(["order:*"]);

  await mount("b");
  expect(offered(inputs()[0])).toEqual([]);
});

it("keeps the last 30 channels and leaves out one that could not be published to", async () => {
  await mount("a");
  for (let i = 1; i <= 31; i++) await publish(`c${i}`);
  await publish("c5");
  vi.mocked(api.redisPubSubPublish).mockRejectedValueOnce(new Error("refused"));
  await publish("broken");
  const channels = offered(inputs()[2]);
  expect(channels).toHaveLength(30);
  expect(channels.slice(0, 3)).toEqual(["c5", "c31", "c30"]);
  expect(channels[29]).toBe("c2");
});

it("starts empty when what is stored cannot be read", async () => {
  for (const stored of ["{", "[]", "null", '{"channel:a":[1,null]}', '{"channel:a":"x"}']) {
    localStorage.setItem("dbx-redis-channel-history", stored);
    await mount("a");
    expect(offered(inputs()[0])).toEqual([]);
  }
});
