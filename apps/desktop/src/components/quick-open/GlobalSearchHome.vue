<script setup lang="ts">
import { computed } from "vue";
import { Circle, FileCode, Layers3, Server, Settings, Table2 } from "@lucide/vue";
import PluginIcon from "@/components/plugins/PluginIcon.vue";
import { useI18n } from "vue-i18n";
import type { QuickOpenItem } from "@/composables/useQuickOpen";

const props = defineProps<{
  items: QuickOpenItem[];
  recentIds?: ReadonlySet<string>;
  selectedId?: string;
  connectedIds?: ReadonlySet<string>;
  showFieldsSearch?: boolean;
  showObjectsSearch?: boolean;
  showContentSearch?: boolean;
  showSettingsSearch?: boolean;
  globalSearchShortcut?: string;
  getItemIcon: (type: string) => unknown;
  getTypeBadge: (item: QuickOpenItem) => string;
  getResultContext: (item: QuickOpenItem) => string;
}>();

const emit = defineEmits<{
  open: [item: QuickOpenItem];
  hover: [item: QuickOpenItem];
  fields: [];
  objects: [];
  content: [];
  settings: [];
  remote: [];
}>();

const { t } = useI18n();

type QuickActionCard = {
  id: string;
  icon: typeof Table2;
  title: string;
  hint: string;
  badge?: string;
  action: () => void;
};

const quickActions = computed<QuickActionCard[]>(() => {
  const cards: QuickActionCard[] = [];
  if (props.showFieldsSearch !== false) {
    cards.push({
      id: "fields",
      icon: Layers3,
      title: t("quickOpen.homeSearchFields"),
      hint: t("quickOpen.homeSearchFieldsHint"),
      action: () => emit("fields"),
    });
  }
  if (props.showObjectsSearch !== false) {
    cards.push({
      id: "objects",
      icon: Table2,
      title: t("quickOpen.homeSearchObjects"),
      hint: t("quickOpen.homeSearchObjectsHint"),
      action: () => emit("objects"),
    });
  }
  if (props.showContentSearch !== false) {
    cards.push({
      id: "content",
      icon: FileCode,
      title: t("quickOpen.homeSearchContent"),
      hint: t("quickOpen.homeSearchContentHint"),
      badge: props.globalSearchShortcut || undefined,
      action: () => emit("content"),
    });
  }
  if (props.showSettingsSearch !== false) {
    cards.push({
      id: "settings",
      icon: Settings,
      title: t("quickOpen.homeSearchSettings"),
      hint: t("quickOpen.homeSearchSettingsHint"),
      action: () => emit("settings"),
    });
  } else {
    cards.push({
      id: "remote",
      icon: Server,
      title: t("quickOpen.homeSearchRemote"),
      hint: t("quickOpen.homeSearchRemoteHint"),
      action: () => emit("remote"),
    });
  }
  return cards;
});

const groups = computed(() => {
  const recentSet = props.recentIds;
  const recentItems: QuickOpenItem[] = [];
  const contextItems: QuickOpenItem[] = [];
  for (const item of props.items) {
    if (recentSet?.has(item.id)) recentItems.push(item);
    else contextItems.push(item);
  }
  return [
    { id: "recent", label: t("quickOpen.homeRecentOpened"), items: recentItems },
    { id: "context", label: t("quickOpen.homeCurrentContext"), items: contextItems },
  ].filter((group) => group.items.length > 0);
});

function itemSubtitle(item: QuickOpenItem): string {
  if (item.type === "connection") return "";
  if (item.type === "setting") return item.description && item.description !== item.settingCategoryLabel ? item.description : "";
  return props.getResultContext(item) || item.description || "";
}
</script>

<template>
  <div class="space-y-4 p-4">
    <!-- Compact capability cards: preserve feature discoverability using interactive switching instead of raw syntax tokens -->
    <div class="grid gap-2 sm:grid-cols-2">
      <button v-for="card in quickActions" :key="card.id" type="button" class="group flex min-w-0 flex-col rounded-lg border border-border/70 bg-muted/15 px-3 py-2 text-left transition-colors hover:border-foreground/25 hover:bg-muted/45" @click="card.action()">
        <div class="flex min-w-0 items-center justify-between gap-2">
          <span class="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <component :is="card.icon" class="h-3.5 w-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
            <span class="truncate">{{ card.title }}</span>
          </span>
          <span v-if="card.badge" class="shrink-0 rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{{ card.badge }}</span>
        </div>
        <span class="mt-0.5 truncate text-[11px] text-muted-foreground">{{ card.hint }}</span>
      </button>
    </div>

    <div v-if="groups.length > 0" class="space-y-3">
      <section v-for="group in groups" :key="group.id">
        <div class="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-muted-foreground">
          <span>{{ group.label }}</span>
        </div>
        <div class="space-y-0.5">
          <button
            v-for="item in group.items"
            :key="item.id"
            type="button"
            :data-selected="item.id === props.selectedId"
            class="flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors"
            :class="item.id === props.selectedId ? 'bg-accent' : 'hover:bg-muted/70'"
            @click="emit('open', item)"
            @mouseenter="emit('hover', item)"
          >
            <PluginIcon v-if="item.type === 'plugin_workbench' && item.pluginId" :plugin-id="item.pluginId" :icon="item.pluginIcon" :contribution-id="item.contributionId" class="h-4 w-4 shrink-0" />
            <component v-else-if="props.getItemIcon(item.type)" :is="props.getItemIcon(item.type)" class="h-4 w-4 shrink-0 text-muted-foreground" />
            <Circle v-if="item.type === 'connection'" class="h-2 w-2 shrink-0" :class="props.connectedIds?.has(item.connectionId) ? 'fill-emerald-500 text-emerald-500' : 'text-muted-foreground/50'" />
            <span class="min-w-0 max-w-[45%] shrink-0 truncate text-sm font-medium text-foreground">{{ item.label }}</span>
            <span v-if="itemSubtitle(item)" class="min-w-0 flex-1 truncate text-xs text-muted-foreground">{{ itemSubtitle(item) }}</span>
            <span v-else class="flex-1" />
            <span class="shrink-0 whitespace-nowrap rounded bg-muted/80 px-1.5 py-0.5 text-[11px] text-muted-foreground">{{ props.getTypeBadge(item) }}</span>
          </button>
        </div>
      </section>
    </div>

    <div v-else class="rounded-lg border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
      {{ t("quickOpen.homeNoRecentWork") }}
    </div>
  </div>
</template>
