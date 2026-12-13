// @vitest-environment happy-dom

import { createApp, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RedisKeyInfo } from "@/lib/backend/api";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";

const mocks = vi.hoisted(() => ({
  redisScanKeysBatch: vi.fn(),
  redisScanValues: vi.fn(),
  redisGetValue: vi.fn(),
  redisSetString: vi.fn(),
  redisJsonSet: vi.fn(),
  redisHashSet: vi.fn(),
  redisListPush: vi.fn(),
  redisSetAdd: vi.fn(),
  redisZadd: vi.fn(),
  redisStreamAdd: vi.fn(),
  redisSetTtl: vi.fn(),
  redisSetExpireAt: vi.fn(),
  redisSetKeysTtl: vi.fn(),
  redisSetKeysExpireAt: vi.fn(),
  redisCheckJsonModule: vi.fn(),
  redisDeleteKey: vi.fn(),
  redisDeleteKeys: vi.fn(),
  redisDeleteKeysByPattern: vi.fn(),
  redisExecuteCommand: vi.fn(),
  saveHistory: vi.fn(),
  toast: vi.fn(),
  copyToClipboard: vi.fn(),
  updateRedisDbKeyStats: vi.fn(),
  listRedisCompletionCommandDocs: vi.fn(),
  listRedisCompletionKeys: vi.fn(),
  readOnly: false,
  redisScanPageSize: 100,
}));

vi.mock("@/lib/backend/api", () => ({
  redisScanKeysBatch: mocks.redisScanKeysBatch,
  redisScanValues: mocks.redisScanValues,
  redisGetValue: mocks.redisGetValue,
  redisSetString: mocks.redisSetString,
  redisJsonSet: mocks.redisJsonSet,
  redisHashSet: mocks.redisHashSet,
  redisListPush: mocks.redisListPush,
  redisSetAdd: mocks.redisSetAdd,
  redisZadd: mocks.redisZadd,
  redisStreamAdd: mocks.redisStreamAdd,
  redisSetTtl: mocks.redisSetTtl,
  redisSetExpireAt: mocks.redisSetExpireAt,
  redisSetKeysTtl: mocks.redisSetKeysTtl,
  redisSetKeysExpireAt: mocks.redisSetKeysExpireAt,
  redisCheckJsonModule: mocks.redisCheckJsonModule,
  redisDeleteKey: mocks.redisDeleteKey,
  redisDeleteKeys: mocks.redisDeleteKeys,
  redisDeleteKeysByPattern: mocks.redisDeleteKeysByPattern,
  redisExecuteCommand: mocks.redisExecuteCommand,
  saveHistory: mocks.saveHistory,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: () => ({
      name: "Redis",
      read_only: mocks.readOnly,
      redis_key_separator: ":",
      redis_scan_page_size: mocks.redisScanPageSize,
    }),
    updateRedisDbKeyStats: mocks.updateRedisDbKeyStats,
    listRedisCompletionCommandDocs: mocks.listRedisCompletionCommandDocs,
    listRedisCompletionKeys: mocks.listRedisCompletionKeys,
    invalidateCompletionCache: vi.fn(),
    refreshRedisDbKeyCounts: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      infiniteScroll: false,
      queryResultMaxRowsEnabled: true,
      queryResultMaxRows: 5000,
    },
  }),
}));

vi.mock("@/composables/useEditorFontFamilyStyle", () => ({
  useEditorFontFamilyStyle: () => ({}),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("@/lib/common/clipboard", () => ({
  copyToClipboard: mocks.copyToClipboard,
}));

vi.mock("@/components/ui/button", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Button: defineComponent({
      inheritAttrs: false,
      props: { disabled: Boolean },
      setup(props, { attrs, slots }) {
        return () => h("button", { ...attrs, disabled: props.disabled }, slots.default?.());
      },
    }),
  };
});

vi.mock("@/components/ui/input", async () => {
  const { defineComponent, h, mergeProps } = await import("vue");
  return {
    Input: defineComponent({
      inheritAttrs: false,
      props: { modelValue: String, disabled: Boolean },
      emits: ["update:modelValue"],
      setup(props, { attrs, emit }) {
        return () =>
          h(
            "input",
            mergeProps(attrs, {
              value: props.modelValue ?? "",
              disabled: props.disabled,
              onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLInputElement).value),
            }),
          );
      },
    }),
  };
});

