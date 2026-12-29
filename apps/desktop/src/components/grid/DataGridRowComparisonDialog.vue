<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { GridRowComparison } from "@/lib/dataGrid/dataGridRowComparison";

const props = defineProps<{ comparison: GridRowComparison }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const differencesOnly = ref(false);
const differences = computed(() => props.comparison.fields.filter((field) => field.different));
const fields = computed(() => (differencesOnly.value ? differences.value : props.comparison.fields));
</script>

<template>
  <Dialog open @update:open="(open) => !open && emit('close')">
    <DialogContent data-grid-row-comparison class="flex max-h-[85vh] w-[92vw] flex-col gap-3 sm:max-w-6xl">
      <DialogHeader class="pr-6">
        <DialogTitle>{{ t("grid.compareRows") }} ({{ comparison.labels.length }})</DialogTitle>
        <DialogDescription>{{ t("grid.compareRowsHint") }}</DialogDescription>
      </DialogHeader>
      <label class="flex w-fit items-center gap-2 text-xs">
        <input v-model="differencesOnly" type="checkbox" class="accent-primary" />
        {{ t("grid.compareDifferencesOnly") }} ({{ differences.length }} / {{ comparison.fields.length }})
      </label>
      <div v-if="fields.length" class="min-h-0 overflow-auto rounded-md border" data-native-clipboard>
        <table class="w-full border-separate border-spacing-0 text-left text-xs select-text">
          <thead>
            <tr>
              <th class="sticky top-0 left-0 z-20 min-w-36 border-r border-b bg-muted px-3 py-2" scope="col">{{ t("grid.columnName") }}</th>
              <th v-for="(label, i) in comparison.labels" :key="i" scope="col" class="sticky top-0 z-10 min-w-40 border-r border-b bg-muted px-3 py-2 whitespace-nowrap">{{ t("grid.rowNumber") }} {{ label }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="field in fields" :key="field.index">
              <th scope="row" class="sticky left-0 z-10 max-w-64 border-r border-b bg-background px-3 py-2 align-top break-words" :class="field.different && 'text-primary'">{{ field.name }}</th>
              <td v-for="(value, i) in field.values" :key="i" class="max-w-80 border-r border-b px-3 py-2 align-top font-mono" :data-different="value !== field.values[0] || undefined" :class="value !== field.values[0] && 'bg-amber-500/15 font-semibold'">
                <div class="max-h-44 overflow-auto break-all whitespace-pre-wrap">{{ value }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="p-6 text-center text-sm text-muted-foreground">{{ t("grid.compareNoFields") }}</p>
    </DialogContent>
  </Dialog>
</template>
