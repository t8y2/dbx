<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import * as api from "@/lib/backend/api";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { isBinaryCellColumnType, isBinaryColumnFormat, isBinaryFormattableColumnType } from "@/lib/dataGrid/binaryCellDownload";
import { isNumericColumnType, resolveDataGridTypeVisualKind } from "@/lib/dataGrid/dataGridColumnType";
import { isNumericLiteral } from "@/lib/dataGrid/dataGridColumnFilter";
import { buildDataGridContextFilterCondition } from "@/lib/dataGrid/dataGridSql";
import { limitDataGridCellDisplay, type CellValue } from "@/lib/dataGrid/cellValue";
import { applyColumnFormatter, columnFormatterKeys, resolveColumnFormatter, withNumberGrouping } from "@/lib/dataGrid/columnFormatter";
import { TABLE_DATA_RESULT_MAX_BYTES } from "@/lib/dataGrid/dataGridLargeValues";
import { uuid } from "@/lib/common/utils";
import { queryResultFailure } from "@/lib/query/queryResultError";
import { buildTableSelectSql } from "@/lib/table/tableSelectSql";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ColumnInfo, ForeignKeyInfo, QueryResult } from "@/types/database";

const props = defineProps<{ connectionId: string; database: string; columnName: string; value: CellValue; identifierQuote?: string; relationSource?: { table: string; column: string } }>();
const emit = defineEmits<{ close: []; lookup: [table: string, column: string, condition: string] }>();
const { t } = useI18n();
const pageSize = 40;
const previewLimit = 10;
const settings = useSettingsStore();
const preview = shallowRef<QueryResult>();
let executionId: string | undefined;
let disposed = false;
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

type Relation = { table: string; column: string; name: string; incoming: boolean };
const relations = shallowRef<Relation[]>();
const relationFilter = ref("");
const relationLimit = ref(pageSize);
const filteredRelations = computed(() => {
  const keyword = relationFilter.value.trim().toLowerCase();
  return (relations.value ?? []).filter((entry) => [entry.table, entry.column, entry.name].some((value) => value.toLowerCase().includes(keyword)));
});

async function showRelations() {
  const source = props.relationSource;
  if (!source || submitting.value) return;
  submitting.value = true;
  error.value = "";
  preview.value = undefined;
  executionId = uuid();
  try {
    const keys = await api.listForeignKeysForDatabase(props.connectionId, props.database, props.database, undefined, executionId);
    if (disposed) return;
    const incoming: Relation[] = [];
    const outgoing: Relation[] = [];
    for (const [child, rows] of Object.entries(keys)) {
      // 约束名在所属表内分组。复合外键不能只用当前一列跳转。
      const single = new Map<string, ForeignKeyInfo | null>();
      for (const row of rows) single.set(row.name, single.has(row.name) ? null : row);
      for (const key of single.values()) {
        if (!key?.name || !key.column || !key.ref_column || !child || !key.ref_table || key.ref_schema !== props.database) continue;
        if (key.ref_table === source.table && key.ref_column === source.column) incoming.push({ table: child, column: key.column, name: key.name, incoming: true });
        if (child === source.table && key.column === source.column) outgoing.push({ table: key.ref_table, column: key.ref_column, name: key.name, incoming: false });
      }
    }
    // 单一出向关系使用原有单元格箭头。这里补齐反向查询和同列多个出向约束的选择。
    // 用户主动打开列表时也应看到唯一的目标，不能把可用关系显示成无结果。
    relations.value = [...incoming, ...outgoing];
    relationFilter.value = "";
    relationLimit.value = pageSize;
  } catch (e) {
    if (!disposed) error.value = String(e);
  } finally {
    executionId = undefined;
    submitting.value = false;
  }
}

function backToTables() {
  relations.value = undefined;
  error.value = "";
}

function supportedColumn(field: ColumnInfo) {
  return !isBinaryCellColumnType(field.data_type) && resolveDataGridTypeVisualKind(field.data_type, "mysql") !== "spatial";
}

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
    if (request === id && !relations.value && !submitting.value) error.value = String(e);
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
    if (current) columns.value = fields.filter(supportedColumn);
  } catch (e) {
    if (current && !relations.value && !submitting.value) error.value = String(e);
  } finally {
    if (current) loadingColumns.value = false;
  }
});

// MySQL 将非数字文本与数字列作比较时可能把文本隐式转换为 0，不能据此匹配记录。
const numericValue = computed(() => typeof props.value !== "string" || isNumericLiteral(props.value.trim()));

watch(column, () => {
  preview.value = undefined;
  error.value = "";
});

onBeforeUnmount(() => {
  disposed = true;
  if (executionId) void api.cancelQuery(executionId).catch((e) => console.warn("[DBX] cancel cell lookup", e));
});

// 目标表不一定有物理外键，按用户实际选择的库表和查询返回的列名解析显示规则。
const previewFormatters = computed(() => {
  const page = preview.value;
  if (!page) return [];
  const types = new Map(columns.value.map((field) => [field.name, field.data_type]));
  const { columnFormatters, customColumnFormatters, globalDateTimeDisplayFormat, globalNumberGrouping } = settings.editorSettings;
  return page.columns.map((resultColumn, index) => {
    const keys = columnFormatterKeys({ connectionId: props.connectionId, database: props.database, databaseType: "mysql", tableMeta: { tableName: table.value, database: props.database }, resultColumn });
    const saved = keys.map((key) => columnFormatters[key]).find(Boolean);
    const columnType = page.column_types?.[index] || types.get(resultColumn);
    const usable = saved && (!isBinaryColumnFormat(saved.kind) || isBinaryFormattableColumnType(columnType)) ? saved : undefined;
    const configured = resolveColumnFormatter(usable, customColumnFormatters, { pattern: globalDateTimeDisplayFormat, columnType });
    // 外键显示保留原键值，不因预览再查询第三张表。
    return withNumberGrouping(configured, resolveDataGridTypeVisualKind(columnType, "mysql"), globalNumberGrouping);
  });
});

