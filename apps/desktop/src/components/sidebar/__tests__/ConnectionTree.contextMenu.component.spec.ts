// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useQueryStore } from "@/stores/queryStore";
import { executeQuery, invokePlugin, listPlugins } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "../ConnectionTree.vue";

const desktop = vi.hoisted(() => ({ enabled: false, choose: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => desktop.enabled }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: desktop.choose }));
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(),
  executeQuery: vi.fn(),
  invokePlugin: vi.fn(),
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
}));

async function mountTree(dynamic = true) {
  desktop.choose.mockReset();
  vi.mocked(invokePlugin).mockReset().mockResolvedValue({});
  vi.mocked(listPlugins).mockResolvedValue([
    {
      compatibility: { compatible: true },
      manifest: { id: "test.menu", name: "Test", drivers: [], contributions: [{ type: "context-menu", id: "tools", menu: "connection", label: "Tools", dynamic }] },
    },
  ]);
  const pinia = createPinia();
  const app = createApp(ConnectionTree).use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  store.connections = ["a", "b"].map((id) => ({ id, name: id, db_type: "duckdb" as const, database: ":memory:", host: "", port: 0, username: "", password: "" }));
  store.treeNodes = store.connections.map(({ id }) => ({ id, type: "connection", label: id, connectionId: id }));
  store.connectedIds.add("a");
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await nextTick();
  const open = async (id = "a") => {
    const row = root.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    row.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
    await nextTick();
  };
  return { open, store, settings: useSettingsStore(pinia) };
}

const menu = () => document.querySelector<HTMLElement>("[data-dbx-context-menu]");
const disconnect = () => menu()?.querySelector('[data-menu-action="contextMenu.disconnectConnection"]');

const pluginResult = (label: string) => ({ items: [{ label, action: { type: "invoke", id: "inspect" } }] });

it("opens static contributions with the built-in actions without calling a resolver", async () => {
  const { open } = await mountTree(false);
  await open();
  expect(disconnect()).toBeTruthy();
  expect(menu()?.textContent).toContain("Tools");
  expect(invokePlugin).not.toHaveBeenCalled();
});

