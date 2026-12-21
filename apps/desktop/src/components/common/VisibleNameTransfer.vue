<script setup lang="ts">
import { computed, reactive } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeft, ArrowRight, Asterisk, Search } from "@lucide/vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { visibleNameMatchesSearch } from "@/lib/database/visibleDatabases";

const props = defineProps<{
  names: readonly string[];
  patternMatches?: ReadonlySet<string>;
  searchHint: string;
  disabled?: boolean;
}>();

const selection = defineModel<Set<string>>({ required: true });
const { t } = useI18n();
const sides = ["available", "selected"] as const;
type Side = (typeof sides)[number];
const searches = reactive<Record<Side, string>>({ available: "", selected: "" });
const patternOnly = computed(() => [...(props.patternMatches ?? [])].filter((name) => !selection.value.has(name)));
const catalog = computed(() => new Set([...props.names, ...(props.patternMatches ?? [])]));
const bySide = computed(() => ({
  available: [...catalog.value].filter((name) => !selection.value.has(name) && !props.patternMatches?.has(name)),
  selected: [...catalog.value].filter((name) => selection.value.has(name) || props.patternMatches?.has(name)),
}));
const filtered = computed(() => ({
  available: bySide.value.available.filter((name) => visibleNameMatchesSearch(name, searches.available)),
  selected: bySide.value.selected.filter((name) => visibleNameMatchesSearch(name, searches.selected)),
}));
const removable = computed(() => filtered.value.selected.filter((name) => selection.value.has(name)));

function move(side: Side, names: readonly string[]) {
  if (props.disabled || !names.length) return;
  const next = new Set(selection.value);
  for (const name of names) {
    if (side === "available") next.add(name);
    else next.delete(name);
  }
  selection.value = next;
}
</script>

<template>
  <div class="min-w-0 space-y-2">
    <div class="grid grid-cols-2 gap-2 sm:gap-3">
      <section v-for="side in sides" :key="side" class="min-w-0 overflow-hidden rounded-md border bg-background/50" :data-visible-transfer-side="side">
        <div class="space-y-2 border-b p-2">
          <div class="flex flex-wrap items-center justify-between gap-1">
            <strong class="text-xs">{{ t(`visibleDatabases.transfer.${side}`) }} ({{ searches[side].trim() ? `${filtered[side].length}/${bySide[side].length}` : bySide[side].length }})</strong>
            <Button type="button" size="sm" variant="ghost" class="h-auto min-h-6 whitespace-normal px-1.5 py-1 text-xs" :disabled="disabled || (side === 'available' ? !filtered.available.length : !removable.length)" @click="move(side, side === 'available' ? filtered.available : removable)">
              {{ t(side === "available" ? "visibleDatabases.transfer.addResults" : "visibleDatabases.transfer.removeResults") }}
            </Button>
          </div>
          <div class="flex min-w-0 items-center gap-1 rounded-md border bg-background px-2" :title="searchHint">
            <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <Input v-model="searches[side]" :aria-label="t(`visibleDatabases.transfer.${side}Search`)" :placeholder="t(`visibleDatabases.transfer.${side}Search`)" class="h-8 min-w-0 border-0 px-0 shadow-none focus-visible:ring-0" :disabled="disabled" />
          </div>
        </div>
        <div class="h-56 p-1">
          <RecycleScroller v-if="filtered[side].length" class="h-full" :items="filtered[side]" :item-size="32" :key-field="(name: string) => name" :buffer="320" :skip-hover="true">
            <template #default="{ item: name }">
              <div class="group flex h-8 min-w-0 items-center gap-1 rounded-sm pl-2 pr-1 hover:bg-accent" :data-visible-transfer-row="name" @dblclick.prevent="(side === 'available' || selection.has(name)) && move(side, [name])">
                <span class="min-w-0 flex-1 truncate" :title="name">{{ name }}</span>
                <Asterisk v-if="patternMatches?.has(name)" :aria-label="t('visibleDatabases.transfer.ruleMatch')" class="h-4 w-4 shrink-0 text-muted-foreground" />
                <Button
                  v-if="side === 'available' || selection.has(name)"
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  class="h-7 w-7 shrink-0"
                  :aria-label="t(side === 'available' ? 'visibleDatabases.transfer.add' : 'visibleDatabases.transfer.remove', { name })"
                  :title="t(side === 'available' ? 'visibleDatabases.transfer.add' : 'visibleDatabases.transfer.remove', { name })"
                  :disabled="disabled"
                  @click.stop="move(side, [name])"
                  @dblclick.stop
                >
                  <ArrowRight v-if="side === 'available'" class="h-4 w-4" />
                  <ArrowLeft v-else class="h-4 w-4" />
                </Button>
              </div>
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
