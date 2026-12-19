import { migrateCellMenuPreferences, type CellMenuPreferences } from "@/lib/dataGrid/cellMenuPreferences";
import { LEGACY_SIDEBAR_MENU_SETTING, MENU_CUSTOMIZATION_SETTING, menuCustomizationSettingsPatch, restoreLegacySidebarMenuChoices, type MenuCustomizationScope, type MenuCustomizationSettings } from "./menuCustomization";

type MenuSettings = MenuCustomizationSettings & { cellMenuPreferences: CellMenuPreferences };

const sidebarProfiles = [...Object.values(MENU_CUSTOMIZATION_SETTING), "menuCustomization"];
const menuSettings = new Set([...sidebarProfiles, ...Object.values(LEGACY_SIDEBAR_MENU_SETTING), "sidebarMenuLayout", "cellMenuPreferences", "resultGridMenuCustomization"]);

export function restoredEditorSettingsPatches(settings: Record<string, unknown>, selectedKeys: readonly string[], previous: MenuCustomizationSettings) {
  const selected = new Set(selectedKeys);
  const settingsEntries = Object.entries(settings);
  const other = Object.fromEntries(settingsEntries.filter(([key]) => !menuSettings.has(key)));
  const selectedMenus = Object.fromEntries(settingsEntries.filter(([key]) => menuSettings.has(key) && selected.has(key)));
  const sidebarEntries = settingsEntries.filter(([key]) => sidebarProfiles.includes(key));
  const currentSidebar = menuCustomizationSettingsPatch(Object.fromEntries(sidebarEntries));
  const menus: Partial<MenuSettings> = menuCustomizationSettingsPatch(Object.fromEntries(sidebarEntries.filter(([key]) => selected.has(key))));

  for (const scope of Object.keys(MENU_CUSTOMIZATION_SETTING) as MenuCustomizationScope[]) {
    const key = MENU_CUSTOMIZATION_SETTING[scope];
    if (menus[key]) continue;
    const restored = restoreLegacySidebarMenuChoices(currentSidebar[key] ?? previous[key], scope, selectedMenus);
    if (restored) menus[key] = restored;
  }
  if (Object.prototype.hasOwnProperty.call(selectedMenus, "cellMenuPreferences") || Object.prototype.hasOwnProperty.call(selectedMenus, "resultGridMenuCustomization")) {
    menus.cellMenuPreferences = migrateCellMenuPreferences(selectedMenus.cellMenuPreferences, selectedMenus.resultGridMenuCustomization);
  }
  return { other, menus };
}
