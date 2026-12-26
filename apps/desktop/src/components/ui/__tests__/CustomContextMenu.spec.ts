// @vitest-environment happy-dom
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick, ref } from "vue";
import CustomContextMenu, { type ContextMenuItem } from "../CustomContextMenu.vue";

type MenuInstance = InstanceType<typeof CustomContextMenu>;

function mountMenu() {
  const menuRef = ref<MenuInstance | null>(null);
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const app = createApp({
    setup() {
      return () => h(CustomContextMenu, { ref: menuRef, items: [] as ContextMenuItem[], onOpen, onClose });
    },
  });
  const root = document.createElement("div");
  document.body.append(root);
  app.mount(root);
  onTestFinished(() => {
    app.unmount();
    root.remove();
  });
  return { menuRef, onOpen, onClose };
}

function menuRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dbx-context-menu]");
}

function menuLabels(): string[] {
  return [...(menuRoot()?.querySelectorAll("button") ?? [])].map((button) => button.textContent?.trim() ?? "");
}

it("updates open menu items in place without reopening or moving the menu", async () => {
  const { menuRef, onOpen, onClose } = mountMenu();
  const menu = menuRef.value!;

  menu.onContextMenu(new MouseEvent("contextmenu", { clientX: 12, clientY: 34 }), [{ label: "Open" }]);
  await nextTick();
  expect(menu.isOpen()).toBe(true);
  expect(menuLabels()).toEqual(["Open"]);
  expect(menuRoot()!.style.left).toBe("12px");
  expect(menuRoot()!.style.top).toBe("34px");

  menu.updateItems([{ label: "Open" }, { label: "Plugin action" }]);
  await nextTick();

  expect(menuLabels()).toEqual(["Open", "Plugin action"]);
  expect(menuRoot()!.style.left).toBe("12px");
  expect(menuRoot()!.style.top).toBe("34px");
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

it("ignores item updates once the menu is closed", async () => {
  const { menuRef } = mountMenu();
  const menu = menuRef.value!;

  menu.onContextMenu(new MouseEvent("contextmenu", { clientX: 12, clientY: 34 }), [{ label: "Open" }]);
  await nextTick();
  menu.close();
  await nextTick();

  menu.updateItems([{ label: "Late plugin action" }]);
  await nextTick();

  expect(menu.isOpen()).toBe(false);
  expect(menuRoot()).toBeNull();
});

it("closes an open submenu when items are updated instead of re-pointing it at another row", async () => {
  const { menuRef } = mountMenu();
  const menu = menuRef.value!;

  menu.onContextMenu(new MouseEvent("contextmenu", { clientX: 12, clientY: 34 }), [{ label: "Group", children: [{ label: "Delete all" }] }, { label: "Open" }]);
  await nextTick();
  const groupButton = [...menuRoot()!.querySelectorAll("button")].find((button) => button.textContent?.includes("Group"))!;
  groupButton.click();
  await nextTick();
  expect(document.querySelectorAll("[data-dbx-context-menu]")).toHaveLength(2);

  menu.updateItems([{ label: "Group", children: [{ label: "Delete all" }] }, { label: "Plugin", children: [{ label: "Plugin child" }] }, { label: "Open" }]);
  await nextTick();

  expect(menu.isOpen()).toBe(true);
  expect(document.querySelectorAll("[data-dbx-context-menu]")).toHaveLength(1);
  expect(menuLabels()).toEqual(["Group", "Plugin", "Open"]);
  expect(document.body.textContent).not.toContain("Delete all");
  expect(document.body.textContent).not.toContain("Plugin child");
});

it("refreshes a non-closing action from the latest item after items were updated mid-action", async () => {
  const { menuRef } = mountMenu();
  const menu = menuRef.value!;
  let finishSave!: () => void;
  const layoutItem = (refreshItems: () => ContextMenuItem[]): ContextMenuItem => ({
    sidebarActionId: "menu.layout",
    label: "Full layout",
    closeOnSelect: false,
    refreshItems,
    action: () =>
      new Promise<void>((resolve) => {
        finishSave = resolve;
      }),
  });

  menu.onContextMenu(new MouseEvent("contextmenu", { clientX: 12, clientY: 34 }), [{ label: "Open" }, layoutItem(() => [{ label: "stale refresh" }])]);
  await nextTick();
  menuRoot()!.querySelector<HTMLButtonElement>('[data-menu-action="menu.layout"]')!.click();
  await nextTick();

  menu.updateItems([{ label: "Open" }, { label: "Plugin action" }, layoutItem(() => [{ label: "Open" }, { label: "Plugin action" }, { label: "refreshed layout" }])]);
  await nextTick();

  finishSave();
  await vi.waitFor(() => expect(menuLabels()).toContain("refreshed layout"));
  expect(menuLabels()).toEqual(["Open", "Plugin action", "refreshed layout"]);
});
