<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, Columns2, Copy, Download, FileCode2, Search } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { useTabScroll } from "@/composables/useTabScroll";
import ResultSetNavigatorPopoverContent from "@/components/layout/ResultSetNavigatorPopoverContent.vue";
import { filterResultItems, type ResultItem } from "@/components/layout/resultSetNavigator";
import type { FloatingSide } from "@/lib/common/floatingViewportPosition";

const props = withDefaults(
  defineProps<{
    items: ResultItem[];
    activeIndex: number;
    active: boolean;
    busy?: boolean;
    canExportXlsx?: boolean;
    canCompare?: boolean;
    displayMode?: "tabs" | "list";
    hasSiblingRunTabs?: boolean;
    connectionColor?: string;
    tooltipSide?: FloatingSide;
  }>(),
  {
    displayMode: "tabs",
    hasSiblingRunTabs: false,
    tooltipSide: "top",
  },
);
const emit = defineEmits<{
  select: [item: ResultItem];
  copySql: [items: ResultItem[]];
  copyQuerySql: [items: ResultItem[]];
  exportXlsx: [items: ResultItem[], allRows: boolean];
  compare: [items: ResultItem[]];
}>();
const { t } = useI18n();
const scroller = ref<HTMLElement | null>(null);
const batchSearchInput = ref<HTMLInputElement | null>(null);
const open = ref(false);
const batchOpen = ref(false);
const batchSearch = ref("");
const exportAllRows = ref(false);
const exportScopeName = useId();
const selectedIndexes = ref<Set<number>>(new Set());
const { hasTabOverflow, scrollThumbLeftPercent, scrollThumbWidthPercent, isScrollbarDragging, updateScrollButtons, onTabsWheel, startScrollbarDrag } = useTabScroll(scroller);
const thumbStyle = computed(() => ({ left: `${scrollThumbLeftPercent.value}%`, width: `${scrollThumbWidthPercent.value}%` }));

const filteredBatchItems = computed(() => {
  return filterResultItems(props.items, batchSearch.value, t);
});
const selectedBatchItems = computed(() => props.items.filter((item) => selectedIndexes.value.has(item.index)));
const visibleSelectedCount = computed(() => filteredBatchItems.value.filter((item) => selectedIndexes.value.has(item.index)).length);
const allVisibleSelected = computed(() => filteredBatchItems.value.length > 0 && visibleSelectedCount.value === filteredBatchItems.value.length);
// Search filters the list, but previously selected sheets remain in the export.
const selectedSheets = computed(() => selectedBatchItems.value.filter((item) => !item.result.execution_error && !item.result.server_message));
const loadedRowCount = computed(() => selectedSheets.value.reduce((sum, item) => sum + item.result.rows.length, 0).toLocaleString());
// Compare needs two comparable result sets; explain the disabled button instead of failing silently.
const compareDisabledReason = computed(() => (selectedSheets.value.length < 2 ? t("tabs.compareSelectAtLeastTwo") : undefined));
const exportHint = computed(() => {
  const count = selectedSheets.value.length;
  if (!count) return t("tabs.batchExportEmpty");
  const queries = exportAllRows.value ? selectedSheets.value.filter((item) => item.incomplete).length : 0;
  return queries ? t("tabs.batchExportAllRowsHint", { count, queries }) : t("tabs.batchExportLoadedHint", { count, rows: loadedRowCount.value });
});

// The active result may be a server message that tabularResultItems filters out;
// in that case no tabular item is active and the triggers fall back to the
// generic "result sets" label instead of faking the first item as active.
const activeItem = computed(() => props.items.find((item) => item.index === props.activeIndex));

function revealActive() {
  const container = scroller.value;
  const button = container?.querySelector<HTMLElement>('[data-active="true"]');
  if (container && button) {
    // Scroll only the strip; scrollIntoView can also move the surrounding result pane.
    const viewport = container.getBoundingClientRect();
    const bounds = button.getBoundingClientRect();
    if (bounds.left < viewport.left) container.scrollLeft -= viewport.left - bounds.left;
    else if (bounds.right > viewport.right) container.scrollLeft += bounds.right - viewport.right;
  }
  updateScrollButtons();
}

watch(
  () => [props.items, props.activeIndex, props.active, props.displayMode],
  () => nextTick(revealActive),
  { flush: "post", immediate: true },
);

function select(item: ResultItem) {
  emit("select", item);
  open.value = false;
}