async function lookup(inPlace: boolean, relation?: Relation) {
  if (submitting.value) return;
  submitting.value = true;
  preview.value = undefined;
  error.value = "";
  try {
    const target = relation?.table ?? table.value;
    const field = relation ? (await tableReads.getColumns(props.connectionId, props.database, props.database, target)).find((candidate) => candidate.name === relation.column && supportedColumn(candidate)) : column.value;
    if (disposed) return;
    if (!field || (isNumericColumnType(field.data_type) && !numericValue.value)) {
      error.value = t("objectRelations.unresolved");
      return;
    }
    const value = props.value === null || (typeof props.value === "boolean" && isNumericColumnType(field.data_type)) ? props.value : String(props.value);
    const condition = await buildDataGridContextFilterCondition({ databaseType: "mysql", identifierQuote: props.identifierQuote, columnName: field.name, columnInfo: field, mode: "equals", value });
    if (disposed) return;
    if (!condition) {
      error.value = t("grid.filterSqlPreviewEmpty");
      return;
    }
    if (!inPlace) return emit("lookup", target, field.name, condition);

    const sql = await buildTableSelectSql({ databaseType: "mysql", identifierQuote: props.identifierQuote, database: props.database, includeDatabaseName: true, tableName: table.value, whereInput: condition, limit: previewLimit });
    if (disposed) return;
    executionId = uuid();
    const [page] = await api.executeMulti(props.connectionId, props.database, sql, undefined, executionId, { maxRows: previewLimit, fetchSize: previewLimit, maxResultBytes: TABLE_DATA_RESULT_MAX_BYTES });
    executionId = undefined;
    if (page?.session_id) await api.closeQuerySession(props.connectionId, props.database, page.session_id);
    if (disposed || !page) return;
    if (page.execution_error) throw queryResultFailure(page);
    preview.value = page;
  } catch (e) {
    error.value = String(e);
  } finally {
    executionId = undefined;
    submitting.value = false;
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="max-h-[90vh] overflow-y-auto" :class="preview ? 'sm:max-w-3xl' : 'sm:max-w-xl'">
      <DialogHeader>
        <DialogTitle>{{ t("grid.cellLookup") }}</DialogTitle>
        <DialogDescription class="truncate font-mono">{{ database }} · {{ columnName }} = {{ value === null ? "NULL" : JSON.stringify(value) }}</DialogDescription>
      </DialogHeader>
      <div v-if="relations" class="min-w-0 space-y-2 text-xs">
        <Input v-model="relationFilter" :disabled="submitting" class="h-8 text-xs" :placeholder="t('grid.search')" :aria-label="t('objectRelations.foreignKeys')" />
        <div class="max-h-56 overflow-auto rounded-md border p-1">
          <button v-for="(entry, index) in filteredRelations.slice(0, relationLimit)" :key="index" type="button" data-lookup-relation :disabled="submitting" class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-muted" @click="lookup(false, entry)">
            <span class="shrink-0 text-muted-foreground">{{ t(entry.incoming ? "objectRelations.referencedBy" : "objectRelations.references") }}</span>
            <span class="min-w-0 break-all font-mono">{{ entry.table }}.{{ entry.column }} · {{ entry.name }}</span>
          </button>
          <p v-if="!filteredRelations.length" class="p-2 text-muted-foreground">{{ t("common.noResults") }}</p>
          <Button v-if="filteredRelations.length > relationLimit" size="sm" variant="ghost" class="w-full" @click="relationLimit += pageSize">{{ t("common.more") }}</Button>
        </div>
      </div>
      <div v-else class="grid min-w-0 grid-cols-2 gap-3 text-xs">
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
      <p v-if="submitting" role="status" class="text-xs text-muted-foreground">{{ t("common.loading") }}</p>
      <div v-else-if="preview" data-lookup-results class="max-h-52 min-w-0 overflow-auto rounded-md border text-xs">
        <p v-if="!preview.rows.length" class="p-2 text-muted-foreground">{{ t("grid.foreignKeyPreviewEmpty", { table }) }}</p>
        <table v-else class="w-full text-left">
          <thead class="sticky top-0 bg-background-solid">
            <tr>
              <th v-for="(name, i) in preview.columns" :key="i" class="whitespace-nowrap border-b px-2 py-1.5 font-medium">{{ name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, n) in preview.rows" :key="n" class="border-b last:border-b-0">
              <td v-for="(value, i) in row" :key="i" class="max-w-60 select-text truncate px-2 py-1.5 font-mono" :class="{ 'italic text-muted-foreground': value === null }">{{ value === null ? "NULL" : limitDataGridCellDisplay(applyColumnFormatter(value, previewFormatters[i])) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <DialogFooter>
        <Button v-if="relations" size="sm" variant="outline" :disabled="submitting" @click="backToTables">{{ t("common.back") }}</Button>
        <Button v-else-if="relationSource" data-lookup-relations size="sm" variant="outline" :disabled="submitting" @click="showRelations">{{ t("objectRelations.foreignKeys") }}</Button>
        <Button data-lookup-cancel size="sm" variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button v-if="!relations" size="sm" variant="outline" data-lookup-confirm :disabled="!column || submitting" @click="lookup(false)">{{ t("contextMenu.openInNewDataTab") }}</Button>
        <Button v-if="!relations" size="sm" data-lookup-preview :disabled="!column || submitting" @click="lookup(true)">{{ t("grid.cellLookupPreview", { count: previewLimit }) }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