vi.mock("@/components/ui/badge", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    Badge: defineComponent({
      setup:
        (_, { attrs, slots }) =>
        () =>
          h("span", attrs, slots.default?.()),
    }),
  };
});

vi.mock("@/components/ui/dialog", async () => {
  const { defineComponent, h } = await import("vue");
  const slotContainer = defineComponent({
    setup:
      (_, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return {
    Dialog: defineComponent({
      props: { open: Boolean },
      setup(props, { slots }) {
        return () => (props.open ? h("div", { "data-test-dialog": "" }, slots.default?.()) : null);
      },
    }),
    DialogContent: slotContainer,
    DialogFooter: slotContainer,
    DialogHeader: slotContainer,
    DialogTitle: slotContainer,
  };
});

vi.mock("@/components/ui/select", async () => {
  const { defineComponent, h } = await import("vue");
  const slotContainer = defineComponent({
    setup:
      (_, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return {
    Select: slotContainer,
    SelectContent: slotContainer,
    SelectItem: defineComponent({
      props: { value: String },
      setup(props, { slots }) {
        return () => h("button", { type: "button", "data-test-select-value": props.value }, slots.default?.());
      },
    }),
    SelectTrigger: slotContainer,
    SelectValue: slotContainer,
  };
});

vi.mock("@/components/ui/option-help-panel", async () => {
  const { defineComponent, h } = await import("vue");
  return { OptionHelpPanel: defineComponent({ setup: () => () => h("div") }) };
});

vi.mock("@/components/ui/tabs", async () => {
  const { defineComponent, h } = await import("vue");
  const slotContainer = defineComponent({
    setup:
      (_, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return { Tabs: slotContainer, TabsContent: slotContainer, TabsList: slotContainer, TabsTrigger: slotContainer };
});

vi.mock("@/components/ui/switch", async () => {
  const { defineComponent, h } = await import("vue");
  return { Switch: defineComponent({ setup: () => () => h("button", { type: "button" }) }) };
});

vi.mock("@/components/ui/date-time-picker/DateTimePicker.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ setup: () => () => h("div") }) };
});

vi.mock("@/components/ui/CustomContextMenu.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      setup(_, { slots }) {
        return () => h("div", slots.default?.({ onContextMenu: () => undefined }));
      },
    }),
  };
});

vi.mock("@/components/editor/DangerConfirmDialog.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { open: Boolean, loading: Boolean, detailsText: String, sql: String },
      emits: ["confirm"],
      setup(props, { emit }) {
        return () => (props.open ? h("div", { "data-test-danger-dialog": "" }, [h("div", { "data-test-danger-details": "" }, props.detailsText), h("button", { type: "button", "data-test-danger-confirm": "", onClick: () => emit("confirm") }, "Confirm")]) : null);
      },
    }),
  };
});

vi.mock("../RedisValueViewer.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ setup: () => () => h("div") }) };
});

vi.mock("../RedisPubSubPanel.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ setup: () => () => h("div") }) };
});

vi.mock("../RedisSlowlogPanel.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ setup: () => () => h("div") }) };
});

vi.mock("vue-virtual-scroller", async () => {
  const { defineComponent, h, shallowRef, watch } = await import("vue");
  return {
    RecycleScroller: defineComponent({
      inheritAttrs: false,
      props: { items: { type: Array, default: () => [] } },
      setup(props, { attrs, slots, expose }) {
        const renderedItems = shallowRef<unknown[]>([]);
        const bindVisibleItems = () => {
          renderedItems.value = props.items.slice(0, 50);
        };
        watch(() => props.items, bindVisibleItems, { immediate: true });
        expose({
          updateVisibleItems: () => bindVisibleItems(),
          getScroll: () => ({ start: 0, end: 1500 }),
          findItemIndex: () => 0,
          scrollToItem: () => undefined,
        });
        return () =>
          h(
            "div",
            attrs,
            renderedItems.value.map((item) => slots.default?.({ item })),
          );
      },
    }),
  };
});

vi.mock("splitpanes", async () => {
  const { defineComponent, h } = await import("vue");
  const slotContainer = defineComponent({
    setup:
      (_, { attrs, slots }) =>
      () =>
        h("div", attrs, slots.default?.()),
  });
  return { Splitpanes: slotContainer, Pane: slotContainer };
});

