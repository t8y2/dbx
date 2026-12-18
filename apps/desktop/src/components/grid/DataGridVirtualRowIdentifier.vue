<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { AlertTriangle, KeyRound } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ColumnInfo } from "@/types/database";

interface VirtualRowIdentifierTargetOption {
  key: string;
  label: string;
  columns: ColumnInfo[];
  selectedColumns: string[];
  legacyPending?: boolean;
  pendingColumns?: string[];
  schemaUnresolved?: boolean;
  applySupported?: boolean;
}

const props = defineProps<{
  targets: VirtualRowIdentifierTargetOption[];
  compact?: boolean;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  apply: [columns: string[], targetKey?: string];
  clear: [targetKey?: string];
}>();

const { t } = useI18n();
const open = ref(false);
const activeTargetKey = ref("");
const draftColumns = ref<string[]>([]);
const activeTarget = computed(() => props.targets.find((target) => target.key === activeTargetKey.value) ?? props.targets.find((target) => target.legacyPending) ?? props.targets[0]);
const activeColumns = computed(() => activeTarget.value?.columns ?? []);
const activeSelectedColumns = computed(() => activeTarget.value?.selectedColumns ?? []);
const legacyPending = computed(() => activeTarget.value?.legacyPending === true);
const schemaUnresolved = computed(() => activeTarget.value?.schemaUnresolved === true);
const hasConfiguredKey = computed(() => activeSelectedColumns.value.length > 0 || legacyPending.value);
const anyConfiguredKey = computed(() => props.targets.some((target) => target.selectedColumns.length > 0 || target.legacyPending === true));
const actionsDisabled = computed(() => props.disabled === true || schemaUnresolved.value);
const applyUnsupported = computed(() => activeTarget.value?.applySupported === false);
const applyDisabled = computed(() => actionsDisabled.value || applyUnsupported.value);
const canApply = computed(() => !applyDisabled.value && draftColumns.value.length > 0);

function resetDraft() {
  const target = activeTarget.value;
  if (!target) {
    draftColumns.value = [];
    return;
  }
  const pending = target.legacyPending ? (target.pendingColumns ?? []) : [];
  draftColumns.value = [...(pending.length > 0 ? pending : target.selectedColumns)];
}

watch(open, (nextOpen) => {
  if (nextOpen) {
    if (!props.targets.some((target) => target.key === activeTargetKey.value)) {
      activeTargetKey.value = (props.targets.find((target) => target.legacyPending) ?? props.targets[0])?.key ?? "";
    }
    resetDraft();
  }
});
watch(
  () => activeTarget.value?.key,
  () => {
    if (open.value) resetDraft();
  },
);

function toggleColumn(column: string, checked: boolean) {
  const selected = new Set(draftColumns.value);
  if (checked) selected.add(column);
  else selected.delete(column);
  draftColumns.value = activeColumns.value.filter((candidate) => selected.has(candidate.name)).map((candidate) => candidate.name);
}

function apply() {
  if (!canApply.value) return;
  emit("apply", [...draftColumns.value], activeTarget.value?.key);
  open.value = false;
}

function clear() {
  if (actionsDisabled.value) return;
  emit("clear", activeTarget.value?.key);
  open.value = false;
}
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <Button
        data-toolbar-action="virtual-row-identifier"
        variant="ghost"
        size="sm"
        :class="['data-grid-topbar-action-button h-5 shrink-0 px-1.5 text-xs', compact ? 'data-grid-topbar-action-button--compact' : '', anyConfiguredKey && !schemaUnresolved ? 'bg-primary/10 text-primary hover:bg-primary/15' : 'text-amber-700 hover:bg-amber-500/10 dark:text-amber-300']"
        :disabled="disabled"
        :aria-label="t('grid.virtualRowIdentifier')"
        :aria-pressed="anyConfiguredKey"
        :title="t('grid.virtualRowIdentifier')"
      >
        <KeyRound class="data-grid-topbar-action-icon h-3 w-3" />
        <span class="data-grid-topbar-action-label" :class="{ 'data-grid-topbar-action-label--compact': compact }">{{ t("grid.virtualRowIdentifier") }}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" class="w-80 p-0">
      <div class="border-b px-3 py-2.5">
        <div class="text-sm font-semibold">{{ t("grid.virtualRowIdentifierTitle") }}</div>
        <div class="mt-1 text-xs text-muted-foreground">{{ t("grid.virtualRowIdentifierDescription") }}</div>
      </div>
      <div v-if="targets.length > 1" class="border-b px-3 py-2">
        <select v-model="activeTargetKey" class="w-full rounded border bg-background px-2 py-1 text-xs" :aria-label="t('grid.virtualRowIdentifierTitle')">
          <option v-for="target in targets" :key="target.key" :value="target.key">{{ target.label }}</option>
        </select>
      </div>
      <div class="flex gap-2 border-b bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{{ t("grid.virtualRowIdentifierWarning") }}</span>
      </div>
      <div v-if="schemaUnresolved" class="flex gap-2 border-b bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{{ t("grid.virtualRowIdentifierSchemaUnresolved") }}</span>
      </div>
      <div v-else-if="legacyPending" class="flex gap-2 border-b bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{{ t("grid.virtualRowIdentifierLegacyPending") }}</span>
      </div>
      <div v-if="!schemaUnresolved && applyUnsupported" class="flex gap-2 border-b bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{{ t("grid.virtualRowIdentifierUnsupported") }}</span>
      </div>
      <div class="max-h-64 overflow-auto p-1.5">
        <label v-for="column in activeColumns" :key="column.name" class="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted/70">
          <input type="checkbox" class="h-3.5 w-3.5 accent-primary" :checked="draftColumns.includes(column.name)" :disabled="applyDisabled" @change="toggleColumn(column.name, ($event.target as HTMLInputElement).checked)" />
          <span class="min-w-0 flex-1 truncate font-mono">{{ column.name }}</span>
          <span v-if="column.is_nullable" class="shrink-0 text-[10px] text-muted-foreground">NULL</span>
        </label>
      </div>
      <div class="flex items-center justify-between gap-2 border-t px-3 py-2">
        <Button v-if="hasConfiguredKey" type="button" variant="ghost" size="sm" :disabled="actionsDisabled" @click="clear">{{ t("grid.virtualRowIdentifierClear") }}</Button>
        <span v-else />
        <Button type="button" size="sm" :disabled="!canApply" @click="apply">{{ t("grid.virtualRowIdentifierApply") }}</Button>
      </div>
    </PopoverContent>
  </Popover>
</template>
