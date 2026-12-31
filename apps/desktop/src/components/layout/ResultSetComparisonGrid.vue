<script setup lang="ts">
import { onMounted, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import DataGrid from "@/components/grid/DataGrid.vue";
import type { ResultItem } from "@/components/layout/resultSetNavigator";
import { useQueryStore, type QueryMetadataPatch } from "@/stores/queryStore";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  item: ResultItem;
  tabId: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  databaseType?: DatabaseType;
  loadedOnly?: boolean;
  sql?: string;
  cachedMetadata?: QueryMetadataPatch;
  columnLayoutScopeKey?: string;
}>();
const queryStore = useQueryStore();
const { t } = useI18n();
const metadata = shallowRef<QueryMetadataPatch | undefined>(props.cachedMetadata);
const ready = ref(false);
// The grid may materialize large-cell previews. Keep that bookkeeping local
// to this read-only view instead of updating the underlying query result.
const result = { ...props.item.result };

onMounted(async () => {
  try {
    if (!props.loadedOnly) metadata.value = await queryStore.resolveResultMetadataForBatch(props.tabId, props.item.result, "display");
  } finally {
    ready.value = true;
  }
});
</script>

<template>
  <div class="flex h-full min-w-0 flex-col overflow-hidden rounded-md border">
    <div class="flex shrink-0 items-center gap-2 border-b bg-muted/35 px-3 py-2">
      <h3 class="min-w-0 flex-1 truncate text-sm font-medium" :title="item.label || item.title">
        {{ t("tabs.resultN", { n: item.n }) }}<template v-if="item.label"> · {{ item.label }}</template>
      </h3>
      <span class="shrink-0 text-xs text-muted-foreground">{{ t("tabs.batchLoadedRowCount") }} {{ result.rows.length.toLocaleString() }}</span>
    </div>
    <DataGrid
      v-if="ready"
      class="min-h-0 flex-1"
      context="results"
      :result="result"
      :connection-id="loadedOnly ? undefined : connectionId"
      :column-layout-scope-key="columnLayoutScopeKey"
      :database-type="databaseType"
      :database="database"
      :schema="schema"
      :sql="sql"
      :table-meta="cachedMetadata?.tableMeta"
      :source-columns="cachedMetadata?.querySourceColumns"
      :database-actions-disabled="loadedOnly"
      :query-display-source-columns="metadata?.queryDisplaySourceColumns"
      :result-column-comments="metadata?.resultColumnComments"
      :result-column-type-labels="metadata?.resultColumnTypeLabels"
      :database-sort-enabled="false"
      :pagination-enabled="false"
      :load-all-rows-enabled="false"
    />
  </div>
</template>
