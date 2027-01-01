type Mode = "local" | "server";
export function pinnedColumnFilters(options: { hideColumnHeaderActions: boolean; pinLocalColumnFilter: boolean; pinDatabaseColumnFilter: boolean }, serverAvailable: boolean): Mode[] {
  const pins: Mode[] = [];
  if (options.hideColumnHeaderActions) return pins;
  if (options.pinLocalColumnFilter) pins.push("local");
  if (options.pinDatabaseColumnFilter && serverAvailable) pins.push("server");
  return pins;
}
export function minimumPinnedHeaderWidth(count: number, compact: boolean) {
  return count ? (compact ? 72 : 92) + count * 20 : 0;
}
export function pinnedFilterActive(mode: Mode, local: boolean, server: boolean) {
  return mode === "local" ? local : server;
}
export function visiblePinnedColumnFilters(pins: Mode[], width: number, compact: boolean): Mode[] {
  // Leave room for the label, sort and existing menu / format controls.
  return width >= minimumPinnedHeaderWidth(pins.length, compact) ? pins : [];
}
