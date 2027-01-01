<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import DataGrid from "@/components/grid/DataGrid.vue";
import { Button } from "@/components/ui/button";
import { applyColumnFormatter, columnFormatterKeys } from "@/lib/dataGrid/columnFormatter";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useQueryStore, type QueryMetadataPatch } from "@/stores/queryStore";
import { mergeMultiSourceResults, MULTI_SOURCE_MERGE_MAX_ROWS, type MultiSourceResultInput } from "@/lib/query/multiSourceResult";
import { RecycleScroller } from "vue-virtual-scroller";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import ResultSetComparisonGrid from "@/components/layout/ResultSetComparisonGrid.vue";
import type { ResultItem } from "@/components/layout/resultSetNavigator";
import type { DatabaseType } from "@/types/database";

const open = defineModel<boolean>("open", { required: true });
const props = defineProps<{
  items: ResultItem[];
  tabId: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  databaseType?: DatabaseType;
}>();

const { t } = useI18n();
const previewHeight = 264;
const showMerged = ref(false);
// 大字段的引用依赖原始结果和会话，不能作为普通单元格复制到合并预览。
const canMerge = computed(() => props.items.length > 1 && props.items.every(({ result }) => result.columns.length && !result.execution_error && !result.server_message && !result.large_value_refs?.length && !result.large_value_cells?.length));
const maxPreviewCells = 500_000;
const settingsStore = useSettingsStore();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const maskSources = computed(() => {
  if (!open.value || !showMerged.value || !canMerge.value) return undefined;
  const keys = Object.entries(settingsStore.editorSettings.columnFormatters)
    .filter(([, config]) => config.kind === "mask")
    .map(([key]) => key);
  if (!keys.length) return undefined;
  const sources = props.items.map(({ result }) => {
    const connectionId = result.sourceExecutionTarget?.connectionId ?? props.connectionId;
    return !connectionId || keys.some((key) => key.startsWith(connectionId + "::")) ? { connectionId, result } : undefined;
  });
  return sources.some(Boolean) ? sources : undefined;
});
const displayColumns = shallowRef<QueryMetadataPatch["queryDisplaySourceColumns"][]>();
watch(
  maskSources,
  async (sources, _, onCleanup) => {
    displayColumns.value = undefined;
    if (!sources) return;
    let current = true;
    onCleanup(() => {
      current = false;
    });
    const columns: QueryMetadataPatch["queryDisplaySourceColumns"][] = [];
    for (const source of sources) {
      if (!current) return;
      try {
        columns.push(source && !source.result.sourceStatementAmbiguous ? (await queryStore.resolveResultMetadataForBatch(props.tabId, source.result, "display"))?.queryDisplaySourceColumns : undefined);
      } catch {
        // 有掩码的连接无法解析来源时，合并预览不能回退到原值。
        columns.push(undefined);
      }
    }
    if (current) displayColumns.value = columns;
  },
  { flush: "sync" },
);

const merged = computed(() => {
  if (!open.value || !showMerged.value || !canMerge.value || (maskSources.value && !displayColumns.value)) return undefined;
  let unknownSource = false;
  const sources = props.items.map(({ index, n, label, result }, position): MultiSourceResultInput => {
    const ordinal = t("tabs.resultN", { n });
    const input = { key: String(index), label: label ? `${ordinal} · ${label}` : ordinal, result };
    const protectedSource = maskSources.value?.[position];
    if (!protectedSource) return input;
    const { connectionId } = protectedSource;
    // 混合批次的 MySQL 掩码使用空模式键，不能借用当前活动结果的方言或模式。
    const target = result.sourceExecutionTarget;
    const databaseType = target ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(target.connectionId)) : props.databaseType;
    const masks = result.columns.map((resultColumn, i) => {
      const displaySource = displayColumns.value?.[position]?.[i];
      if (!connectionId || !databaseType || !displaySource?.tableName || !displaySource.sourceColumn) return null;
      const keys = columnFormatterKeys({ connectionId, database: target ? target.database : props.database, schema: target ? target.schema : props.schema, databaseType, resultColumn, displaySource });
      const formatter = keys.map((key) => settingsStore.editorSettings.columnFormatters[key]).find(Boolean);
      return formatter?.kind === "mask" ? formatter : undefined;
    });
    return {
      ...input,
      // 在写入合并行时处理掩码，详情、复制和导出也只能读到处理后的值。
      transformCell(value, sourceIndex) {
        if (value === null) return null;
        const mask = masks[sourceIndex];
        if (mask === null) {
          unknownSource = true;
          return "****";
        }
        return mask ? applyColumnFormatter(value, mask) : value;
      },
    };
  });
  const { columns, rows, truncated } = mergeMultiSourceResults(sources, { sourceColumnLabel: t("multiDbExecute.mergedSourceColumn"), maxCells: maxPreviewCells, summarize: false });
  return { result: { columns, rows, execution_time_ms: 0, affected_rows: 0 }, truncated, unknownSource };
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex h-[min(45rem,calc(var(--dbx-viewport-height)-2rem))] max-w-6xl flex-col gap-3">
      <DialogHeader class="shrink-0">
        <DialogTitle>{{ t("tabs.compareResultsTitle") }}</DialogTitle>
        <div class="flex items-center gap-3">
          <p class="text-xs text-muted-foreground">{{ t("tabs.compareResultsLoadedOnly") }}</p>
          <Button v-if="canMerge" data-merge-comparison size="sm" :variant="showMerged ? 'secondary' : 'outline'" :aria-pressed="showMerged" @click="showMerged = !showMerged">
            {{ t("multiDbExecute.mergeResults") }}
          </Button>
          <span v-if="merged?.truncated" class="text-xs text-amber-700 dark:text-amber-300">{{
            merged.result.rows.length < MULTI_SOURCE_MERGE_MAX_ROWS ? t("tabs.compareResultsCellLimit", { count: maxPreviewCells, rows: merged.result.rows.length }) : t("multiDbExecute.mergedTruncated", { count: MULTI_SOURCE_MERGE_MAX_ROWS })
          }}</span>
          <span v-if="merged?.unknownSource" class="text-xs text-amber-700 dark:text-amber-300">{{ t("tabs.compareResultsUnknownSource") }}</span>
        </div>
      </DialogHeader>
      <div v-if="showMerged && canMerge && !merged" class="p-3 text-xs text-muted-foreground" role="status">{{ t("common.loading") }}</div>
      <DataGrid
        v-else-if="merged && merged.result.columns.length <= maxPreviewCells"
        class="min-h-0 flex-1"
        context="results"
        :result="merged.result"
        :connection-id="connectionId"
        :database-type="databaseType"
        :database="database"
        :schema="schema"
        :editable="false"
        :database-sort-enabled="false"
        :pagination-enabled="false"
        :load-all-rows-enabled="false"
      />
      <RecycleScroller v-else-if="!merged" :items="items" :item-size="previewHeight" :buffer="previewHeight" key-field="index" class="min-h-0 flex-1 overscroll-contain" v-slot="{ item, active }">
        <section v-if="active" class="pb-3" :style="{ height: `${previewHeight}px` }">
          <ResultSetComparisonGrid :key="item.index" :item="item" :tab-id="tabId" :connection-id="connectionId" :database="database" :schema="schema" :database-type="databaseType" />
        </section>
      </RecycleScroller>
    </DialogContent>
  </Dialog>
</template>
