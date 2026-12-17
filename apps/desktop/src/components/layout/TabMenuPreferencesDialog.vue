<script setup lang="ts">
import { useI18n } from "vue-i18n";
import MenuPreferencesDialog from "@/components/ui/MenuPreferencesDialog.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { TAB_MENU_ACTIONS, tabMenuPreferenceModel, type TabMenuActionId, type TabMenuPreferences } from "@/lib/tabs/tabMenuPreferences";

defineProps<{ open: boolean; vertical: boolean }>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();
const { t } = useI18n();
const settings = useSettingsStore();

function actionLabel(id: TabMenuActionId, vertical: boolean) {
  if (vertical && id === "closeBefore") return t("contextMenu.closeTabsAbove");
  if (vertical && id === "closeAfter") return t("contextMenu.closeTabsBelow");
  return t(TAB_MENU_ACTIONS[id][0]);
}

function savePreferences(preferences: TabMenuPreferences) {
  return settings.updateEditorSettingsAndPersist({ tabMenuPreferences: preferences });
}
</script>

<template>
  <MenuPreferencesDialog
    :open="open"
    :title="t('contextMenu.customizeTabMenuTitle')"
    :description="t('contextMenu.menuPreferencesDescription')"
    :model="tabMenuPreferenceModel"
    :preferences="settings.editorSettings.tabMenuPreferences"
    :label-for-action="(id) => actionLabel(id, vertical)"
    :save-preferences="savePreferences"
    @update:open="emit('update:open', $event)"
  />
</template>
