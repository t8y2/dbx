<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readImportTaskTemplates, writeImportTaskTemplates, type ImportTaskTemplate } from "@/lib/table/importTaskTemplates";

const { t } = useI18n();
const props = defineProps<{ storageKey: string; table?: string; schema?: string; disabled?: boolean }>();
const selected = defineModel<ImportTaskTemplate | null>({ required: true });
const templates = ref<ImportTaskTemplate[]>([]);
const available = computed(() => templates.value.filter((template) => !props.table || (template.schema === props.schema && template.targetMode === "existing" && template.tasks[0]?.tableName === props.table)));
const editing = ref(false);
const draft = ref("");
const failed = ref(false);

watch(
  () => props.storageKey,
  () => {
    templates.value = readImportTaskTemplates(props.storageKey);
    editing.value = false;
    failed.value = false;
  },
  { immediate: true },
);

function choose(name: string) {
  selected.value = available.value.find((template) => template.name === name) ?? null;
  editing.value = false;
  failed.value = false;
}

function change(remove = false) {
  const current = selected.value;
  if (!current || (!remove && !draft.value.trim())) return;
  const updated = remove ? null : { ...current, name: draft.value.trim() };
  const next = readImportTaskTemplates(props.storageKey).filter((template) => template.name !== current.name);
  if (updated) next.push(updated);
  failed.value = !writeImportTaskTemplates(props.storageKey, next);
  if (failed.value) return;
  templates.value = next;
  choose(updated?.name ?? "");
}
</script>
<template>
  <fieldset v-if="available.length" :disabled="disabled" class="space-y-2 rounded-md border p-3 text-xs" data-task-manager>
    <div class="flex items-center gap-2">
      <label for="table-task-template" class="font-medium">{{ t("tableImport.taskTemplates") }}</label>
      <select id="table-task-template" :value="selected?.name ?? ''" class="h-8 min-w-0 flex-1 rounded-md border bg-background px-2" @change="choose(($event.target as HTMLSelectElement).value)">
        <option value="">{{ t("tableImport.applyTemplate") }}</option>
        <option v-for="template in available" :key="template.name" :value="template.name">{{ template.name }}</option>
      </select>
      <template v-if="selected">
        <Button
          type="button"
          size="sm"
          variant="outline"
          @click="
            draft = selected.name;
            editing = true;
          "
          >{{ t("tableImport.taskRename") }}</Button
        >
        <Button type="button" size="sm" variant="outline" @click="change(true)">{{ t("tableImport.templateDelete") }}</Button>
      </template>
    </div>
    <div v-if="editing" class="flex items-center gap-2">
      <Input v-model="draft" :aria-label="t('tableImport.templateNamePlaceholder')" maxlength="100" @keydown.enter.prevent="change()" />
      <Button size="sm" type="button" :disabled="!draft.trim()" @click="change()">{{ t("common.save") }}</Button>
      <Button size="sm" type="button" variant="outline" @click="editing = false">{{ t("common.cancel") }}</Button>
    </div>
    <p v-if="failed" role="alert" class="text-destructive">{{ t("tableImport.taskStorageError") }}</p>
    <template v-if="selected">
      <p class="text-muted-foreground">{{ t("tableImport.taskPickFiles", { count: new Set(selected.tasks.map((task) => task.fileIndex)).size }) }}</p>
      <div class="max-h-36 overflow-auto">
        <div v-for="(task, index) in selected.tasks" :key="index" class="flex items-center gap-2 py-1 font-mono" :class="{ 'line-through opacity-60': !task.selected }">
          <span>{{ task.fileIndex + 1 }} · {{ task.format.toUpperCase() }} {{ task.sheetName }}</span>
          <span>→</span>
          <span class="min-w-0 flex-1 truncate">{{ [selected.schema, task.tableName].filter(Boolean).join(".") }}</span>
          <span>{{ selected.targetMode === "create" ? t("tableImport.createTable") : selected.mode === "truncate" ? t("tableImport.truncate") : t("tableImport.append") }}</span>
          <span v-if="selected.conflictPolicy === 'updateExisting'">{{ t("tableImport.updateExistingRows") }}</span>
          <span v-else-if="selected.conflictPolicy === 'skip'">{{ t("tableImport.skipDuplicateRows") }}</span>
        </div>
      </div>
    </template>
  </fieldset>
</template>
