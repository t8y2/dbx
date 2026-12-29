<script setup lang="ts">
import { RecycleScroller } from "vue-virtual-scroller";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import ResultSetComparisonGrid from "@/components/layout/ResultSetComparisonGrid.vue";
import type { ResultItem } from "@/components/layout/resultSetNavigator";
import type { DatabaseType } from "@/types/database";

const open = defineModel<boolean>("open", { required: true });
defineProps<{
  items: ResultItem[];
  tabId: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  databaseType?: DatabaseType;
}>();

const { t } = useI18n();
const previewHeight = 264;
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex h-[min(45rem,calc(var(--dbx-viewport-height)-2rem))] max-w-6xl flex-col gap-3">
      <DialogHeader class="shrink-0">
        <DialogTitle>{{ t("tabs.compareResultsTitle") }}</DialogTitle>
        <p class="text-xs text-muted-foreground">{{ t("tabs.compareResultsLoadedOnly") }}</p>
      </DialogHeader>
      <RecycleScroller :items="items" :item-size="previewHeight" :buffer="previewHeight" key-field="index" class="min-h-0 flex-1 overscroll-contain" v-slot="{ item, active }">
        <section v-if="active" class="pb-3" :style="{ height: `${previewHeight}px` }">
          <ResultSetComparisonGrid :key="item.index" :item="item" :tab-id="tabId" :connection-id="connectionId" :database="database" :schema="schema" :database-type="databaseType" />
        </section>
      </RecycleScroller>
    </DialogContent>
  </Dialog>
</template>
