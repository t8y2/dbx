// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { sidebarFilterGroups } from "@/lib/sidebar/sidebarObjectNameFilter";
import { documentListCollections, invokePlugin, listPlugins } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "../ConnectionTree.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(),
  invokePlugin: vi.fn(),
  checkConnectionHealth: vi.fn().mockResolvedValue(undefined),
  documentListCollections: vi.fn(),
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
}));

async function mountTree(dynamic = true) {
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

it("filters Elasticsearch index names before paging without reviving old results on zero matches", async () => {
  const { store, open } = await mountTree(false);
  const key = store.tableNameFilterScopeKey({ connectionId: "a", nodeKind: "connection" });
  onTestFinished(() => store.setSidebarTableNameFilter(key, { includePatterns: [], excludePatterns: [] }));
  store.connections[0]!.db_type = "elasticsearch";
  await nextTick();
  await open();
  expect(menu()?.querySelector('[data-menu-action="contextMenu.tableNameFilters"]')).toBeTruthy();
  const rows = Array.from({ length: 2000 }, (_, i) => ({ name: "archive-" + i, id: String(i) }));
  vi.mocked(documentListCollections).mockResolvedValue([...rows, { name: "orders-prod", id: "prod", aliases: ["order_lookup"] }, { name: "orders-test", id: "test" }]);
  store.setSidebarTableNameFilter(key, { includePatterns: ["orders-%"], excludePatterns: ["%-test"] });
  const indices = () => store.treeNodes[0]!.children?.filter((node) => node.type === "elasticsearch-index");
  await store.loadElasticsearchIndices("a");
  expect(indices()).toMatchObject([{ label: "orders-prod", searchAliases: ["order_lookup"] }]);
  expect(documentListCollections).toHaveBeenCalledWith("a", "default");
  store.setSidebarTableNameFilter(key, { includePatterns: ["absent%"], excludePatterns: [] });
  await store.loadElasticsearchIndices("a");
  expect(indices()).toEqual([]);
  store.setSidebarTableNameFilter(key, { includePatterns: [], excludePatterns: [] });
  await store.loadElasticsearchIndices("a");
  expect(indices()?.some((row) => row.label.startsWith("archive-"))).toBe(true);
});

it("deletes an unrelated saved group without clearing the live Elasticsearch filter and retries a failed save", async () => {
  const { store, open } = await mountTree(false);
  const key = store.tableNameFilterScopeKey({ connectionId: "a", nodeKind: "connection" });
  onTestFinished(() => store.setSidebarTableNameFilter(key, { includePatterns: [], excludePatterns: [] }, []));
  store.connections[0]!.db_type = "elasticsearch";
  const live = { includePatterns: ["orders-%"], excludePatterns: ["%-test"] };
  const other = { name: "billing", includePatterns: ["invoices-%"], excludePatterns: [] };
  store.setSidebarTableNameFilter(key, live, [{ name: "orders", ...live }, other]);
  const refresh = vi.spyOn(store, "refreshTreeNodeForTableNameFilter").mockResolvedValue(undefined);
  await nextTick();
  await open();
  menu()!.querySelector<HTMLElement>('[data-menu-action="contextMenu.tableNameFilters"]')!.click();
  await vi.waitFor(() => expect(document.querySelector("[data-filter-groups]")).toBeTruthy());
  const dialog = document.querySelector("[data-filter-groups]")!.closest('[role="dialog"]')!;
  const button = (name: string) => Array.from(dialog.querySelectorAll("button")).find((item) => item.textContent.trim() === name)!;
  const save = button(i18n.global.t("common.save"));
  button("billing").click();
  await nextTick();
  const input = dialog.querySelector("input")!;
  input.value = "orders";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  expect(save.disabled).toBe(true);
  button(i18n.global.t("tableVGroup.deleteGroup")).click();
  await nextTick();
  expect(Array.from(dialog.querySelectorAll("textarea"), (area) => area.value)).toEqual(["orders-%", "%-test"]);
  const before = store.sidebarTableNameFilters;
  vi.stubGlobal("localStorage", {
    getItem: localStorage.getItem.bind(localStorage),
    setItem() {
      throw new Error("quota");
    },
  });
  try {
    save.click();
    await nextTick();
    expect(store.sidebarTableNameFilters).toBe(before);
    expect(refresh).not.toHaveBeenCalled();
    expect(dialog.isConnected).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
  save.click();
  await vi.waitFor(() => expect(store.sidebarTableNameFilters).not.toBe(before));
  expect(store.sidebarTableNameFilters[key]).toEqual(live);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(sidebarFilterGroups(store.sidebarTableNameFilters, key)).toEqual([{ name: "orders", ...live }]);
  const marker = i18n.global.t("tree.tableNameFilterActive");
  expect(document.querySelector('[data-node-id="a"]')!.textContent).toContain(marker);
  expect(document.querySelector('[data-node-id="b"]')!.textContent).not.toContain(marker);
});