import RedisKeyBrowser from "../RedisKeyBrowser.vue";

const mountedApps: Array<{ unmount: () => void; host: HTMLElement }> = [];

const testMessages = {
  en: {
    connection: {
      readOnlyBadge: "Read-only",
    },
    redis: {
      selectAllLoaded: "Select all",
      selectAllLoadedTitle: "Select all keys (Ctrl/Cmd+A)",
      selectAllMatched: "Select all matches ({count})",
      selectAllLoadedMatches: "Select loaded ({count})",
      selectAllLoadedMatchesTitle: "Select only the {count} currently loaded matching keys",
      selectedKeyCount: "{selected} / {total} selected",
      selectedLoadedKeyCount: "{selected} / {loaded} loaded",
      scanAndSelectAll: "Scan all",
      scanAndSelectAllTitle: "Scan remaining unloaded keys and select all",
      unloadedKeysHint: "More unloaded",
      copySelectedKeys: "Copy selected key names",
      deselectAll: "Clear",
      batchExpiry: "Set expiry",
      fuzzyMatch: "Fuzzy",
      fuzzyMatchTitle: "Fuzzy match",
      noExpiryOnly: "No expiry only",
      fetchMoreKeys: "Fetch more",
      fetchAllKeys: "Fetch all",
      selectedKeys: "Selected keys",
      deleteLoadedSearchKeysDetails: "{target}\n{count} loaded matching keys",
      copied: "Copied",
    },
  },
};

function makeKey(keyDisplay: string, options: { keyType?: string; ttl?: number } = {}): RedisKeyInfo {
  return {
    key_display: keyDisplay,
    key_raw: btoa(keyDisplay),
    key_type: options.keyType ?? "string",
    ttl: options.ttl ?? -1,
    size: 0,
    value_preview: "",
  };
}

function mountBrowser(options: { withPinia?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(RedisKeyBrowser, { connectionId: "connection", db: 0, blockDangerousRedisCommands: false });
  const pinia = options.withPinia ? createPinia() : null;
  if (pinia) app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: testMessages, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  mountedApps.push({ unmount: () => app.unmount(), host });
  return { host, pinia };
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await Promise.resolve();
  }
}

async function submitSearch(host: HTMLElement, query: string) {
  const input = host.querySelector<HTMLInputElement>("[data-redis-search-input]")!;
  input.value = query;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
}

function groupCheckbox(host: HTMLElement, segments: string[]): HTMLInputElement {
  const checkbox = host.querySelector<HTMLInputElement>(`[data-redis-group='group:0:${JSON.stringify(segments)}']`);
  expect(checkbox, `group checkbox ${segments.join(":")}`).not.toBeNull();
  return checkbox!;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readOnly = false;
  mocks.redisScanPageSize = 100;
  mocks.redisScanKeysBatch.mockResolvedValue({ cursor: 0, keys: [], total_keys: 0 });
  mocks.redisScanValues.mockResolvedValue({ cursor: 0, keys: [], total_keys: 0 });
  mocks.redisDeleteKeys.mockResolvedValue(0);
  mocks.copyToClipboard.mockResolvedValue(undefined);
});

afterEach(() => {
  for (const { unmount, host } of mountedApps.splice(0)) {
    unmount();
    host.remove();
  }
});

