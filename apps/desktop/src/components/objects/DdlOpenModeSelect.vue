<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useSettingsStore } from "@/stores/settingsStore";

const { t } = useI18n();
const settings = useSettingsStore();
const triggerLabel = computed(() => {
  const mode = settings.editorSettings.ddlOpenMode === "tab" ? t("contextMenu.ddlOpenModeTab") : t("contextMenu.ddlOpenModeDialog");
  return `${t("contextMenu.ddlOpenMode")} · ${mode}`;
});

// This preference determines where the next viewer opens. It never changes the current DDL.
function setDdlOpenMode(value: unknown) {
  if (value === "dialog" || value === "tab") settings.updateEditorSettings({ ddlOpenMode: value });
}
</script>

<template>
  <div class="flex min-w-0 max-w-full flex-wrap items-center gap-2">
    <span>{{ t("contextMenu.ddlOpenMode") }}</span>
    <Select :model-value="settings.editorSettings.ddlOpenMode" @update:model-value="setDdlOpenMode">
      <SelectTrigger class="w-fit min-w-[min(8rem,100%)] max-w-full min-h-8 py-1 whitespace-normal text-left data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none" :aria-label="triggerLabel" :title="triggerLabel">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="dialog">{{ t("contextMenu.ddlOpenModeDialog") }}</SelectItem>
        <SelectItem value="tab">{{ t("contextMenu.ddlOpenModeTab") }}</SelectItem>
      </SelectContent>
    </Select>
  </div>
</template>