function onResultTabKeydown(event: KeyboardEvent, position: number) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const count = props.items.length;
  if (count < 2) return;

  const step = event.key === "ArrowLeft" ? -1 : 1;
  const nextPosition = (position + step + count) % count;
  const item = props.items[nextPosition];
  const button = scroller.value?.querySelectorAll<HTMLButtonElement>("button")[nextPosition];
  if (!item || !button) return;

  event.preventDefault();
  select(item);
  button.focus({ preventScroll: true });
}

function resetBatchSelection() {
  selectedIndexes.value = new Set(props.items.map((item) => item.index));
}

function onBatchOpenAutoFocus() {
  batchSearch.value = "";
  exportAllRows.value = false;
  resetBatchSelection();
  batchSearchInput.value?.focus();
}

function setVisibleBatchSelection(selected: boolean) {
  const next = new Set(selectedIndexes.value);
  for (const item of filteredBatchItems.value) {
    if (selected) next.add(item.index);
    else next.delete(item.index);
  }
  selectedIndexes.value = next;
}

function toggleBatchItem(item: ResultItem) {
  const next = new Set(selectedIndexes.value);
  if (next.has(item.index)) next.delete(item.index);
  else next.add(item.index);
  selectedIndexes.value = next;
}

function compareSelected() {
  if (!props.canCompare || selectedSheets.value.length < 2) return;
  batchOpen.value = false;
  emit("compare", selectedSheets.value);
}

function emitBatch(action: "copySql" | "copyQuerySql" | "exportXlsx") {
  const items = action === "exportXlsx" ? selectedSheets.value : selectedBatchItems.value;
  if (!items.length) return;
  if (action === "copySql") emit("copySql", items);
  else if (action === "copyQuerySql") emit("copyQuerySql", items);
  else emit("exportXlsx", items, exportAllRows.value);
  batchOpen.value = false;
}

watch(
  () => props.items,
  (items, previous) => {
    // A background count can update the incomplete marker while the user selects sheets.
    if (previous && previous.length === items.length && items.every((item, i) => item.result === previous[i]?.result)) return;
    exportAllRows.value = false;
    resetBatchSelection();
  },
  { immediate: true },
);
</script>

