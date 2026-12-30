// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { TooltipProvider } from "reka-ui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import { createI18n } from "vue-i18n";
import zhMessages from "@/i18n/locales/zh-CN";
import { clearRedisKeyBrowserState, restoreRedisKeyBrowserState, saveRedisKeyBrowserState } from "@/lib/tabs/redisKeyBrowserStateCache";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";
import RedisKeyBrowser from "./RedisKeyBrowser.vue";

vi.mock("vue-virtual-scroller", async (importOriginal) => {
  const original = await importOriginal<typeof import("vue-virtual-scroller")>();
  const { defineComponent, h } = await import("vue");
  const RecycleScroller = defineComponent({
    props: { items: { type: Array, default: () => [] } },
    setup(props, { slots, expose }) {
      // Fetch All publishes the same snapshot after restoring the first visible row.
      expose({ getScroll: () => ({ start: 0 }), findItemIndex: () => 0, scrollToItem: vi.fn() });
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

function mockScanPages(nextPage: (cursor: number) => { cursor: number; keys: string[]; type?: string }) {
  const previous = fetch;
  const cursors: number[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (!input.endsWith("/redis/scan-keys-batch")) return previous(input, init);
    const { cursor } = JSON.parse(String(init?.body));
    cursors.push(cursor);
    const page = nextPage(cursor);
    return Response.json({
      cursor: page.cursor,
      total_keys: cursor === 0 ? 10_000 : 0,
      keys: page.keys.map((name) => ({ key_display: name, key_raw: btoa(name), key_type: page.type ?? "hash", ttl: -1 })),
    });
  });
  return cursors;
}

it("continues through duplicate SCAN pages to the next unseen namespace", async () => {
  const cursors = mockScanPages((cursor) => {
    if (cursor === 0) return { cursor: 57, keys: ["order-other", "auth:user"] };
    if (cursor === 57) return { cursor: 89, keys: ["auth:user", "order-other"] };
    return { cursor: 0, keys: ["basicinfo:a", "basicinfo:b"] };
  });
  await openBrowser();
  const more = await waitElement<HTMLButtonElement>("[data-redis-load-more]");
  more.click();
  await waitElement('[data-redis-group*="basicinfo"]');
  expect(cursors).toEqual([0, 57, 89]);
  expect(host.querySelectorAll(rowSelector("order-other"))).toHaveLength(1);
  expect(more.disabled).toBe(true);
});

it("bounds duplicate-only continuations and resumes from the last cursor", async () => {
  const cursors = mockScanPages((cursor) => ({ cursor: cursor + 1, keys: ["order-other"] }));
  await openBrowser();
  const more = await waitElement<HTMLButtonElement>("[data-redis-load-more]");
  more.click();
  // The default 50,000 COUNT budget allows 50 iterations at COUNT 1,000,
  // in batches of 8. Each click must stop after seven calls.
  await vi.waitFor(() => expect(cursors).toHaveLength(8));
  await vi.waitFor(() => expect(more.disabled).toBe(false));
  more.click();
  await vi.waitFor(() => expect(cursors).toHaveLength(15));
  expect(cursors).toEqual(Array.from({ length: 15 }, (_, cursor) => cursor));
});

it("stops a repeating cluster cursor at the page budget without treating it as complete", async () => {
  const cursors = mockScanPages(() => ({ cursor: 73, keys: ["order-other", "order-other"] }));
  await openBrowser();
  const more = await waitElement<HTMLButtonElement>("[data-redis-load-more]");
  more.click();
  await vi.waitFor(() => expect(cursors).toEqual([0, 73, 73, 73, 73, 73, 73, 73]));
  await vi.waitFor(() => expect(more.disabled).toBe(false));
  expect(host.querySelectorAll(rowSelector("order-other"))).toHaveLength(1);
});

it("continues a type-filtered scan past known matches and repeated nonmatching keys", async () => {
  saveRedisKeyBrowserState(stateKey, { searchPattern: "", searchMode: "key", fuzzyKeySearch: false, noExpiryOnly: false, keyTypeFilter: "hash" });
  let batch = 0;
  const cursors = mockScanPages((cursor) => {
    if (cursor === 0) return { cursor: 73, keys: ["order-other"] };
    batch++;
    if (batch === 1) return { cursor: 73, keys: ["order-other"] };
    if (batch < 4) return { cursor: 73, keys: ["other-type", "other-type"], type: "set" };
    return { cursor: 0, keys: ["new-hash", "new-hash"] };
  });
  await openBrowser();
  const more = await waitElement<HTMLButtonElement>("[data-redis-load-more]");
  more.click();
  await waitElement(rowSelector("new-hash"));
  expect(cursors).toEqual([0, 73, 73, 73, 73]);
  expect(host.querySelectorAll(rowSelector("new-hash"))).toHaveLength(1);
  expect(host.querySelector(rowSelector("other-type"))).toBeNull();
  expect(more.disabled).toBe(true);
});

it("keeps the database total when the final typed page contains only known keys", async () => {
  saveRedisKeyBrowserState(stateKey, { searchPattern: "", searchMode: "key", fuzzyKeySearch: false, noExpiryOnly: false, keyTypeFilter: "hash" });
  const cursors = mockScanPages((cursor) => ({ cursor: cursor === 0 ? 73 : 0, keys: ["order-other"] }));
  await openBrowser();
  const updates = vi.spyOn(useConnectionStore(), "updateRedisDbKeyStats");
  const more = await waitElement<HTMLButtonElement>("[data-redis-load-more]");
  more.click();
  await vi.waitFor(() => expect(updates).toHaveBeenCalled());
  expect(cursors).toEqual([0, 73]);
  expect(updates).toHaveBeenLastCalledWith(connectionId, 0, { loaded: 1, total: undefined });
  expect(more.disabled).toBe(true);
});

const groupSelector = '[data-redis-group*="team"]';
function mockPatternScan() {
  const previous = fetch;
  const patterns: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (!input.endsWith("/redis/scan-keys-batch")) return previous(input, init);
    const { pattern } = JSON.parse(String(init?.body));
    patterns.push(pattern);
    const names = pattern === "*" ? ["team:blue", "team:red", "order-other"] : pattern === "team" ? [] : ["team:blue", "team:red"];
    return Response.json({ cursor: 0, total_keys: 3, keys: names.map((name) => ({ key_display: name, key_raw: btoa(name), key_type: "string", ttl: -1 })) });
  });
  return patterns;
}
it("does not flatten the old tree or collapse an expanded group while pasting an unsubmitted pattern", async () => {
  const patterns = mockPatternScan();
  await openBrowser();
  const group = await waitElement(groupSelector);
  group.parentElement!.parentElement!.click();
  await waitElement(rowSelector("team:blue"));
  const search = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  type(search, "team:*");
  await nextTick();
  expect(host.querySelector(groupSelector)).not.toBeNull();
  expect(host.querySelector(rowSelector("team:blue"))).not.toBeNull();
  expect(host.querySelector(rowSelector("order-other"))).not.toBeNull();
  expect(patterns).toEqual(["*"]);
  const submit = await waitElement<HTMLButtonElement>("[data-redis-submit-key-search]");
  submit.click();
  await waitElement(secondary);
  await waitElement(rowSelector("team:blue"));
  await vi.waitFor(() => expect(host.querySelector(groupSelector)).toBeNull());
  expect(host.querySelector(rowSelector("order-other"))).toBeNull();
  expect(host.querySelector(rowSelector("team:blue"))).not.toBeNull();
  expect(patterns).toEqual(["*", "team:*"]);
});

it("keeps the submitted list until Enter, distinguishes exact and fuzzy MATCH, and restores the tree on clear", async () => {
  const patterns = mockPatternScan();
  await openBrowser();
  const input = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  const enter = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  type(input, "team:*");
  await nextTick();
  enter();
  await waitElement(secondary);
  await waitElement(rowSelector("team:blue"));
  type(input, "");
  await nextTick();
  expect(host.querySelector(groupSelector)).toBeNull();
  expect(host.querySelector(rowSelector("team:blue"))).not.toBeNull();
  expect((await waitElement<HTMLButtonElement>("[data-redis-fetch-all]")).disabled).toBe(true);
  enter();
  await waitElement(groupSelector);
  type(input, "team");
  await nextTick();
  enter();
  await vi.waitFor(() => expect(patterns[patterns.length - 1]).toBe("team"));
  (await waitElement<HTMLButtonElement>(".redis-fuzzy-icon")).parentElement!.click();
  await waitElement(groupSelector);
  expect(patterns).toEqual(["*", "team:*", "*", "team", "*team*"]);
});

it("still projects an already-complete local snapshot immediately without another SCAN", async () => {
  const patterns = mockPatternScan();
  await openBrowser();
  const selector = "[data-redis-fetch-all]";
  (await waitElement<HTMLButtonElement>(selector)).click();
  await nextTick();
  await vi.waitFor(() => expect(patterns).toEqual(["*", "*"]));
  await waitElement(selector);
  const search = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  type(search, "team:*");
  await nextTick();
  await waitElement(rowSelector("team:red"));
  expect(host.querySelector(rowSelector("order-other"))).toBeNull();
  expect(host.querySelector(groupSelector)).toBeNull();
  type(search, "");
  await waitElement(groupSelector);
  expect(patterns).toEqual(["*", "*"]);
});

function pendingScanResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([" team:* ", "draft:*"])("retains a pending first page across the input %s", async (draft) => {
  await openBrowser();
  const response = pendingScanResponse();
  const previous = fetch;
  const patterns: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (!input.endsWith("/redis/scan-keys-batch")) return previous(input, init);
    patterns.push(JSON.parse(String(init?.body)).pattern);
    return response.promise;
  });
  const input = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  type(input, "team:*");
  await nextTick();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(patterns).toEqual(["team:*"]));
  type(input, draft);
  await nextTick();
  type(input, "team:*");
  await nextTick();
  response.resolve(Response.json({ cursor: 0, total_keys: 1, keys: [{ key_display: "team:red", key_raw: btoa("team:red"), key_type: "string", ttl: -1 }] }));
  await waitElement(rowSelector("team:red"));
  expect(patterns).toEqual(["team:*"]);
});

