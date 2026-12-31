<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import ResultSetComparisonGrid from "./ResultSetComparisonGrid.vue";
import { comparisonAvailability, comparisonLayoutKey, type OpenResultSource } from "./openResultComparison";
import type { QueryTab } from "@/types/database";

const props = defineProps<{
  sources: (OpenResultSource & { connectionName: string })[];
  pair: [number, number];
  tabs: readonly QueryTab[];
  masks?: ReadonlySet<string>;
  connectionIds?: ReadonlySet<string>;
}>();
const emit = defineEmits<{ close: [] }>();
const selected = ref([...props.pair]);
const { t } = useI18n();
const available = computed(() => comparisonAvailability(props.sources, props.tabs, props.masks, props.connectionIds));
const selectedAvailable = computed(() => selected.value.every((i) => available.value[i]));
watch(
  selectedAvailable,
  (valid) => {
    if (!valid) emit("close");
  },
  { immediate: true },
);
function name(index: number) {
  const s = props.sources[index]!;
  return [s.connectionName, s.location.catalog, s.location.database, s.location.schema, s.tabTitle, s.runTitle, t("tabs.resultN", { n: s.item.n }), s.item.label].filter(Boolean).join(" · ");
}
</script>

<template>
  <Dialog v-if="selectedAvailable" :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[min(48rem,calc(var(--dbx-viewport-height)-2rem))] max-w-7xl flex-col gap-3">
      <DialogHeader class="shrink-0">
        <DialogTitle>{{ t("tabs.viewResultsSideBySide") }}</DialogTitle>
        <p class="text-xs text-muted-foreground">{{ t("tabs.compareResultsLoadedOnly") }}</p>
      </DialogHeader>
      <div class="min-h-0 flex-1 grid grid-rows-2 gap-3 lg:grid-cols-2 lg:grid-rows-1">
        <section v-for="(index, side) in selected" :key="side" class="flex flex-col min-h-0 min-w-0 gap-2">
          <select v-model="selected[side]" :aria-label="t('tabs.resultN', { n: side + 1 })" :title="name(index)" class="h-8 w-full shrink-0 truncate rounded-md border bg-background-solid px-2 text-xs">
            <option v-for="(source, i) in sources" :key="i" :value="i" :disabled="!available[i] || source.item.result === sources[selected[1 - side]!]!.item.result">{{ i + 1 }}. {{ name(i) }}</option>
          </select>
          <ResultSetComparisonGrid
            :key="index"
            class="min-h-0 flex-1"
            :item="sources[index]!.item"
            :tab-id="sources[index]!.tabId"
            :database-type="sources[index]!.databaseType"
            :column-layout-scope-key="comparisonLayoutKey(sources[index]!)"
            :database="sources[index]!.location.database"
            :schema="sources[index]!.location.schema"
            :sql="sources[index]!.sql"
            :cached-metadata="sources[index]!.metadata"
            loaded-only
          />
        </section>
      </div>
    </DialogContent>
  </Dialog>
</template>
