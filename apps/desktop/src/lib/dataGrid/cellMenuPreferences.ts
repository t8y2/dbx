import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { createMenuPreferenceModel, type MenuPreferences } from "@/lib/menu/menuPreferences";

// Match the legacy menu order in the preferences dialog, including actions
// that only appear for particular cell types or selection states.
const CELL_MENU_ACTIONS = {
  databaseAscending: ["grid.sortDatabaseAscending", "top"],
  databaseDescending: ["grid.sortDatabaseDescending", "top"],
  localAscending: ["grid.sortCurrentPageAscending", "top"],
  localDescending: ["grid.sortCurrentPageDescending", "top"],
  clearSort: ["grid.clearSort", "top"],
  filter: ["grid.filter", "top"],
  highlight: ["grid.highlight", "top"],
  hideIdenticalColumns: ["grid.hideIdenticalColumns", "top"],
  showAllColumns: ["grid.showAllColumnsMenu", "top"],
  resetColumnWidths: ["grid.clearRememberedColumnWidths", "top"],
  cellDetails: ["grid.openCellDetailsDialog", "top"],
  binaryText: ["grid.binaryTextPreview", "top"],
  pluginDecode: ["grid.pluginDecode", "top"],
  binaryImport: ["grid.importBinaryValue", "top"],
  downloadValue: ["grid.downloadBinaryValue", "top"],
  foreignKey: ["grid.foreignKeyPreview", "top"],
  cellLookup: ["grid.cellLookup", "top"],
  columnDetails: ["grid.openColumnDetailsDialog", "top"],
  rowDetails: ["grid.openRowDetailsDialog", "top"],
  copy: ["grid.copy", "top"],
  paste: ["grid.pasteCellText", "top"],
  setNull: ["grid.setNull", "top"],
  bulkEdit: ["grid.bulkEditSelection", "top"],
  generate: ["grid.generateValue", "top"],
  revertCell: ["grid.revertCell", "top"],
  transpose: ["grid.transpose", "top"],
  clearSelection: ["grid.clearSelection", "top"],
  compareRows: ["grid.compareRows", "top"],
  snapshot: ["gridSnapshot.open", "top"],
  cloneRow: ["grid.cloneRow", "top"],
  revertRowChanges: ["grid.revertRowChanges", "top"],
  restoreRow: ["grid.restoreRow", "top"],
  export: ["grid.export", "top"],
  openWith: ["tableToolbox.openWith", "top"],
  layerPreview: ["grid.layerPreview", "top"],
  refresh: ["grid.refresh", "top"],
  cachedRefresh: ["grid.cachedRefresh", "top"],
} as const;

export type CellMenuActionId = keyof typeof CELL_MENU_ACTIONS;
export type CellMenuPreferences = MenuPreferences<CellMenuActionId>;
export const cellMenuPreferenceModel = createMenuPreferenceModel(CELL_MENU_ACTIONS);
export const normalizeCellMenuPreferences = cellMenuPreferenceModel.normalize;

export interface CellMenuItem extends ContextMenuItem {
  cellMenuActionId?: CellMenuActionId;
}

function disabled(item: ContextMenuItem): boolean {
  return typeof item.disabled === "function" ? item.disabled() : !!item.disabled;
}

// The renderer supports one submenu level. Keep grouped commands actionable
// and retain their parent's label, icon and availability when folding them in.
function groupedCommands(item: ContextMenuItem): ContextMenuItem[] {
  if (item.separator || item.visible === false) return [];
  if (!item.children?.length) return [item];
  return item.children.flatMap((child) =>
    groupedCommands({
      ...child,
      label: `${item.label} · ${child.label}`,
      icon: child.icon ?? item.icon,
      iconClass: child.iconClass ?? (child.icon ? undefined : item.iconClass),
      variant: child.variant ?? item.variant,
      disabled: () => disabled(item) || disabled(child),
    }),
  );
}

export function applyCellMenuPreferences(items: readonly CellMenuItem[], preferences: CellMenuPreferences, more: ContextMenuItem): ContextMenuItem[] {
  if (!preferences.order.length && !Object.keys(preferences.placements).length) return [...items];

  const grouped: ContextMenuItem[] = [];
  const visible = items.filter((item) => {
    if (item.visible === false) return false;
    if (!item.cellMenuActionId) return true;
    const placement = cellMenuPreferenceModel.placement(item.cellMenuActionId, preferences);
    if (placement === "group") grouped.push(...groupedCommands(item));
    return placement === "top";
  });

  // Reorder only configurable actions. Leave fixed entries and separators in
  // their original slots, even if only one action has been changed.
  const rank = new Map(cellMenuPreferenceModel.topOrder(preferences).map((id, index) => [id, index]));
  const ordered = visible.filter((item) => item.cellMenuActionId);
  if (preferences.order.length) ordered.sort((a, b) => rank.get(a.cellMenuActionId!)! - rank.get(b.cellMenuActionId!)!);

  const result: ContextMenuItem[] = [];
  let index = 0;
  for (const item of visible) {
    if (item.separator && (!result.length || result[result.length - 1]?.separator)) continue;
    result.push(item.cellMenuActionId ? ordered[index++]! : item);
  }
  if (result[result.length - 1]?.separator) result.pop();
  if (grouped.length) result.push({ ...more, children: grouped });
  return result;
}
