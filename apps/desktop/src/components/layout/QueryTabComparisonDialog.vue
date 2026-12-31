<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { compareLoadedRows, comparableQueryColumns } from "@/lib/query/queryTabComparison";
import { resolveColumnFormatter } from "@/lib/dataGrid/columnFormatter";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryTab } from "@/types/database";

const open = defineModel<boolean>("open", { required: true });
const props = defineProps<{ tab: QueryTab }>();
const { t } = useI18n();
const queries = useQueryStore();
const connections = useConnectionStore();
const settings = useSettingsStore();
const targetId = ref("");
const selected = ref<string[]>([]);
const summary = shallowRef<ReturnType<typeof compareLoadedRows> | null>(null);

function resultInfo(tab: QueryTab) {
  const result = tab.result;
  if (tab.mode !== "query" || tab.isExecuting || !result?.columns.length || result.execution_error || result.server_message || result.graph_data || result.mongo_documents) return undefined;
  const run = tab.resultRuns?.find((item) => item.id === tab.activeResultRunId);
  const target = queries.activeResultExecutionTarget(tab.id);
  const connection = connections.getConfig(target?.connectionId ?? run?.connectionId ?? tab.connectionId);
  if (!connection) return undefined;
  return { tab, result, connectionId: connection.id, label: [connection.name, target?.database ?? tab.database, tab.title].filter(Boolean).join(" / ") };
}

const left = computed(() => resultInfo(props.tab));
const options = computed(() =>
  queries.tabs
    .filter((tab) => tab.id !== props.tab.id)
    .map(resultInfo)
    .filter((info) => info !== undefined),
);
const right = computed(() => options.value.find((info) => info.tab.id === targetId.value));

function fields(info: NonNullable<ReturnType<typeof resultInfo>>) {
  const { tab, result, connectionId } = info;
  const config = settings.editorSettings;
  const masks = Object.entries(config.columnFormatters).filter(([key, value]) => key.startsWith(connectionId + "::") && resolveColumnFormatter(value, config.customColumnFormatters)?.kind === "mask");
  const masked = new Set<number>();
  if (masks.length) {
    // 同一连接已有掩码时，无法确认物理来源的表达式也不参与比较，避免通过相等性推断原值。
    result.columns.forEach((_, index) => {
      const source = tab.queryDisplaySourceColumns?.[index];
      const table = source?.tableName ?? tab.tableMeta?.tableName;
      const column = source?.sourceColumn ?? tab.querySourceColumns?.[index];
      if (!table || !column || masks.some(([key]) => key.endsWith("::" + table + "::" + column))) masked.add(index);
    });
  }
  return comparableQueryColumns(result, tab.querySourceColumns, masked);
}

const columns = computed(() => {
  if (!left.value || !right.value) return [];
  const a = fields(left.value);
  const b = fields(right.value);
  return [...a].filter(([name]) => b.has(name)).map(([name, index]) => ({ name, left: index, right: b.get(name)! }));
});

watch(columns, () => {
  selected.value = [];
});
watch([selected, left, right], () => {
  summary.value = null;
});

function compare() {
  if (!left.value || !right.value) return;
  const names = new Set(selected.value);
  const keys = columns.value.filter((col) => names.has(col.name));
  summary.value = compareLoadedRows(
    left.value.result,
    right.value.result,
    keys.map((col) => col.left),
    keys.map((col) => col.right),
  );
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>{{ t("tabs.compareQueryTabs") }}</DialogTitle>
        <DialogDescription>{{ t("tabs.compareQueryScope") }}</DialogDescription>
      </DialogHeader>
      <div v-if="left" class="min-w-0 space-y-3 text-sm">
        <p class="break-all">{{ left.label }} · {{ t("tabs.batchLoadedRowCount") }} {{ left.result.rows.length }}</p>
        <select v-model="targetId" class="h-9 w-full rounded border border-input bg-background px-2" :aria-label="t('tabs.compareQueryTarget')">
          <option disabled value="">{{ t("tabs.compareQueryTarget") }}</option>
          <option v-for="item in options" :key="item.tab.id" :value="item.tab.id">{{ item.label }} · {{ t("tabs.batchLoadedRowCount") }} {{ item.result.rows.length }}</option>
        </select>
        <div v-if="columns.length" class="flex max-h-48 flex-wrap gap-3 overflow-auto rounded border p-3">
          <label v-for="col in columns" :key="col.name" class="flex min-w-0 items-center gap-2 break-all"><input v-model="selected" type="checkbox" :value="col.name" />{{ col.name }}</label>
        </div>
        <p v-else-if="right" class="text-muted-foreground">{{ t("tabs.compareQueryNoFields") }}</p>
        <p v-if="summary !== null" role="status" class="rounded bg-muted p-3">{{ summary ? t("tabs.compareQueryCounts", summary) : t("tabs.compareQueryLimit") }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
        <Button :disabled="!selected.length || !left || !right" @click="compare">{{ t("tabs.compareResultsTitle") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
