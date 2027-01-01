<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/composables/useToast";
import { buildResultQualityHtml } from "@/lib/dataGrid/resultQualityReport";
import { compactLocalTimestamp, sanitizeExportBaseName, saveTextFile } from "@/lib/export/saveTextFile";
import { Input } from "@/components/ui/input";
import type { QueryResult } from "@/types/database";
import type { DataGridTypeVisualKind } from "@/lib/dataGrid/dataGridColumnType";
import { describeResultColumn, sampleResultColumns } from "@/lib/dataGrid/resultColumnStatistics";

const { t, locale } = useI18n();
const open = defineModel<boolean>("open", { required: true });
const props = defineProps<{
  result: QueryResult;
  sourceName?: string;
  columnIndexes: number[];
  columnTypes: (string | undefined)[];
  columnKinds: DataGridTypeVisualKind[];
}>();
const search = ref("");
const selectedIndex = ref<number>();
const sample = computed(() => sampleResultColumns(props.result, props.columnIndexes));
const columns = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  return query ? sample.value.columns.filter((column) => column.name.toLocaleLowerCase().includes(query)) : sample.value.columns;
});
const active = computed(() => columns.value.find((column) => column.index === selectedIndex.value) ?? columns.value[0]);
const stats = computed(() => {
  if (!active.value) return undefined;
  const { index } = active.value;
  return describeResultColumn(props.result.rows, sample.value.count, index, props.columnTypes[index], props.columnKinds[index]);
});
const percent = computed(() => new Intl.NumberFormat(locale.value, { style: "percent", maximumFractionDigits: 2 }));

const { toast } = useToast();
const saving = ref(false);

