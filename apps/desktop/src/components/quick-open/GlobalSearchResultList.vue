<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { DynamicScroller, DynamicScrollerItem } from "vue-virtual-scroller";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import { FileCode, FileText } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import PluginIcon from "@/components/plugins/PluginIcon.vue";
import { useI18n } from "vue-i18n";
import type { QuickOpenItem } from "@/composables/useQuickOpen";

type HighlightPart = string | { text: string; highlight: boolean };
type LinePart = { text: string; highlight: boolean };
type ContentGroup = { header: string; filePath: string; matches: QuickOpenItem[] };
type ResultCategory = "objects" | "files" | "settings" | "commands";

const props = defineProps<{
  contentMode: boolean;
  contentSearching: boolean;
  /** Remote metadata is still loading, so an empty list means "not yet", not "nothing". */
  remoteSearching: boolean;
  contentSearchError: string | null;
  contentGroups: ContentGroup[];
  selectedIndex: number;
  searchQuery: string;
  items: QuickOpenItem[];
  selectedId?: string;
  hasMore?: boolean;
  totalCount?: number;
  pageSize?: number;
  getHighlightedLineParts: (item: QuickOpenItem) => LinePart[];
  getHighlightedLabel: (item: QuickOpenItem) => HighlightPart[];
  getItemIcon: (type: string) => unknown;
  getResultCategory: (item: QuickOpenItem) => ResultCategory;
  getResultCategoryLabel: (category: ResultCategory) => string;
  getResultCategoryCount: (category: ResultCategory) => number;
  getSourceLabel: (item: QuickOpenItem) => string;
  getTypeBadge: (item: QuickOpenItem) => string;
  getResultContext: (item: QuickOpenItem) => string;
}>();

const emit = defineEmits<{
  open: [item: QuickOpenItem];
  hover: [item: QuickOpenItem, index?: number];
  contentHover: [index: number];
  retryContentSearch: [];
  loadMore: [];
}>();

const { t } = useI18n();

type ContentRow = { isHeader: boolean; id: string; header?: string; filePath?: string; count?: number; item?: QuickOpenItem; flatIndex: number };
type ResultRow = { isHeader: true; id: string; category: ResultCategory; count: number } | { isHeader: false; id: string; item: QuickOpenItem; itemIndex: number };

const contentRows = computed<ContentRow[]>(() => {
  const rows: ContentRow[] = [];
  let flatIndex = 0;
  for (const group of props.contentGroups) {
    rows.push({ isHeader: true, id: `h-${group.filePath}`, header: group.header, filePath: group.filePath, count: group.matches.length, flatIndex: -1 });
    for (const match of group.matches) rows.push({ isHeader: false, id: match.id, filePath: group.filePath, item: match, flatIndex: flatIndex++ });
  }
  return rows;
});

const contentScroller = ref<{ $el: HTMLElement; scrollToItem: (index: number, options: { align: "nearest" }) => void } | null>(null);
const resultScroller = ref<{ $el: HTMLElement; scrollToItem: (index: number, options: { align: "nearest" }) => void } | null>(null);
const virtualizeContent = computed(() => props.contentMode && !props.contentSearching && contentRows.value.length > 100);
const virtualizeResults = computed(() => !props.contentMode && resultRows.value.length > 80);

watch(
  () => props.selectedIndex,
  (selectedIndex) => {
    const scroller = contentScroller.value;
    if (!scroller || selectedIndex < 0) return;
    const selectedRow = scroller.$el.querySelector('[data-selected="true"]');
    if (selectedRow) {
      selectedRow.scrollIntoView({ block: "nearest" });
      return;
    }
    const rowIndex = contentRows.value.findIndex((row) => row.flatIndex === selectedIndex);
    if (rowIndex >= 0) scroller.scrollToItem(rowIndex, { align: "nearest" });
  },
  { flush: "post" },
);

watch(
  () => props.selectedId,
  (selectedId) => {
    const scroller = resultScroller.value;
    if (!scroller || !selectedId) return;
    const selectedRow = scroller.$el.querySelector('[data-selected="true"]');
    if (selectedRow) {
      selectedRow.scrollIntoView({ block: "nearest" });
      return;
    }
    const rowIndex = resultRows.value.findIndex((row) => !row.isHeader && row.item.id === selectedId);
    if (rowIndex >= 0) scroller.scrollToItem(rowIndex, { align: "nearest" });
  },
  { flush: "post" },
);

