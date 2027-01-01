// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { invokePlugin, listPlugins, loadSidebarLayout, saveSidebarLayout } from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import ConnectionTree from "../ConnectionTree.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: vi.fn(),
  invokePlugin: vi.fn(),
  loadSidebarLayout: vi.fn().mockResolvedValue(null),
  saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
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

it("edits, persists and resets group appearance from the tree context menu", async () => {
  const { open, store } = await mountTree(false);
  const save = vi.mocked(saveSidebarLayout).mockClear();
  const id = store.createConnectionGroup("Legacy");
  const row = () => document.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
  const icon = () => row().querySelector<SVGElement>("[data-connection-group-icon]")!;
  const dialog = () => document.querySelector<HTMLElement>("[data-connection-group-edit-dialog]")!;
  const submit = () => dialog().querySelector<HTMLButtonElement>("[data-group-edit-save]")!;
  const input = (selector: string, value: string) => {
    const element = dialog().querySelector<HTMLInputElement>(selector)!;
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const colorOption = async () => {
    const button = [...menu()!.querySelectorAll("button")].find((item) => item.textContent?.trim() === i18n.global.t("connection.color"));
    button!.click();
    await nextTick();
    return [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((item) => item.textContent?.trim() === i18n.global.t("connection.colorCustom"))!;
  };

  await nextTick();
  expect(icon().dataset.connectionGroupIcon).toBe("folder");
  expect(icon().hasAttribute("data-connection-group-color")).toBe(false);
  expect(icon().style.color).toBe("");
  await open(id);
  const edit = menu()!.querySelector<HTMLButtonElement>('[data-menu-action="connectionGroup.editGroup"]')!;
  expect(edit.textContent?.trim()).toBe(i18n.global.t("connectionGroup.editGroup"));
  edit.click();
  await nextTick();
  expect(dialog()).toBeTruthy();
  input("[data-group-edit-name]", "Production EU");
  // Invalid hex disables save and shows error
  input("[data-group-color-input]", "#zzzzzz");
  await nextTick();
  expect(dialog().querySelector("[data-group-color-error]")).toBeTruthy();
  expect(submit().disabled).toBe(true);

  // Valid custom hex + built-in icon preset
  input("[data-group-color-input]", "0ea5e9");
  dialog().querySelector<HTMLButtonElement>('[data-group-icon-option="cloud"]')!.click();
  await nextTick();
  expect(dialog().querySelector("[data-group-color-error]")).toBeNull();
  expect(submit().disabled).toBe(false);
  submit().click();
  await nextTick();
  const styled = { id, name: "Production EU", collapsed: false, color: "#0ea5e9", icon: "cloud" };
  expect(store.getConnectionGroup(id)).toEqual(styled);
  expect(store.treeNodes.find((node) => node.id === id)).toMatchObject({ label: styled.name, sidebarColor: styled.color, sidebarIcon: styled.icon });
  expect(icon().dataset.connectionGroupIcon).toBe(styled.icon);
  expect(icon().dataset.connectionGroupColor).toBe(styled.color);
  expect(icon().style.color).toBeTruthy();
  // Debounced save persists the updated layout with color and icon
  await vi.waitFor(() => expect(save.mock.calls.at(-1)?.[0].groups.find((group) => group.id === id)).toEqual(styled));

  // Custom non-preset color is checked on the custom color menu entry
  await open(id);
  const custom = await colorOption();
  expect(custom.querySelector(".lucide-check")).toBeTruthy();
  // Reopen dialog, click Reset Style, and save to clear color & icon
  custom.click();
  await nextTick();
  dialog().querySelector<HTMLButtonElement>("[data-group-reset-appearance]")!.click();
  await nextTick();
  submit().click();
  await nextTick();
  const reset = { id, name: styled.name, collapsed: false };
  expect(store.getConnectionGroup(id)).toStrictEqual(reset);
  const node = store.treeNodes.find((entry) => entry.id === id)!;
  expect(node.sidebarColor).toBeUndefined();
  expect(node.sidebarIcon).toBeUndefined();
  expect(icon().dataset.connectionGroupIcon).toBe("folder");
  expect(icon().hasAttribute("data-connection-group-color")).toBe(false);
  expect(icon().style.color).toBe("");
  await vi.waitFor(() => expect(save.mock.calls.at(-1)?.[0].groups.find((group) => group.id === id)).toStrictEqual(reset));
});

it("restores styled and legacy groups while keeping live connection counts and batch actions", async () => {
  const { open, store, settings } = await mountTree(false);
  settings.editorSettings.sidebarShowGroupConnectionCounts = true;
  // Mock connections in group
  vi.mocked(loadSidebarLayout).mockResolvedValueOnce({
    groups: [
      { id: "legacy", name: "Legacy", collapsed: false },
      { id: "styled", name: "Styled", collapsed: false, color: "#ec4899", icon: "star" },
    ],
    order: [
      { type: "group", id: "legacy", children: [] },
      { type: "group", id: "styled", connectionIds: ["a", "b"] },
    ],
  });
  await store.syncSidebarLayoutOnce();
  await nextTick();
  const legacy = store.treeNodes.find((node) => node.id === "legacy")!;
  expect(legacy.sidebarIcon).toBeUndefined();
  expect(legacy.sidebarColor).toBeUndefined();
  const styled = store.treeNodes.find((node) => node.id === "styled")!;
  expect(styled).toMatchObject({ sidebarColor: "#ec4899", sidebarIcon: "star" });
  const row = document.querySelector<HTMLElement>('[data-node-id="styled"]')!;
  expect(row.querySelector('[data-connection-group-icon="star"][data-connection-group-color="#ec4899"]')).toBeTruthy();
  for (const connected of [1, 2]) {
    if (connected === 2) store.connectedIds.add("b");
    await nextTick();
    expect(row.querySelector("[data-sidebar-group-connection-count]")?.textContent?.trim()).toBe(`${connected}/2`);
    await open("styled");
    const connect = menu()!.querySelector<HTMLButtonElement>('[data-menu-action="connectionGroup.openConnections"]')!;
    const close = menu()!.querySelector<HTMLButtonElement>('[data-menu-action="connectionGroup.closeConnections"]')!;
    expect(connect.disabled).toBe(connected === 2);
    expect(connect.textContent).toContain(i18n.global.t("connectionGroup.openConnections", { count: 2 - connected }));
    expect(close.disabled).toBe(false);
    expect(close.textContent).toContain(i18n.global.t("connectionGroup.closeConnections", { count: connected }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  }
  styled.sidebarIcon = "future-unrecognized-icon";
  await nextTick();
  expect(row.querySelector('[data-connection-group-icon="folder"][data-connection-group-color="#ec4899"]')).toBeTruthy();
});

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
