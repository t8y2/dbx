// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { buildTreeNodesFromLayout, moveConnectionToGroup } from "@/lib/sidebar/sidebarLayout";
import AppSidebar from "../AppSidebar.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  savePinnedTreeNodeIds: async () => {},
  saveSidebarLayout: async () => {},
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
}));

async function sidebar() {
  const pinia = createPinia();
  const app = createApp(AppSidebar, { sidebarWidth: 340 }).use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  useSettingsStore(pinia).editorSettings.sidebarGlobalSearchLocal = true;
  useSettingsStore(pinia).editorSettings.sidebarMenuLayout = "full";
  store.connections = ["shared", "a", "nested", "b"].map((id) => ({ id, name: id === "a" || id === "b" ? "orders" : id, db_type: "duckdb" as const, database: ":memory:", host: "", port: 0, username: "", password: "" }));
  store.sidebarLayout = {
    groups: ["East", "Team", "West"].map((name) => ({ id: name, name, collapsed: false })),
    order: [
      {
        type: "group",
        id: "East",
        children: [
          { type: "connection", id: "a" },
          { type: "group", id: "Team", children: [{ type: "connection", id: "nested" }] },
        ],
      },
      { type: "group", id: "West", children: [{ type: "connection", id: "b" }] },
      { type: "connection", id: "shared" },
    ],
  };
  const rebuild = () => {
    store.treeNodes = buildTreeNodesFromLayout(store.sidebarLayout, store.connections, new Set());
  };
  rebuild();
  store.connectedIds.add("a");
  store.connectedIds.add("b");
  const root = document.body.appendChild(document.createElement("div"));
  const vm = app.mount(root) as InstanceType<typeof AppSidebar>;
  onTestFinished(() => {
    app.unmount();
    root.remove();
    vi.restoreAllMocks();
  });
  await nextTick();
  async function choose(name: string) {
    const trigger = root.querySelector<HTMLButtonElement>("[data-sidebar-project] button");
    expect(trigger).toBeTruthy();
    trigger!.click();
    await nextTick();
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find((item) => item.textContent?.trim() === name);
    expect(option).toBeTruthy();
    option!.click();
    await nextTick();
  }
  const visible = () => store.connections.filter(({ id }) => root.querySelector(`[data-node-id="${id}"]`)).map(({ id }) => id);
  const projectLabel = () => root.querySelector("[data-sidebar-project]")?.textContent?.trim();
  const createGroup = () => root.querySelector(".app-sidebar-toolbar .lucide-folder-plus")!.closest("button")!.click();
  async function openContext(id: string) {
    root.querySelector(`[data-node-id="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }));
    await nextTick();
  }
  return { app, root, store, choose, visible, rebuild, vm, projectLabel, createGroup, openContext };
}

it("shows a root project with its nested group and global connections, without changing the layout", async () => {
  const { store, choose, visible } = await sidebar();
  const before = JSON.stringify(store.sidebarLayout);
  expect(visible()).toEqual(["shared", "a", "nested", "b"]);
  await choose("East");
  expect(visible()).toEqual(["shared", "a", "nested"]);
  store.selectedTreeNodeIds = ["a", "nested"];
  store.selectedTreeNodeId = "nested";
  store.connectionMultiSelectActive = true;
  await choose("West");
  expect(visible()).toEqual(["shared", "b"]);
  expect(store.selectedTreeNodeIds).toEqual([]);
  expect(store.connectionMultiSelectActive).toBe(false);
  expect(JSON.stringify(store.sidebarLayout)).toBe(before);
});

it("limits active-only display and bulk disconnect to the current project", async () => {
  const { store, choose, visible, root, vm } = await sidebar();
  const disconnect = vi.spyOn(store, "disconnect").mockResolvedValue(undefined);
  await choose("East");
  root.querySelector<HTMLButtonElement>("[data-active-connection-filter]")!.click();
  await nextTick();
  expect(visible()).toEqual(["a"]);
  await vm.disconnectAllActiveConnections();
  expect(disconnect.mock.calls).toEqual([["a"]]);
  expect(store.connectedIds.has("b")).toBe(true);
});

it("retains only global connections if the selected root disappears", async () => {
  const { store, choose, visible, rebuild } = await sidebar();
  await choose("East");
  store.sidebarLayout.order = store.sidebarLayout.order.filter((entry) => entry.id !== "East");
  rebuild();
  await nextTick();
  expect(visible()).toEqual(["shared"]);
  await choose("West");
  expect(visible()).toEqual(["shared", "b"]);
});

it("scopes persisted search reads and keeps an identically named connection outside the results", async () => {
  const { store, choose, visible, root } = await sidebar();
  const scan = vi.spyOn(store, "loadSidebarTableSearchIndexScopes").mockResolvedValue([]);
  await choose("East");
  const paged = vi.spyOn(store, "revealSidebarPagedSearchMatches");
  const input = root.querySelector<HTMLInputElement>("[data-sidebar-connection-tree] input")!;
  input.value = "orders";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
  expect(visible()).toContain("a");
  expect(visible()).not.toContain("b");
  store.toggleConnectionGroupCollapsed("Team");
  await nextTick();
  store.renameConnectionGroup("Team", "Updated");
  await nextTick();
  store.reorderSidebarEntry("a", "Team", "after");
  await nextTick();
  expect(scan).toHaveBeenCalledTimes(1);
  expect(paged).toHaveBeenCalledTimes(1);
  await choose("West");
  await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
  expect(visible()).toContain("b");
  expect(visible()).not.toContain("a");
  expect(store.connections).toHaveLength(4);
  const include = scan.mock.calls[scan.mock.calls.length - 1]![0]!;
  const included = (connectionId: string) => include({ connectionId } as Parameters<typeof include>[0]);
  expect(["shared", "a", "nested", "b"].filter(included)).toEqual(["shared", "b"]);
  expect(paged).toHaveBeenCalledTimes(2);
  store.moveConnectionToGroup("a", "West");
  await nextTick();
  expect(scan).toHaveBeenCalledTimes(3);
  expect(paged).toHaveBeenCalledTimes(3);
  expect(visible()).toEqual(["shared", "a", "b"]);
});

it("tracks renames and moves between a nested project group and the shared root", async () => {
  const { store, choose, visible, rebuild, root } = await sidebar();
  await choose("East");
  store.sidebarLayout.groups[0]!.name = "Renamed";
  store.sidebarLayout = moveConnectionToGroup(store.sidebarLayout, "b", "Team");
  rebuild();
  await nextTick();
  expect(root.querySelector("[data-sidebar-project]")?.textContent).toContain("Renamed");
  expect(visible()).toContain("b");
  store.sidebarLayout = moveConnectionToGroup(store.sidebarLayout, "a", null);
  rebuild();
  await choose("West");
  expect(visible()).toEqual(["shared", "a"]);
});

it("keeps pins scoped without forgetting hidden pins or widening a multi-selection", async () => {
  const { store, choose, root } = await sidebar();
  for (const connectionId of ["a", "b"]) {
    store.toggleTreeNodePin({ id: connectionId + ":orders", type: "table", label: connectionId + "_orders", database: "main", connectionId });
  }
  await choose("East");
  root.querySelector<HTMLButtonElement>("[data-sidebar-connection-tree] section button[aria-expanded]")!.click();
  await nextTick();
  const pins = () => root.querySelector('[data-testid="pinned-sidebar-objects"]')?.textContent;
  expect(pins()).toContain("a_orders");
  expect(pins()).not.toContain("b_orders");
  store.connectionMultiSelectActive = true;
  store.selectedTreeNodeIds = ["a"];
  store.selectedTreeNodeId = "a";
  await nextTick();
  root.querySelector(".app-sidebar-toolbar .lucide-minus")!.closest("button")!.click();
  await nextTick();
  expect(store.selectedTreeNodeIds.sort()).toEqual(["a", "nested", "shared"]);
  await choose("West");
  expect(pins()).toContain("b_orders");
  expect(pins()).not.toContain("a_orders");
  expect(store.pinnedSidebarObjects).toHaveLength(2);
});

it("switches between global-only and all projects without changing active sessions", async () => {
  const { store, choose, visible } = await sidebar();
  const active = [...store.connectedIds];
  await choose(i18n.global.t("sidebar.globalConnections"));
  expect(visible()).toEqual(["shared"]);
  await choose(i18n.global.t("sidebar.allProjects"));
  expect(visible()).toEqual(["shared", "a", "nested", "b"]);
  expect([...store.connectedIds]).toEqual(active);
});

async function enterName(input: HTMLInputElement, name: string) {
  input.value = name;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextTick();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await nextTick();
}

async function groupDialogInput() {
  return vi.waitFor(() => {
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input');
    expect(input).toBeTruthy();
    return input!;
  });
}

function clickNewGroupMenuItem() {
  const action = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((item) => item.textContent?.trim() === i18n.global.t("connectionGroup.newGroup"));
  action!.click();
}

async function openMoveToNewGroup() {
  document.querySelector<HTMLButtonElement>('[data-menu-action="connectionGroup.moveToGroup"]')!.click();
  await nextTick();
  clickNewGroupMenuItem();
  return groupDialogInput();
}

it.each(["East", i18n.global.t("sidebar.globalConnections")])("reveals the toolbar group for inline rename from %s", async (project) => {
  const { root, choose, store, projectLabel, createGroup } = await sidebar();
  await choose(project);
  const search = root.querySelector<HTMLInputElement>("[data-sidebar-connection-tree] input")!;
  search.value = "hidden";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const active = root.querySelector<HTMLButtonElement>("[data-active-connection-filter]")!;
  if (project === "East") active.click();
  await nextTick();
  createGroup();
  await nextTick();
  const group = store.sidebarLayout.groups.at(-1)!;
  expect(group.name).toBe(i18n.global.t("connectionGroup.newGroupDefault"));
  expect(projectLabel()).toBe(i18n.global.t("sidebar.allProjects"));
  expect(search.value).toBe("");
  expect(active.getAttribute("aria-pressed")).toBe("false");
  const input = root.querySelector<HTMLInputElement>(`[data-node-id="${group.id}"] input`)!;
  expect(input.value).toBe(group.name);
  await enterName(input, "New project");
  expect(root.querySelector(`[data-node-id="${group.id}"]`)?.textContent).toContain("New project");
});

it("retains the current project and active filter when toolbar creation fails", async () => {
  const { app, root, choose, store, projectLabel, createGroup, visible } = await sidebar();
  await choose("East");
  root.querySelector<HTMLButtonElement>("[data-active-connection-filter]")!.click();
  await nextTick();
  const error = new Error("Group creation failed");
  const onError = vi.fn();
  app.config.errorHandler = onError;
  vi.spyOn(store, "createConnectionGroup").mockImplementationOnce(() => {
    throw error;
  });
  createGroup();
  await nextTick();
  expect(onError.mock.calls[0]?.[0]).toBe(error);
  expect(projectLabel()).toBe("East");
  expect(visible()).toEqual(["a"]);
});

it.each([
  { project: "East", selector: '[data-node-id="East"] [data-sidebar-group-selection-toggle]', ids: ["a", "nested"] },
  { project: i18n.global.t("sidebar.globalConnections"), selector: `[data-node-id="shared"] button[aria-label="${i18n.global.t("connectionGroup.selectConnection")}"]`, ids: ["shared"] },
])("moves only checked connections from $project into a visible root group after confirmation", async ({ project, selector, ids }) => {
  const { root, choose, store, projectLabel, createGroup } = await sidebar();
  await choose(project);
  root.querySelector<HTMLButtonElement>(selector)!.click();
  await nextTick();
  createGroup();
  const input = await groupDialogInput();
  expect(projectLabel()).toBe(project);
  await enterName(input, "Batch");
  const group = store.sidebarLayout.groups.find(({ name }) => name === "Batch")!;
  expect(store.connectionIdsInGroups([group.id])).toEqual(ids);
  expect(store.groupIdForConnection("b")).toBe("West");
  expect(projectLabel()).toBe(i18n.global.t("sidebar.allProjects"));
  expect(root.querySelector(`[data-node-id="${group.id}"]`)?.textContent).toContain("Batch");
  expect(store.connectionMultiSelectActive).toBe(false);
});

it.each([
  ["East", "a"],
  [i18n.global.t("sidebar.globalConnections"), "shared"],
])("scrolls to the new group and its moved connection from the %s context menu", async (project, connectionId) => {
  const { choose, openContext, projectLabel, visible, root, store } = await sidebar();
  await choose(project);
  const scroller = root.querySelector<HTMLElement>(".connection-tree-scroller")!;
  Object.defineProperties(scroller, { clientHeight: { value: 56 }, scrollHeight: { value: 224 } });
  await openContext(connectionId);
  await enterName(await openMoveToNewGroup(), "Destination");
  const groupId = store.groupIdForConnection(connectionId);
  expect(groupId).toBeTruthy();
  expect(projectLabel()).toBe(i18n.global.t("sidebar.allProjects"));
  expect(root.querySelector(`[data-node-id="${groupId}"]`)?.textContent).toContain("Destination");
  expect(visible()).toContain(connectionId);
  await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
});

it("keeps the project on cancelled bulk creation and a blank move name", async () => {
  const { choose, root, store, createGroup, openContext, projectLabel } = await sidebar();
  await choose("East");
  root.querySelector<HTMLButtonElement>('[data-node-id="East"] [data-sidebar-group-selection-toggle]')!.click();
  await nextTick();
  createGroup();
  await groupDialogInput();
  document.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  await nextTick();
  expect(projectLabel()).toBe("East");
  expect(store.selectedTreeNodeIds).toEqual(["a", "nested"]);
  await openContext("a");
  await enterName(await openMoveToNewGroup(), "   ");
  expect(projectLabel()).toBe("East");
  expect(store.sidebarLayout.groups).toHaveLength(3);
  expect(store.groupIdForConnection("a")).toBe("East");
});

it("keeps the selected project when creating a subgroup through its menu", async () => {
  const { choose, root, store, openContext, projectLabel } = await sidebar();
  await choose("East");
  await openContext("East");
  clickNewGroupMenuItem();
  await nextTick();
  const group = store.sidebarLayout.groups.at(-1)!;
  expect(store.parentGroupIdForSidebarEntry(group.id)).toBe("East");
  expect(projectLabel()).toBe("East");
  const input = root.querySelector<HTMLInputElement>(`[data-node-id="${group.id}"] input`)!;
  await enterName(input, "Child");
  expect(projectLabel()).toBe("East");
  expect(root.querySelector(`[data-node-id="${group.id}"]`)?.textContent).toContain("Child");
});