const resultRows = computed<ResultRow[]>(() => {
  const rows: ResultRow[] = [];
  for (const [itemIndex, item] of props.items.entries()) {
    const category = props.getResultCategory(item);
    if (itemIndex === 0 || props.getResultCategory(props.items[itemIndex - 1]!) !== category) {
      rows.push({ isHeader: true, id: `category-${category}-${itemIndex}`, category, count: props.getResultCategoryCount(category) });
    }
    rows.push({ isHeader: false, id: item.id, item, itemIndex });
  }
  return rows;
});
const nextLoadCount = computed(() => Math.min(props.pageSize ?? 200, Math.max(0, (props.totalCount ?? 0) - props.items.length)));
</script>

<template>
  <div class="min-h-0" :class="virtualizeContent || virtualizeResults ? undefined : props.contentMode ? 'max-h-[min(50vh,calc(var(--dbx-viewport-height)-220px))] overflow-y-auto' : 'max-h-[min(58vh,calc(var(--dbx-viewport-height)-210px))] overflow-y-auto'">
    <template v-if="props.contentMode">
      <div v-if="props.contentSearching" class="px-4 py-8 text-center text-muted-foreground">{{ t("quickOpen.searchingContent") }}</div>
      <template v-else>
        <div v-if="props.contentSearchError" role="alert" class="flex flex-col items-center gap-3 border-b px-4 py-4 text-center text-destructive">
          <p class="whitespace-pre-wrap break-words text-sm">{{ t("quickOpen.contentSearchFailed") }}</p>
          <p class="max-w-full whitespace-pre-wrap break-words text-xs text-muted-foreground">{{ props.contentSearchError }}</p>
          <button type="button" class="rounded-md border px-3 py-1.5 text-xs text-foreground hover:bg-muted" @click="emit('retryContentSearch')">{{ t("common.retry") }}</button>
        </div>
        <div v-if="contentRows.length === 0 && !props.contentSearchError" class="px-4 py-8 text-center text-muted-foreground">
          <p v-if="!props.searchQuery.trim()">{{ t("quickOpen.emptyPlaceholder") }}</p>
          <p v-else>{{ t("quickOpen.noResults") }}</p>
        </div>
        <DynamicScroller v-if="virtualizeContent" ref="contentScroller" data-quick-open-virtual-list :items="contentRows" :min-item-size="32" :buffer="400" :skip-hover="true" key-field="id" class="h-[min(50vh,480px)] max-h-[calc(var(--dbx-viewport-height)-220px)] divide-y overflow-y-auto">
          <template #default="{ item: row, active, index }">
            <DynamicScrollerItem :item="row" :active="active" :data-index="index" :size-dependencies="[row.isHeader, row.id]">
              <div v-if="row.isHeader" class="flex items-center justify-between gap-3 bg-muted/50 px-4 py-1.5">
                <div class="flex min-w-0 items-center gap-2">
                  <FileCode class="h-4 w-4 shrink-0 text-muted-foreground" /><span class="truncate text-xs font-semibold text-foreground">{{ row.header }}</span>
                </div>
                <span class="whitespace-nowrap text-xs text-muted-foreground">{{ row.count }}</span>
              </div>
              <div v-else class="cursor-pointer px-4 py-1.5" :data-selected="row.flatIndex === props.selectedIndex" :class="row.flatIndex === props.selectedIndex ? 'bg-accent' : 'hover:bg-muted'" @click="emit('open', row.item!)" @mouseenter="emit('contentHover', row.flatIndex)">
                <div v-if="row.item!.line === 0" class="flex min-w-0 items-center gap-2">
                  <FileText class="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span class="truncate font-mono text-xs"
                    ><template v-for="(part, i) in props.getHighlightedLineParts(row.item!)" :key="i"
                      ><span v-if="part.highlight" class="rounded-[0.1875rem] bg-yellow-200 px-0.5 font-semibold text-foreground dark:bg-yellow-800">{{ part.text }}</span
                      ><span v-else>{{ part.text }}</span></template
                    ></span
                  >
                </div>
                <div v-else class="flex min-w-0 items-center gap-2">
                  <span class="shrink-0 font-mono text-xs text-muted-foreground">{{ row.item!.line }}</span>
                  <span class="truncate font-mono text-xs"
                    ><template v-for="(part, i) in props.getHighlightedLineParts(row.item!)" :key="i"
                      ><span v-if="part.highlight" class="rounded-[0.1875rem] bg-yellow-200 px-0.5 font-semibold text-foreground dark:bg-yellow-800">{{ part.text }}</span
                      ><span v-else>{{ part.text }}</span></template
                    ></span
                  >
                </div>
              </div>
            </DynamicScrollerItem>
          </template>
        </DynamicScroller>
        <div v-else class="divide-y">
          <template v-for="row in contentRows" :key="row.id">
            <div v-if="row.isHeader" class="flex items-center justify-between gap-3 bg-muted/50 px-4 py-1.5">
              <div class="flex min-w-0 items-center gap-2">
                <FileCode class="h-4 w-4 shrink-0 text-muted-foreground" /><span class="truncate text-xs font-semibold text-foreground">{{ row.header }}</span>
              </div>
              <span class="whitespace-nowrap text-xs text-muted-foreground">{{ row.count }}</span>
            </div>
            <div v-else class="cursor-pointer px-4 py-1.5" :data-selected="row.flatIndex === props.selectedIndex" :class="row.flatIndex === props.selectedIndex ? 'bg-accent' : 'hover:bg-muted'" @click="emit('open', row.item!)" @mouseenter="emit('contentHover', row.flatIndex)">
              <div v-if="row.item!.line === 0" class="flex min-w-0 items-center gap-2">
                <FileText class="h-4 w-4 shrink-0 text-muted-foreground" />
                <span class="truncate font-mono text-xs"
                  ><template v-for="(part, i) in props.getHighlightedLineParts(row.item!)" :key="i"
                    ><span v-if="part.highlight" class="rounded-[0.1875rem] bg-yellow-200 px-0.5 font-semibold text-foreground dark:bg-yellow-800">{{ part.text }}</span
                    ><span v-else>{{ part.text }}</span></template
                  ></span
                >
              </div>
              <div v-else class="flex min-w-0 items-center gap-2">
                <span class="shrink-0 font-mono text-xs text-muted-foreground">{{ row.item!.line }}</span>
                <span class="truncate font-mono text-xs"
                  ><template v-for="(part, i) in props.getHighlightedLineParts(row.item!)" :key="i"
                    ><span v-if="part.highlight" class="rounded-[0.1875rem] bg-yellow-200 px-0.5 font-semibold text-foreground dark:bg-yellow-800">{{ part.text }}</span
                    ><span v-else>{{ part.text }}</span></template
                  ></span
                >
              </div>
            </div>
          </template>
        </div>
      </template>
    </template>

    <div v-else-if="props.items.length === 0" class="px-4 py-8 text-center text-muted-foreground">
      <p v-if="!props.searchQuery.trim()">{{ t("quickOpen.emptyPlaceholder") }}</p>
      <!-- Remote results arrive after a debounce, so an empty list mid-search is not "no match" (#16498). -->
      <p v-else-if="props.remoteSearching">{{ t("quickOpen.searchingRemote") }}</p>
      <p v-else>{{ t("quickOpen.noResults") }}</p>
    </div>
    <DynamicScroller v-else-if="virtualizeResults" ref="resultScroller" data-quick-open-virtual-list :items="resultRows" :min-item-size="52" :buffer="400" :skip-hover="true" key-field="id" class="h-[min(58vh,560px)] max-h-[calc(var(--dbx-viewport-height)-210px)] overflow-y-auto">
      <template #default="{ item: row, active, index }">
        <DynamicScrollerItem :item="row" :active="active" :data-index="index">
          <div v-if="row.isHeader" class="flex items-center justify-between border-b bg-muted/40 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            <span>{{ props.getResultCategoryLabel(row.category) }}</span
            ><span>{{ row.count.toLocaleString() }}</span>
          </div>
          <div v-else :data-selected="row.item.id === props.selectedId" :class="['cursor-pointer border-b border-border/60 px-4 py-2', row.item.id === props.selectedId ? 'bg-accent' : 'hover:bg-muted']" @click="emit('open', row.item)" @mouseenter="emit('hover', row.item, row.itemIndex)">
            <div class="flex items-center justify-between gap-3">
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <PluginIcon v-if="row.item.type === 'plugin_workbench' && row.item.pluginId" :plugin-id="row.item.pluginId" :icon="row.item.pluginIcon" :contribution-id="row.item.contributionId" class="h-4 w-4 shrink-0" />
                <component v-if="props.getItemIcon(row.item.type)" :is="props.getItemIcon(row.item.type)" class="h-4 w-4 shrink-0 text-muted-foreground" />
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm font-medium">
                    <template v-for="(part, i) in props.getHighlightedLabel(row.item)" :key="i"
                      ><span v-if="typeof part === 'object'" :class="{ 'bg-yellow-200 font-semibold dark:bg-yellow-800': part.highlight }">{{ part.text }}</span
                      ><span v-else>{{ part }}</span></template
                    >
                  </div>
                  <div v-if="row.item.description || props.getResultContext(row.item)" class="truncate text-xs text-muted-foreground">{{ row.item.description || props.getResultContext(row.item) }}</div>
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-1">
                <div class="whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground">{{ props.getSourceLabel(row.item) }}</div>
                <div class="whitespace-nowrap rounded bg-muted px-2 py-1 text-xs text-muted-foreground">{{ props.getTypeBadge(row.item) }}</div>
              </div>
            </div>
          </div>
        </DynamicScrollerItem>
      </template>
      <template v-if="props.hasMore && (props.totalCount ?? 0) > props.items.length" #after>
        <div data-quick-open-load-more class="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
          <span>{{ t("quickOpen.showingPartialResults", { shown: props.items.length.toLocaleString(), total: (props.totalCount ?? 0).toLocaleString() }) }}</span>
          <Button type="button" size="xs" variant="outline" @click="emit('loadMore')">
            {{ t("quickOpen.loadMoreResults", { count: nextLoadCount }) }}
          </Button>
        </div>
      </template>
    </DynamicScroller>
    <div v-else class="divide-y">
      <template v-for="row in resultRows" :key="row.id">
        <div v-if="row.isHeader" class="flex items-center justify-between border-b bg-muted/40 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          <span>{{ props.getResultCategoryLabel(row.category) }}</span
          ><span>{{ row.count.toLocaleString() }}</span>
        </div>
        <div v-else :data-selected="row.item.id === props.selectedId" :class="['cursor-pointer px-4 py-2', row.item.id === props.selectedId ? 'bg-accent' : 'hover:bg-muted']" @click="emit('open', row.item)" @mouseenter="emit('hover', row.item, row.itemIndex)">
          <div class="flex items-center justify-between gap-3">
            <div class="flex min-w-0 flex-1 items-center gap-2">
              <PluginIcon v-if="row.item.type === 'plugin_workbench' && row.item.pluginId" :plugin-id="row.item.pluginId" :icon="row.item.pluginIcon" :contribution-id="row.item.contributionId" class="h-4 w-4 shrink-0" />
              <component v-if="props.getItemIcon(row.item.type)" :is="props.getItemIcon(row.item.type)" class="h-4 w-4 shrink-0 text-muted-foreground" />
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-medium">
                  <template v-for="(part, i) in props.getHighlightedLabel(row.item)" :key="i"
                    ><span v-if="typeof part === 'object'" :class="{ 'bg-yellow-200 font-semibold dark:bg-yellow-800': part.highlight }">{{ part.text }}</span
                    ><span v-else>{{ part }}</span></template
                  >
                </div>
                <div v-if="row.item.description || props.getResultContext(row.item)" class="truncate text-xs text-muted-foreground">{{ row.item.description || props.getResultContext(row.item) }}</div>
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <div class="whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground">{{ props.getSourceLabel(row.item) }}</div>
              <div class="whitespace-nowrap rounded bg-muted px-2 py-1 text-xs text-muted-foreground">{{ props.getTypeBadge(row.item) }}</div>
            </div>
          </div>
        </div>
      </template>
      <div v-if="props.hasMore && (props.totalCount ?? 0) > props.items.length" data-quick-open-load-more class="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
        <span>{{ t("quickOpen.showingPartialResults", { shown: props.items.length.toLocaleString(), total: (props.totalCount ?? 0).toLocaleString() }) }}</span>
        <Button type="button" size="xs" variant="outline" @click="emit('loadMore')">
          {{ t("quickOpen.loadMoreResults", { count: nextLoadCount }) }}
        </Button>
      </div>
    </div>
  </div>
</template>
