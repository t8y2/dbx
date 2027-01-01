<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import DataGrid from "@/components/grid/DataGrid.vue";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { uuid } from "@/lib/common/utils";
import { TABLE_DATA_RESULT_MAX_BYTES } from "@/lib/dataGrid/dataGridLargeValues";
import { queryResultFailure } from "@/lib/query/queryResultError";
import { buildTableSelectSql } from "@/lib/table/tableSelectSql";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig, QueryResult } from "@/types/database";

const props = defineProps<{ connection: ConnectionConfig; database: string; schema?: string; tableName: string }>();
const { t } = useI18n();
const store = useConnectionStore();
const settings = useSettingsStore();
const limit = 50;
const result = shallowRef<QueryResult>();
const loading = ref(false);
const error = ref("");
// 未指定模式时数据库按当前用户的搜索路径找表。无法确定命中的模式，就不向网格传递同库同表受保护字段的原值。
const visibleResult = computed<QueryResult | undefined>(() => {
  const page = result.value;
  if (!page || props.schema || (props.connection.db_type !== "postgres" && props.connection.db_type !== "sqlserver")) return page;
  const prefix = props.connection.id + "::" + props.database + "::";
  const masks = Object.entries(settings.editorSettings.columnFormatters).filter(([key, formatter]) => formatter.kind === "mask" && key.startsWith(prefix));
  if (!masks.length) return page;
  const hidden = page.columns.map((column) => masks.some(([key]) => key.endsWith("::" + props.tableName + "::" + column)));
  if (!hidden.some(Boolean)) return page;
  return {
    columns: page.columns,
    rows: page.rows.map((row) => row.map((value, i) => (hidden[i] && value !== null ? "****" : value))),
    affected_rows: page.affected_rows,
    execution_time_ms: page.execution_time_ms,
  };
});
const displayColumns = computed(() => result.value?.columns.map((sourceColumn) => ({ sourceColumn, sourceKey: props.tableName, tableName: props.tableName, database: props.database, schema: props.schema })));
let disposed = false;
let executionId: string | undefined;

async function load() {
  if (loading.value) return;
  const { connection, database, schema, tableName } = props;
  const connectionId = connection.id;
  loading.value = true;
  error.value = "";
  result.value = undefined;
  try {
    await store.ensureConnected(connectionId);
    if (disposed) return;
    // 按已保存对象生成查询，不能使用尚未提交的表名、列名或结构 SQL。
    const sql = await buildTableSelectSql({
      databaseType: connection.db_type,
      driverProfile: connection.driver_profile,
      serverVersion: connection.database_info?.productVersion,
      identifierQuote: store.connectionIdentifierQuote(connectionId),
      database,
      schema,
      tableName,
      tableType: "TABLE",
      includeDatabaseName: true,
      guardUnboundedScan: true,
      limit,
    });
    if (disposed) return;
    executionId = uuid();
    const results = await api.executeMulti(connectionId, database, sql, schema, executionId, { maxRows: limit, fetchSize: limit, maxResultBytes: TABLE_DATA_RESULT_MAX_BYTES, timeoutSecs: connection.query_timeout_secs });
    executionId = undefined;
    for (const page of results) {
      if (page.session_id) await api.closeQuerySession(connectionId, database, page.session_id);
    }
    if (disposed) return;
    const page = results.find((item) => !item.server_message);
    if (page?.execution_error) throw queryResultFailure(page);
    result.value = page;
  } catch (e) {
    if (!disposed) error.value = formatError(e);
  } finally {
    executionId = undefined;
    loading.value = false;
  }
}

onMounted(load);
onBeforeUnmount(() => {
  disposed = true;
  if (executionId) void api.cancelQuery(executionId).catch((e) => console.warn("[DBX] cancel table data preview", e));
});
</script>

<template>
  <div class="flex shrink-0 items-center justify-between gap-2 border-b px-2 py-1">
    <span class="text-xs text-muted-foreground">{{ t("structureEditor.dataPreviewHint", { table: tableName, count: limit }) }}</span>
    <Button size="sm" variant="outline" :disabled="loading" data-structure-preview-refresh @click="load">{{ t("common.refresh") }}</Button>
  </div>
  <div v-if="loading" class="p-3 text-sm text-muted-foreground" role="status">{{ t("common.loading") }}</div>
  <div v-else-if="error" class="overflow-auto whitespace-pre-wrap break-words p-3 text-sm text-destructive" role="alert">{{ error }}</div>
  <DataGrid
    v-else-if="visibleResult"
    class="min-h-0 flex-1"
    context="results"
    :result="visibleResult"
    :database-type="connection.db_type"
    :connection-id="connection.id"
    :database="database"
    :schema="schema"
    :query-display-source-columns="displayColumns"
    :editable="false"
    :database-actions-disabled="true"
    :database-sort-enabled="false"
    :pagination-enabled="false"
    :load-all-rows-enabled="false"
  />
  <div v-else class="p-3 text-sm text-muted-foreground" role="status">{{ t("common.noResults") }}</div>
</template>
