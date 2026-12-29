<script setup lang="ts">
import { computed, reactive, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeft, ArrowRight, Asterisk, Search } from "@lucide/vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { visibleNameMatchesSearch } from "@/lib/database/visibleDatabases";

const props = defineProps<{
  names: readonly string[];
  collapsedNames?: ReadonlySet<string>;
  patternMatches?: ReadonlySet<string>;
  searchHint: string;
  disabled?: boolean;
}>();

const selection = defineModel<Set<string>>({ required: true });
const { t } = useI18n();
const sides = ["available", "selected"] as const;
type Side = (typeof sides)[number];
const searches = reactive<Record<Side, string>>({ available: "", selected: "" });
// Checked rows are staging for a move, not part of the saved visibility filter.
const checked = reactive<Record<Side, Set<string>>>({ available: new Set(), selected: new Set() });
const patternOnly = computed(() => [...(props.patternMatches ?? [])].filter((name) => !selection.value.has(name)));
// The picker can hide system names even when a visibility rule matches them.
const catalog = computed(() => new Set(props.names));
const bySide = computed(() => ({
  available: [...catalog.value].filter((name) => !selection.value.has(name) && !props.patternMatches?.has(name)),
  selected: [...catalog.value].filter((name) => selection.value.has(name) || props.patternMatches?.has(name)),
}));
function filterPane(side: Side) {
  const query = searches[side].trim();
  if (query) return bySide.value[side].filter((name) => visibleNameMatchesSearch(name, query));
  const collapsed = props.collapsedNames;
  return collapsed?.size ? bySide.value[side].filter((name) => !collapsed.has(name)) : bySide.value[side];
}
const filtered = computed(() => ({ available: filterPane("available"), selected: filterPane("selected") }));
const movable = computed(() => ({ available: filtered.value.available, selected: filtered.value.selected.filter((name) => selection.value.has(name)) }));
const checkedResults = computed(() => ({
  available: movable.value.available.filter((name) => checked.available.has(name)),
  selected: movable.value.selected.filter((name) => checked.selected.has(name)),
}));

// Prune against the unfiltered panes so typing a search does not drop staged checks.
watch(bySide, (panes) => {
  for (const side of sides) {
    if (!checked[side].size) continue;
    const names = new Set(panes[side]);
    for (const name of checked[side]) {
      if (!names.has(name) || (side === "selected" && !selection.value.has(name))) checked[side].delete(name);
    }
  }
});

function allResultsChecked(side: Side): boolean {
  return movable.value[side].length > 0 && checkedResults.value[side].length === movable.value[side].length;
}

function checkNames(side: Side, names: readonly string[], value: boolean) {
  for (const name of names) {
    if (value) checked[side].add(name);
    else checked[side].delete(name);
  }
}

function move(side: Side, names: readonly string[]) {
  if (props.disabled || !names.length) return;
  const next = new Set(selection.value);
  for (const name of names) {
    if (side === "available") next.add(name);
    else next.delete(name);
  }
  checkNames(side, names, false);
  selection.value = next;
}
</script>

<template>
  <div class="min-w-0 space-y-2">
    <div class="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch gap-1 sm:gap-3">
      <div class="col-start-2 row-start-1 flex flex-col justify-center gap-2">
        <Button
          v-for="side in sides"
          :key="side"
          type="button"
          variant="outline"
          size="icon-sm"
          :aria-label="t(side === 'available' ? 'visibleDatabases.transfer.addChecked' : 'visibleDatabases.transfer.removeChecked')"
          :title="t(side === 'available' ? 'visibleDatabases.transfer.addChecked' : 'visibleDatabases.transfer.removeChecked')"
          :disabled="disabled || !checkedResults[side].length"
          :data-visible-transfer-move="side"
          @click="move(side, checkedResults[side])"
        >
          <ArrowRight v-if="side === 'available'" class="h-4 w-4" />
          <ArrowLeft v-else class="h-4 w-4" />
        </Button>
      </div>
      <section v-for="side in sides" :key="side" class="row-start-1 min-w-0 overflow-hidden rounded-md border bg-background/50" :class="side === 'available' ? 'col-start-1' : 'col-start-3'" :data-visible-transfer-side="side">
        <div class="space-y-2 border-b p-2">
          <strong class="block truncate text-xs">{{ t(`visibleDatabases.transfer.${side}`) }} ({{ searches[side].trim() || filtered[side].length !== bySide[side].length ? `${filtered[side].length}/${bySide[side].length}` : bySide[side].length }})</strong>
          <div class="flex min-w-0 items-center gap-1 rounded-md border bg-background px-2" :title="searchHint">
            <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <Input v-model="searches[side]" :aria-label="t(`visibleDatabases.transfer.${side}Search`)" :placeholder="t(`visibleDatabases.transfer.${side}Search`)" class="h-8 min-w-0 border-0 px-0 shadow-none focus-visible:ring-0" :disabled="disabled" />
          </div>
          <label class="flex h-7 min-w-0 items-center gap-2 text-xs" :title="t('visibleDatabases.selectFiltered')">
            <input
              type="checkbox"
              class="h-3.5 w-3.5 shrink-0 accent-primary"
              data-visible-transfer-check-results
              :checked="allResultsChecked(side)"
              :indeterminate.prop="checkedResults[side].length > 0 && !allResultsChecked(side)"
              :disabled="disabled || !movable[side].length"
              @change="checkNames(side, movable[side], ($event.target as HTMLInputElement).checked)"
            />
            <span class="truncate">{{ t("visibleDatabases.selectFiltered") }}</span>
          </label>
        </div>
        <div class="h-56 p-1" :class="{ 'max-h-[28dvh]': collapsedNames }">
          <RecycleScroller v-if="filtered[side].length" class="h-full" :items="filtered[side]" :item-size="32" :key-field="(name: string) => name" :buffer="320" :skip-hover="true">
            <template #default="{ item: name, active }">
              <label v-if="active" class="flex h-8 min-w-0 items-center gap-2 rounded-sm px-2 hover:bg-accent" :data-visible-transfer-row="name" @dblclick.prevent="(side === 'available' || selection.has(name)) && move(side, [name])">
                <input
                  type="checkbox"
                  class="h-3.5 w-3.5 shrink-0 accent-primary"
                  :checked="checked[side].has(name) && (side === 'available' || selection.has(name))"
                  :disabled="disabled || (side === 'selected' && !selection.has(name))"
                  @change="checkNames(side, [name], ($event.target as HTMLInputElement).checked)"
                />
                <span class="min-w-0 flex-1 truncate" :title="name">{{ name }}</span>
                <Asterisk v-if="patternMatches?.has(name)" role="img" :aria-label="t('visibleDatabases.transfer.ruleMatch')" class="h-4 w-4 shrink-0 text-muted-foreground" />
              </label>
            </template>
          </RecycleScroller>
          <p v-else class="p-2 text-xs text-muted-foreground">{{ t("grid.noSearchResults") }}</p>
        </div>
      </section>
    </div>
    <p class="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground" aria-live="polite" data-visible-transfer-summary>
      <span>{{ t("visibleDatabases.transfer.manualCount", { count: selection.size }) }}</span>
      <span v-if="patternMatches?.size" class="inline-flex items-center gap-1" :title="t('visibleDatabases.transfer.ruleMatch')"><Asterisk class="h-3.5 w-3.5" />{{ t("visibleDatabases.transfer.ruleCount", { count: patternOnly.length }) }}</span>
      <span class="font-medium text-foreground">{{ t("visibleDatabases.transfer.visibleCount", { count: selection.size + patternOnly.length }) }}</span>
    </p>
  </div>
</template>
