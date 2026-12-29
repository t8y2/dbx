<script setup lang="ts">
import { Loader2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";

const props = defineProps<{
  loading: boolean;
  error: string;
  page: boolean;
  search: string;
  total: number | null;
  shown: number;
  limited: boolean;
}>();
const { t } = useI18n();
</script>

<template>
  <div v-if="props.loading || props.error || props.total !== null || props.shown" role="status" class="flex flex-wrap items-center gap-x-1.5 border-b px-2 py-1 text-[11px] tabular-nums text-muted-foreground">
    <template v-if="props.loading">
      <Loader2 class="h-3 w-3 animate-spin" />
      {{ t("grid.loadingValues") }}
    </template>
    <span v-else-if="props.error" class="min-w-0 truncate">{{ props.error }}</span>
    <span v-else-if="props.total === null">{{ t("grid.distinctValuesShown", { count: props.shown }) }}</span>
    <template v-else>
      <span v-if="props.search.trim()">{{ t("grid.distinctValuesMatched", { count: props.total }) }}</span>
      <span v-else-if="props.page">{{ t("grid.distinctPageValuesTotal", { count: props.total }) }}</span>
      <span v-else>{{ t("grid.distinctValuesTotal", { count: props.total }) }}</span>
      <span v-if="props.limited">{{ t("grid.serverValuesLimited", { count: props.shown }) }}</span>
    </template>
  </div>
</template>
