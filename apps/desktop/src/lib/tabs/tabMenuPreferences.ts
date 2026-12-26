import { createMenuPreferenceModel, type MenuPreferences } from "@/lib/menu/menuPreferences";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";

// Keep IDs independent of the translated and state-dependent menu labels.
export const TAB_MENU_ACTIONS = {
  rename: ["contextMenu.renameTab", "top"],
  duplicate: ["contextMenu.duplicateTab", "top"],
  suffix: ["contextMenu.setTabSuffix", "top"],
  copyName: ["contextMenu.copyTabName", "top"],
  openInNewWindow: ["tabs.openInNewWindow", "top"],
  splitRight: ["contextMenu.splitRight", "group"],
  splitDown: ["contextMenu.splitDown", "group"],
  changeOrientation: ["contextMenu.changeOrientation", "group"],
  unsplit: ["contextMenu.unsplit", "group"],
  pin: ["contextMenu.pinTab", "top"],
  saveAll: ["contextMenu.saveAllTabs", "top"],
  reopen: ["contextMenu.reopenClosedTab", "top"],
  recentTabs: ["tabs.recentTabsTitle", "top"],
  recentTables: ["tabs.recentTablesTitle", "top"],
  close: ["contextMenu.closeTab", "top"],
  closeOthers: ["contextMenu.closeOtherTabs", "group"],
  closeBefore: ["contextMenu.closeLeftTabs", "group"],
  closeAfter: ["contextMenu.closeRightTabs", "group"],
  closeAll: ["contextMenu.closeAllTabs", "group"],
  closeGroupOthers: ["contextMenu.closeOtherTabsInGroup", "group"],
  closeGroup: ["contextMenu.closeTabGroup", "group"],
  compactTitle: ["contextMenu.compactTabTitle", "top"],
  procedureSignature: ["contextMenu.hideProcedureTabSignatures", "top"],
  locateObject: ["sidebar.locateActiveTab", "top"],
  locateFile: ["sidebar.locateSqlFile", "top"],
  locateLibraryFile: ["sqlFileTree.locateActiveFile", "top"],
} as const;

export type TabMenuActionId = keyof typeof TAB_MENU_ACTIONS;
export type TabMenuPreferences = MenuPreferences<TabMenuActionId>;
export interface TabMenuItem extends ContextMenuItem {
  tabActionId?: TabMenuActionId;
  children?: TabMenuItem[];
}

export const tabMenuPreferenceModel = createMenuPreferenceModel<TabMenuActionId>(TAB_MENU_ACTIONS, ["close"]);
export const normalizeTabMenuPreferences = tabMenuPreferenceModel.normalize;

function trimSeparators(items: TabMenuItem[]): TabMenuItem[] {
  const result: TabMenuItem[] = [];
  for (const item of items) {
    if (!item.separator || (result.length && !result[result.length - 1]?.separator)) result.push(item);
  }
  if (result[result.length - 1]?.separator) result.pop();
  return result;
}

export function applyTabMenuPreferences(items: TabMenuItem[], preferences: TabMenuPreferences, more: TabMenuItem): TabMenuItem[] {
  const available = items.filter((item) => item.visible !== false);
  const top = new Map<TabMenuActionId, TabMenuItem>();
  const grouped: TabMenuItem[] = [];
  const root = available.map((item) => {
    if (item.tabActionId) {
      const placement = tabMenuPreferenceModel.placement(item.tabActionId, preferences);
      if (placement === "top") {
        top.set(item.tabActionId, item);
        return item;
      }
      if (placement === "group") grouped.push(item);
      return null;
    }
    if (!item.children?.length) return item;
    const children = trimSeparators(
      item.children.filter((child) => {
        if (child.visible === false) return false;
        if (!child.tabActionId) return true;
        const placement = tabMenuPreferenceModel.placement(child.tabActionId, preferences);
        if (placement === "top") top.set(child.tabActionId, child);
        return placement === "group";
      }),
    );
    if (!children.length) return null;
    if (item.executeFirstChild && children[0] !== item.children[0]) {
      return { ...item, children, executeFirstChild: false };
    }
    return { ...item, children };
  });

  // Retain submenu anchors and separators while reordering the first-level commands.
  const ordered = tabMenuPreferenceModel.topOrder(preferences).flatMap((id) => {
    const item = top.get(id);
    return item ? [item] : [];
  });
  let index = 0;
  const lastSlot = root.reduce((last, item, index) => (item?.tabActionId ? index : last), -1);
  const result = root.flatMap((item, slot) => {
    if (!item) return [];
    if (!item.tabActionId) return [item];
    if (slot === lastSlot) return ordered.slice(index);
    return [ordered[index++]!];
  });
  if (lastSlot === -1 && ordered.length) result.unshift(...ordered);
  if (grouped.length) result.push({ ...more, children: grouped });
  return trimSeparators(result);
}
