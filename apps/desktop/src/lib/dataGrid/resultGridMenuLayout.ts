import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { applyCellMenuPreferences, type CellMenuActionId, type CellMenuItem, type CellMenuPreferences } from "./cellMenuPreferences";
import { RESULT_GRID_MENU_DOMAINS } from "./resultGridMenuCatalog";

export function buildResultGridMenu(items: readonly CellMenuItem[], preferences: CellMenuPreferences, more: ContextMenuItem): ContextMenuItem[] {
  const groups = new Map<CellMenuActionId, CellMenuItem[]>();
  const otherItems: CellMenuItem[] = [];
  for (const item of items) {
    if (item.separator || item.visible === false) continue;
    const id = item.cellMenuActionId;
    if (!id) {
      otherItems.push(item);
      continue;
    }
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }

  const result: CellMenuItem[] = [];
  const appendRegion = (actions: CellMenuItem[]) => {
    if (actions.length === 0) return;
    if (result.length) result.push({ label: "", separator: true });
    result.push(...actions);
  };
  for (const domain of Object.values(RESULT_GRID_MENU_DOMAINS)) {
    appendRegion((Object.keys(domain) as CellMenuActionId[]).flatMap((id) => groups.get(id) ?? []));
  }
  appendRegion(otherItems);
  return applyCellMenuPreferences(result, preferences, more);
}