it("discards the late first page if the new draft was submitted", async () => {
  await openBrowser();
  const first = pendingScanResponse();
  const previous = fetch;
  const patterns: string[] = [];
  const page = (name: string) => Response.json({ cursor: 0, total_keys: 1, keys: [{ key_display: name, key_raw: btoa(name), key_type: "string", ttl: -1 }] });
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (!input.endsWith("/redis/scan-keys-batch")) return previous(input, init);
    patterns.push(JSON.parse(String(init?.body)).pattern);
    return patterns.length === 1 ? first.promise : page("new:1");
  });
  const input = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  for (const pattern of ["old:*", "new:*"]) {
    type(input, pattern);
    await nextTick();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(patterns).toContain(pattern));
  }
  await waitElement(rowSelector("new:1"));
  first.resolve(page("old:1"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.querySelector(rowSelector("new:1"))).not.toBeNull();
  expect(host.querySelector(rowSelector("old:1"))).toBeNull();
});

it("preserves the current selection when history reapplies the submitted pattern", async () => {
  mockScanPages(() => ({ cursor: 0, keys: ["order-other", "team:red", "team:blue"] }));
  await openBrowser();
  const search = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  type(search, "team:*");
  await nextTick();
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await waitElement(secondary);
  const row = await waitElement(rowSelector("team:red"));
  const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  checkbox.click();
  await nextTick();
  expect(checkbox.checked).toBe(true);
  (await waitElement<HTMLButtonElement>("[data-redis-search-history-toggle]")).click();
  (await waitElement("[data-redis-search-history-item]")).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await nextTick();
  expect(checkbox.checked).toBe(true);
});

