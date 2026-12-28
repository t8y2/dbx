<script setup lang="ts">
import { useId } from "vue";
import { useI18n } from "vue-i18n";
import { Switch } from "@/components/ui/switch";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { applyDdlTextPreferenceUpdate, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import type { DatabaseType } from "@/types/database";

// Controlled on purpose (#16698): the surface that renders the switches owns the
// state. Writing the editor settings from here made the three switches shared by
// every DDL surface, including the sidebar's "Generate SQL > DDL", which has no
// switches of its own.
const props = defineProps<{ databaseType?: DatabaseType; disabled?: boolean; preferences: DdlTextPreferences }>();
const emit = defineEmits<{ "update:preferences": [preferences: DdlTextPreferences] }>();
const { t } = useI18n();
const id = useId();
const options = ["compactDdlSql", "includeDdlStorage", "separateDdlIndexes"] as const;
</script>

<template>
  <div v-if="supportsDdlStoragePreference(props.databaseType)" class="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs">
    <div v-for="option in options" :key="option" class="flex items-center gap-2">
      <Switch :id="`${id}-${option}`" size="sm" :disabled="disabled" :model-value="props.preferences[option]" @update:model-value="emit('update:preferences', applyDdlTextPreferenceUpdate(props.preferences, option, $event))" />
      <label :for="`${id}-${option}`" class="cursor-pointer">{{ t(`contextMenu.${option}`) }}</label>
    </div>
  </div>
</template>
