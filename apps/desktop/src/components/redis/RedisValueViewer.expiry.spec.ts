// @vitest-environment happy-dom

import { createApp, defineComponent, h, KeepAlive, nextTick, ref } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarDateTimeToUnixSeconds, parseLocalDateTime } from "@/components/ui/date-time-picker/dateTimePicker";

const mocks = vi.hoisted(() => ({
  redisGetValue: vi.fn(),
  redisGetTtl: vi.fn(),
  redisSetTtl: vi.fn(),
  redisSetExpireAt: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  redisGetValue: mocks.redisGetValue,
  redisGetTtl: mocks.redisGetTtl,
  redisSetTtl: mocks.redisSetTtl,
  redisSetExpireAt: mocks.redisSetExpireAt,
}));

vi.mock("@/composables/useEditorFontFamilyStyle", () => ({
  useEditorFontFamilyStyle: () => ({}),
}));

vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ toast: mocks.toast }),
}));

vi.mock("@/lib/common/shikiJsonHighlighter", () => ({
  createShikiJsonHighlighter: vi.fn().mockResolvedValue(() => ""),
}));

// Exercise the viewer's draft binding without mounting CodeMirror and its stores.
vi.mock("@/components/redis/RedisJsonEditor.vue", async () => {
  const { defineComponent, h, onMounted, ref } = await import("vue");
  return {
    default: defineComponent({
      props: { modelValue: String, readOnly: Boolean, autofocus: Boolean },
      emits: ["update:modelValue"],
      setup(props, { emit }) {
        const input = ref<HTMLTextAreaElement>();
        onMounted(() => {
          if (props.autofocus) input.value?.focus();
        });
        return () =>
          h("textarea", {
            ref: input,
            value: props.modelValue,
            readonly: props.readOnly,
            onInput: (event: Event) => emit("update:modelValue", (event.target as HTMLTextAreaElement).value),
          });
      },
    }),
  };
});

import RedisValueViewer from "./RedisValueViewer.vue";

const mountedApps: Array<{ unmount: () => void; host: HTMLElement }> = [];

function createLocalStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
    getItem(key) {
      return entries.get(key) ?? null;
    },
    key(index) {
      return [...entries.keys()][index] ?? null;
    },
    removeItem(key) {
      entries.delete(key);
    },
    setItem(key, value) {
      entries.set(key, String(value));
    },
  };
}

afterEach(() => {
  for (const { unmount, host } of mountedApps.splice(0)) {
    unmount();
    host.remove();
  }
  localStorage.removeItem("dbx-redis-auto-refresh-enabled-v2");
  localStorage.removeItem("dbx-redis-auto-refresh-interval-seconds-v2");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", createLocalStorage());
});