it("shows built-in actions immediately and fills in dynamic items in the same menu", async () => {
  const { open } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  expect(invokePlugin).toHaveBeenCalledOnce();
  expect(disconnect()).toBeTruthy();
  const initial = menu();
  const button = disconnect();
  pending.resolve(pluginResult("Inspect connection"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Inspect connection"));
  expect(menu()).toBe(initial);
  expect(disconnect()).toBe(button);
  const item = [...menu()!.querySelectorAll("button")].find((button) => button.textContent?.includes("Inspect connection"));
  item!.click();
  expect(invokePlugin).toHaveBeenLastCalledWith("test.menu", "contextMenu/tools", expect.objectContaining({ connection: expect.objectContaining({ id: "a" }), itemId: "inspect" }));
});

it("ignores stale results after changing connections or dismissing the menu", async () => {
  const { open } = await mountTree();
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await open();
  await open("b");
  expect(menu()?.querySelector('[data-menu-action="contextMenu.openConnection"]')).toBeTruthy();
  first.resolve(pluginResult("Stale item"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(menu()?.textContent).not.toContain("Stale item");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  second.resolve(pluginResult("Dismissed item"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(menu()).toBeNull();
});

it("keeps built-in actions usable when a plugin fails", async () => {
  const { open } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  const button = disconnect();
  expect(button).toBeTruthy();
  pending.reject(new Error("plugin timeout"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(disconnect()).toBe(button);
});

it("keeps the copy submenu open when plugin actions arrive", async () => {
  const { open } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  menu()!.querySelector<HTMLButtonElement>('[data-menu-action="contextMenu.copyName"]')!.click();
  await nextTick();
  expect(document.querySelectorAll("[data-dbx-context-menu]")).toHaveLength(2);
  pending.resolve(pluginResult("Inspect"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Inspect"));
  expect(document.querySelectorAll("[data-dbx-context-menu]")).toHaveLength(2);
});

it("retains plugin entries when a pending layout change completes", async () => {
  const { open, settings } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  const saving = Promise.withResolvers<void>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  vi.spyOn(settings, "updateEditorSettingsAndPersist").mockImplementation(async (patch) => {
    await saving.promise;
    Object.assign(settings.editorSettings, patch);
  });
  await open();
  const toggle = () => menu()?.querySelector<HTMLButtonElement>('[data-menu-action="menu.layout"]');
  toggle()!.click();
  pending.resolve(pluginResult("Inspect"));
  await vi.waitFor(() => expect(menu()?.textContent).toContain("Inspect"));
  saving.resolve();
  await vi.waitFor(() => expect(toggle()?.getAttribute("aria-pressed")).toBe("false"));
  expect(menu()?.textContent).toContain("Inspect");
});

it("discards a pending response when its tree node disappears", async () => {
  const { open, store } = await mountTree();
  const pending = Promise.withResolvers<unknown>();
  vi.mocked(invokePlugin).mockReturnValueOnce(pending.promise);
  await open();
  expect(disconnect()).toBeTruthy();
  store.treeNodes = [];
  await nextTick();
  expect(menu()).toBeNull();
  pending.resolve(pluginResult("Removed"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(menu()).toBeNull();
});

it("opens an editable, bounded DuckDB file query from the connected desktop menu without executing it", async () => {
  const { open } = await mountTree(false);
  const queries = useQueryStore();
  const before = queries.tabs.length;
  const entry = () => menu()?.querySelector<HTMLButtonElement>('[data-menu-action="contextMenu.queryDuckDbFile"]');
  desktop.enabled = true;
  onTestFinished(() => {
    desktop.enabled = false;
  });
  await open();
  expect(entry()).toBeTruthy();
  desktop.choose.mockResolvedValueOnce("/data/orders'2026.csv");
  entry()!.click();
  await vi.waitFor(() => expect(queries.tabs).toHaveLength(before + 1));
  expect(queries.tabs[before]).toMatchObject({ connectionId: "a", mode: "query", sql: "SELECT * FROM read_csv('/data/orders''2026.csv') LIMIT 1000;" });
  expect(executeQuery).not.toHaveBeenCalled();
  await open();
  desktop.choose.mockResolvedValueOnce(null);
  entry()!.click();
  await vi.waitFor(() => expect(desktop.choose).toHaveBeenCalledTimes(2));
  await nextTick();
  expect(queries.tabs).toHaveLength(before + 1);
});

it("does not route a pending local file to another connection or expose it on Web and other drivers", async () => {
  const { store, open } = await mountTree(false);
  const queries = useQueryStore();
  const before = queries.tabs.length;
  const entry = () => menu()?.querySelector<HTMLButtonElement>('[data-menu-action="contextMenu.queryDuckDbFile"]');
  const dismiss = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await open();
  expect(entry()).toBeFalsy();
  dismiss();
  desktop.enabled = true;
  onTestFinished(() => {
    desktop.enabled = false;
  });
  store.connections[1]!.db_type = "sqlite";
  store.connectedIds.add("b");
  await open("b");
  expect(entry()).toBeFalsy();
  dismiss();
  await open();
  const pending = Promise.withResolvers<string>();
  desktop.choose.mockReturnValueOnce(pending.promise);
  entry()!.click();
  await vi.waitFor(() => expect(desktop.choose.mock.results.some((r) => r.value === pending.promise)).toBe(true));
  await open("b");
  pending.resolve("/data/orders.parquet");
  await nextTick();
  expect(queries.tabs).toHaveLength(before);
  expect(executeQuery).not.toHaveBeenCalled();
});

it("keeps the selected database on Parquet drafts and hides the action after disconnect", async () => {
  const { store, open, settings } = await mountTree(false);
  const queries = useQueryStore();
  const before = queries.tabs.length;
  settings.editorSettings.sidebarMenuLayout = "grouped";
  store.treeNodes[0]!.isExpanded = true;
  store.treeNodes[0]!.children = [{ id: "a:reports", type: "database", label: "reports", connectionId: "a", database: "reports" }];
  desktop.enabled = true;
  onTestFinished(() => {
    desktop.enabled = false;
  });
  const entry = () => menu()?.querySelector<HTMLButtonElement>('[data-menu-action="contextMenu.queryDuckDbFile"]');
  await nextTick();
  // 新行的提示层先捕获右键，Vue会忽略与父级监听器挂载时间相同的冒泡事件。
  const mountedAt = Date.now();
  await vi.waitUntil(() => Date.now() > mountedAt, { interval: 1 });
  await open("a:reports");
  desktop.choose.mockResolvedValueOnce("D:\\My Files\\orders.parquet");
  entry()!.click();
  await vi.waitFor(() => expect(queries.tabs).toHaveLength(before + 1));
  expect(queries.tabs[before]).toMatchObject({ connectionId: "a", database: "reports", title: "orders.parquet", sql: "SELECT * FROM read_parquet('D:\\My Files\\orders.parquet') LIMIT 1000;" });
  expect(executeQuery).not.toHaveBeenCalled();
  store.connectedIds.delete("a");
  await open();
  expect(entry()).toBeFalsy();
});