describe("RedisKeyBrowser fuzzy search select-all (#16815)", () => {
  it("hides the contextual selection bar during unfiltered browsing and unsubmitted search drafts", async () => {
    mocks.redisScanKeysBatch.mockResolvedValue({ cursor: 0, keys: [makeKey("user:1"), makeKey("order:1")], total_keys: 2 });
    const { host } = mountBrowser();
    await settle();

    expect(host.querySelector("[data-redis-selection-bar]")).toBeNull();
    expect(host.querySelectorAll("[data-redis-select-all]")).toHaveLength(1);

    // Editing the search input without pressing Enter must not mislabel the old rows as matched.
    host.querySelector<HTMLButtonElement>('button[title="Fuzzy match"]')!.click();
    await settle();
    const input = host.querySelector<HTMLInputElement>("[data-redis-search-input]")!;
    input.value = "order";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();

    expect(host.querySelector("[data-redis-selection-bar]")).toBeNull();
  });

  it("toggles select-all, mixed state, deselect-all, and batch delete after fuzzy search", async () => {
    const allKeys = [makeKey("user:1"), makeKey("order:pending"), makeKey("order:paid"), makeKey("cache:order:1")];
    const matchedKeys = allKeys.slice(1);
    mocks.redisScanKeysBatch.mockImplementation((_connectionId: string, _db: number, _cursor: number, pattern: string) => {
      if (pattern === "*order*") return Promise.resolve({ cursor: 0, keys: matchedKeys, total_keys: matchedKeys.length });
      return Promise.resolve({ cursor: 0, keys: allKeys, total_keys: allKeys.length });
    });
    mocks.redisDeleteKeys.mockResolvedValue(matchedKeys.length);

    const { host } = mountBrowser();
    await settle();

    host.querySelector<HTMLButtonElement>('button[title="Fuzzy match"]')!.click();
    await settle();
    await submitSearch(host, "order");

    const bar = host.querySelector<HTMLElement>("[data-redis-selection-bar]");
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("Select all matches (3)");
    expect(host.querySelectorAll("[data-redis-select-all]")).toHaveLength(1);

    const toggle = host.querySelector<HTMLButtonElement>("[data-redis-select-loaded-toggle]")!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    // Select all matched keys across both collapsed folders in one click.
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(bar!.textContent).toContain("3 / 3 selected");
    expect(host.querySelector("[data-redis-select-all]")).toBeNull();
    expect(groupCheckbox(host, ["order"]).checked).toBe(true);
    expect(groupCheckbox(host, ["cache"]).checked).toBe(true);
    expect(host.querySelector("[data-redis-batch-delete]")?.textContent).toContain("3");

    // Expand one folder and uncheck one leaf -> tri-state becomes mixed.
    groupCheckbox(host, ["order"]).closest<HTMLElement>("div.cursor-pointer")!.click();
    await settle();
    host.querySelector<HTMLInputElement>(`[data-redis-leaf='${btoa("order:pending")}']`)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("mixed");
    expect(bar!.textContent).toContain("2 / 3 selected");

    // Clicking mixed selects all remaining matched keys again.
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(bar!.textContent).toContain("3 / 3 selected");

    // Clicking checked clears all selected keys.
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("[data-redis-batch-delete]")).toBeNull();

    // Select all and batch delete removes only the 3 matched keys.
    toggle.click();
    await settle();
    host.querySelector<HTMLButtonElement>("[data-redis-batch-delete]")!.click();
    await settle();
    expect(host.querySelector("[data-test-danger-details]")?.textContent).toContain("3 loaded matching keys");
    host.querySelector<HTMLButtonElement>("[data-test-danger-confirm]")!.click();
    await settle();

    expect(mocks.redisDeleteKeys).toHaveBeenCalledTimes(1);
    expect(new Set(mocks.redisDeleteKeys.mock.calls[0]?.[2])).toEqual(new Set(matchedKeys.map((key) => key.key_raw)));
  });

  it("selects only currently loaded fuzzy matches without full SCAN when hasMore is true, and transitions to mixed after loadMore", async () => {
    const page1 = [makeKey("order:1"), makeKey("cache:order:2")];
    const page2 = [makeKey("order:3")];
    // Size page 1 to page1.length so key search stops with hasMore=true instead of accumulating page 2 (#16818).
    mocks.redisScanPageSize = page1.length;
    mocks.redisScanKeysBatch.mockImplementation((_connectionId: string, _db: number, cursor: number, pattern: string) => {
      if (pattern === "*order*") {
        if (cursor === 0) return Promise.resolve({ cursor: 7, keys: page1, total_keys: 500 });
        return Promise.resolve({ cursor: 0, keys: page2, total_keys: 0 });
      }
      return Promise.resolve({ cursor: 0, keys: [], total_keys: 0 });
    });

    const { host } = mountBrowser();
    await settle();

    host.querySelector<HTMLButtonElement>('button[title="Fuzzy match"]')!.click();
    await settle();
    await submitSearch(host, "order");

    const scansBeforeSelect = mocks.redisScanKeysBatch.mock.calls.length;
    const bar = host.querySelector<HTMLElement>("[data-redis-selection-bar]")!;
    expect(bar.textContent).toContain("Select loaded (2)");
    expect(bar.textContent).toContain("More unloaded");
    expect(bar.querySelector("[data-redis-select-all]")?.textContent).toContain("Scan all");

    // Clicking the loaded-matches toggle must select the 2 loaded keys immediately with zero extra SCAN calls.
    const toggle = host.querySelector<HTMLButtonElement>("[data-redis-select-loaded-toggle]")!;
    toggle.click();
    await settle();
    expect(mocks.redisScanKeysBatch).toHaveBeenCalledTimes(scansBeforeSelect);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(bar.textContent).toContain("2 / 2 loaded");
    expect(host.querySelector("[data-redis-batch-delete]")?.textContent).toContain("2");

    // Loading another page keeps the earlier 2 checked and turns the header checkbox mixed.
    host.querySelector<HTMLButtonElement>("[data-redis-load-more]")!.click();
    await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("mixed");
    expect(bar.textContent).toContain("2 / 3 selected");
    expect(bar.textContent).not.toContain("Scan all");

    // Explicit Scan all when hasMore is true scans remaining pages and selects all matched keys.
    await submitSearch(host, "order");
    host.querySelector<HTMLButtonElement>("[data-redis-select-all]")!.click();
    await vi.waitFor(() => expect(host.querySelector("[data-redis-batch-delete]")?.textContent).toContain("3"));
    expect(host.querySelector("[data-redis-select-all]")).toBeNull();
  });

  it("keeps select-loaded behavior when a sparse fuzzy search stops at the bounded SCAN budget with hasMore true", async () => {
    mocks.redisScanPageSize = 1_000;
    const first = makeKey("order:1");
    const second = makeKey("cache:order:2");
    const third = makeKey("order:3");
    let searchCall = 0;
    mocks.redisScanKeysBatch.mockImplementation((_connectionId: string, _db: number, _cursor: number, pattern: string) => {
      if (pattern !== "*order*") return Promise.resolve({ cursor: 0, keys: [], total_keys: 0 });
      searchCall += 1;
      if (searchCall === 1) return Promise.resolve({ cursor: 1, keys: [first], total_keys: 5_000_000 });
      if (searchCall === 50) return Promise.resolve({ cursor: 50, keys: [second], total_keys: 0 });
      if (searchCall === 126) return Promise.resolve({ cursor: 0, keys: [third], total_keys: 0 });
      return Promise.resolve({ cursor: searchCall, keys: [], total_keys: 0 });
    });

    const { host } = mountBrowser();
    await settle();

    host.querySelector<HTMLButtonElement>('button[title="Fuzzy match"]')!.click();
    await settle();
    await submitSearch(host, "order");
    await vi.waitFor(() => expect(searchCall).toBe(125));
    await settle();

    const scansBeforeSelect = mocks.redisScanKeysBatch.mock.calls.length;
    const bar = host.querySelector<HTMLElement>("[data-redis-selection-bar]")!;
    expect(bar.textContent).toContain("Select loaded (2)");
    expect(bar.textContent).toContain("More unloaded");
    expect(bar.querySelector("[data-redis-select-all]")?.textContent).toContain("Scan all");

    const toggle = host.querySelector<HTMLButtonElement>("[data-redis-select-loaded-toggle]")!;
    toggle.click();
    await settle();
    expect(mocks.redisScanKeysBatch).toHaveBeenCalledTimes(scansBeforeSelect);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(bar.textContent).toContain("2 / 2 loaded");

    host.querySelector<HTMLButtonElement>("[data-redis-load-more]")!.click();
    await vi.waitFor(() => expect(searchCall).toBe(126));
    await settle();
    expect(mocks.redisScanKeysBatch.mock.calls[scansBeforeSelect]?.[2]).toBe(125);
    expect(toggle.getAttribute("aria-checked")).toBe("mixed");
    expect(bar.textContent).toContain("2 / 3 selected");
    expect(bar.textContent).not.toContain("Scan all");
  });

  it("keeps filtered tree folder checkboxes synced during local fuzzy search after Fetch All", async () => {
    const keys = [makeKey("user:a"), makeKey("user:b"), makeKey("order:1")];
    mocks.redisScanKeysBatch.mockResolvedValue({ cursor: 0, keys, total_keys: keys.length });

    const { host } = mountBrowser();
    await settle();

    host.querySelector<HTMLButtonElement>("[data-redis-fetch-all]")!.click();
    await settle();

    // First run a flat non-fuzzy search (which clears treeIndex), then switch to fuzzy search on the cached snapshot.
    await submitSearch(host, "user*");
    const input = host.querySelector<HTMLInputElement>("[data-redis-search-input]")!;
    input.value = "user";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    host.querySelector<HTMLButtonElement>('button[title="Fuzzy match"]')!.click();
    await settle();

    const toggle = host.querySelector<HTMLButtonElement>("[data-redis-select-loaded-toggle]")!;
    toggle.click();
    await settle();

    expect(host.querySelector("[data-redis-batch-delete]")?.textContent).toContain("2");
    expect(groupCheckbox(host, ["user"]).checked).toBe(true);
    expect(groupCheckbox(host, ["user"]).indeterminate).toBe(false);
  });

  it("restricts selection and batch delete strictly to visible keys when no-expiry filter is active", async () => {
    const persistent = makeKey("session:keep", { ttl: -1 });
    const expiring = makeKey("session:temp", { ttl: 300 });
    mocks.redisScanKeysBatch.mockResolvedValue({ cursor: 0, keys: [persistent, expiring], total_keys: 2 });
    mocks.redisDeleteKeys.mockResolvedValue(1);

    const { host } = mountBrowser();
    await settle();

    host.querySelector<HTMLButtonElement>("[data-redis-no-expiry-filter]")!.click();
    await settle();

    const bar = host.querySelector<HTMLElement>("[data-redis-selection-bar]")!;
    expect(bar.textContent).toContain("Select all matches (1)");

    host.querySelector<HTMLButtonElement>("[data-redis-select-loaded-toggle]")!.click();
    await settle();
    expect(host.querySelector("[data-redis-batch-delete]")?.textContent).toContain("1");
    expect(groupCheckbox(host, ["session"]).checked).toBe(true);
    expect(groupCheckbox(host, ["session"]).indeterminate).toBe(false);

    host.querySelector<HTMLButtonElement>("[data-redis-batch-delete]")!.click();
    await settle();
    host.querySelector<HTMLButtonElement>("[data-test-danger-confirm]")!.click();
    await settle();

    expect(mocks.redisDeleteKeys).toHaveBeenCalledWith("connection", 0, [persistent.key_raw]);
    // Once no loaded key matches no-expiry, neither the selection bar nor select-all should appear.
    expect(host.querySelector("[data-redis-selection-bar]")).toBeNull();
    expect(host.querySelector("[data-redis-select-all]")).toBeNull();
  });

  it("gates destructive batch actions on read-only connections while still allowing selection and copying key names", async () => {
    mocks.readOnly = true;
    const matched = [makeKey("cache:order:1"), makeKey("order:2")];
    mocks.redisScanKeysBatch.mockResolvedValue({ cursor: 0, keys: matched, total_keys: matched.length });

    const { host, pinia } = mountBrowser({ withPinia: true });
    await settle();

    host.querySelector<HTMLButtonElement>('button[title="Fuzzy match"]')!.click();
    await settle();
    await submitSearch(host, "order");

    host.querySelector<HTMLButtonElement>("[data-redis-select-loaded-toggle]")!.click();
    await settle();

    const batchDelete = host.querySelector<HTMLButtonElement>("[data-redis-batch-delete]")!;
    const batchExpiry = host.querySelector<HTMLButtonElement>("[data-redis-batch-expiry]")!;
    const copySelected = host.querySelector<HTMLButtonElement>("[data-redis-copy-selected]")!;
    expect(batchDelete.disabled).toBe(true);
    expect(batchExpiry.disabled).toBe(true);
    expect(batchDelete.title).toBe("Read-only");
    expect(batchExpiry.title).toBe("Read-only");
    expect(copySelected.disabled).toBe(false);

    // Safe copy action exports display names (never raw base64) even in read-only mode.
    copySelected.click();
    await settle();
    expect(mocks.copyToClipboard).toHaveBeenCalledWith("cache:order:1\norder:2");

    // Temporary write unlock re-enables batch mutation actions reactively.
    const unlockStore = useReadOnlyUnlockStore(pinia!);
    unlockStore.rememberWindow("connection", 60_000);
    await settle();
    expect(batchDelete.disabled).toBe(false);
    expect(batchExpiry.disabled).toBe(false);
    unlockStore.rememberWindow("connection", 0);
  });
});