async function settle() {
  await nextTick();
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function stringValue(rawBase64 = "dmFsdWU=", ttl = 60) {
  return {
    key_display: "key",
    key_raw: "key",
    ttl,
    redis_type: "string",
    data: { kind: "string" as const, content: { raw_base64: rawBase64, encoding: "utf8" as const } },
  };
}

function largeStringValue() {
  return {
    ...stringValue("cHJldmlldw=="),
    data: {
      kind: "string" as const,
      content: { raw_base64: "cHJldmlldw==", encoding: "utf8" as const },
      total_bytes: 45 * 1024 * 1024,
      truncated: true,
    },
  };
}

function listValue(ttl = 60) {
  return {
    key_display: "key",
    key_raw: "key",
    ttl,
    redis_type: "list",
    data: {
      kind: "list" as const,
      items: [
        { index: 0, value: { raw_base64: "Zmlyc3Q=", encoding: "utf8" as const } },
        { index: 1, value: { raw_base64: "c2Vjb25k", encoding: "utf8" as const } },
      ],
      total: 2,
      scan_cursor: undefined,
    },
  };
}

function missingValue() {
  return {
    key_display: "key",
    key_raw: "key",
    ttl: -2,
    redis_type: "none",
    data: { kind: "unknown" as const, redis_type: "none" },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const testI18nMessages = {
  en: {
    redis: {
      ttlDay: "{count}d",
      ttlHour: "{count}h",
      ttlMinute: "{count}m",
      ttlSecond: "{count}s",
      downloadValue: "Download full value",
      largeStringPreviewHint: "Only {loaded} of {total} is loaded. Preview is read-only.",
      largeStringPreviewActionUnavailable: "Unavailable for large-value previews",
    },
  },
};

function mountViewer(onDeleted: (keyRaw: string) => void, onLoaded = vi.fn(), previewLimitKiB = ref(64)) {
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(
    defineComponent({
      setup() {
        return () =>
          h(RedisValueViewer, {
            connectionId: "connection",
            db: 0,
            keyDisplay: "key",
            keyRaw: "key",
            onDeleted,
            onLoaded,
            previewLimitKiB: previewLimitKiB.value,
          });
      },
    }),
  );
  app.use(createI18n({ legacy: false, locale: "en", messages: testI18nMessages, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  mountedApps.push({ unmount: () => app.unmount(), host });
}

function mountKeepAliveViewer(onDeleted = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  const active = ref(true);
  const inactiveView = defineComponent({ setup: () => () => h("div") });
  const app = createApp(
    defineComponent({
      setup() {
        return () =>
          h(KeepAlive, null, {
            default: () =>
              active.value
                ? h(RedisValueViewer, {
                    key: "viewer",
                    connectionId: "connection",
                    db: 0,
                    keyDisplay: "key",
                    keyRaw: "key",
                    onDeleted,
                  })
                : h(inactiveView, { key: "inactive" }),
          });
      },
    }),
  );
  app.use(createI18n({ legacy: false, locale: "en", messages: testI18nMessages, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  mountedApps.push({ unmount: () => app.unmount(), host });
  return {
    async setActive(value: boolean) {
      active.value = value;
      await settle();
    },
  };
}

async function saveTtlFromEditor() {
  await openTtlEditor();
  await saveOpenTtlEditor();
}

async function openTtlEditor() {
  document.querySelector<HTMLButtonElement>("[data-slot='badge'][aria-label='redis.expiry']")!.click();
  await settle();
}

async function saveOpenTtlEditor() {
  document.querySelector<HTMLButtonElement>("[data-slot='button'][aria-label='grid.save']")!.click();
  await settle();
}

async function selectExpiryMode(mode: "none" | "at") {
  const trigger = document.querySelector<HTMLButtonElement>("[data-slot='select-trigger'][aria-label='redis.expiry']")!;
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  await settle();

  const index = mode === "none" ? 0 : 2;
  const option = document.querySelectorAll<HTMLElement>("[data-redis-expiry-mode-content] [role='option']")[index]!;
  option.focus();
  option.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
}

async function setAbsoluteExpiry(value: string) {
  document.querySelector<HTMLButtonElement>("[data-date-time-picker-trigger]")!.click();
  await settle();

  const input = document.querySelector<HTMLInputElement>("[data-date-time-picker-content] [data-date-time-picker-input]")!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();

  Array.from(document.querySelectorAll<HTMLButtonElement>("[data-date-time-picker-content] button"))
    .find((button) => button.textContent?.trim() === "Apply")!
    .click();
  await settle();
}

async function setStringDraft(value: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
}

describe("RedisValueViewer expiry saving", () => {
  it("loads the configured preview size and refreshes when the limit changes", async () => {
    const limit = ref(256);
    mocks.redisGetValue.mockResolvedValue(stringValue());
    mountViewer(vi.fn(), vi.fn(), limit);
    await settle();
    expect(mocks.redisGetValue).toHaveBeenLastCalledWith("connection", 0, "key", 256 * 1024);
    limit.value = 1024;
    await settle();
    expect(mocks.redisGetValue).toHaveBeenLastCalledWith("connection", 0, "key", 1024 * 1024);
    expect(document.querySelector("textarea")?.readOnly).toBe(false);
  });

  it("preserves unsaved edits when the preview limit changes", async () => {
    const limit = ref(64);
    mocks.redisGetValue.mockResolvedValue(stringValue());
    mountViewer(vi.fn(), vi.fn(), limit);
    await settle();
    await setStringDraft("unsaved draft");
    const calls = mocks.redisGetValue.mock.calls.length;
    limit.value = 256;
    await settle();
    expect(mocks.redisGetValue).toHaveBeenCalledTimes(calls);
    expect(document.querySelector("textarea")?.value).toBe("unsaved draft");
  });

  it("renders a large String as a bounded read-only preview", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(largeStringValue());

    mountViewer(vi.fn());
    await settle();

    expect(document.querySelector("textarea")).toBeNull();
    expect(document.querySelector<HTMLElement>("[data-redis-large-string-preview]")?.textContent).toContain("Only 7 B of 45.0 MB is loaded");
    expect(document.querySelector<HTMLButtonElement>("[aria-label='grid.copyValue']")?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("[aria-label='redis.copyInsertStatement']")?.disabled).toBe(true);
    const gzip = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === "GZip");
    expect(gzip?.disabled).toBe(true);
  });

  it.each(["string", "bitmap"] as const)("offers the full download for a truncated %s instead of exporting its preview", async (kind) => {
    const preview = largeStringValue();
    mocks.redisGetValue.mockResolvedValueOnce({ ...preview, redis_type: kind, data: { ...preview.data, kind } });
    mountViewer(vi.fn());
    await settle();

    const fullDownload = document.querySelector<HTMLButtonElement>("[data-redis-large-string-preview] button[aria-label='Download full value']");
    expect(fullDownload?.disabled).toBe(false);
    expect(document.querySelector("[data-redis-export-open]")).toBeNull();
    expect(document.querySelector("[data-redis-export-apply]")).toBeNull();
  });

  it("closes an open export dialog when the value becomes a truncated preview", async () => {
    const limit = ref(256);
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(largeStringValue());
    mountViewer(vi.fn(), vi.fn(), limit);
    await settle();

    document.querySelector<HTMLButtonElement>("[data-redis-export-open]")!.click();
    await settle();
    expect(document.querySelector<HTMLButtonElement>("[data-redis-export-apply]")?.disabled).toBe(false);

    limit.value = 64;
    await settle();
    expect(document.querySelector("[data-redis-large-string-preview]")).not.toBeNull();
    expect(document.querySelector("[data-redis-export-apply]")).toBeNull();
  });

  it("opens member UTF-8 editing from blank space without hijacking text double-clicks", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(listValue());

    mountViewer(vi.fn());
    await settle();
    Array.from(document.querySelectorAll<HTMLElement>("[data-redis-value-row]"))
      .find((row) => row.textContent?.includes("second"))!
      .click();
    await settle();

    const viewer = document.querySelector<HTMLElement>("[data-redis-member-utf8-viewer]")!;
    const text = document.querySelector<HTMLElement>("[data-redis-member-utf8-text]")!;
    text.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector("[data-redis-member-utf8-editor]")).toBeNull();

    viewer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await settle();
    const editor = document.querySelector<HTMLTextAreaElement>("[data-redis-member-utf8-editor]")!;
    expect(editor.value).toBe("second");
    expect(document.activeElement).toBe(editor);
  });

  it("defaults to manual refresh without automatic value polling", async () => {
    vi.useFakeTimers();
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60));

    mountViewer(vi.fn());
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(mocks.redisGetValue).toHaveBeenCalledOnce();
    expect(mocks.redisGetTtl).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("50s");
  });

  it("polls the full value at the configured interval and reports it to the parent", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "5");
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60)).mockResolvedValueOnce(stringValue("cmVmcmVzaGVk", 45));
    const loaded = vi.fn();

    mountViewer(vi.fn(), loaded);
    await settle();
    await vi.advanceTimersByTimeAsync(5000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
    expect(mocks.redisGetTtl).not.toHaveBeenCalled();
    // The parent holds the key record the detail header's size badge reads, so
    // a poll has to report the refreshed value for the badge to follow it.
    expect(loaded).toHaveBeenCalledTimes(2);
    expect(loaded.mock.calls[1][0]).toMatchObject({ ttl: 45 });
    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("refreshed");
    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("45s");
  });

  it("pauses automatic value polling while a collection member is open", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValue(listValue());

    mountViewer(vi.fn());
    await settle();
    Array.from(document.querySelectorAll<HTMLElement>("[data-redis-value-row]"))
      .find((row) => row.textContent?.includes("second"))!
      .click();
    await settle();
    expect(document.querySelector<HTMLElement>("[data-redis-member-detail]")?.textContent).toContain("second");

    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(mocks.redisGetValue).toHaveBeenCalledOnce();

    document.querySelector<HTMLButtonElement>("[data-slot='dialog-close']")!.click();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
  });

  it("pauses automatic value polling while the export dialog is open", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValue(stringValue("dmFsdWU=", 60));

    mountViewer(vi.fn());
    await settle();
    document.querySelector<HTMLButtonElement>("[data-redis-export-open]")!.click();
    await settle();
    expect(document.querySelector("[data-redis-export-apply]")).not.toBeNull();

    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(mocks.redisGetValue).toHaveBeenCalledOnce();

    document.querySelector<HTMLButtonElement>("[data-slot='dialog-close']")!.click();
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
  });

  it("keeps polling when the loaded TTL starts at zero", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 0)).mockResolvedValueOnce(stringValue("dmFsdWU=", 30));

    mountViewer(vi.fn());
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("30s");
  });

  it("stops auto-refresh after a full-value polling error", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60)).mockRejectedValueOnce(new Error("network unavailable"));

    mountViewer(vi.fn());
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    await vi.advanceTimersByTimeAsync(5_000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
  });

  it("keeps polling after an external PERSIST and picks up a later TTL", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60)).mockResolvedValueOnce(stringValue("dmFsdWU=", -1)).mockResolvedValueOnce(stringValue("dmFsdWU=", 30));

    mountViewer(vi.fn());
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("redis.noExpiry");

    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(3);
    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("30s");
  });

  it("pauses polling while the document is hidden and resumes when visible", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValue(stringValue("dmFsdWU=", 45));
    let visibilityState: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);

    mountViewer(vi.fn());
    await settle();
    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);

    expect(mocks.redisGetValue).toHaveBeenCalledOnce();

    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
  });

  it("keeps elapsed TTL time while manual refresh is hidden", async () => {
    vi.useFakeTimers();
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60));
    let visibilityState: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);

    mountViewer(vi.fn());
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(20_000);

    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();

    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("30s");
  });

  it("pauses polling while deactivated and resumes from the saved setting", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValue(stringValue("dmFsdWU=", 45));

    const viewer = mountKeepAliveViewer();
    await settle();
    await viewer.setActive(false);
    await vi.advanceTimersByTimeAsync(5000);

    expect(mocks.redisGetValue).toHaveBeenCalledOnce();

    await viewer.setActive(true);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
  });

  it("pauses value polling while a value draft is unsaved", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60));
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();
    await setStringDraft("draft");
    await vi.advanceTimersByTimeAsync(5000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledOnce();
    expect(deleted).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("draft");
  });

  it("ignores a missing-key response when a draft is created during value polling", async () => {
    vi.useFakeTimers();
    localStorage.setItem("dbx-redis-auto-refresh-enabled-v2", "true");
    localStorage.setItem("dbx-redis-auto-refresh-interval-seconds-v2", "1");
    mocks.redisGetValue.mockResolvedValueOnce(stringValue("dmFsdWU=", 60));
    const valueRequest = deferred<ReturnType<typeof missingValue>>();
    mocks.redisGetValue.mockReturnValueOnce(valueRequest.promise);
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);

    await setStringDraft("draft");
    valueRequest.resolve(missingValue());
    await settle();
    await vi.advanceTimersByTimeAsync(5000);
    await settle();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
    expect(deleted).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("draft");
  });

  it("removes a key that disappears while a TTL save fails", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(missingValue());
    mocks.redisSetTtl.mockRejectedValueOnce(new Error("Redis key no longer exists; EXPIRE was not applied"));
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();

    await saveTtlFromEditor();

    expect(mocks.redisSetTtl).toHaveBeenCalledWith("connection", 0, "key", 60);
    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
    expect(deleted).toHaveBeenCalledWith("key");
    expect(mocks.toast).toHaveBeenCalledWith("Redis key no longer exists; EXPIRE was not applied", 3000);
  });

  it("keeps an unsaved value draft when a TTL save has an unrelated error", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(stringValue("c2VydmVy"));
    mocks.redisSetTtl.mockRejectedValueOnce(new Error("NOPERM this user has no permissions to run the 'expire' command"));
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();

    await setStringDraft("draft");
    await saveTtlFromEditor();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("draft");
    expect(deleted).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("NOPERM this user has no permissions to run the 'expire' command", 3000);
  });

  it("still removes a deleted key when another value draft is unsaved", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(missingValue());
    mocks.redisSetTtl.mockRejectedValueOnce(new Error("Redis key no longer exists; EXPIRE was not applied"));
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();
    await setStringDraft("draft");
    await saveTtlFromEditor();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(2);
    expect(deleted).toHaveBeenCalledWith("key");
  });

  it("keeps an unsaved value draft after a successful TTL save", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(stringValue("c2VydmVy", 42));
    mocks.redisSetTtl.mockResolvedValueOnce(undefined);

    mountViewer(vi.fn());
    await settle();
    await setStringDraft("draft");
    await saveTtlFromEditor();

    expect(document.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("draft");
    expect(document.querySelector<HTMLElement>("[data-slot='badge'][aria-label='redis.expiry']")?.textContent).toContain("42s");
  });

  it("removes a key that disappears while refreshing after a successful TTL save", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockRejectedValueOnce(new Error("RedisJSON key no longer exists")).mockResolvedValueOnce(missingValue());
    mocks.redisSetTtl.mockResolvedValueOnce(undefined);
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();
    await saveTtlFromEditor();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(3);
    expect(deleted).toHaveBeenCalledWith("key");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("removes a key when two refresh reads confirm a RedisJSON deletion", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockRejectedValueOnce(new Error("RedisJSON key no longer exists")).mockRejectedValueOnce(new Error("RedisJSON key no longer exists"));
    mocks.redisSetTtl.mockResolvedValueOnce(undefined);
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();
    await saveTtlFromEditor();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(3);
    expect(deleted).toHaveBeenCalledOnce();
    expect(deleted).toHaveBeenCalledWith("key");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("does not remove a key from an old expiry error when refresh cannot confirm its state", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockRejectedValueOnce(new Error("network unavailable")).mockRejectedValueOnce(new Error("network unavailable"));
    mocks.redisSetTtl.mockRejectedValueOnce(new Error("Redis key no longer exists; EXPIRE was not applied"));
    const deleted = vi.fn();

    mountViewer(deleted);
    await settle();
    await saveTtlFromEditor();

    expect(mocks.redisGetValue).toHaveBeenCalledTimes(3);
    expect(deleted).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith("Redis key no longer exists; EXPIRE was not applied", 3000);
  });

  it("persists a key when the editor is switched to no expiry", async () => {
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(stringValue("dmFsdWU=", -1));
    mocks.redisSetTtl.mockResolvedValueOnce(undefined);

    mountViewer(vi.fn());
    await settle();
    await openTtlEditor();
    await selectExpiryMode("none");
    await saveOpenTtlEditor();

    expect(mocks.redisSetTtl).toHaveBeenCalledOnce();
    expect(mocks.redisSetTtl).toHaveBeenCalledWith("connection", 0, "key", -1);
    expect(mocks.redisSetExpireAt).not.toHaveBeenCalled();
  });

  it("uses EXPIREAT with the selected local date and time", async () => {
    const localDateTime = "2099-02-03 04:05:06";
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(stringValue("dmFsdWU=", 60));
    mocks.redisSetExpireAt.mockResolvedValueOnce(undefined);

    mountViewer(vi.fn());
    await settle();
    await openTtlEditor();
    await selectExpiryMode("at");
    await setAbsoluteExpiry(localDateTime);
    await saveOpenTtlEditor();

    expect(mocks.redisSetExpireAt).toHaveBeenCalledOnce();
    expect(mocks.redisSetExpireAt).toHaveBeenCalledWith("connection", 0, "key", calendarDateTimeToUnixSeconds(parseLocalDateTime(localDateTime)!));
    expect(mocks.redisSetTtl).not.toHaveBeenCalled();
  });

  it("does not submit a second expiry policy while the first is pending", async () => {
    const pending = deferred<void>();
    mocks.redisGetValue.mockResolvedValueOnce(stringValue()).mockResolvedValueOnce(stringValue());
    mocks.redisSetTtl.mockImplementationOnce(() => pending.promise);

    mountViewer(vi.fn());
    await settle();
    document.querySelector<HTMLButtonElement>("[data-slot='badge'][aria-label='redis.expiry']")!.click();
    await settle();

    const save = document.querySelector<HTMLButtonElement>("[data-slot='button'][aria-label='grid.save']")!;
    save.click();
    await nextTick();
    expect(save.disabled).toBe(true);
    save.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mocks.redisSetTtl).toHaveBeenCalledOnce();

    pending.resolve();
    await settle();
  });
});