it("does not resume an old cursor with a draft from the history menu", async () => {
  let initial = true;
  const cursors = mockScanPages((cursor) => ({ cursor: !initial && cursor === 0 ? 91 : 0, keys: ["order-other", "team:red", "team:blue"] }));
  await openBrowser();
  const search = await waitElement<HTMLInputElement>("[data-redis-search-input]");
  const enter = () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  type(search, "team:*");
  await nextTick();
  enter();
  await waitElement(secondary);
  await waitElement(rowSelector("team:red"));
  initial = false;
  type(search, "");
  await nextTick();
  enter();
  await waitElement(groupSelector);
  const more = await waitElement<HTMLButtonElement>("[data-redis-load-more]");
  expect(more.disabled).toBe(false);
  (await waitElement<HTMLButtonElement>("[data-redis-search-history-toggle]")).click();
  (await waitElement("[data-redis-search-history-item]")).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await nextTick();
  expect(search.value).toBe("team:*");
  expect(more.disabled).toBe(true);
  expect(more.textContent).toContain(zh.redis.fetchMoreKeys);
  const selectAll = new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true });
  (await waitElement(".redis-key-pane")).dispatchEvent(selectAll);
  expect(selectAll.defaultPrevented).toBe(false);
  expect(cursors).toEqual([0, 0, 0]);
  expect(host.querySelector(groupSelector)).not.toBeNull();

  type(search, "");
  await nextTick();
  expect(more.disabled).toBe(false);
  more.click();
  await vi.waitFor(() => expect(cursors).toEqual([0, 0, 0, 91]));
});
