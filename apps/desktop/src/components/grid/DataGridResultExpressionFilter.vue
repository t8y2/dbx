<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { loadDataGridConditionHistory, rememberDataGridConditionHistory, type DataGridConditionHistoryScope } from "@/lib/dataGrid/dataGridConditionHistory";
import { appendResultCondition, compileResultExpression, resultFilterOperators, type ResultFilterOperator } from "@/lib/dataGrid/dataGridResultExpression";

const props = defineProps<{
  expression: string;
  columns: readonly string[];
  columnTypes: readonly (string | undefined)[];
  historyScope: DataGridConditionHistoryScope;
  loadedRows: number;
  shownRows: number;
}>();
const emit = defineEmits<{ apply: [expression: string]; close: [] }>();
const { t } = useI18n();
const draft = ref(props.expression);
const history = ref(loadDataGridConditionHistory("resultFilter", props.historyScope));
const invalid = ref(false);
const column = ref("");
const operator = ref<ResultFilterOperator>("=");
const value = ref("");
const join = ref<"AND" | "OR">("AND");
const needsValue = computed(() => operator.value !== "IS NULL" && operator.value !== "IS NOT NULL");
const available = computed(() => {
  const counts = new Map<string, number>();
  for (const name of props.columns) counts.set(name, (counts.get(name) ?? 0) + 1);
  return props.columns.filter((name) => name && counts.get(name) === 1);
});
watch(
  available,
  (names) => {
    if (!names.includes(column.value)) column.value = names[0] ?? "";
  },
  { immediate: true },
);
watch(draft, () => (invalid.value = false));

function append() {
  if (!column.value) return;
  draft.value = appendResultCondition(draft.value, column.value, operator.value, value.value, join.value);
  value.value = "";
}

function apply(event?: KeyboardEvent) {
  if (event?.isComposing) return;
  const input = draft.value.trim();
  if (input && !compileResultExpression(input, props.columns, props.columnTypes)) {
    invalid.value = true;
    return;
  }
  if (input) history.value = rememberDataGridConditionHistory("resultFilter", props.historyScope, input);
  emit("apply", input);
}

function clear() {
  draft.value = "";
  value.value = "";
  emit("apply", "");
}
</script>

<template>
  <div data-result-expression class="flex shrink-0 flex-col gap-1.5 border-b bg-muted/20 px-2 py-1.5 text-xs" @keydown.stop @keydown.esc="emit('close')">
    <div class="flex flex-wrap items-center gap-1.5">
      <span class="font-medium">{{ t("grid.resultExpression") }}</span>
      <select v-model="join" class="h-6 rounded border bg-background px-1 disabled:opacity-50" :disabled="!draft.trim()" aria-label="AND / OR">
        <option>AND</option>
        <option>OR</option>
      </select>
      <select v-model="column" class="h-6 min-w-20 max-w-52 rounded border bg-background px-1" :aria-label="t('grid.filterBuilderColumn')">
        <option v-for="name in available" :key="name" :value="name">{{ name }}</option>
      </select>
      <select v-model="operator" class="h-6 rounded border bg-background px-1" aria-label="= / LIKE / IS NULL">
        <option v-for="op in resultFilterOperators" :key="op" :value="op">{{ op }}</option>
      </select>
      <input v-if="needsValue" v-model="value" class="h-6 w-32 min-w-16 rounded border bg-background px-2" :placeholder="t('grid.filterBuilderValue')" :aria-label="t('grid.filterBuilderValue')" @keydown.enter="!$event.isComposing && append()" />
      <Button size="sm" variant="outline" class="h-6 gap-1 px-2 text-xs" :disabled="!column" @click="append"><Plus class="size-3" />{{ t("grid.filterBuilderAddRule") }}</Button>
      <button type="button" class="ml-auto rounded p-1 hover:bg-muted" :aria-label="t('common.close')" @click="emit('close')"><X class="size-3.5" /></button>
    </div>
    <div class="flex min-w-0 items-center gap-1.5">
      <input
        v-model="draft"
        type="text"
        class="h-7 min-w-0 flex-1 rounded border bg-background px-2 font-mono outline-none focus:border-primary"
        :aria-label="t('grid.resultExpression')"
        :aria-invalid="invalid"
        placeholder="status = 1 AND (amount > 100 OR name LIKE '%test%')"
        @keydown.enter="apply"
      />
      <select
        class="h-7 max-w-28 rounded border bg-background px-1 disabled:opacity-50"
        :aria-label="t('grid.mongoFilterHistory')"
        :disabled="!history.length"
        @change="
          draft = ($event.target as HTMLSelectElement).value;
          ($event.target as HTMLSelectElement).selectedIndex = 0;
        "
      >
        <option value="" disabled selected>{{ t("grid.mongoFilterHistory") }}</option>
        <option v-for="item in history" :key="item" :value="item">{{ item }}</option>
      </select>
      <Button size="sm" class="h-7 px-2 text-xs" @click="apply()">{{ t("grid.applyFilter") }}</Button>
      <Button size="sm" variant="ghost" class="h-7 px-2 text-xs" @click="clear">{{ t("common.clear") }}</Button>
    </div>
    <div v-if="invalid" role="alert" class="text-destructive">{{ t("grid.resultExpressionInvalid") }}</div>
    <div v-else class="text-muted-foreground">
      <span v-if="expression" class="font-medium text-primary">{{ t("grid.filterActive") }} · {{ t("grid.rows", { count: shownRows }) }} / </span>
      {{ t("grid.loadedRows", { count: loadedRows }) }} · {{ t("grid.resultExpressionHint") }}
    </div>
  </div>
</template>
