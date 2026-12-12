<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";

type CategoryDefinition = { id: string; label: string; icon: any };

const props = defineProps<{
  categories: CategoryDefinition[];
  active: string;
  counts: Record<string, number>;
}>();

const emit = defineEmits<{ select: [category: string] }>();
const { t } = useI18n();

const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
const categoryShortcutHint = computed(() => {
  const max = Math.max(1, props.categories.length);
  return isMac ? `⌘1–${max}` : `Ctrl+1–${max}`;
});

function formatBadgeCount(count: number | undefined): string {
  const value = count ?? 0;
  if (value >= 100_000) return `${Math.round(value / 1000)}k`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return value.toLocaleString();
}
</script>

<template>
  <div class="flex shrink-0 items-center gap-1 overflow-x-auto border-b bg-muted/20 px-4 py-2">
    <button
      v-for="category in props.categories"
      :key="category.id"
      class="flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors"
      :class="props.active === category.id ? 'bg-foreground text-background shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
      @click="emit('select', category.id)"
    >
      <component :is="category.icon" class="h-3.5 w-3.5" />
      <span>{{ t(category.label) }}</span>
      <span class="rounded-full px-1.5 py-0.5 text-[10px] tabular-nums" :class="props.active === category.id ? 'bg-background/15' : 'bg-muted'" :title="(props.counts[category.id] || 0).toLocaleString()">{{ formatBadgeCount(props.counts[category.id]) }}</span>
    </button>
    <div class="ml-auto hidden shrink-0 items-center gap-2 pl-3 text-[11px] text-muted-foreground lg:flex">
      <span
        ><kbd class="rounded bg-muted px-1.5 py-0.5">{{ categoryShortcutHint }}</kbd> {{ t("quickOpen.switchCategory") }}</span
      >
      <span><kbd class="rounded bg-muted px-1.5 py-0.5">↵</kbd> {{ t("quickOpen.openAction") }}</span>
    </div>
  </div>
</template>
