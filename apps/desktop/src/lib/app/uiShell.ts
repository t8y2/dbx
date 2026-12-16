export type AppUiShell = "navicat" | "dbx";

export const APP_UI_SHELL_STORAGE_KEY = "dbx-ui-shell";
export const APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY = "dbx-navicat-menubar-collapsed";
export const APP_NAVICAT_PREV_PALETTE_STORAGE_KEY = "dbx-navicat-prev-palette";

export function normalizeAppUiShell(value: unknown): AppUiShell {
  if (value === "navicat" || value === "dbx") return value;
  return "dbx";
}

/**
 * Resolves the initial UI shell on startup (strictly opt-in for Navicat):
 * - Explicit saved shell ("navicat" | "dbx") always wins.
 * - If localStorage has no shell key (e.g. macOS WebView restart) but the
 *   hydrated appearance palette is explicitly "navicat", restore Navicat shell.
 * - All other startups (fresh installs and existing DBX users who never saved a
 *   custom palette) resolve to native "dbx" so existing users are never switched
 *   implicitly on upgrade.
 */
export function resolveInitialUiShell(storedShell: string | null, storedPalette: string | null): AppUiShell {
  if (storedShell === "navicat" || storedShell === "dbx") return storedShell;
  if (storedShell === null && storedPalette === "navicat") {
    return "navicat";
  }
  return "dbx";
}

export function parseNavicatMenuBarCollapsed(value: string | null): boolean {
  return value === "true" || value === "1";
}
