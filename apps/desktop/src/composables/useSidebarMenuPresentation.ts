import { defineAsyncComponent, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { Blocks } from "@lucide/vue";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ContextMenuItem } from "@/components/ui/customContextMenuRegistry";
import { sidebarMenuScope, type SidebarMenuScope, type SidebarMenuTargetType } from "@/lib/sidebar/sidebarMenuLayout";
import { menuCustomizationProfile } from "@/lib/sidebar/menuCustomization";
import { buildCustomizedSidebarMenu } from "@/lib/sidebar/customizedSidebarMenu";

const SidebarMenuPreferencesDialog = defineAsyncComponent(() => import("@/components/sidebar/SidebarMenuPreferencesDialog.vue"));

/** Callbacks stay with their owner; only layout and the customization entry are shared. */
export function useSidebarMenuPresentation() {
  const { t } = useI18n();
  const settings = useSettingsStore();
  const sidebarMenuPreferencesOpen = ref(false);
  const sidebarMenuPreferences = shallowRef<{ scope: SidebarMenuScope; items: ContextMenuItem[]; targetType: SidebarMenuTargetType } | null>(null);

  function presentMenu(originalItems: ContextMenuItem[], type: SidebarMenuTargetType): ContextMenuItem[] {
    const scope = sidebarMenuScope(type);
    if (!scope && !originalItems.some((item) => !item.separator && item.visible !== false)) return [];
    const partition = type === "sql-editor" ? "editor" : "navigation";
    const profile = menuCustomizationProfile(settings.editorSettings, partition);
    const items = buildCustomizedSidebarMenu(originalItems, type, t, profile);
    if (items.length) items.push({ label: "", separator: true });
    items.push({
      sidebarActionId: "menu.customize",
      label: t("menuCustomization.customize"),
      icon: Blocks,
      action: () => {
        sidebarMenuPreferences.value = { scope: scope ?? "table", items: originalItems, targetType: type };
        sidebarMenuPreferencesOpen.value = true;
      },
    });
    return items;
  }
  return { presentMenu, SidebarMenuPreferencesDialog, sidebarMenuPreferencesOpen, sidebarMenuPreferences };
}
