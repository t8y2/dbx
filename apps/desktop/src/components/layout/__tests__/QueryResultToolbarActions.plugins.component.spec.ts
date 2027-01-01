// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import type { InstalledPlugin } from "@/types/database";
import QueryResultToolbarActions from "../QueryResultToolbarActions.vue";

const listPlugins = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ listPlugins }));
const openResult = vi.fn();
const host = document.createElement("div");
let app: App;
function plugin(index: number, compatible = true): InstalledPlugin {
  return { compatibility: { compatible }, manifest: { id: "demo." + index, name: "Demo", drivers: [], contributions: [{ type: "result-view", id: "view", label: "Details" }] } };
}
const catalog = Array.from({ length: 7 }, (_, index) => plugin(index, index !== 2));
const menu = () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
const items = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
const key = (node: HTMLElement, key: string) => node.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

async function mount(plugins: InstalledPlugin[], compact = false) {
  const props = reactive({ activeView: "result" as const, canShowExplain: true, canShowProfile: false, canExportArchive: false, archiveExporting: false, compact, hasResult: true, resultKey: "one" });
  listPlugins.mockResolvedValueOnce(plugins);
  app = createApp({ render: () => h(QueryResultToolbarActions, { ...props, onOpenResultView: openResult }) });
  app.use(createI18n({ legacy: false, locale: "en", missingWarn: false, fallbackWarn: false, messages: {} }));
  app.mount(document.body.appendChild(host));
  await Promise.resolve();
  await nextTick();
  return props;
}
afterEach(() => {
  app?.unmount();
  host.remove();
  vi.resetAllMocks();
});

it.each([true, false])("opens the last compatible view even with duplicate labels (compact %s)", async (compact) => {
  await mount(catalog, compact);
  expect(host.querySelectorAll("button")).toHaveLength(2);
  key(menu()!, "Enter");
  await vi.waitFor(() => expect(items()).toHaveLength(6));
  expect(items().map((item) => item.textContent)).toEqual([0, 1, 3, 4, 5, 6].map((index) => expect.stringContaining("demo." + index)));
  const last = items()[5]!;
  last.focus();
  key(last, "Enter");
  await vi.waitFor(() => expect(openResult).toHaveBeenCalledWith("demo.6", "view", "Details"));
  expect(openResult).toHaveBeenCalledTimes(1);
});

it("opens a single view directly and hides it without a result", async () => {
  const props = await mount([plugin(2, false), plugin(5)]);
  expect(menu()).toBeNull();
  host.querySelectorAll("button")[1]!.click();
  expect(openResult).toHaveBeenCalledWith("demo.5", "view", "Details");
  props.hasResult = false;
  await nextTick();
  expect(host.querySelectorAll("button")).toHaveLength(1);
});

it("applies an earlier successful refresh when the newer refresh has already failed", async () => {
  await mount([]);
  let release!: (value: InstalledPlugin[]) => void;
  listPlugins.mockImplementationOnce(() => new Promise((resolve) => (release = resolve))).mockRejectedValueOnce(new Error("refresh failed"));
  window.dispatchEvent(new Event("dbx:plugins-changed"));
  window.dispatchEvent(new Event("dbx:plugins-changed"));
  await Promise.resolve();
  release([plugin(6)]);
  await Promise.resolve();
  await nextTick();
  expect(host.querySelectorAll("button")).toHaveLength(2);
  host.querySelectorAll("button")[1]!.click();
  expect(openResult).toHaveBeenCalledWith("demo.6", "view", "Details");
});

it("keeps the open plugin menu usable when a refresh fails", async () => {
  await mount(catalog);
  key(menu()!, "Enter");
  await vi.waitFor(() => expect(items()).toHaveLength(6));
  listPlugins.mockRejectedValueOnce(new Error("refresh failed"));
  window.dispatchEvent(new Event("dbx:plugins-changed"));
  expect(listPlugins).toHaveBeenCalledTimes(2);
  await Promise.resolve();
  await nextTick();
  expect(items()).toHaveLength(6);
  const last = items()[5]!;
  last.focus();
  key(last, "Enter");
  await vi.waitFor(() => expect(openResult).toHaveBeenCalledWith("demo.6", "view", "Details"));
});

it("discards a late registry response after the plugin list has changed", async () => {
  await mount([]);
  let release!: (value: InstalledPlugin[]) => void;
  listPlugins.mockImplementationOnce(() => new Promise((resolve) => (release = resolve))).mockResolvedValueOnce([plugin(7)]);
  window.dispatchEvent(new Event("dbx:plugins-changed"));
  window.dispatchEvent(new Event("dbx:plugins-changed"));
  await vi.waitFor(() => expect(host.querySelectorAll("button")).toHaveLength(2));
  release(catalog);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.querySelectorAll("button")).toHaveLength(2);
  host.querySelectorAll("button")[1]!.click();
  expect(openResult).toHaveBeenCalledWith("demo.7", "view", "Details");
});

it("closes the plugin menu when switching result runs without opening either result", async () => {
  const props = await mount(catalog);
  key(menu()!, "Enter");
  await vi.waitFor(() => expect(items()).toHaveLength(6));
  props.resultKey = "second";
  await nextTick();
  expect(items()).toHaveLength(0);
  expect(openResult).not.toHaveBeenCalled();
  key(menu()!, "Enter");
  await vi.waitFor(() => expect(items()).toHaveLength(6));
  listPlugins.mockResolvedValueOnce([plugin(1, false)]);
  window.dispatchEvent(new Event("dbx:plugins-changed"));
  await vi.waitFor(() => expect(items()).toHaveLength(0));
  expect(menu()).toBeNull();
  expect(host.querySelectorAll("button")).toHaveLength(1);
});
