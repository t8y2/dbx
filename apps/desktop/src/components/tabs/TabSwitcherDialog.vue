<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import TabModeIcon from "@/components/layout/TabModeIcon.vue";
import { hexToRgba } from "@/lib/common/color";
import { connectionColor, connectionDisplayName, tabDisplayTitle, tabDisplayTitles, tabModeLabel } from "@/lib/tabs/tabPresentation";
import { useQueryStore } from "@/stores/queryStore";
import type { QueryTab } from "@/types/database";

const props = defineProps<{
  open: boolean;
  tabs: QueryTab[];
  selectedIndex: number;
  shortcutHint: string;
  reverseShortcutHint?: string;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  "update:selectedIndex": [index: number];
  select: [tabId: string];
}>();

const { t } = useI18n();
const listRef = ref<HTMLElement>();
// Number from the canonical tab order, not the switcher's most-recent-first
// list, so suffixes match the tab strip and stay stable while cycling.
const queryStore = useQueryStore();
const tabTitles = computed(() => tabDisplayTitles(queryStore.tabs, t));

function tabColor(tab: QueryTab): string {
  return connectionColor(tab.connectionId);
}

function tabRowStyle(tab: QueryTab, index: number) {
  const color = tabColor(tab);
  if (!color) return undefined;
  return {
    backgroundColor: hexToRgba(color, index === props.selectedIndex ? 0.28 : 0.07),
    boxShadow: `inset 3px 0 0 ${color}`,
  };
}

watch(
  () => [props.open, props.selectedIndex],
  async ([open]) => {
    if (!open) return;
    await nextTick();
    listRef.value?.querySelectorAll("[data-tab-switcher-row]")[props.selectedIndex]?.scrollIntoView({ block: "nearest" });
  },
);
</script>

<template>
  <Teleport to="body">
    <div v-if="open" data-slot="dialog-overlay" class="fixed inset-0 z-[100] flex items-start justify-center pt-[18vh]" @mousedown.self="emit('update:open', false)">
      <div class="w-[420px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border bg-popover shadow-2xl" role="listbox" :aria-label="t('tabs.switcherTitle')">
        <div class="border-b px-3 py-2 text-xs font-medium text-muted-foreground">{{ t("tabs.switcherTitle") }}</div>
        <div ref="listRef" class="max-h-[60vh] overflow-y-auto p-1">
          <div
            v-for="(tab, index) in tabs"
            :key="tab.id"
            :data-tab-switcher-row="tab.id"
            role="option"
            :aria-selected="index === selectedIndex"
            :style="tabRowStyle(tab, index)"
            :class="['flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5', index === selectedIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/60']"
            @mouseenter="emit('update:selectedIndex', index)"
            @click="emit('select', tab.id)"
          >
            <TabModeIcon :tab="tab" class="h-4 w-4 shrink-0" />
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-medium">{{ tabTitles.get(tab.id) ?? tabDisplayTitle(tab, t) }}</div>
              <div class="truncate text-xs text-muted-foreground">
                {{ connectionDisplayName(tab.connectionId) }}<template v-if="tab.database"> · {{ tab.database }}</template>
              </div>
            </div>
            <span class="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{{ tabModeLabel(tab, t) }}</span>
          </div>
        </div>
        <div class="flex items-end justify-between gap-2 border-t px-3 py-1.5 text-xs text-muted-foreground">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <kbd data-tab-switcher-shortcut-hint class="rounded bg-muted px-1.5 py-0.5">{{ shortcutHint }}</kbd>
            <template v-if="reverseShortcutHint">
              <span aria-hidden="true">/</span>
              <kbd data-tab-switcher-reverse-shortcut-hint class="rounded bg-muted px-1.5 py-0.5">{{ reverseShortcutHint }}</kbd>
            </template>
            <span>{{ t("tabs.switcherHint") }}</span>
          </div>
          <span class="shrink-0"><kbd class="rounded bg-muted px-1.5 py-0.5">Esc</kbd> {{ t("quickOpen.close") }}</span>
        </div>
      </div>
    </div>
  </Teleport>
</template>
