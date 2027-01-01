// @vitest-environment happy-dom
import { createPinia } from "pinia";
import { createApp, nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import i18n from "@/i18n";
import { buildTreeNodesFromLayout } from "@/lib/sidebar/sidebarLayout";
import { useConnectionStore } from "@/stores/connectionStore";
import AppSidebar from "../AppSidebar.vue";

vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  listPlugins: async () => [],
  listInstalledAgents: async () => [],
  listInstalledAgentsLocal: async () => [],
  saveSidebarLayout: async () => {},
}));

const toggleAll = "[data-sidebar-select-all-connections]";
const remove = "[data-sidebar-delete-selected]";
const confirm = "[data-sidebar-confirm-delete]";

function button(selector: string): HTMLButtonElement {
  const target = document.querySelector<HTMLButtonElement>(selector);
  expect(target, selector).not.toBeNull();
  return target!;
}

async function mountSidebar() {
  const pinia = createPinia();
  const app = createApp(AppSidebar, { sidebarWidth: 320 }).use(pinia).use(i18n);
  const store = useConnectionStore(pinia);
  const removeConnections = vi.spyOn(store, "removeConnections").mockResolvedValue(undefined);
  const disconnect = vi.spyOn(store, "disconnect").mockResolvedValue(undefined);
  store.connections = ["qa-red", "qa-blue", "prod", "unlisted"].map((id) => ({ id, name: id, db_type: "duckdb" as const, database: ":memory:", host: "", port: 0, username: "", password: "" }));
  store.sidebarLayout = {
    groups: [
      { id: "folder", name: "Folder", collapsed: false },
      { id: "nested", name: "Nested", collapsed: true },
    ],
    order: [
      { type: "connection", id: "qa-red" },
      {
        type: "group",
        id: "folder",
        children: [
          { type: "connection", id: "qa-blue" },
          { type: "group", id: "nested", children: [{ type: "connection", id: "prod" }] },
        ],
      },
    ],
  };
  store.treeNodes = buildTreeNodesFromLayout(store.sidebarLayout, store.connections, new Set());
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  await nextTick();
  const search = (value: string) => {
    const input = root.querySelector<HTMLInputElement>(".connection-tree-search input")!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  return { store, removeConnections, disconnect, root, search };
}

it("selects only actual visible connections without requiring a first checkbox, and clears the entire selection", async () => {
  const { store, root } = await mountSidebar();
  expect(root.querySelector('[data-node-id="prod"]')).toBeNull();
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red", "qa-blue"]);
  expect(store.connectionMultiSelectActive).toBe(true);
  expect(store.selectedTreeNodeId).toBe("qa-red");
  expect(store.treeSelectionAnchorId).toBe("qa-red");
  expect(button(toggleAll).getAttribute("aria-pressed")).toBe("true");
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual([]);
  expect(store.connectionMultiSelectActive).toBe(false);
});

it("lets an explicit group checkbox expand nested members, then removes only that group from a wider selection", async () => {
  const { store, root } = await mountSidebar();
  const group = '[data-node-id="folder"] [data-sidebar-group-selection-toggle]';
  button(group).click();
  await nextTick();
  expect(root.querySelector('[data-node-id="prod"]')).not.toBeNull();
  expect(store.selectedTreeNodeIds).toEqual(["qa-blue", "prod"]);
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red", "qa-blue", "prod"]);
  button(group).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
});

it("never consumes the previous projection while typing and respects the filtered group", async () => {
  const { store, root, search } = await mountSidebar();
  search("qa-blue");
  await nextTick();
  expect(button(toggleAll).disabled).toBe(true);
  await vi.waitFor(() => expect(button(toggleAll).disabled).toBe(false));
  expect(root.querySelector('[data-node-id="qa-red"]')).not.toBeNull();
  button('[data-node-id="folder"] [data-sidebar-group-selection-toggle]').click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-blue"]);
  expect(button(toggleAll).getAttribute("aria-pressed")).toBe("true");
  button(toggleAll).click();
  await nextTick();
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-blue"]);
});

it("allows normal navigation to a retained nonmatch and resets the batch scope when search clears", async () => {
  const { store, root, search } = await mountSidebar();
  search("qa-red");
  await nextTick();
  await vi.waitFor(() => expect(button(toggleAll).disabled).toBe(false));
  const blue = root.querySelector<HTMLElement>('[data-node-id="qa-blue"]')!;
  blue.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await nextTick();
  expect(store.selectedTreeNodeId).toBe("qa-blue");
  expect(store.connectionMultiSelectActive).toBe(false);
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
  search("");
  await nextTick();
  await vi.waitFor(() => expect(button(toggleAll).disabled).toBe(false));
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red", "qa-blue"]);
});

it("includes a connection matched through its children but excludes the other retained rows", async () => {
  const { store, root, search } = await mountSidebar();
  store.connectedIds.add("qa-red");
  store.treeNodes = store.treeNodes.map((node) => (node.id === "qa-red" ? { ...node, children: [{ id: "qa-red:archive", label: "archive_needle", type: "table", connectionId: "qa-red", database: "main", tableName: "archive_needle" }] } : node));
  search("archive_needle");
  await vi.waitFor(() => expect(root.querySelector('[data-node-id="qa-red:archive"]')).not.toBeNull());
  expect(root.querySelector('[data-node-id="qa-blue"]')).not.toBeNull();
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
});

it("keeps deletion behind confirmation and never applies an old confirmation to replacement IDs", async () => {
  const { store, removeConnections, disconnect } = await mountSidebar();
  store.selectedTreeNodeIds = ["qa-red"];
  store.connectionMultiSelectActive = true;
  await nextTick();
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  expect(removeConnections).not.toHaveBeenCalled();
  store.selectedTreeNodeIds = ["qa-blue"];
  button(confirm).click();
  await nextTick();
  expect(removeConnections).not.toHaveBeenCalled();
  expect(disconnect).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(document.querySelector(confirm)).toBeNull());
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  button(confirm).click();
  button(confirm).click();
  await nextTick();
  expect(removeConnections).toHaveBeenCalledExactlyOnceWith(["qa-blue"]);
  expect(disconnect).toHaveBeenCalledExactlyOnceWith("qa-blue", { skipTabHandling: true, markClosedByUser: false });
});

