<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronLeft, ChevronRight, Copy } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { cellDetailPreviewText } from "@/lib/dataGrid/cellDetailPresentation";
import type { DataGridCellDetail, DataGridRowDetail } from "@/lib/dataGrid/dataGridDetail";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  rowIds: readonly number[];
  detailFor: (id: number) => DataGridRowDetail | null;
  databaseType?: DatabaseType;
  search: string;
  copyField: (field: DataGridCellDetail) => void;
}>();
const { t } = useI18n();
// The first visible selected record stays available for comparison on each
// page. Building full details (JSON, binary previews) for all rows is costly.
const pageSize = 5;
const page = ref(0);
const pages = computed(() => Math.ceil((props.rowIds.length - 1) / pageSize));
watch(
  () => props.rowIds,
  () => {
    page.value = 0;
  },
  { flush: "sync" },
);
const rows = computed(() => {
  const start = 1 + page.value * pageSize;
  return [...props.rowIds.slice(0, 1), ...props.rowIds.slice(start, start + pageSize)].map((id) => props.detailFor(id)).filter((row) => row !== null);
});
const fields = computed(() => {
  const query = props.search.trim().toLowerCase();
  return (rows.value[0]?.fields ?? []).map((field, i) => ({ field, cells: rows.value.map((row) => row.fields[i]) })).filter(({ field }) => !query || field.column.toLowerCase().includes(query) || field.comment.toLowerCase().includes(query));
});
</script>
<template>
  <div class="min-h-0 flex flex-col gap-2" data-row-comparison>
    <div v-if="pages > 1" class="flex gap-2 items-center justify-end text-xs">
      <Button variant="outline" size="icon" class="size-6" :aria-label="t('settings.shortcutGoToPreviousPage')" :disabled="!page" @click="page--"><ChevronLeft class="size-3" /></Button>
      <span class="tabular-nums">{{ page + 1 }} / {{ pages }}</span>
      <Button data-next-rows variant="outline" size="icon" class="size-6" :aria-label="t('settings.shortcutGoToNextPage')" :disabled="page + 1 >= pages" @click="page++"><ChevronRight class="size-3" /></Button>
    </div>
    <div :key="page" class="min-h-0 overflow-auto rounded border">
      <table class="w-full table-fixed text-xs text-left" :style="{ minWidth: 180 + rows.length * 210 + 'px' }">
        <thead class="sticky top-0 z-20 bg-background-solid">
          <tr class="border-b">
            <th scope="col" class="sticky left-0 bg-background-solid w-[180px] p-3">{{ t("grid.columnName") }}</th>
            <th v-for="row in rows" :key="row.rowId" scope="col" class="border-l p-3">{{ t("grid.rowNumber") }} {{ row.rowNumber }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="{ field, cells } in fields" :key="field.colIndex" class="border-b last:border-b-0 align-top">
            <th scope="row" class="sticky left-0 z-10 bg-background-solid p-3 font-medium break-all">
              {{ field.column }}
              <div class="text-muted-foreground text-[11px]">{{ field.type }}</div>
              <div v-if="field.comment" class="text-muted-foreground font-normal">{{ field.comment }}</div>
            </th>
            <td v-for="(cell, index) in cells" :key="rows[index]?.rowId" class="border-l p-2">
              <div v-if="cell" class="flex gap-1 items-start">
                <div class="flex-1 min-w-0 p-1">
                  <pre class="dbx-data-grid-value-font max-h-44 overflow-auto whitespace-pre-wrap break-all" :class="{ 'italic text-muted-foreground': cell.isNull }">{{ cell.isNull ? t("grid.nullValue") : cellDetailPreviewText(cell, databaseType) }}</pre>
                  <div v-if="cell.isValuePreviewTruncated" class="text-[11px] text-muted-foreground">{{ t("grid.largeValuePreviewHint", { count: cell.rawValuePreview.length }) }}</div>
                </div>
                <Button size="icon" variant="ghost" class="size-6 shrink-0 text-muted-foreground" :aria-label="t('grid.copyValue')" @click="copyField(cell)"><Copy class="size-3" /></Button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="!fields.length" class="p-4 text-center text-muted-foreground text-xs">{{ t("grid.detailSearchNoMatch") }}</div>
    </div>
  </div>
</template>
