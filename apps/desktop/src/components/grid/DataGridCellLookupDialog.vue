<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import * as api from "@/lib/backend/api";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { isBinaryCellColumnType } from "@/lib/dataGrid/binaryCellDownload";
import { isGeometryColumnType } from "@/lib/dataGrid/cellDetailPresentation";
import { isNumericColumnType } from "@/lib/dataGrid/dataGridColumnType";
import { isNumericLiteral } from "@/lib/dataGrid/dataGridColumnFilter";
import { buildDataGridContextFilterCondition } from "@/lib/dataGrid/dataGridSql";
import type { CellValue } from "@/lib/dataGrid/cellValue";
import type { ColumnInfo } from "@/types/database";

const props = defineProps<{ connectionId: string; database: string; columnName: string; value: CellValue; identifierQuote?: string }>();
const emit = defineEmits<{ close: []; lookup: [table: string, column: string, condition: string] }>();
const { t } = useI18n();
const pageSize = 40;
const filter = ref("");
const tables = shallowRef<string[]>([]);
const table = ref("");
const columns = shallowRef<ColumnInfo[]>([]);
const column = shallowRef<ColumnInfo>();
const hasMore = ref(false);
const loadingTables = ref(false);
const loadingColumns = ref(false);
const submitting = ref(false);
const error = ref("");
let request = 0;

async function loadTables() {
  const id = ++request;
  const offset = tables.value.length;
  loadingTables.value = true;
  error.value = "";
  try {
    const page = await api.listTables(props.connectionId, props.database, props.database, filter.value.trim() || undefined, pageSize + 1, offset, ["TABLE"]);
    if (request !== id) return;
    tables.value = [...tables.value, ...page.slice(0, pageSize).map((entry) => entry.name)];
    hasMore.value = page.length > pageSize;
  } catch (e) {
    if (request === id) error.value = String(e);
  } finally {
    if (request === id) loadingTables.value = false;
  }
}

watch(
  filter,
  (_, previous, onCleanup) => {
    request++;
    table.value = "";
    tables.value = [];
    hasMore.value = false;
    loadingTables.value = true;
    if (previous === undefined) return void loadTables();
    const timeout = setTimeout(loadTables, 200);
    onCleanup(() => clearTimeout(timeout));
  },
  { immediate: true },
);

watch(table, async (name, _, onCleanup) => {
  column.value = undefined;
  columns.value = [];
  error.value = "";
  loadingColumns.value = !!name;
  if (!name) return;
  let current = true;
  onCleanup(() => {
    current = false;
  });
  try {
    const fields = await tableReads.getColumns(props.connectionId, props.database, props.database, name);
    if (current) columns.value = fields.filter((field) => !isBinaryCellColumnType(field.data_type) && !isGeometryColumnType(field.data_type));
  } catch (e) {
    if (current) error.value = String(e);
  } finally {
    if (current) loadingColumns.value = false;
  }
});

// MySQL 将非数字文本与数字列作比较时可能把文本隐式转换为 0，不能据此匹配记录。
const numericValue = computed(() => typeof props.value !== "string" || isNumericLiteral(props.value.trim()));

async function lookup() {
  const field = column.value;
  if (!field || submitting.value || (isNumericColumnType(field.data_type) && !numericValue.value)) return;
  submitting.value = true;
  error.value = "";
  try {
    const value = props.value === null || (typeof props.value === "boolean" && isNumericColumnType(field.data_type)) ? props.value : String(props.value);
    const condition = await buildDataGridContextFilterCondition({ databaseType: "mysql", identifierQuote: props.identifierQuote, columnName: field.name, columnInfo: field, mode: "equals", value });
    if (!condition) error.value = t("grid.filterSqlPreviewEmpty");
    else emit("lookup", table.value, field.name, condition);
  } catch (e) {
    error.value = String(e);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{{ t("grid.cellLookup") }}</DialogTitle>
        <DialogDescription class="truncate font-mono">{{ database }} · {{ columnName }} = {{ value === null ? "NULL" : JSON.stringify(value) }}</DialogDescription>
      </DialogHeader>
      <div class="grid min-w-0 grid-cols-2 gap-3 text-xs">
        <div class="flex min-w-0 flex-col gap-2">
          <Input v-model="filter" :disabled="submitting" class="h-8 text-xs" :placeholder="t('sidebar.searchTablesInCurrentScope')" :aria-label="t('common.table')" />
          <div class="h-52 overflow-auto rounded-md border p-1">
            <button
              v-for="name in tables"
              :key="name"
              type="button"
              data-lookup-table
              :title="name"
              :aria-pressed="name === table"
              :disabled="submitting"
              class="block w-full truncate rounded px-2 py-1.5 text-left hover:bg-muted aria-pressed:bg-primary/10 aria-pressed:text-primary"
              @click="table = name"
            >
              {{ name }}
            </button>
            <div v-if="loadingTables || !tables.length" class="p-2 text-muted-foreground">{{ t(loadingTables ? "common.loading" : "common.noResults") }}</div>
            <Button v-if="hasMore && !loadingTables" data-lookup-more size="sm" variant="ghost" class="w-full" :disabled="submitting" @click="loadTables">{{ t("common.more") }}</Button>
          </div>
        </div>
        <div class="flex min-w-0 flex-col gap-2">
          <span class="flex h-8 items-center font-medium">{{ t("grid.formatterForeignKeyReferenceColumn") }}</span>
          <div class="h-52 overflow-auto rounded-md border p-1">
            <button
              v-for="field in columns"
              :key="field.name"
              type="button"
              data-lookup-column
              :title="field.name"
              :aria-pressed="column === field"
              :disabled="submitting || (isNumericColumnType(field.data_type) && !numericValue)"
              class="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-muted disabled:opacity-50 aria-pressed:bg-primary/10 aria-pressed:text-primary"
              @click="column = field"
            >
              <span class="truncate">{{ field.name }}</span
              ><span class="truncate text-muted-foreground">{{ field.data_type }}</span>
            </button>
            <div v-if="!columns.length" class="p-2 text-muted-foreground">{{ t(loadingColumns ? "common.loading" : table ? "grid.noColumnsFound" : "grid.formatterForeignKeyTablePlaceholder") }}</div>
          </div>
        </div>
      </div>
      <p v-if="error" class="text-xs text-destructive" role="alert">{{ error }}</p>
      <DialogFooter>
        <Button data-lookup-cancel size="sm" variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button size="sm" data-lookup-confirm :disabled="!column || submitting" @click="lookup">{{ t("common.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
