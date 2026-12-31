// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createI18n } from "vue-i18n";
import zhMessages from "@/i18n/locales/zh-CN";
import RedisKeyGridDialog from "./RedisKeyGridDialog.vue";

const command = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({
  redisExecuteCommand: command,
  redisKeyMetadataBatch: async (_id: string, _db: number, keys: string[]) => keys.map((key_raw) => ({ key_raw, key_type: "string", ttl: -1 })),
}));

const zh = zhMessages as { redis: Record<string, string>; common: Record<string, string>; settings: Record<string, string> };
let app: App;
const button = (label: string) => Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === label);
const analyze = () => button(zh.redis.measurePageMemory)!;

async function mount(names: string[], cluster = false, readOnly = ref(false)) {
  const db = ref(3);
  const keys = names.map((name) => ({ key_raw: btoa(name), key_display: name }));
  app = createApp({ render: () => h(RedisKeyGridDialog, { connectionId: "local", db: db.value, keys, cluster, readOnly: readOnly.value }) });
  app.use(createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zh } }));
  app.mount(document.createElement("div"));
  await vi.waitFor(() => expect(document.querySelectorAll("tbody tr")).toHaveLength(Math.min(names.length, 20)));
  return db;
}

afterEach(() => {
  app.unmount();
  document.body.replaceChildren();
  command.mockReset();
});

it("measures only on request, keeps binary keys intact and sorts missing usage last", async () => {
  await mount(["a\x00 b", "expired", "large"]);
  expect(command).not.toHaveBeenCalled();
  command.mockResolvedValueOnce({ value: 32 }).mockResolvedValueOnce({ value: null }).mockResolvedValueOnce({ value: 512 });
  analyze().click();
  await vi.waitFor(() => expect(document.querySelector('th[aria-sort="descending"]')).not.toBeNull());
  expect(command.mock.calls).toEqual([
    ["local", 3, 'MEMORY USAGE "a\\x00 b"', false],
    ["local", 3, "MEMORY USAGE expired", false],
    ["local", 3, "MEMORY USAGE large", false],
  ]);
  const rows = Array.from(document.querySelectorAll("tbody tr"), (row) => row.textContent);
  expect(rows[0]).toContain("large");
  expect(rows[2]).toContain("expired");
  expect(document.body.textContent).toContain("544");
});

it("does not continue after cancellation or a database switch", async () => {
  const db = await mount(["a", "b"]);
  for (const cancel of [true, false]) {
    let done!: (value: unknown) => void;
    command.mockImplementationOnce(() => new Promise((resolve) => (done = resolve)));
    analyze().click();
    await nextTick();
    if (cancel) button(zh.common.cancel)!.click();
    else db.value++;
    await nextTick();
    done({ value: 1234 });
    await nextTick();
    expect(document.querySelector('th[aria-sort="descending"]')).toBeNull();
    expect(command).toHaveBeenCalledOnce();
    command.mockClear();
  }
});

it("stops at the first access error without displaying a partial total", async () => {
  await mount(["a", "b", "c"]);
  command.mockResolvedValueOnce({ value: 32 }).mockRejectedValueOnce(new Error("NOPERM"));
  analyze().click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe("NOPERM"));
  expect(command).toHaveBeenCalledTimes(2);
  expect(document.querySelector('th[aria-sort="descending"]')).toBeNull();
});

it("does not offer per-node measurements for a cluster", async () => {
  await mount(["a"], true);
  expect(analyze()).toBeUndefined();
  expect(command).not.toHaveBeenCalled();
});

it("hides measurement in read-only mode and stops requesting keys when protection resumes", async () => {
  const readOnly = ref(true);
  await mount(["a", "b"], false, readOnly);
  expect(analyze()).toBeUndefined();
  expect(command).not.toHaveBeenCalled();

  readOnly.value = false;
  await nextTick();
  let done!: (value: unknown) => void;
  command.mockImplementationOnce(() => new Promise((resolve) => (done = resolve)));
  analyze().click();
  expect(command).toHaveBeenCalledOnce();
  readOnly.value = true;
  await nextTick();
  done({ value: 32 });
  await nextTick();
  expect(analyze()).toBeUndefined();
  expect(command).toHaveBeenCalledOnce();
  expect(document.querySelector('th[aria-sort="descending"]')).toBeNull();
});

it("keeps measurements on one page and requires a new click after paging", async () => {
  await mount(Array.from({ length: 21 }, (_, i) => "sample:" + i));
  command.mockResolvedValue({ value: 8 });
  analyze().click();
  await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(20));
  await nextTick();
  const next = document.querySelector<HTMLButtonElement>(`button[aria-label="${zh.settings.shortcutGoToNextPage}"]`)!;
  next.click();
  await vi.waitFor(() => expect(document.querySelectorAll("tbody tr")).toHaveLength(1));
  expect(document.querySelector('th[aria-sort="descending"]')).toBeNull();
  expect(command).toHaveBeenCalledTimes(20);
  analyze().click();
  await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(21));
  expect(command).toHaveBeenLastCalledWith("local", 3, "MEMORY USAGE sample:20", false);
});
