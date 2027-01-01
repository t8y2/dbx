<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { Copy, Plus, RotateCcw, Trash2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import DataGridFilterBuilder from "@/components/grid/DataGridFilterBuilder.vue";
import DataGridLocalFilterSummary from "@/components/grid/DataGridLocalFilterSummary.vue";
import type { DataGridLocalFilterSummaryItem } from "@/components/grid/DataGridLocalFilterSummary.vue";
import type { DataGridStructuredFilterRule } from "@/composables/useDataGridFilterBuilder";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import type { DataGridDistinctValueSource, DataGridDistinctValueSuggestionState, DataGridDistinctValueSuggestionTarget } from "@/lib/dataGrid/dataGridDistinctValueSuggestions";
import type { DataGridLocalFilterOption } from "@/lib/dataGrid/dataGridLocalColumnFilterState";

const props = defineProps<{
  sqlPreview: string;
  includeSort?: boolean;
  rules: DataGridStructuredFilterRule[];
  columns: string[];
  filteredColumns: string[];
  commentByColumn?: ReadonlyMap<string, string>;
  dateTimeColumns?: ReadonlySet<string>;
  modeOptions: Array<{ value: DataGridContextFilterMode; labelKey: string }>;
  columnSearch: string;
  applyOnlyBusy?: boolean;
  disabled?: boolean;
  hasLocalColumnFilters?: boolean;
  localFilterCount?: number;
  localFilterSummaries?: DataGridLocalFilterSummaryItem[];
  valueSuggestions?: DataGridDistinctValueSuggestionState;
}>();

const emit = defineEmits<{
  "update:columnSearch": [value: string];
  ensureRule: [];
  addRule: [];
  applyOnly: [id: string];
  apply: [];
  reset: [];
  clear: [];
  clearLocalFilter: [columnIndex?: number];
  copySql: [];
  removeRule: [id: string];
  moveRule: [id: string, targetIndex: number];
  updateRule: [id: string, patch: Partial<DataGridStructuredFilterRule>];
  openValueSuggestions: [id: string, target: DataGridDistinctValueSuggestionTarget];
  closeValueSuggestions: [];
  updateValueSuggestionSearch: [value: string];
  updateValueSuggestionSource: [source: DataGridDistinctValueSource];
  selectValueSuggestion: [option: DataGridLocalFilterOption];
  toggleValueSuggestion: [option: DataGridLocalFilterOption];
  toggleAllValueSuggestions: [];
  applyValueSuggestions: [];
  customModeOrder: [];
}>();

const { t } = useI18n();
const rulesScrollerRef = ref<HTMLElement>();
const filterBuilderRef = ref<InstanceType<typeof DataGridFilterBuilder>>();

function focusRuleValue(ruleId: string) {
  filterBuilderRef.value?.focusFilterRuleValue(ruleId);
}

defineExpose({ focusRuleValue });
const previewText = computed(() => props.sqlPreview || t("grid.filterSqlPreviewEmpty"));

onMounted(() => emit("ensureRule"));

watch(
  () => props.rules.length,
  async (ruleCount, previousRuleCount) => {
    if (ruleCount <= previousRuleCount) return;
    await nextTick();
    window.requestAnimationFrame(() => {
      const scroller = rulesScrollerRef.value;
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
  },
);
</script>

<template>
  <section data-grid-filter-workbench class="shrink-0 border-b bg-muted/10 text-foreground">
    <slot name="filter-group-controls" />
    <div ref="rulesScrollerRef" data-filter-rules-scroll class="filter-rules-scroll min-h-11 overflow-auto px-3 py-2">
      <slot name="column-conditions"><DataGridLocalFilterSummary v-if="hasLocalColumnFilters" class="mb-1.5" :count="localFilterCount ?? 0" :summaries="localFilterSummaries ?? []" @clear-all="emit('clearLocalFilter')" @clear-column="(columnIndex) => emit('clearLocalFilter', columnIndex)" /> </slot>
      <DataGridFilterBuilder
        ref="filterBuilderRef"
        class="min-w-[560px]"
        :rules="rules"
        :show-apply-only="true"
        :apply-only-busy="applyOnlyBusy"
        :columns="columns"
        :filtered-columns="filteredColumns"
        :comment-by-column="commentByColumn"
        :date-time-columns="dateTimeColumns"
        :mode-options="modeOptions"
        :column-search="columnSearch"
        :disabled="disabled"
        :value-suggestions="valueSuggestions"
        layout="panel"
        :show-header="false"
        :show-footer="false"
        @add="emit('addRule')"
        @apply-only="emit('applyOnly', $event)"
        @apply="emit('apply')"
        @reset="emit('reset')"
        @clear="emit('clear')"
        @remove="emit('removeRule', $event)"
        @move="(id, targetIndex) => emit('moveRule', id, targetIndex)"
        @update-rule="(id, patch) => emit('updateRule', id, patch)"
        @update:column-search="emit('update:columnSearch', $event)"
        @open-value-suggestions="(id, target) => emit('openValueSuggestions', id, target)"
        @close-value-suggestions="emit('closeValueSuggestions')"
        @update-value-suggestion-search="emit('updateValueSuggestionSearch', $event)"
        @update-value-suggestion-source="emit('updateValueSuggestionSource', $event)"
        @select-value-suggestion="emit('selectValueSuggestion', $event)"
        @toggle-value-suggestion="emit('toggleValueSuggestion', $event)"
        @toggle-all-value-suggestions="emit('toggleAllValueSuggestions')"
        @apply-value-suggestions="emit('applyValueSuggestions')"
        @custom-mode-order="emit('customModeOrder')"
      />
    </div>

    <footer class="flex min-w-0 items-center gap-2 border-t bg-background/35 px-2 py-1">
      <Button variant="ghost" size="sm" class="h-7 shrink-0 px-2 text-xs" :disabled="disabled || !columns.length" @click="emit('addRule')"><Plus class="mr-1 h-3.5 w-3.5" />{{ t("grid.filterBuilderAddRule") }}</Button>
      <div class="flex min-w-0 flex-1 items-center gap-1.5 border-l pl-2">
        <span class="shrink-0 text-[11px] font-medium text-muted-foreground">{{ t("grid.filterSqlPreview") }}</span>
        <code class="min-w-0 flex-1 whitespace-pre-wrap break-all max-h-20 overflow-auto rounded bg-muted/35 px-1.5 py-0.5 text-[11px] [font-family:inherit]" :class="sqlPreview ? 'text-foreground' : 'text-muted-foreground'" :title="previewText">{{ previewText }}</code>
        <Button variant="ghost" size="icon" class="h-6 w-6 shrink-0" :disabled="!sqlPreview" :aria-label="t('grid.copyFilterSql')" @click="emit('copySql')"><Copy class="h-3 w-3" /></Button>
      </div>
      <Button variant="outline" size="sm" class="h-7 shrink-0 px-2 text-xs" @click="emit('reset')"><RotateCcw class="mr-1 h-3.5 w-3.5" />{{ t("grid.resetFilterBuilder") }}</Button>
      <Button variant="ghost" size="sm" class="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-destructive" @click="emit('clear')"><Trash2 class="mr-1 h-3.5 w-3.5" />{{ t("grid.clearFilter") }}</Button>
      <Button size="sm" class="h-7 shrink-0 px-3 text-xs" :disabled="disabled" @click="emit('apply')"
        >{{ t("grid.applyFilter") }}<span v-if="includeSort"> + {{ t("grid.sortBuilderTitle") }}</span></Button
      >
    </footer>
  </section>
</template>

<style scoped>
.filter-rules-scroll {
  max-height: 48vh;
  resize: vertical;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
</style>
