import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { createMenuPreferenceModel, type MenuPreferences } from "@/lib/menu/menuPreferences";
import { RESULT_GRID_MENU_DOMAINS, RESULT_GRID_MENU_LABEL_KEYS } from "./resultGridMenuCatalog";

export type CellMenuActionId = keyof typeof RESULT_GRID_MENU_LABEL_KEYS;
export interface CellMenuPreferences extends MenuPreferences<CellMenuActionId> {
  version?: 2;
}
const catalog = {} as Record<CellMenuActionId, readonly [string, "top"]>;
for (const id of Object.keys(RESULT_GRID_MENU_LABEL_KEYS) as CellMenuActionId[]) catalog[id] = [RESULT_GRID_MENU_LABEL_KEYS[id], "top"];
export const cellMenuPreferenceModel = createMenuPreferenceModel(catalog);
export const normalizeCellMenuPreferences = cellMenuPreferenceModel.normalize;

const personalIds = new Map<string, CellMenuActionId>([
  ["binaryPreview", "binaryText"],
  ["sortDatabaseAsc", "databaseAscending"],
  ["sortDatabaseDesc", "databaseDescending"],
  ["sortLocalAsc", "localAscending"],
  ["sortLocalDesc", "localDescending"],
  ["hideIdentical", "hideIdenticalColumns"],
  ["clearWidths", "resetColumnWidths"],
  ["clone", "cloneRow"],
  ["restore", "restoreRow"],
  ["binaryDownload", "downloadValue"],
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function personalActionIds(ids: unknown): string[] {
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string").map((id) => personalIds.get(id) ?? id) : [];
}

export function migrateCellMenuPreferences(value: unknown, personalValue: unknown): CellMenuPreferences {
  const preferences = normalizeCellMenuPreferences(value);
  if (record(value).version === 2) return { ...preferences, version: 2 };

  // Older upstream builds used one ID for both download commands.
  const { placements } = preferences;
  if (placements.downloadValue && !placements.downloadSnapshot) placements.downloadSnapshot = placements.downloadValue;
  if (!preferences.order.includes("downloadSnapshot")) {
    preferences.order = preferences.order.flatMap((id) => (id === "downloadValue" ? [id, "downloadSnapshot"] : [id]));
  }

  const personal = record(personalValue);
  for (const id of normalizeCellMenuPreferences({ order: personalActionIds(personal.hidden) }).order) placements[id] = "hidden";
  const personalOrder = record(personal.order);
  for (const [domain, actions] of Object.entries(RESULT_GRID_MENU_DOMAINS)) {
    const domainIds = new Set(Object.keys(actions));
    const saved = normalizeCellMenuPreferences({ order: personalActionIds(personalOrder[domain]) }).order.filter((id) => domainIds.has(id));
    if (!saved.length) continue;
    // Replace the region's subsequence while retaining positions across other regions.
    const order = [...new Set([...preferences.order, ...cellMenuPreferenceModel.ids])];
    const ordered = [...new Set([...saved, ...order.filter((id) => domainIds.has(id))])];
    let index = 0;
    preferences.order = order.map((id) => (domainIds.has(id) ? ordered[index++]! : id));
  }
  return { ...preferences, version: 2 };
}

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
