// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import zhMessages from "@/i18n/locales/zh-CN";
import { clearRedisKeyBrowserState, restoreRedisKeyBrowserState } from "@/lib/tabs/redisKeyBrowserStateCache";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import RedisKeyBrowser from "./RedisKeyBrowser.vue";

vi.mock("vue-virtual-scroller", async (importOriginal) => {
  const original = await importOriginal<typeof import("vue-virtual-scroller")>();
  const { defineComponent, h } = await import("vue");
  const RecycleScroller = defineComponent({
    props: { items: { type: Array, default: () => [] } },
    setup(props, { slots }) {
      return () =>
        h(
          "div",
          props.items.map((item, index) => slots.default?.({ item, index, active: true })),
        );
    },
  });
  return { ...original, RecycleScroller };
});

vi.mock("@/components/redis/RedisJsonEditor.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { modelValue: String, readOnly: Boolean },
      emits: ["update:modelValue"],
      setup(props, { emit }) {
        return () =>
          h("textarea", {
            value: props.modelValue,
            readOnly: props.readOnly,
            onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLTextAreaElement).value),
          });
      },
    }),
  };
});

const zh = zhMessages as { redis: Record<string, string>; common: Record<string, string> };
const stateKey = "redis-result-filter";
const connectionId = "temporary-redis";
const examples = [
  { name: "order-string", type: "string", ttl: -1 },
  { name: "order-hash", type: "hash", ttl: -1 },
  { name: "order-other", type: "string", ttl: 3600 },
];
const blob = (value: string) => ({ raw_base64: btoa(value), encoding: "utf8" });
const rowSelector = (name: string) => '[data-redis-key-raw="' + btoa(name) + '"]';
const secondary = "[data-redis-result-key-filter]";
const detail = "[data-redis-value-viewer]";
const member = "[data-redis-member-detail]";
let app: App | undefined;
let host: HTMLDivElement;

async function waitElement<T extends HTMLElement>(selector: string): Promise<T> {
  return vi.waitFor(() => {
    const element = document.querySelector<T>(selector);
    expect(element, selector).not.toBeNull();
    return element!;
  });
}

function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openBrowser() {
  const pinia = createPinia();
  const connections = useConnectionStore(pinia);
  connections.connections = [{ id: connectionId, name: "Temporary Redis", db_type: "redis", host: "localhost", port: 0 } as ConnectionConfig];
  connections.ensureConnected = vi.fn(async () => undefined);
  app = createApp({
    render: () => h(TooltipProvider, {}, { default: () => h(RedisKeyBrowser, { connectionId, db: 0, stateKey, blockDangerousRedisCommands: true }) }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zh }, missingWarn: false, fallbackWarn: false }));
  // Keep the first lazy HTTP module load outside the DOM assertion's timeout.
  await import("@/lib/backend/http");
  app.mount(host);
  await waitElement(rowSelector("order-other"));
}

async function searchOrders() {
  const search = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  type(search, "order-*");
  await nextTick();
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitElement(secondary);
}

async function editHashMember() {
  (await waitElement(detail + " [data-redis-value-row]")).click();
  await waitElement(member);
  const edit = [...document.querySelectorAll<HTMLButtonElement>(member + " button")].find((button) => button.textContent?.trim() === zh.redis.editMember);
  expect(edit).toBeDefined();
  edit!.click();
  return waitElement<HTMLTextAreaElement>(member + " textarea:not([readonly])");
}

beforeEach(() => {
  clearRedisKeyBrowserState(stateKey);
  host = document.createElement("div");
  document.body.append(host);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input, "http://localhost").pathname;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (/\/redis\/scan-keys(?:-batch)?$/.test(path)) {
        return Response.json({ cursor: 0, keys: examples.map(({ name, type, ttl }) => ({ key_display: name, key_raw: btoa(name), key_type: type, ttl })), total_keys: examples.length });
      }
      if (path.endsWith("/redis/get-value")) {
        const key = examples.find((item) => btoa(item.name) === body.keyRaw)!;
        return Response.json({
          key_display: key.name,
          key_raw: body.keyRaw,
          redis_type: key.type,
          ttl: key.ttl,
          data: key.type === "hash" ? { kind: "hash", items: [{ field: blob("region"), value: blob("original") }], total: 1 } : { kind: "string", content: blob("original") },
        });
      }
      return Response.json([]);
    }),
  );
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  host.remove();
  clearRedisKeyBrowserState(stateKey);
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each(["string", "hash"] as const)("keeps a %s draft when the result filter hides its key", async (kind) => {
  await openBrowser();
  await searchOrders();
  const key = rowSelector("order-" + kind);
  (await waitElement(key)).click();
  const editor = kind === "hash" ? await editHashMember() : await waitElement<HTMLTextAreaElement>(detail + " textarea:not([readonly])");
  type(editor, "unsaved draft");
  if (kind === "hash") {
    const dialog = await waitElement(member);
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(member)).toBeNull());
  }

  (await waitElement("[data-redis-select-loaded-toggle]")).click();
  await waitElement("[data-redis-batch-delete]");
  const filter = await waitElement<HTMLInputElement>(secondary);
  type(filter, "other");
  await vi.waitFor(() => expect(host.querySelector(key)).toBeNull());
  expect(host.querySelector(detail)?.textContent).toContain("order-" + kind);
  expect(host.querySelector("[data-redis-batch-delete]")).toBeNull();

  (await waitElement("[data-redis-select-loaded-toggle]")).click();
  const selected = await waitElement("[data-redis-batch-delete]");
  expect(selected.textContent?.trim()).toBe("1");

  type(filter, "");
  await waitElement(key);
  const restored = kind === "hash" ? await editHashMember() : await waitElement<HTMLTextAreaElement>(detail + " textarea:not([readonly])");
  expect(restored.value).toBe("unsaved draft");
});

it("restores the filter for the same submitted search when the tab remounts", async () => {
  await openBrowser();
  await searchOrders();
  type(await waitElement<HTMLInputElement>(secondary), "other");
  await vi.waitFor(() => expect(restoreRedisKeyBrowserState(stateKey)?.resultKeyFilter).toBe("other"));
  app?.unmount();
  app = undefined;
  await openBrowser();
  expect((await waitElement<HTMLInputElement>(secondary)).value).toBe("other");
  expect(host.querySelector(rowSelector("order-string"))).toBeNull();

  type(await waitElement<HTMLInputElement>("[data-redis-search-input]"), "new-*");
  await nextTick();
  expect(restoreRedisKeyBrowserState(stateKey)?.resultKeyFilter).toBeUndefined();
});

it("explains when a metadata filter hides a key matched by the result filter", async () => {
  await openBrowser();
  await searchOrders();
  type(await waitElement<HTMLInputElement>(secondary), "other");
  (await waitElement("[data-redis-no-expiry-filter]")).click();
  await vi.waitFor(() => expect(host.textContent).toContain(zh.redis.noExpiryKeysEmpty));

  type(await waitElement<HTMLInputElement>(secondary), "missing");
  await vi.waitFor(() => expect(host.textContent).toContain(zh.redis.noMatchingLoadedKeys));
});
