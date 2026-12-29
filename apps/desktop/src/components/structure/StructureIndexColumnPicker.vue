<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, ChevronUp, Search, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { sortStructureIndexColumnOptions } from "@/lib/table/tableStructureEditorState";
import { formatIndexKeys, mysqlPrefixLimit } from "@/lib/table/mysqlIndexOrder";

interface ColumnOption {
  name: string;
  dataType: string;
  disabled?: boolean;
}

const props = defineProps<{
  selected: string[];
  options: ColumnOption[];
  placeholder: string;
  triggerClass?: string;
  reorderable?: boolean;
  directions?: readonly string[];
  editableOrder?: boolean;
  editablePrefix?: boolean;
  prefixCharset?: (name: string) => string;
  prefixByteLimit?: number;
  prefixLengths?: readonly (number | null)[];
}>();
const emit = defineEmits<{ toggle: [name: string]; move: [name: string, direction: -1 | 1]; toggleOrder: [name: string]; prefix: [name: string, length: number | null] }>();
const summary = computed(() => formatIndexKeys(props.selected, props.directions, props.prefixLengths));
const { t } = useI18n();
const open = ref(false);
const search = ref("");
const searchInput = ref<HTMLInputElement | null>(null);
const optionInputs = ref<HTMLInputElement[]>([]);
const selectedPositions = computed(() => new Map(props.selected.map((name, position) => [name, position + 1])));
function prefixLimit(column: ColumnOption) {
  return mysqlPrefixLimit(column.dataType, props.prefixCharset?.(column.name), props.prefixByteLimit);
}
function prefixLength(name: string) {
  return props.prefixLengths?.[(selectedPositions.value.get(name) ?? 0) - 1];
}
function changePrefix(name: string, event: Event) {
  const input = event.target as HTMLInputElement;
  emit("prefix", name, input.validity.badInput ? 0 : input.value === "" ? null : input.valueAsNumber);
}
function keyOrder(name: string) {
  return props.directions?.[(selectedPositions.value.get(name) ?? 0) - 1];
}
const showMoveButtons = computed(() => props.reorderable && props.selected.length > 1 && selectedPositions.value.size === props.selected.length);
const visibleOptions = computed(() => {
  const query = search.value.trim().toLowerCase();
  return sortStructureIndexColumnOptions(
    props.options.filter((column) => !query || column.name.toLowerCase().includes(query) || column.dataType.toLowerCase().includes(query)),
    selectedPositions.value,
  );
});

function onOpenChange(value: boolean) {
  open.value = value;
  if (!value) search.value = "";
}

function focusSearch(event: Event) {
  event.preventDefault();
  void nextTick(() => searchInput.value?.focus());
}

async function moveColumn(event: MouseEvent, name: string, direction: -1 | 1) {
  const button = event.currentTarget as HTMLButtonElement;
  const hadFocus = document.activeElement === button;
  emit("move", name, direction);
  if (!hadFocus) return;
  await nextTick();
  // Moving a DOM node or disabling a boundary button can drop keyboard focus.
  const target = button.disabled ? optionInputs.value.find((input) => input.dataset.indexColumn === name) : button;
  target?.focus();
}

function focusOption(event: KeyboardEvent, direction: 1 | -1) {
  const options = visibleOptions.value.flatMap((column) => {
    const input = optionInputs.value.find((item) => item.dataset.indexColumn === column.name);
    return input && !input.disabled ? [input] : [];
  });
  if (!options.length) return;
  const rowInput = (event.target as HTMLElement).closest(".index-column-option")?.querySelector("input");
  const position = rowInput ? options.indexOf(rowInput) : -1;
  const target = position < 0 ? (direction === 1 ? options[0] : options[options.length - 1]) : options[(position + direction + options.length) % options.length];
  event.preventDefault();
  target?.focus();
}
</script>

