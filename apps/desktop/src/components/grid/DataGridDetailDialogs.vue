<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { Braces, Code2, Copy, ListTree, Search, TableProperties } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import DataGridRowComparison from "@/components/grid/DataGridRowComparison.vue";
import DataGridRowJsonPreview from "@/components/grid/DataGridRowJsonPreview.vue";
import RedisJsonEditor from "@/components/redis/RedisJsonEditor.vue";
import { cellDetailPreviewText } from "@/lib/dataGrid/cellDetailPresentation";
import { dataGridRowDetailPreviewFields, filterDataGridDetailFields, type DataGridCellDetail, type DataGridColumnDetail, type DataGridRowDetail } from "@/lib/dataGrid/dataGridDetail";
import type { DatabaseType } from "@/types/database";
import { detailNavigationDelta, shouldIgnoreDataGridDetailNavigation, type DataGridDetailNavigationDelta } from "@/lib/dataGrid/dataGridDetailNavigation";

const { t } = useI18n();
const props = defineProps<{
  rowDetail: DataGridRowDetail | null;
  detailRowIds?: readonly number[];
  detailForRow?: (id: number) => DataGridRowDetail | null;
  columnDetail: DataGridColumnDetail | null;
  canPreviewRowJson?: boolean;
  /** Stored document as formatted JSON (MongoDB); enables the Fields / JSON tabs. */
  rowDocumentJson?: string;
  databaseType?: DatabaseType;
  typeColorClass: (type: string) => string;
  openImagePreview: (src: string, title: string) => void;
  copyRowDetailFieldValue: (field: DataGridCellDetail) => void;
  copyColumnDetailFieldValue: (field: DataGridCellDetail) => void;
  copyRowDetailJson: () => void;
  copyRowDetailTsv: () => void;
  copyColumnDetailJson: () => void;
  copyColumnDetailTsv: () => void;
  copyColumnDetailColumnName: () => void;
}>();

const emit = defineEmits<{
  navigateRow: [delta: DataGridDetailNavigationDelta];
  navigateColumn: [delta: DataGridDetailNavigationDelta];
}>();

const rowOpen = defineModel<boolean>("rowOpen", { default: false });
const columnOpen = defineModel<boolean>("columnOpen", { default: false });
const rowSearch = ref("");
const comparisonSearch = ref("");
const compareSelection = ref(true);
const canCompare = computed(() => !!props.detailForRow && (props.detailRowIds?.length ?? 0) > 1);
const comparing = computed(() => canCompare.value && compareSelection.value);
const columnSearch = ref("");
const rowJsonPreview = ref(false);
const showRowJsonPreview = computed(() => props.canPreviewRowJson && rowJsonPreview.value);
const rowJsonFields = computed(() => (showRowJsonPreview.value && props.rowDetail ? dataGridRowDetailPreviewFields(props.rowDetail, props.databaseType) : []));
const filteredRowFields = computed(() => (props.rowDetail ? filterDataGridDetailFields(props.rowDetail.fields, rowSearch.value) : []));
const filteredColumnFields = computed(() => (props.columnDetail ? filterDataGridDetailFields(props.columnDetail.fields, columnSearch.value) : []));

const rowView = ref<"fields" | "json">("fields");
const showRowDocumentJson = computed(() => rowView.value === "json" && props.rowDocumentJson !== undefined);

watch(rowOpen, (open) => {
  if (!open) {
    rowJsonPreview.value = false;
    comparisonSearch.value = "";
    compareSelection.value = true;
  }
});

// The dialog must be arrow-navigable the moment it opens. FocusScope's default
// focuses the first tabbable element — the search input — whose arrows move
// the caret and are ignored by shouldIgnoreDataGridDetailNavigation. Cancel the
// default and focus the content root instead (event.target is the FocusScope
// container, i.e. the rendered dialog content element).
function focusDetailDialogContentOnOpen(event: Event) {
  event.preventDefault();
  (event.target as HTMLElement | null)?.focus();
}

function onRowDetailKeydown(event: KeyboardEvent) {
  if (!rowOpen.value || comparing.value || shouldIgnoreDataGridDetailNavigation(event)) return;
  const delta = detailNavigationDelta(event.key, "row");
  if (delta === null) return;
  event.preventDefault();
  event.stopPropagation();
  emit("navigateRow", delta);
}