it("honors connected-only mode and closes an outstanding confirmation when the filter changes", async () => {
  const { store, removeConnections } = await mountSidebar();
  store.connectedIds.add("qa-red");
  button(toggleAll).click();
  await nextTick();
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  button("[data-active-connection-filter]").click();
  await nextTick();
  await vi.waitFor(() => expect(document.querySelector(confirm)).toBeNull());
  expect(removeConnections).not.toHaveBeenCalled();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
  expect(button(toggleAll).getAttribute("aria-pressed")).toBe("true");
  button(toggleAll).click();
  await nextTick();
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
});

it("does not disconnect after cancel or failed removal and allows retrying the same selection", async () => {
  const { store, removeConnections, disconnect } = await mountSidebar();
  button(toggleAll).click();
  await nextTick();
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  button("[data-sidebar-cancel-delete]").click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).toBeNull());
  expect(removeConnections).not.toHaveBeenCalled();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red", "qa-blue"]);
  removeConnections.mockRejectedValueOnce(new Error("save failed"));
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  button(confirm).click();
  await nextTick();
  expect(removeConnections).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(button(confirm).disabled).toBe(false));
  expect(disconnect).not.toHaveBeenCalled();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red", "qa-blue"]);
  button(confirm).click();
  await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(2));
  expect(removeConnections).toHaveBeenLastCalledWith(["qa-red", "qa-blue"]);
  expect(store.connectionMultiSelectActive).toBe(false);
});

it("excludes inactive navigation rows from both grouped and full selections while filtering", async () => {
  const { store, root, search } = await mountSidebar();
  const options = button('.connection-tree-search button[aria-haspopup="menu"]');
  options.click();
  await nextTick();
  const keepInactive = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')).find((entry) => entry.textContent?.trim() === i18n.global.t("sidebar.keepInactiveVisible"));
  expect(keepInactive).toBeTruthy();
  keepInactive!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  options.click();
  search("qa-red");
  await nextTick();
  await vi.waitFor(() => expect(button(toggleAll).disabled).toBe(false));
  expect(root.querySelector('[data-node-id="qa-blue"]')).not.toBeNull();
  button(toggleAll).click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
  button('[data-node-id="folder"] [data-sidebar-group-selection-toggle]').click();
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
  const inactive = root.querySelector<HTMLElement>('[data-node-id="qa-blue"]')!;
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
    inactive.dispatchEvent(new MouseEvent("click", { bubbles: true, ...modifier }));
    await nextTick();
    expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
  }
  search("");
  await nextTick();
  expect(store.selectedTreeNodeIds).toEqual(["qa-red"]);
  search("no-such-key");
  await vi.waitFor(() => expect(store.selectedTreeNodeIds).toEqual([]));
  expect(button(toggleAll).disabled).toBe(true);
  expect(document.querySelector(remove)).toBeNull();
});

it("exits checkbox mode if the store removes the selected IDs before the operation resolves", async () => {
  const { store, removeConnections } = await mountSidebar();
  button(toggleAll).click();
  await nextTick();
  removeConnections.mockImplementationOnce(async () => {
    store.selectedTreeNodeIds = [];
    store.selectedTreeNodeId = null;
    store.treeSelectionAnchorId = null;
  });
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  button(confirm).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).toBeNull());
  expect(store.connectionMultiSelectActive).toBe(false);
});

it("does not clear a different selection made while deletion was in flight", async () => {
  const { store, removeConnections } = await mountSidebar();
  store.selectedTreeNodeIds = ["qa-red"];
  store.connectionMultiSelectActive = true;
  await nextTick();
  const pending = Promise.withResolvers<void>();
  removeConnections.mockReturnValueOnce(pending.promise);
  button(remove).click();
  await vi.waitFor(() => expect(document.querySelector(confirm)).not.toBeNull());
  button(confirm).click();
  store.selectedTreeNodeIds = ["qa-blue"];
  pending.resolve();
  await vi.waitFor(() => expect(document.querySelector(confirm)).toBeNull());
  expect(store.selectedTreeNodeIds).toEqual(["qa-blue"]);
  expect(store.connectionMultiSelectActive).toBe(true);
  expect(removeConnections).toHaveBeenCalledExactlyOnceWith(["qa-red"]);
});

it("reveals collapsed matches before applying an explicit group selection without expanding the unfiltered tree", async () => {
  const { store, root, search } = await mountSidebar();
  search("qa-blue");
  await nextTick();
  await vi.waitFor(() => expect(button(toggleAll).disabled).toBe(false));
  expect(root.querySelector('[data-node-id="qa-red"]')).not.toBeNull();
  const folder = '[data-node-id="folder"]';
  button(folder + " button").click();
  await vi.waitFor(() => expect(root.querySelector('[data-node-id="qa-blue"]')).toBeNull());
  button(folder + " [data-sidebar-group-selection-toggle]").click();
  await nextTick();
  expect(root.querySelector('[data-node-id="qa-blue"]')).not.toBeNull();
  expect(store.selectedTreeNodeIds).toEqual(["qa-blue"]);
  expect(store.sidebarLayout.groups.find((group) => group.id === "nested")?.collapsed).toBe(true);
});
