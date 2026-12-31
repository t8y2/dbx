<script setup lang="ts">
import { computed, ref } from "vue";
import DataGrid from "@/components/grid/DataGrid.vue";
import { Button } from "@/components/ui/button";
import { mergeMultiSourceResults, MULTI_SOURCE_MERGE_MAX_ROWS } from "@/lib/query/multiSourceResult";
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
const merged = computed(() => {
  if (!showMerged.value || !canMerge.value) return undefined;
  const sources = props.items.map(({ index, n, label, result }) => {
    const ordinal = t("tabs.resultN", { n });
    return { key: String(index), label: label ? `${ordinal} · ${label}` : ordinal, result };
  });
  const { columns, rows, truncated } = mergeMultiSourceResults(sources, { sourceColumnLabel: t("multiDbExecute.mergedSourceColumn") });
  return { columns, rows, truncated, execution_time_ms: 0, affected_rows: 0 };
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
          <span v-if="merged?.truncated" class="text-xs text-amber-700 dark:text-amber-300">{{ t("multiDbExecute.mergedTruncated", { count: MULTI_SOURCE_MERGE_MAX_ROWS }) }}</span>
        </div>
      </DialogHeader>
      <DataGrid v-if="merged" class="min-h-0 flex-1" context="results" :result="merged" :connection-id="connectionId" :database-type="databaseType" :database="database" :schema="schema" :editable="false" :database-sort-enabled="false" :pagination-enabled="false" :load-all-rows-enabled="false" />
      <RecycleScroller v-else :items="items" :item-size="previewHeight" :buffer="previewHeight" key-field="index" class="min-h-0 flex-1 overscroll-contain" v-slot="{ item, active }">
        <section v-if="active" class="pb-3" :style="{ height: `${previewHeight}px` }">
          <ResultSetComparisonGrid :key="item.index" :item="item" :tab-id="tabId" :connection-id="connectionId" :database="database" :schema="schema" :database-type="databaseType" />
        </section>
      </RecycleScroller>
    </DialogContent>
  </Dialog>
</template>
