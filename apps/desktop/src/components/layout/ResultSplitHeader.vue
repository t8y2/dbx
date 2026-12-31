<script setup lang="ts">
import { X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { ResultItem } from "./resultSetNavigator";
const { t } = useI18n();
defineProps<{ items: ResultItem[]; index: number }>();
const emit = defineEmits<{ select: [index: number]; close: [] }>();
</script>
<template>
  <div class="flex min-w-0 flex-1 items-center gap-2">
    <button type="button" class="shrink-0 rounded p-1 hover:bg-accent" :aria-label="t('contextMenu.unsplit')" @click="emit('close')"><X class="size-3.5" /></button>
    <select class="min-w-0 max-w-72 truncate rounded border bg-background px-2 py-1 text-xs" :aria-label="t('tabs.compareResultsTitle')" :value="index" @change="emit('select', Number(($event.target as HTMLSelectElement).value))">
      <option v-for="item in items" :key="item.index" :value="item.index">{{ t("tabs.resultN", { n: item.n }) }}{{ item.label ? " · " + item.label : "" }}</option>
    </select>
    <span class="truncate text-xs text-muted-foreground">{{ t("tabs.compareResultsLoadedOnly") }}</span>
  </div>
</template>