<template>
  <Popover :open="open" @update:open="onOpenChange">
    <PopoverTrigger as-child>
      <Button type="button" variant="outline" :class="[triggerClass, 'w-full min-w-0 justify-between gap-2']" :aria-label="placeholder" :title="summary" data-index-column-trigger>
        <span class="min-w-0 flex-1 truncate text-left">{{ summary || placeholder }}</span>
        <span v-if="selected.length > 1" class="shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground">{{ selected.length }}</span>
        <ChevronDown class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </Button>
    </PopoverTrigger>
    <PopoverContent
      align="start"
      side="bottom"
      :side-offset="6"
      :collision-padding="12"
      :class="editablePrefix ? 'w-[440px]' : 'w-[360px]'"
      class="index-column-picker dbx-data-grid-font-family max-w-[calc(100vw-24px)] gap-0 overflow-hidden rounded-md p-0"
      :aria-label="placeholder"
      data-index-column-picker
      @open-auto-focus="focusSearch"
      @keydown.down="focusOption($event, 1)"
      @keydown.up="focusOption($event, -1)"
    >
      <div class="shrink-0 border-b p-2.5">
        <div class="flex h-8 items-center gap-2 rounded-md border border-input bg-background px-2 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/25">
          <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <input ref="searchInput" v-model="search" type="text" class="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground" :placeholder="t('grid.searchColumns')" :aria-label="t('grid.searchColumns')" data-index-column-search />
          <button
            v-if="search"
            type="button"
            class="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            :aria-label="t('structureEditor.clearColumnSearch')"
            @click="
              search = '';
              searchInput?.focus();
            "
          >
            <X class="h-3 w-3" />
          </button>
        </div>
        <div class="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
          <span>{{ t("structureEditor.indexSelectedColumns", { count: selected.length }) }}</span>
          <span>{{ t("structureEditor.dataType") }}</span>
        </div>
      </div>
      <div class="index-column-options min-h-0 overflow-y-auto overscroll-contain p-1" :aria-label="placeholder" role="group">
        <div
          v-for="column in visibleOptions"
          :key="column.name"
          class="index-column-option flex min-h-8 items-center rounded-sm text-xs focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/50"
          :class="column.disabled ? 'cursor-not-allowed opacity-45' : selectedPositions.has(column.name) ? 'bg-accent/50 hover:bg-accent/80' : 'hover:bg-accent/40'"
          :data-selected="selectedPositions.has(column.name)"
          :title="column.name + (column.dataType ? ' (' + column.dataType + ')' : '')"
        >
          <label class="grid min-h-8 min-w-0 flex-1 cursor-inherit grid-cols-[14px_20px_minmax(0,1fr)_auto] items-center gap-1.5 px-2 py-1.5">
            <input ref="optionInputs" type="checkbox" class="h-3.5 w-3.5 shrink-0 cursor-inherit accent-primary" :checked="selectedPositions.has(column.name)" :disabled="column.disabled" :aria-label="column.name" :data-index-column="column.name" @change="emit('toggle', column.name)" />
            <span class="text-center text-[10px] font-medium tabular-nums text-muted-foreground" aria-hidden="true">{{ selectedPositions.get(column.name) ?? "" }}</span>
            <span class="min-w-0 truncate" :class="{ 'font-medium': selectedPositions.has(column.name) }">{{ column.name }}</span>
            <span class="max-w-28 truncate text-right text-[10px] text-muted-foreground">
              <slot name="type" :column="column">{{ column.dataType }}</slot>
            </span>
          </label>
          <input
            v-if="editablePrefix && selectedPositions.has(column.name) && (prefixLimit(column) || prefixLength(column.name) != null)"
            type="number"
            min="1"
            step="1"
            :max="prefixLimit(column)"
            class="mr-1 h-6 w-20 shrink-0 rounded border bg-background px-1 text-xs invalid:border-destructive"
            :value="prefixLength(column.name)"
            :disabled="column.disabled"
            :placeholder="t('structureEditor.length')"
            :aria-label="column.name + ' · ' + t('structureEditor.length')"
            :title="t('structureEditor.length') + ' (1–' + prefixLimit(column) + ')'"
            :data-index-key-prefix="column.name"
            @keydown.up.stop
            @keydown.down.stop
            @input="changePrefix(column.name, $event)"
          />
          <Button
            v-if="editableOrder && keyOrder(column.name)"
            type="button"
            variant="outline"
            size="sm"
            class="h-6 w-14 shrink-0 font-mono text-[11px]"
            :aria-label="t('structureEditor.toggleKeyOrder', { name: column.name, order: keyOrder(column.name) })"
            :title="t('structureEditor.toggleKeyOrder', { name: column.name, order: keyOrder(column.name) })"
            :data-index-key-order="column.name"
            @click.stop="emit('toggleOrder', column.name)"
            >{{ keyOrder(column.name) }}</Button
          >
          <template v-if="showMoveButtons && selectedPositions.has(column.name)">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-6 shrink-0"
              :disabled="selectedPositions.get(column.name) === 1"
              :aria-label="t('sidebarMenu.moveUp', { name: column.name })"
              :title="t('sidebarMenu.moveUp', { name: column.name })"
              :data-index-column-move-up="column.name"
              @click="moveColumn($event, column.name, -1)"
            >
              <ChevronUp class="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-6 shrink-0"
              :disabled="selectedPositions.get(column.name) === selected.length"
              :aria-label="t('sidebarMenu.moveDown', { name: column.name })"
              :title="t('sidebarMenu.moveDown', { name: column.name })"
              :data-index-column-move-down="column.name"
              @click="moveColumn($event, column.name, 1)"
            >
              <ChevronDown class="size-3.5" />
            </Button>
          </template>
        </div>
        <div v-if="!visibleOptions.length" class="px-3 py-7 text-center text-xs text-muted-foreground">{{ t("structureEditor.noMatchingIndexColumns") }}</div>
      </div>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
.index-column-picker {
  max-height: min(400px, var(--reka-popover-content-available-height, 400px));
}

.index-column-options {
  max-height: 300px;
  scrollbar-width: thin;
  scrollbar-color: var(--dbx-workspace-scrollbar-thumb) transparent;
}

.index-column-options::-webkit-scrollbar {
  width: 6px;
}

.index-column-options::-webkit-scrollbar-thumb {
  border-radius: 4px;
  background: var(--dbx-workspace-scrollbar-thumb);
}

.index-column-options:hover::-webkit-scrollbar-thumb {
  background: var(--dbx-workspace-scrollbar-thumb-active);
}
</style>
