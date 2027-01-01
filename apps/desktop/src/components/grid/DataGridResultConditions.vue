<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowDown, ArrowUp, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { filterModeNeedsValue, isBooleanType, parseFilterValue } from "@/lib/dataGrid/dataGridColumnFilter";
import type { ResultClientFilter, ResultClientFilterMode } from "@/lib/dataGrid/gridClientFilter";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  columns: string[];
  indexes: number[];
  columnTypes: readonly (string | undefined)[];
  databaseType?: DatabaseType;
  filters: Record<number, ResultClientFilter>;
  options: { value: ResultClientFilterMode; labelKey: string }[];
  sortIndex?: number | null;
  sortDirection?: "asc" | "desc" | null;
  showSort: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{
  apply: [filter: ResultClientFilter];
  clear: [index: number];
  sort: [column: string, index: number, direction: "asc" | "desc" | null, mode: "local"];
}>();
const { t } = useI18n();
const index = ref(props.indexes[0]!);
const mode = ref<ResultClientFilterMode>("equals");
const value = ref("");
const active = computed(() => props.filters[index.value]);
watch(
  () => props.indexes,
  (indexes) => {
    if (!indexes.includes(index.value)) index.value = indexes[0]!;
  },
);
watch(
  [index, active],
  () => {
    mode.value = active.value?.mode ?? props.options[0]?.value ?? "equals";
    value.value = String(active.value?.value ?? "");
  },
  { immediate: true },
);
function apply() {
  if (props.disabled || !props.indexes.includes(index.value)) return;
  const type = props.columnTypes[index.value] || "";
  // 文本按原样比较，保留引号、前导空格、空串及大整数。NULL 仅由专用运算符表示。
  const parsed = isBooleanType(type, props.databaseType) ? parseFilterValue(value.value, { data_type: type }, props.databaseType) : value.value;
  const raw = typeof parsed === "boolean" ? parsed : value.value;
  emit("apply", { colIndex: index.value, mode: mode.value, value: filterModeNeedsValue(mode.value) ? raw : null });
}
function sort(direction: "asc" | "desc") {
  if (props.disabled || !props.indexes.includes(index.value)) return;
  const clear = props.sortIndex === index.value && props.sortDirection === direction;
  emit("sort", props.columns[index.value]!, index.value, clear ? null : direction, "local");
}
</script>

<template>
  <div data-result-conditions class="flex shrink-0 flex-wrap items-center gap-1.5 border-b bg-muted/20 px-2 py-1 text-xs" :title="t('tabs.batchLoadedRowsOnly')">
    <span class="font-mono text-muted-foreground">WHERE</span>
    <select v-model="index" data-result-column :disabled="disabled" :aria-label="t('grid.filterBuilderColumn')" class="h-7 min-w-24 max-w-56 rounded border bg-background px-1">
      <option v-for="column in indexes" :key="column" :value="column">{{ column + 1 }} · {{ columns[column] }}{{ filters[column] ? " ✓" : "" }}</option>
    </select>
    <select v-model="mode" data-result-mode :disabled="disabled" :aria-label="t('grid.localFilter')" class="h-7 max-w-48 rounded border bg-background px-1">
      <option v-for="option in options" :key="option.value" :value="option.value">{{ t(option.labelKey) }}</option>
    </select>
    <input
      v-if="filterModeNeedsValue(mode)"
      v-model="value"
      data-result-value
      :disabled="disabled"
      :aria-label="t('grid.filterBuilderValue')"
      :placeholder="t('grid.filterBuilderValue')"
      class="h-7 min-w-24 flex-1 rounded border bg-background px-2"
      @keydown.enter.stop.prevent="!$event.isComposing && apply()"
    />
    <Button type="button" variant="outline" size="sm" class="h-7 px-2 text-xs" data-result-apply :disabled="disabled" @click="apply">{{ t("grid.applyFilter") }}</Button>
    <Button type="button" variant="ghost" size="icon" class="size-7" data-result-clear :title="t('grid.clearFilter')" :aria-label="t('grid.clearFilter')" :disabled="disabled || !active" @click="emit('clear', index)"><X class="size-3.5" /></Button>
    <template v-if="showSort">
      <span class="ml-1 font-mono text-muted-foreground">ORDER BY</span>
      <Button
        v-for="direction in ['asc', 'desc'] as const"
        :key="direction"
        type="button"
        variant="outline"
        size="icon"
        class="size-7 aria-pressed:bg-primary/20"
        :data-result-sort="direction"
        :disabled="disabled"
        :aria-pressed="sortIndex === index && sortDirection === direction"
        :title="t(sortIndex === index && sortDirection === direction ? 'grid.clearSort' : direction === 'asc' ? 'grid.sortAscending' : 'grid.sortDescending')"
        :aria-label="t(direction === 'asc' ? 'grid.sortAscending' : 'grid.sortDescending')"
        @click="sort(direction)"
      >
        <component :is="direction === 'asc' ? ArrowUp : ArrowDown" class="size-3.5" />
      </Button>
    </template>
  </div>
</template>
