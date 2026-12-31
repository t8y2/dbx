<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18n } from "vue-i18n";
import { Switch } from "@/components/ui/switch";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { applyDdlTextPreferenceUpdate, DEFAULT_DDL_TEXT_PREFERENCES, type DdlTextPreferenceKey, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import type { DatabaseType } from "@/types/database";

// Controlled on purpose (#16698): the surface that renders the switches owns the
// state. Writing the editor settings from here made the switches shared by
// every DDL surface, including the sidebar's "Generate SQL > DDL", which has no
// switches of its own.
const props = withDefaults(defineProps<{ databaseType?: DatabaseType; disabled?: boolean; preferences: DdlTextPreferences; showSchemaToggle?: boolean }>(), {
  showSchemaToggle: true,
});
const emit = defineEmits<{ "update:preferences": [preferences: DdlTextPreferences] }>();
const { t } = useI18n();
const id = useId();
const STORAGE_OPTIONS: readonly DdlTextPreferenceKey[] = ["compactDdlSql", "includeDdlStorage", "separateDdlIndexes"];
const visibleOptions = computed<DdlTextPreferenceKey[]>(() => {
  const options: DdlTextPreferenceKey[] = [];
  if (supportsDdlStoragePreference(props.databaseType)) options.push(...STORAGE_OPTIONS);
  if (props.showSchemaToggle && supportsDdlSchemaPreference(props.databaseType)) options.push("includeDdlSchema");
  return options;
});
</script>

<template>
  <div v-if="visibleOptions.length > 0" class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs">
    <div v-for="option in visibleOptions" :key="option" class="flex items-center gap-2">
      <Switch :id="`${id}-${option}`" size="sm" :disabled="disabled" :model-value="props.preferences[option] ?? DEFAULT_DDL_TEXT_PREFERENCES[option]" @update:model-value="emit('update:preferences', applyDdlTextPreferenceUpdate(props.preferences, option, $event))" />
      <label :for="`${id}-${option}`" class="cursor-pointer">{{ t(`contextMenu.${option}`) }}</label>
    </div>
  </div>
</template>
