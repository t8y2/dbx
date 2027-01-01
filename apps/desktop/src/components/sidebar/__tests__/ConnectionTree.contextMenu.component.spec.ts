// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { invokePlugin, listPlugins } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "../ConnectionTree.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(),
  invokePlugin: vi.fn(),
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
  const tree = app.mount(root) as InstanceType<typeof ConnectionTree>;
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
  return { open, store, settings: useSettingsStore(pinia), tree, root };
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

it("keeps connection groups visible while isolating same-named objects and old selections", async () => {
  const { store, open } = await mountTree(false);
  const [first, second] = store.treeNodes;
  for (const node of [first!, second!]) {
    node.isExpanded = true;
    node.children = [{ id: node.id + "-orders", label: "orders", type: "table", database: "sales", connectionId: node.id }];
  }
  store.treeNodes = [first!, { id: "group", label: "Archive", type: "connection-group", isExpanded: false, children: [second!] }];
  store.selectedTreeNodeId = "a-orders";
  store.selectedTreeNodeIds = ["a-orders"];
  await nextTick();
  const toggle = document.querySelector<HTMLButtonElement>("[data-split-connections]")!;
  expect(toggle).toBeTruthy();
  toggle.click();
  await nextTick();
  try {
    expect(document.querySelector('[data-split-connection="b"]')?.textContent).toContain("Archive");
    expect(document.querySelector('[data-node-id="a-orders"]')).toBeTruthy();
    expect(document.querySelector('[data-node-id="b-orders"]')).toBeNull();
    await open("a");
    expect(disconnect()).toBeTruthy();
    document.querySelector<HTMLButtonElement>('[data-split-connection="b"]')!.click();
    await nextTick();
    expect(menu()).toBeNull();
    expect(document.querySelector('[data-node-id="a-orders"]')).toBeNull();
    expect(document.querySelector('[data-node-id="b-orders"]')).toBeTruthy();
    expect(store.selectedTreeNodeIds).toEqual(["b"]);
    expect(store.treeSelectionAnchorId).toBe("b");
    expect(store.connectedIds.has("b")).toBe(false);
    store.treeNodes = [first!];
    await nextTick();
    expect(document.querySelector('[data-node-id="a-orders"]')).toBeNull();
    expect(store.selectedTreeNodeIds).toEqual([]);
  } finally {
    toggle.click();
    await nextTick();
  }
  expect(document.querySelector('[data-node-id="a-orders"]')).toBeTruthy();
  expect(document.querySelector("[data-split-connection]")).toBeNull();
});

const splitConnectionsKey = "dbx-sidebar-split-connections";

it.each([false, true])("persists the layout change from split=%s and resets both scroll offsets without expanding groups", async (split) => {
  localStorage.setItem(splitConnectionsKey, split ? "1" : "0");
  onTestFinished(() => localStorage.removeItem(splitConnectionsKey));
  const { store } = await mountTree(false);
  store.treeNodes = [{ id: "group", label: "Archive", type: "connection-group", isExpanded: false, children: store.treeNodes }];
  await nextTick();
  const toggle = document.querySelector<HTMLButtonElement>("[data-split-connections]")!;
  expect(toggle.getAttribute("aria-pressed")).toBe(String(split));
  const scroller = document.querySelector<HTMLElement>(".connection-tree-scroller")!;
  scroller.scrollTop = 850;
  scroller.scrollLeft = 42;
  toggle.click();
  await nextTick();
  expect(toggle.getAttribute("aria-pressed")).toBe(String(!split));
  expect(localStorage.getItem(splitConnectionsKey)).toBe(split ? "0" : "1");
  expect(store.treeNodes[0]!.isExpanded).toBe(false);
  if (split) {
    expect(document.querySelector('[data-node-id="group"]')).toBeTruthy();
    expect(document.querySelector('[data-node-id="a"]')).toBeNull();
  } else {
    expect(document.querySelector('[data-split-connection="a"]')?.textContent).toContain("Archive");
  }
  expect(scroller.scrollTop).toBe(0);
  expect(scroller.scrollLeft).toBe(0);
});

it("shows the new group in a single pane while keeping split mode for the next mount", async () => {
  localStorage.setItem(splitConnectionsKey, "1");
  onTestFinished(() => localStorage.removeItem(splitConnectionsKey));
  const { tree, root, store } = await mountTree(false);
  expect(root.querySelector("[data-split-connection]")).toBeTruthy();
  vi.spyOn(store, "createConnectionGroup").mockImplementation((label) => {
    store.treeNodes.push({ id: "new-group", label, type: "connection-group", isExpanded: true, children: [] });
    return "new-group";
  });
  await tree.createNewGroup();
  expect(root.querySelector("[data-split-connection]")).toBeNull();
  expect(root.querySelector('[data-node-id="new-group"]')).toBeTruthy();
  expect(store.selectedTreeNodeId).toBe("new-group");
  expect(localStorage.getItem(splitConnectionsKey)).toBe("1");
  const next = await mountTree(false);
  expect(next.root.querySelector("[data-split-connection]")).toBeTruthy();
});

it("starts each object pane at its root and activates the chosen connected row", async () => {
  const { store } = await mountTree(false);
  store.activeConnectionId = "a";
  store.connectedIds.add("b");
  store.treeNodes.forEach((node) => {
    node.isExpanded = true;
  });
  const toggle = document.querySelector<HTMLButtonElement>("[data-split-connections]")!;
  toggle.click();
  await nextTick();
  try {
    const scroller = document.querySelector<HTMLElement>(".connection-tree-scroller")!;
    scroller.scrollTop = 850;
    scroller.scrollLeft = 42;
    document.querySelector<HTMLButtonElement>('[data-split-connection="b"]')!.click();
    await nextTick();
    expect(store.activeConnectionId).toBe("b");
    expect(scroller.scrollTop).toBe(0);
    expect(scroller.scrollLeft).toBe(0);
  } finally {
    toggle.click();
    await nextTick();
  }
});
