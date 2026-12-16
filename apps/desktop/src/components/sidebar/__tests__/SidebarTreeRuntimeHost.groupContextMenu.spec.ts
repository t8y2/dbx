// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import type { TreeNode } from "@/types/database";

vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    listPlugins: vi.fn().mockResolvedValue([]),
    saveSidebarLayout: vi.fn().mockResolvedValue(undefined),
    loadSidebarLayout: vi.fn().mockResolvedValue(null),
  };
});

import * as api from "@/lib/backend/api";
import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import { useConnectionStore } from "@/stores/connectionStore";

const mountedApps: App<Element>[] = [];
const tr = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params || {});

async function mountHost(groupNode: TreeNode) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useConnectionStore();
  const host = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
  const root = defineComponent({ setup: () => () => h(SidebarTreeRuntimeHost, { ref: host, node: groupNode, depth: 0 }) });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const app = createApp(root);
  app.use(pinia);
  app.use(i18n);
  app.mount(container);
  mountedApps.push(app);
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  return { host: host.value as { buildContextMenu(node: TreeNode): ContextMenuItem[] }, store };
}

describe("Connection group context menu in SidebarTreeRuntimeHost", () => {
  afterEach(() => {
    for (const app of mountedApps.splice(0)) app.unmount();
    document.body.innerHTML = "";
  });

  it("includes open and close connection actions with appropriate counts and enabled states", async () => {
    const groupNode: TreeNode = {
      id: "group-1",
      label: "My Group",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const { host, store } = await mountHost(groupNode);

    // Mock connections in group
    vi.spyOn(store, "connectionIdsInGroups").mockReturnValue(["conn-1", "conn-2"]);
    store.connectedIds = new Set(["conn-1"]);

    const menu = host.buildContextMenu(groupNode);
    const openItem = menu.find((item) => item.sidebarActionId === "connectionGroup.openConnections");
    const closeItem = menu.find((item) => item.sidebarActionId === "connectionGroup.closeConnections");

    expect(openItem).toBeDefined();
    expect(openItem?.label).toBe(tr("connectionGroup.openConnections", { count: 1 }));
    expect(openItem?.disabled).toBe(false);

    expect(closeItem).toBeDefined();
    expect(closeItem?.label).toBe(tr("connectionGroup.closeConnections", { count: 1 }));
    expect(closeItem?.disabled).toBe(false);
  });

  it("disables openConnections when all connections in group are already connected", async () => {
    const groupNode: TreeNode = {
      id: "group-1",
      label: "My Group",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const { host, store } = await mountHost(groupNode);

    vi.spyOn(store, "connectionIdsInGroups").mockReturnValue(["conn-1", "conn-2"]);
    store.connectedIds = new Set(["conn-1", "conn-2"]);

    const menu = host.buildContextMenu(groupNode);
    const openItem = menu.find((item) => item.sidebarActionId === "connectionGroup.openConnections");
    const closeItem = menu.find((item) => item.sidebarActionId === "connectionGroup.closeConnections");

    expect(openItem?.disabled).toBe(true);
    expect(openItem?.label).toBe(tr("connectionGroup.openConnections", { count: 0 }));

    expect(closeItem?.disabled).toBe(false);
    expect(closeItem?.label).toBe(tr("connectionGroup.closeConnections", { count: 2 }));
  });

  it("opens the Edit Group dialog from the context menu, persists custom name/color/icon, and supports reset", async () => {
    const saveSpy = vi.mocked(api.saveSidebarLayout);
    saveSpy.mockClear();

    const placeholderNode: TreeNode = {
      id: "__placeholder__",
      label: "",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const { host, store } = await mountHost(placeholderNode);
    vi.useFakeTimers();
    try {
      const groupId = store.createConnectionGroup("Legacy Group");
      const groupNode = store.treeNodes.find((node) => node.id === groupId)!;

      const menu = host.buildContextMenu(groupNode);
      const editItem = menu.find((item) => item.sidebarActionId === "connectionGroup.editGroup");
      const colorMenu = menu.find((item) => item.label === tr("connection.color"));
      const customColorItem = colorMenu?.children?.find((item) => item.sidebarActionId === "connectionGroup.customColor");

      expect(editItem?.label).toBe(tr("connectionGroup.editGroup"));
      expect(customColorItem?.label).toBe(tr("connection.colorCustom"));

      editItem?.action?.();
      await nextTick();

      const dialog = document.body.querySelector("[data-connection-group-edit-dialog]");
      expect(dialog).not.toBeNull();

      const nameInput = dialog!.querySelector<HTMLInputElement>("[data-group-edit-name]")!;
      nameInput.value = "Production EU";
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));

      const colorInput = dialog!.querySelector<HTMLInputElement>("[data-group-color-input]")!;
      // Invalid hex disables save and shows error
      colorInput.value = "#zzzzzz";
      colorInput.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTick();
      expect(dialog!.querySelector("[data-group-color-error]")).not.toBeNull();
      expect(dialog!.querySelector<HTMLButtonElement>("[data-group-edit-save]")?.disabled).toBe(true);

      // Valid custom hex + built-in icon preset
      colorInput.value = "0ea5e9";
      colorInput.dispatchEvent(new Event("input", { bubbles: true }));
      dialog!.querySelector<HTMLButtonElement>('[data-group-icon-option="cloud"]')?.click();
      await nextTick();

      expect(dialog!.querySelector("[data-group-color-error]")).toBeNull();
      const saveButton = dialog!.querySelector<HTMLButtonElement>("[data-group-edit-save]")!;
      expect(saveButton.disabled).toBe(false);
      saveButton.click();
      await nextTick();

      expect(store.getConnectionGroup(groupId)).toEqual({
        id: groupId,
        name: "Production EU",
        collapsed: false,
        color: "#0ea5e9",
        icon: "cloud",
      });

      const updatedNode = store.treeNodes.find((node) => node.id === groupId)!;
      expect(updatedNode.label).toBe("Production EU");
      expect(updatedNode.sidebarColor).toBe("#0ea5e9");
      expect(updatedNode.sidebarIcon).toBe("cloud");

      // Custom non-preset color is checked on the custom color menu entry
      const menuAfterCustom = host.buildContextMenu(updatedNode);
      const colorMenuAfter = menuAfterCustom.find((item) => item.label === tr("connection.color"));
      const customItemAfter = colorMenuAfter?.children?.find((item) => item.sidebarActionId === "connectionGroup.customColor");
      expect(customItemAfter?.checked).toBe(true);

      // Debounced save persists the updated layout with color and icon
      await vi.advanceTimersByTimeAsync(600);
      expect(saveSpy).toHaveBeenCalled();
      const persistedLayout = saveSpy.mock.calls.at(-1)?.[0];
      expect(persistedLayout?.groups.find((group) => group.id === groupId)).toEqual({
        id: groupId,
        name: "Production EU",
        collapsed: false,
        color: "#0ea5e9",
        icon: "cloud",
      });

      // Reopen dialog, click Reset Style, and save to clear color & icon
      menuAfterCustom.find((item) => item.sidebarActionId === "connectionGroup.editGroup")?.action?.();
      await nextTick();
      const reopened = document.body.querySelector("[data-connection-group-edit-dialog]")!;
      reopened.querySelector<HTMLButtonElement>("[data-group-reset-appearance]")!.click();
      await nextTick();
      reopened.querySelector<HTMLButtonElement>("[data-group-edit-save]")!.click();
      await nextTick();

      const resetGroup = store.getConnectionGroup(groupId)!;
      expect(resetGroup).toEqual({
        id: groupId,
        name: "Production EU",
        collapsed: false,
      });
      expect("color" in resetGroup).toBe(false);
      expect("icon" in resetGroup).toBe(false);
      expect(store.treeNodes.find((node) => node.id === groupId)?.sidebarColor).toBeUndefined();
      expect(store.treeNodes.find((node) => node.id === groupId)?.sidebarIcon).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores persisted custom group color and icon on reload and stays compatible with legacy layouts", async () => {
    const loadSpy = vi.mocked(api.loadSidebarLayout);
    const placeholderNode: TreeNode = {
      id: "__placeholder__",
      label: "",
      type: "connection-group",
      isExpanded: true,
      children: [],
    };
    const { store } = await mountHost(placeholderNode);

    loadSpy.mockResolvedValueOnce({
      groups: [
        { id: "g-legacy", name: "Legacy", collapsed: false },
        { id: "g-styled", name: "Styled", collapsed: false, color: "#ec4899", icon: "star" },
      ],
      order: [
        { type: "group", id: "g-legacy", children: [] },
        { type: "group", id: "g-styled", children: [] },
      ],
    });

    await store.syncSidebarLayoutOnce();

    const legacyNode = store.treeNodes.find((node) => node.id === "g-legacy");
    const styledNode = store.treeNodes.find((node) => node.id === "g-styled");
    expect(legacyNode?.sidebarColor).toBeUndefined();
    expect(legacyNode?.sidebarIcon).toBeUndefined();
    expect(styledNode?.sidebarColor).toBe("#ec4899");
    expect(styledNode?.sidebarIcon).toBe("star");
  });
});