function onColumnDetailKeydown(event: KeyboardEvent) {
  if (!columnOpen.value || shouldIgnoreDataGridDetailNavigation(event)) return;
  const delta = detailNavigationDelta(event.key, "column");
  if (delta === null) return;
  event.preventDefault();
  event.stopPropagation();
  emit("navigateColumn", delta);
}
</script>

<template>
  <Dialog v-model:open="rowOpen">
    <DialogContent v-if="rowDetail" tabindex="-1" class="sm:max-w-[960px] max-h-[85vh] flex flex-col overflow-hidden" @open-auto-focus="focusDetailDialogContentOnOpen" @keydown="onRowDetailKeydown">
      <DialogHeader class="shrink-0 pr-8">
        <DialogTitle class="flex min-w-0 items-center gap-2 text-sm"
          ><ListTree class="h-4 w-4 shrink-0 text-muted-foreground" /><span class="min-w-0 truncate">{{ comparing ? t("grid.selectedRows", { count: detailRowIds?.length }) : t("grid.rowDetailsFor", { row: rowDetail.rowNumber }) }}</span></DialogTitle
        >
      </DialogHeader>
      <div class="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Button v-if="canCompare" size="sm" variant="outline" class="h-7 text-xs" @click="compareSelection = !compareSelection">{{ comparing ? t("grid.rowDetailsFor", { row: rowDetail.rowNumber }) : t("grid.selectedRows", { count: detailRowIds?.length }) }}</Button>
        <div v-if="!comparing && rowDocumentJson !== undefined" data-row-detail-view-tabs class="flex shrink-0 items-center overflow-hidden rounded-md border" role="tablist">
          <Button variant="ghost" size="sm" role="tab" class="h-7 rounded-none px-2 text-xs" :class="{ 'bg-accent text-foreground': rowView === 'fields' }" :aria-selected="rowView === 'fields'" @click="rowView = 'fields'"><ListTree class="mr-1.5 h-3 w-3" />{{ t("grid.rowDetailFieldsTab") }}</Button
          ><Button variant="ghost" size="sm" role="tab" class="h-7 rounded-none border-l px-2 text-xs" :class="{ 'bg-accent text-foreground': rowView === 'json' }" :aria-selected="rowView === 'json'" @click="rowView = 'json'"><Braces class="mr-1.5 h-3 w-3" />JSON</Button>
        </div>
        <span class="mr-auto whitespace-nowrap">{{ t("grid.columnsCount", { count: rowDetail.fields.length }) }}</span>
        <Input v-if="comparing" v-model="comparisonSearch" :placeholder="t('grid.searchColumn')" class="h-7 w-56 max-w-full text-xs" />
        <div v-else-if="!showRowJsonPreview && !showRowDocumentJson" class="relative w-56 max-w-full">
          <Search class="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" /><Input v-model="rowSearch" :placeholder="t('grid.detailSearchPlaceholder')" class="h-7 pl-7 text-xs" />
        </div>
        <Button v-if="!comparing && canPreviewRowJson" :variant="showRowJsonPreview ? 'secondary' : 'outline'" size="sm" class="h-7 text-xs" :aria-pressed="showRowJsonPreview" @click="rowJsonPreview = !rowJsonPreview"> <Code2 class="mr-1.5 h-3 w-3" />{{ t("grid.rowJsonPreview") }} </Button>
      </div>
      <DataGridRowComparison v-if="comparing && detailRowIds && detailForRow" :row-ids="detailRowIds" :detail-for="detailForRow" :search="comparisonSearch" :database-type="databaseType" :copy-field="copyRowDetailFieldValue" />
      <div v-else-if="showRowDocumentJson" data-row-detail-document-json class="h-[60vh] min-h-48 shrink overflow-hidden rounded-md border bg-background">
        <RedisJsonEditor :key="rowDetail.rowId" :model-value="rowDocumentJson ?? ''" read-only class="h-full" />
      </div>
      <div v-else-if="showRowJsonPreview" class="min-h-0 flex-1 overflow-auto rounded-md border bg-muted/20">
        <DataGridRowJsonPreview :key="rowDetail.rowId" :fields="rowJsonFields" :preview-hint="(count) => t('grid.largeValuePreviewHint', { count })" />
      </div>
      <div v-else class="min-h-0 flex-1 overflow-auto rounded border">
        <table class="w-full min-w-[640px] table-fixed text-xs">
          <thead class="sticky top-0 z-10 bg-muted text-muted-foreground">
            <tr class="border-b">
              <th class="w-16 px-3 py-2 text-left font-medium">{{ t("grid.fieldIndex") }}</th>
              <th class="w-56 px-3 py-2 text-left font-medium">{{ t("grid.columnName") }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t("grid.cellValue") }}</th>
              <th class="w-10 px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            <tr v-for="(field, index) in filteredRowFields" :key="`${field.colIndex}:${field.column}`" class="border-b align-top last:border-b-0">
              <td class="px-3 py-2 text-muted-foreground tabular-nums">{{ index + 1 }}</td>
              <td class="px-3 py-2">
                <div class="font-medium break-words">{{ field.column }}</div>
                <div :class="field.type ? typeColorClass(field.type) : 'text-muted-foreground'" class="mt-1 text-[11px] break-all">{{ field.type || "-" }}</div>
                <div v-if="field.comment" class="mt-1 text-[11px] text-muted-foreground whitespace-pre-wrap">{{ field.comment }}</div>
              </td>
              <td class="w-full max-w-0 px-3 py-2">
                <div class="mb-1 text-[11px] text-muted-foreground">{{ (field.isNull ?? field.value === null) ? t("grid.nullValue") : t("grid.valueLength") }}: {{ (field.isNull ?? field.value === null) ? "true" : field.length }}</div>
                <a v-if="field.imagePreviewUrl" :href="field.imagePreviewUrl" role="button" class="mb-2 block max-h-48 overflow-hidden rounded border bg-muted/20" @click.prevent="openImagePreview(field.imagePreviewUrl, field.column)"
                  ><img :src="field.imagePreviewUrl" :alt="field.column" loading="lazy" decoding="async" referrerpolicy="no-referrer" class="max-h-48 w-full object-contain"
                /></a>
                <pre class="dbx-data-grid-value-font max-h-44 overflow-auto rounded border bg-muted/20 p-2 text-xs whitespace-pre-wrap break-words" :class="{ 'italic text-muted-foreground': field.isNull ?? field.value === null }">{{ cellDetailPreviewText(field, databaseType) }}</pre>
                <div v-if="field.isValuePreviewTruncated" class="mt-1 text-[11px] text-muted-foreground">{{ t("grid.largeValuePreviewHint", { count: field.rawValuePreview.length }) }}</div>
                <div v-if="field.formattedJson" class="mt-2 space-y-1">
                  <div class="text-muted-foreground">{{ t("grid.formattedJson") }}</div>
                  <pre class="dbx-data-grid-value-font max-h-44 overflow-auto rounded border bg-muted/20 p-2 text-xs whitespace-pre-wrap break-words">{{ field.formattedJson }}</pre>
                </div>
              </td>
              <td class="px-2 py-2">
                <Button variant="ghost" size="icon" class="h-6 w-6" :title="t('grid.copyValue')" @click="copyRowDetailFieldValue(field)"><Copy class="h-3 w-3" /></Button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="rowSearch && !filteredRowFields.length" class="px-3 py-6 text-center text-xs text-muted-foreground">{{ t("grid.detailSearchNoMatch") }}</div>
      </div>
      <DialogFooter v-if="!comparing" class="shrink-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
        ><div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="copyRowDetailJson"><Copy class="mr-1.5 h-3 w-3" />{{ t("grid.copyRow") }}</Button
          ><Button variant="outline" size="sm" class="h-7 text-xs" @click="copyRowDetailTsv"><Copy class="mr-1.5 h-3 w-3" />{{ t("grid.copyRowTsv") }}</Button>
        </div></DialogFooter
      >
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="columnOpen">
    <DialogContent v-if="columnDetail" tabindex="-1" class="sm:max-w-[900px] max-h-[85vh] flex flex-col overflow-hidden" @open-auto-focus="focusDetailDialogContentOnOpen" @keydown="onColumnDetailKeydown">
      <DialogHeader class="shrink-0 pr-8"
        ><DialogTitle class="flex min-w-0 items-center gap-2 text-sm"
          ><TableProperties class="h-4 w-4 shrink-0 text-muted-foreground" /><span class="min-w-0 truncate">{{ t("grid.columnDetailsFor", { column: columnDetail.column }) }}</span></DialogTitle
        ></DialogHeader
      >
      <div class="grid shrink-0 gap-3 rounded border bg-muted/20 p-3 text-xs sm:grid-cols-3">
        <div>
          <div class="text-muted-foreground">{{ t("grid.columnName") }}</div>
          <div class="font-medium break-all">{{ columnDetail.column }}</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("grid.columnType") }}</div>
          <div :class="columnDetail.type ? typeColorClass(columnDetail.type) : 'text-muted-foreground'">{{ columnDetail.type || "-" }}</div>
        </div>
        <div>
          <div class="text-muted-foreground">{{ t("grid.rowCount") }}</div>
          <div>{{ columnDetail.fields.length }}</div>
        </div>
        <div class="sm:col-span-3">
          <div class="text-muted-foreground">{{ t("grid.columnComment") }}</div>
          <div class="whitespace-pre-wrap break-words">{{ columnDetail.comment || t("grid.noComment") }}</div>
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
        <span class="whitespace-nowrap">{{ t("grid.rowCount") }}: {{ columnDetail.fields.length }}</span>
        <div class="relative ml-auto w-56 max-w-full"><Search class="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" /><Input v-model="columnSearch" :placeholder="t('grid.detailSearchPlaceholder')" class="h-7 pl-7 text-xs" /></div>
      </div>
      <div class="min-h-0 flex-1 overflow-auto rounded border">
        <table class="w-full min-w-[500px] text-xs">
          <thead class="sticky top-0 z-10 bg-muted text-muted-foreground">
            <tr class="border-b">
              <th class="w-24 px-3 py-2 text-left font-medium">{{ t("grid.rowNumber") }}</th>
              <th class="px-3 py-2 text-left font-medium">{{ t("grid.cellValue") }}</th>
              <th class="w-10 px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            <tr v-for="field in filteredColumnFields" :key="`${field.rowId}:${field.colIndex}`" class="border-b align-top last:border-b-0">
              <td class="px-3 py-2 tabular-nums">{{ field.rowNumber }}</td>
              <td class="w-full max-w-0 px-3 py-2">
                <div class="mb-1 text-[11px] text-muted-foreground">{{ (field.isNull ?? field.value === null) ? t("grid.nullValue") : t("grid.valueLength") }}: {{ (field.isNull ?? field.value === null) ? "true" : field.length }}</div>
                <a v-if="field.imagePreviewUrl" :href="field.imagePreviewUrl" role="button" class="mb-2 block max-h-40 overflow-hidden rounded border bg-muted/20" @click.prevent="openImagePreview(field.imagePreviewUrl, field.column)"
                  ><img :src="field.imagePreviewUrl" :alt="field.column" loading="lazy" decoding="async" referrerpolicy="no-referrer" class="max-h-40 w-full object-contain"
                /></a>
                <pre class="dbx-data-grid-value-font max-h-36 overflow-auto rounded border bg-muted/20 p-2 text-xs whitespace-pre-wrap break-words" :class="{ 'italic text-muted-foreground': field.isNull ?? field.value === null }">{{ cellDetailPreviewText(field, databaseType) }}</pre>
                <div v-if="field.isValuePreviewTruncated" class="mt-1 text-[11px] text-muted-foreground">{{ t("grid.largeValuePreviewHint", { count: field.rawValuePreview.length }) }}</div>
                <div v-if="field.formattedJson" class="mt-2 space-y-1">
                  <div class="text-muted-foreground">{{ t("grid.formattedJson") }}</div>
                  <pre class="dbx-data-grid-value-font max-h-36 overflow-auto rounded border bg-muted/20 p-2 text-xs whitespace-pre-wrap break-words">{{ field.formattedJson }}</pre>
                </div>
              </td>
              <td class="px-2 py-2">
                <Button variant="ghost" size="icon" class="h-6 w-6" :title="t('grid.copyValue')" @click="copyColumnDetailFieldValue(field)"><Copy class="h-3 w-3" /></Button>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="columnSearch && !filteredColumnFields.length" class="px-3 py-6 text-center text-xs text-muted-foreground">{{ t("grid.detailSearchNoMatch") }}</div>
      </div>
      <DialogFooter class="shrink-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
        ><div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="copyColumnDetailJson"><Copy class="mr-1.5 h-3 w-3" />{{ t("grid.copyColumnValues") }}</Button
          ><Button variant="outline" size="sm" class="h-7 text-xs" @click="copyColumnDetailTsv"><Copy class="mr-1.5 h-3 w-3" />{{ t("grid.copyColumnTsv") }}</Button>
        </div>
        <Button variant="ghost" size="sm" class="h-7 text-xs" @click="copyColumnDetailColumnName"><Copy class="mr-1.5 h-3 w-3" />{{ t("grid.copyColumnName") }}</Button></DialogFooter
      >
    </DialogContent>
  </Dialog>
</template>