async function saveReport() {
  if (saving.value || !sample.value.columns.length) return;
  saving.value = true;
  try {
    const now = new Date();
    const base = sanitizeExportBaseName(props.sourceName ?? "");
    const html = buildResultQualityHtml(props.result, sample.value, props.columnKinds, locale.value, (key, params) => t(key, params ?? {}), now, props.sourceName);
    await saveTextFile(html, `${base ? base + "-" : ""}data-quality-${compactLocalTimestamp(now)}.html`, "HTML", "html");
  } catch (error) {
    toast(t("grid.exportFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    saving.value = false;
  }
}

function preview(value: string | number | boolean) {
  const text = String(value);
  return text.length > 120 ? text.slice(0, 120) + "…" : text;
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="grid h-[520px] grid-rows-[auto_minmax(0,1fr)] gap-3 sm:max-w-[860px]">
      <DialogHeader class="pr-6">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <DialogTitle>{{ t("grid.resultStatistics") }}</DialogTitle>
          <Button type="button" variant="outline" size="sm" :disabled="saving || !sample.columns.length" @click="saveReport">{{ t("common.save") }} · {{ t("grid.resultQualityReport") }} (HTML)</Button>
        </div>
        <DialogDescription>{{ t("grid.resultStatisticsScope", { total: result.rows.length, count: sample.count }) }}</DialogDescription>
      </DialogHeader>
      <div class="grid min-h-0 grid-rows-[35%_1fr] overflow-hidden rounded-md border text-xs tabular-nums sm:grid-cols-[32%_minmax(0,1fr)] sm:grid-rows-1">
        <div class="flex min-h-0 flex-col border-b bg-muted/20 sm:border-r sm:border-b-0">
          <div class="space-y-2 border-b p-2">
            <Input v-model="search" class="h-7 text-xs" :aria-label="t('grid.searchColumns')" :placeholder="t('grid.searchColumns')" />
            <div class="flex justify-between gap-2 px-1 font-medium text-muted-foreground">
              <span>{{ t("grid.columnName") }}</span
              ><span>{{ t("grid.resultStatisticsFill") }}</span>
            </div>
          </div>
          <div class="min-h-0 flex-1 overflow-auto">
            <button
              v-for="column in columns"
              :key="column.index"
              type="button"
              class="flex w-full items-center justify-between gap-2 border-b px-3 py-2 text-left hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
              :class="active?.index === column.index && 'bg-primary/10 text-primary'"
              :aria-pressed="active?.index === column.index"
              @click="selectedIndex = column.index"
            >
              <span class="min-w-0">
                <span class="block truncate font-medium" :title="column.name">{{ column.name }}</span>
                <span class="block truncate text-[10px] text-muted-foreground">#{{ column.index + 1 }} · {{ columnTypes[column.index] || "—" }}</span>
              </span>
              <span class="shrink-0 text-right"
                >{{ percent.format(column.filled / sample.count) }}
                <span class="mt-1 block h-1 w-14 overflow-hidden rounded-full bg-muted-foreground/15">
                  <span class="block h-full bg-primary/70" :style="{ width: (column.filled / sample.count) * 100 + '%' }" />
                </span>
              </span>
            </button>
          </div>
        </div>
        <section v-if="active && stats" :key="active.index" class="min-h-0 min-w-0 space-y-4 overflow-auto p-4">
          <div class="flex items-baseline gap-2">
            <h3 class="truncate text-base font-semibold" :title="active.name">{{ active.name }}</h3>
            <span class="truncate text-muted-foreground">{{ columnTypes[active.index] }}</span>
          </div>
          <dl class="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
            <div>
              <dt>NOT NULL</dt>
              <dd>{{ stats.filled }}</dd>
            </div>
            <div>
              <dt>NULL</dt>
              <dd>{{ sample.count - stats.filled }}</dd>
            </div>
            <div>
              <dt>{{ t("grid.resultStatisticsDistinct") }}</dt>
              <dd>{{ stats.distinct }}</dd>
            </div>
            <div v-if="stats.zeros !== undefined">
              <dt>{{ t("grid.resultStatisticsZero") }}</dt>
              <dd>{{ stats.zeros }}</dd>
            </div>
            <div v-else>
              <dt>{{ t("grid.emptyStringValue") }}</dt>
              <dd>{{ stats.empty }}</dd>
            </div>
            <div v-if="stats.averageLength != null">
              <dt>{{ t("grid.resultStatisticsAverageLength") }}</dt>
              <dd>{{ stats.averageLength.toLocaleString(locale, { maximumFractionDigits: 2 }) }}</dd>
            </div>
            <div v-if="stats.min != null">
              <dt>{{ t("grid.selectionStatisticsMin") }}</dt>
              <dd>{{ preview(stats.min) }}</dd>
            </div>
            <div v-if="stats.max != null">
              <dt>{{ t("grid.selectionStatisticsMax") }}</dt>
              <dd>{{ preview(stats.max) }}</dd>
            </div>
          </dl>
          <div v-if="stats.top.length" class="space-y-2 border-t pt-3">
            <h4 class="font-medium text-muted-foreground">{{ t("grid.resultStatisticsFrequent") }}</h4>
            <div v-for="([value, freq], i) in stats.top" :key="i" class="grid grid-cols-[35%_1fr_auto] items-center gap-3">
              <span v-if="value === ''" class="truncate italic text-muted-foreground">{{ t("grid.emptyStringValue") }}</span>
              <span v-else class="truncate whitespace-pre font-mono" :title="preview(value)">{{ preview(value) }}</span>
              <span class="h-2 overflow-hidden rounded-sm bg-muted">
                <span class="block h-full rounded-sm bg-primary/75" :style="{ width: (freq / sample.count) * 100 + '%' }" />
              </span>
              <span class="flex min-w-24 justify-between gap-2"
                >{{ freq }}<span class="text-muted-foreground">{{ percent.format(freq / sample.count) }}</span></span
              >
            </div>
          </div>
        </section>
        <div v-else class="m-auto text-muted-foreground">{{ t("grid.noColumnsFound") }}</div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
dt {
  color: var(--muted-foreground);
}
dd {
  margin-top: 0.25rem;
  font-weight: 600;
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
</style>
