import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { buildEditorMenu, editorMenuAction } from "./editorMenuLayout";
import type { StoredMenuCustomizationProfile } from "./menuCustomization";
import { buildSidebarMenuLayout, sidebarMenuActions, sidebarMenuEntryKey, sidebarMenuScope, type SidebarMenuTargetType } from "./sidebarMenuLayout";
import { buildUniversalNavigationMenu, navigationMenuClassifier } from "./universalMenuLayout";
import { RETIRED_MENU_ACTIONS } from "./menuActionCatalog";

export function buildCustomizedSidebarMenu(items: ContextMenuItem[], type: SidebarMenuTargetType, t: (key: string) => string, profile: StoredMenuCustomizationProfile): ContextMenuItem[] {
  const scope = sidebarMenuScope(type);
  // A saved customization takes precedence over the imported layout.
  if (scope && profile.fullLayout && !profile.hidden.length && !Object.values(profile.order).some((order) => order?.length)) {
    return buildSidebarMenuLayout(items, scope, "full", [], t);
  }
  const legacy = scope ? profile.legacy?.[scope] : undefined;
  if (scope && legacy) {
    const navigationAction = navigationMenuClassifier(t);
    const classify = type === "sql-editor" ? (item: ContextMenuItem) => ({ key: item.sidebarActionId, action: editorMenuAction(item) }) : navigationAction;
    const available = sidebarMenuActions(items).filter((item) => !RETIRED_MENU_ACTIONS.has(classify(item).key ?? ""));
    const availableIds = new Set(available.flatMap((item) => [item.sidebarActionId, sidebarMenuEntryKey(item)]));
    const render = (entries: ContextMenuItem[]) => buildSidebarMenuLayout(entries, scope, "grouped", legacy.pinned, t, { hiddenPrimaryIds: legacy.hidden, order: legacy.order });
    const original = render(available);
    const activeGroupIds = new Set(original.map((item) => item.sidebarActionId).filter((id) => id?.startsWith("group.")));
    if ([...legacy.pinned, ...legacy.hidden, ...legacy.order].some((id) => availableIds.has(id)) || legacy.order.some((id) => activeGroupIds.has(id))) {
      // Filter before the legacy renderer folds commands into submenu leaves.
      const hidden = new Set(profile.hidden);
      let placed = hidden.size ? render(available.filter((item) => !hidden.has(classify(item).action ?? ""))) : original;
      for (const order of Object.values(profile.order)) {
        if (!order?.length) continue;
        const rank = new Map(order.map((id, index) => [id, index]));
        const reorder = (entries: ContextMenuItem[]) => {
          const slots = entries.map((item) => ({ item, rank: rank.get(classify(item).action ?? "") }));
          const ordered = slots.filter((slot) => slot.rank !== undefined).sort((a, b) => a.rank! - b.rank!);
          let index = 0;
          return slots.map((slot) => (slot.rank === undefined ? slot.item : ordered[index++]!.item));
        };
        placed = reorder(placed);
        // One preference can span several legacy groups. Keep each command in its original group.
        placed = placed.map((item) => (item.sidebarActionId?.startsWith("group.") && item.menuOrigin !== "plugin" && item.children ? { ...item, children: reorder(item.children) } : item));
      }
      return placed;
    }
  }
  return type === "sql-editor" ? buildEditorMenu(items, t, profile) : buildUniversalNavigationMenu(items, type, t, profile);
}
