export type AppUiShell = "navicat" | "dbx";

export const APP_UI_SHELL_STORAGE_KEY = "dbx-ui-shell";
export const APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY = "dbx-navicat-menubar-collapsed";
export const APP_NAVICAT_PREV_PALETTE_STORAGE_KEY = "dbx-navicat-prev-palette";

export function normalizeAppUiShell(value: unknown): AppUiShell {
  if (value === "navicat" || value === "dbx") return value;
  return "navicat";
}

/**
 * Resolves the initial UI shell on startup:
 * - Explicit saved shell ("navicat" | "dbx") always wins.
 * - Existing users who have no saved shell key yet, but already saved a
 *   non-navicat palette, keep the native DBX shell so their explicit
 *   appearance preference is preserved.
 * - Fresh users (no saved shell and no saved non-navicat palette) default to
 *   the Navicat 17 shell.
 */
export function resolveInitialUiShell(storedShell: string | null, storedPalette: string | null): AppUiShell {
  if (storedShell === "navicat" || storedShell === "dbx") return storedShell;
  if (storedShell === null && storedPalette !== null && storedPalette.trim().length > 0 && storedPalette !== "navicat") {
    return "dbx";
  }
  return "navicat";
}

export function parseNavicatMenuBarCollapsed(value: string | null): boolean {
  return value === "true" || value === "1";
}
