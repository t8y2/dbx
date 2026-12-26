<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { DataCompareRowFilter } from "@/lib/dataGrid/dataCompare";

const props = defineProps<{ side: "source" | "target"; columns: string[]; disabled: boolean }>();
const filter = defineModel<DataCompareRowFilter>({ required: true });
const { t } = useI18n();
const modes = [
  { value: "equals", label: "=" },
  { value: "not-equals", label: "≠" },
  { value: "greater-than", label: ">" },
  { value: "greater-than-or-equal", label: "≥" },
  { value: "less-than", label: "<" },
  { value: "less-than-or-equal", label: "≤" },
  { value: "between", label: "BETWEEN" },
  { value: "is-null", label: "IS NULL" },
  { value: "is-not-null", label: "IS NOT NULL" },
] as const;

function setMode(mode: DataCompareRowFilter["mode"]) {
  filter.value = { ...filter.value, mode };
}
</script>

<template>
  <div class="min-w-0 space-y-1">
    <Label :for="`data-compare-filter-${props.side}`" class="text-xs font-medium">{{ t(props.side === "source" ? "diff.source" : "diff.target") }}</Label>
    <div class="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5">
      <select :id="`data-compare-filter-${props.side}`" :value="filter.columnName" :disabled="disabled" class="h-8 min-w-0 rounded-md border bg-background px-2 text-xs" @change="filter = { ...filter, columnName: ($event.target as HTMLSelectElement).value, value: '', endValue: '' }">
        <option value="">{{ t("dataCompare.noRowFilter") }}</option>
        <option v-for="column in columns" :key="column" :value="column">{{ column }}</option>
      </select>
      <select :value="filter.mode" :aria-label="t('dataCompare.filterOperator')" :disabled="disabled || !filter.columnName" class="h-8 rounded-md border bg-background px-1.5 text-xs" @change="setMode(($event.target as HTMLSelectElement).value as DataCompareRowFilter['mode'])">
        <option v-for="mode in modes" :key="mode.value" :value="mode.value">{{ mode.label }}</option>
      </select>
    </div>
    <div v-if="filter.columnName && filter.mode !== 'is-null' && filter.mode !== 'is-not-null'" class="flex gap-1.5">
      <Input :model-value="filter.value" :disabled="disabled" :aria-label="t('dataCompare.filterValue')" :placeholder="t('dataCompare.filterValue')" class="h-8 min-w-0 text-xs" @update:model-value="filter = { ...filter, value: String($event) }" />
      <Input v-if="filter.mode === 'between'" :model-value="filter.endValue" :disabled="disabled" :aria-label="t('dataCompare.filterEndValue')" :placeholder="t('dataCompare.filterEndValue')" class="h-8 min-w-0 text-xs" @update:model-value="filter = { ...filter, endValue: String($event) }" />
    </div>
  </div>
</template>
