<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Bookmark } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DataGridStructuredFilterRule } from "@/composables/useDataGridFilterBuilder";
import { appendDebugLog } from "@/lib/backend/debugLog";
import { parseDataGridFilterConfiguration, readDataGridFilterConfigurations, removeDataGridFilterConfiguration, saveDataGridFilterConfiguration, type DataGridFilterConfiguration, type DataGridFilterConfigurationScope } from "@/lib/dataGrid/dataGridFilterConfigurations";
import { sanitizeExportBaseName, saveTextFile } from "@/lib/export/saveTextFile";

const props = defineProps<{ scope: DataGridFilterConfigurationScope; disabled: boolean }>();
const emit = defineEmits<{ load: [rules: DataGridStructuredFilterRule[]] }>();
const { t } = useI18n();

const open = ref(false);
const name = ref("");
const selectedName = ref("");
const configurations = ref<DataGridFilterConfiguration[]>([]);
const fileInput = ref<HTMLInputElement>();
const feedback = ref<{ key: string; error?: boolean }>();
const selected = computed(() => configurations.value.find((configuration) => configuration.name === selectedName.value));
const hasRules = computed(() => props.scope.rules.some((rule) => !!rule.columnName));
const canSave = computed(() => !props.disabled && !!name.value.trim() && hasRules.value);
const nameExists = computed(() => configurations.value.some((configuration) => configuration.name === name.value.trim()));

watch(
  () => props.scope.key,
  () => {
    open.value = false;
    name.value = "";
    selectedName.value = "";
    feedback.value = undefined;
  },
);

function refreshConfigurations() {
  configurations.value = readDataGridFilterConfigurations(props.scope.key);
  if (!selected.value) selectedName.value = "";
}

function toggleConfigurations() {
  open.value = !open.value;
  if (open.value) refreshConfigurations();
}

function createConfiguration(): DataGridFilterConfiguration {
  return { version: 1, name: name.value.trim(), rules: props.scope.rules.filter((rule) => !!rule.columnName) };
}

function saveConfiguration() {
  if (!canSave.value) return;
  const configuration = createConfiguration();
  if (!saveDataGridFilterConfiguration(props.scope.key, configuration)) {
    feedback.value = { key: "grid.filterConfigurationStorageFailed", error: true };
    return;
  }
  refreshConfigurations();
  selectedName.value = configuration.name;
  name.value = configuration.name;
  feedback.value = { key: "grid.filterConfigurationSaved" };
  appendDebugLog("info", "[DBX][filter-configuration:saved]", { rules: configuration.rules.length });
}

function loadConfiguration(configuration: DataGridFilterConfiguration) {
  if (props.disabled) return;
  const { columns, modes } = props.scope;
  if (configuration.rules.some((rule) => !columns.includes(rule.columnName) || !modes.includes(rule.mode))) {
    feedback.value = { key: "grid.filterConfigurationIncompatible", error: true };
    return;
  }
  name.value = configuration.name;
  emit("load", configuration.rules);
  feedback.value = { key: "grid.filterConfigurationLoaded" };
  appendDebugLog("info", "[DBX][filter-configuration:loaded]", { rules: configuration.rules.length });
}

function deleteConfiguration() {
  if (props.disabled || !selected.value) return;
  if (!removeDataGridFilterConfiguration(props.scope.key, selected.value.name)) {
    feedback.value = { key: "grid.filterConfigurationStorageFailed", error: true };
    return;
  }
  refreshConfigurations();
  feedback.value = { key: "grid.filterConfigurationDeleted" };
}

async function importConfiguration(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || props.disabled) return;
  const scopeKey = props.scope.key;
  try {
    const configuration = parseDataGridFilterConfiguration(await file.text());
    if (props.scope.key !== scopeKey) return;
    if (configuration) loadConfiguration(configuration);
    else feedback.value = { key: "grid.filterConfigurationInvalidFile", error: true };
  } catch {
    if (props.scope.key === scopeKey) feedback.value = { key: "grid.filterConfigurationInvalidFile", error: true };
  }
}

async function exportConfiguration() {
  if (!canSave.value) return;
  const configuration = createConfiguration();
  try {
    await saveTextFile(JSON.stringify(configuration, null, 2), `${sanitizeExportBaseName(configuration.name) || "filter-configuration"}.json`, "JSON", "json");
  } catch {
    feedback.value = { key: "grid.filterConfigurationExportFailed", error: true };
  }
}
</script>

<template>
  <Button type="button" size="sm" variant="ghost" class="h-7 gap-1.5 px-2 text-xs" data-filter-configuration-toggle :disabled="disabled" :aria-expanded="open" @click="toggleConfigurations"> <Bookmark class="h-3.5 w-3.5" />{{ t("grid.filterConfigurations") }} </Button>
  <div v-if="open" class="min-w-0 basis-full space-y-1.5 rounded-md border bg-muted/20 p-2" data-filter-configurations>
    <div class="flex flex-wrap items-center gap-1.5">
      <select v-model="selectedName" :aria-label="t('grid.filterConfigurationSavedList')" class="h-7 min-w-0 flex-1 rounded-md border bg-background px-1.5 text-xs" data-filter-configuration-select :disabled="disabled">
        <option value="">{{ t("grid.filterConfigurationSavedList") }}</option>
        <option v-for="configuration in configurations" :key="configuration.name" :value="configuration.name">{{ configuration.name }}</option>
      </select>
      <Button type="button" size="sm" variant="outline" class="h-7 px-2 text-xs" data-filter-configuration-load :disabled="disabled || !selected" @click="selected && loadConfiguration(selected)">{{ t("grid.filterConfigurationLoad") }}</Button>
      <Button type="button" size="sm" variant="ghost" class="h-7 px-2 text-xs" data-filter-configuration-delete :disabled="disabled || !selected" @click="deleteConfiguration">{{ t("common.delete") }}</Button>
    </div>
    <div class="flex flex-wrap items-center gap-1.5">
      <Input v-model="name" :aria-label="t('grid.filterConfigurationName')" :placeholder="t('grid.filterConfigurationName')" class="h-7 min-w-28 flex-1 px-1.5 text-xs" data-filter-configuration-name :disabled="disabled" />
      <Button type="button" size="sm" variant="outline" class="h-7 px-2 text-xs" data-filter-configuration-save :disabled="!canSave" @click="saveConfiguration">{{ t(nameExists ? "grid.filterConfigurationUpdate" : "common.save") }}</Button>
      <Button type="button" size="sm" variant="ghost" class="h-7 px-2 text-xs" data-filter-configuration-import-button :disabled="disabled" @click="fileInput?.click()">{{ t("grid.filterConfigurationImport") }}</Button>
      <Button type="button" size="sm" variant="ghost" class="h-7 px-2 text-xs" data-filter-configuration-export :disabled="!canSave" @click="exportConfiguration">{{ t("grid.filterConfigurationExport") }}</Button>
      <input ref="fileInput" type="file" accept=".json,application/json" class="hidden" data-filter-configuration-file @change="importConfiguration" />
    </div>
    <p v-if="feedback" role="status" class="text-xs" :class="feedback.error ? 'text-destructive' : 'text-muted-foreground'">{{ t(feedback.key) }}</p>
  </div>
</template>