<template>
  <div data-result-set-tabs-region role="group" :aria-label="t('tabs.resultSets')" class="flex h-full min-w-0 items-center gap-1 overflow-hidden" :class="hasSiblingRunTabs ? 'shrink-0 max-w-[50%]' : 'flex-1'">
    <template v-if="displayMode === 'list'">
      <div v-if="items.length > 0" class="flex min-w-0 items-center gap-1">
        <Popover v-if="items.length > 1" v-model:open="open">
          <PopoverTrigger as-child>
            <Button
              variant="ghost"
              size="sm"
              class="h-6 max-w-56 shrink-0 gap-1 px-2 text-xs"
              :class="{ 'font-semibold text-foreground': active }"
              :data-active="active ? 'true' : undefined"
              :title="activeItem?.label || activeItem?.title || (activeItem ? t('tabs.resultN', { n: activeItem.n }) : t('tabs.resultSets'))"
              :aria-label="activeItem?.displayLabel || activeItem?.label || (activeItem ? t('tabs.resultN', { n: activeItem.n }) : t('tabs.resultSets'))"
            >
              <span v-if="connectionColor" data-result-connection-color class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: connectionColor }" aria-hidden="true" />
              <span class="truncate">{{ activeItem?.displayLabel || activeItem?.label || (activeItem ? t("tabs.resultN", { n: activeItem.n }) : t("tabs.resultSets")) }}</span>
              <ChevronDown class="h-3.5 w-3.5 shrink-0 opacity-70" />
            </Button>
          </PopoverTrigger>
          <ResultSetNavigatorPopoverContent align="start" :items="items" :active-index="activeIndex" :active="active" @select="select" />
        </Popover>
        <Button
          v-else
          variant="ghost"
          size="sm"
          class="h-6 max-w-56 shrink-0 px-2 text-xs"
          :class="{ 'font-semibold text-foreground': active }"
          :data-active="active ? 'true' : undefined"
          :title="activeItem?.label || activeItem?.title || (activeItem ? t('tabs.resultN', { n: activeItem.n }) : t('tabs.resultSets'))"
          :aria-label="activeItem?.displayLabel || activeItem?.label || (activeItem ? t('tabs.resultN', { n: activeItem.n }) : t('tabs.resultSets'))"
        >
          <span v-if="connectionColor" data-result-connection-color class="mr-1 h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: connectionColor }" aria-hidden="true" />
          <span class="truncate">{{ activeItem?.displayLabel || activeItem?.label || (activeItem ? t("tabs.resultN", { n: activeItem.n }) : t("tabs.resultSets")) }}</span>
        </Button>
      </div>
    </template>
    <template v-else>
      <div class="relative h-full min-w-0 flex-1">
        <div ref="scroller" class="result-set-scroll flex h-full items-center gap-1 overflow-x-auto overflow-y-hidden px-1" @scroll="updateScrollButtons" @wheel="onTabsWheel">
          <LightTooltip v-for="(item, position) in items" :key="item.index" :text="item.label || item.title || t('tabs.resultN', { n: item.n })" :side="tooltipSide" :delay="150" :close-delay="0" nowrap>
            <Button
              size="sm"
              :variant="active && activeIndex === item.index ? 'default' : 'ghost'"
              class="h-6 max-w-48 shrink-0 px-2 text-xs"
              :data-active="active && activeIndex === item.index ? 'true' : undefined"
              :aria-pressed="active && activeIndex === item.index"
              @click="select(item)"
              @keydown="onResultTabKeydown($event, position)"
            >
              <span v-if="connectionColor" data-result-connection-color class="mr-1 h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: connectionColor }" aria-hidden="true" />
              <span class="truncate">{{ item.displayLabel || item.label || t("tabs.resultN", { n: item.n }) }}</span>
            </Button>
          </LightTooltip>
        </div>
        <div v-if="hasTabOverflow" class="result-set-scrollbar" :class="{ dragging: isScrollbarDragging }" @pointerdown="startScrollbarDrag">
          <div class="result-set-scrollbar-thumb" :style="thumbStyle" />
        </div>
      </div>
      <Popover v-if="items.length > 1" v-model:open="open">
        <PopoverTrigger as-child>
          <Button variant="ghost" size="sm" class="h-6 shrink-0 gap-1 px-2 text-xs" :title="t('tabs.allResults', { count: items.length })">
            {{ t("tabs.allResults", { count: items.length }) }}
            <ChevronDown class="h-3.5 w-3.5" />
          </Button>
        </PopoverTrigger>
        <ResultSetNavigatorPopoverContent align="end" :items="items" :active-index="activeIndex" :active="active" @select="select" />
      </Popover>
    </template>
    <Popover v-if="items.length > 1" v-model:open="batchOpen">
      <PopoverTrigger as-child>
        <Button variant="ghost" size="sm" class="h-6 shrink-0 gap-1 px-2 text-xs" :title="t('tabs.batchResultActions')">
          <Copy class="h-3.5 w-3.5" />
          <span class="hidden sm:inline">{{ t("tabs.batchResultActions") }}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" class="w-[32rem] max-h-[var(--reka-popover-content-available-height)] max-w-[calc(100vw-2rem)] gap-0 overflow-y-auto p-0" @open-auto-focus.prevent="onBatchOpenAutoFocus">
        <div class="flex shrink-0 items-center gap-3 px-3 py-2.5">
          <span class="shrink-0 text-[13px] font-semibold">{{ t("tabs.batchResultActions") }}</span>
          <div class="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border bg-background px-2 py-1 focus-within:ring-2 focus-within:ring-ring/30">
            <Search class="size-3.5 shrink-0 text-muted-foreground" />
            <input ref="batchSearchInput" v-model="batchSearch" type="search" class="min-w-0 flex-1 bg-transparent text-xs outline-none" :placeholder="t('tabs.searchResults')" :aria-label="t('tabs.searchResults')" />
          </div>
          <span class="shrink-0 text-xs text-muted-foreground tabular-nums">{{ t("tabs.batchSelectedCount", { count: selectedBatchItems.length, total: items.length }) }}</span>
        </div>
        <div class="flex h-7 shrink-0 items-center justify-between border-y bg-muted/50 px-3.5 text-[11px] text-muted-foreground">
          <label class="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              class="size-3.5"
              :aria-label="t('tabs.selectAllResults')"
              :disabled="!filteredBatchItems.length"
              :checked="allVisibleSelected"
              :indeterminate="visibleSelectedCount > 0 && !allVisibleSelected"
              @change="setVisibleBatchSelection(($event.target as HTMLInputElement).checked)"
            />
            {{ t("tabs.batchResultSet") }}
          </label>
          <span>{{ t("tabs.batchLoadedRowCount") }}</span>
        </div>
        <div class="min-h-14 max-h-56 overflow-y-auto">
          <label v-for="item in filteredBatchItems" :key="item.index" class="flex h-7 cursor-pointer items-center gap-2 px-3.5 text-xs hover:bg-accent">
            <input type="checkbox" class="size-3.5 shrink-0" :checked="selectedIndexes.has(item.index)" @change="toggleBatchItem(item)" />
            <span class="min-w-0 flex-1 truncate">{{ item.displayLabel || item.label || t("tabs.resultN", { n: item.n }) }}</span>
            <span class="shrink-0 text-muted-foreground tabular-nums">{{ item.result.rows.length.toLocaleString() }}</span>
          </label>
          <p v-if="!filteredBatchItems.length" role="status" class="p-4 text-center text-xs text-muted-foreground">{{ t("tabs.noMatchingResults") }}</p>
        </div>
        <div v-if="canExportXlsx" class="shrink-0 border-t px-3.5 py-2.5">
          <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs" role="radiogroup" :aria-label="t('tabs.batchExportScope')">
            <span class="font-medium">{{ t("tabs.batchExportScope") }}</span>
            <label class="flex cursor-pointer items-center gap-1.5">
              <input v-model="exportAllRows" type="radio" class="size-3.5" :name="exportScopeName" :value="false" :disabled="busy" />
              {{ t("tabs.batchExportLoadedRows", { rows: loadedRowCount }) }}
            </label>
            <label class="flex cursor-pointer items-center gap-1.5">
              <input v-model="exportAllRows" type="radio" class="size-3.5" :name="exportScopeName" :value="true" :disabled="busy" />
              {{ t("tabs.batchExportAllRows") }}
            </label>
          </div>
          <p class="mt-1.5 text-[11px] text-muted-foreground" role="status">{{ exportHint }}</p>
        </div>
        <p v-else class="px-3.5 py-2 text-[11px] text-muted-foreground">{{ t("tabs.batchLoadedRowsOnly") }}</p>
        <!-- Selection management lives on the header checkbox; the footer only groups
             copy (secondary, left) versus compare/export (primary, right). -->
        <div class="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t px-3 py-2.5">
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button variant="outline" size="sm" class="h-7 shrink-0 gap-1 px-2 text-xs" :title="t('tabs.copyResultSql')" :disabled="busy || selectedBatchItems.length === 0">
                <Copy class="size-3.5" />
                {{ t("tabs.copyResultSql") }}
                <ChevronDown class="size-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="w-auto min-w-44">
              <DropdownMenuItem :disabled="busy" @select="emitBatch('copyQuerySql')">
                <FileCode2 class="size-3.5" />
                {{ t("tabs.copyResultQueries") }}
              </DropdownMenuItem>
              <DropdownMenuItem :disabled="busy" :title="t('tabs.batchLoadedRowsOnly')" @select="emitBatch('copySql')">
                <Copy class="size-3.5" />
                {{ t("tabs.copyResultAsSql") }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <div class="flex items-center gap-1.5">
            <!-- The shared Button is pointer-events-none while disabled, so the reason tooltip
                 hangs off a wrapper span that still receives hover. -->
            <LightTooltip v-if="canCompare" :text="compareDisabledReason ?? ''" :disabled="!compareDisabledReason" :delay="150" :close-delay="0" nowrap>
              <span class="inline-flex">
                <Button variant="outline" size="sm" class="h-7 shrink-0 gap-1 px-2 text-xs" :disabled="busy || selectedSheets.length < 2" @click="compareSelected">
                  <Columns2 class="size-3.5" />
                  {{ t("tabs.compareSelectedResults") }}
                </Button>
              </span>
            </LightTooltip>
            <Button size="sm" class="h-7 shrink-0 gap-1 px-2 text-xs" :disabled="!canExportXlsx || busy || selectedSheets.length === 0" @click="emitBatch('exportXlsx')">
              <Download class="size-3.5" />
              {{ t("tabs.exportSelectedResultsXlsx") }}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  </div>
</template>

<style scoped>
.result-set-scroll {
  scrollbar-width: none;
}
.result-set-scroll::-webkit-scrollbar {
  display: none;
}
.result-set-scrollbar {
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  height: 8px;
  cursor: pointer;
  touch-action: none;
}
.result-set-scrollbar-thumb {
  position: absolute;
  top: 3px;
  height: 3px;
  border-radius: 999px;
  background: var(--foreground);
  opacity: 0.38;
}
.result-set-scrollbar:hover .result-set-scrollbar-thumb,
.dragging .result-set-scrollbar-thumb {
  top: 1px;
  height: 6px;
  opacity: 0.58;
}
</style>
