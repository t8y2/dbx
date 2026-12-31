<script setup lang="ts">
import { computed, ref } from "vue";
import { GripVertical, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
export type ColumnCondition = { columnIndex: number; columnName: string; mode: "local" | "server"; labels: string[]; count?: number; paused: boolean };
const props = defineProps<{ rows: ColumnCondition[]; compact?: boolean; busy?: boolean; serverLocked?: boolean }>();
const emit = defineEmits<{ edit: [row: ColumnCondition]; toggle: [row: ColumnCondition]; remove: [row: ColumnCondition] }>();
const { t } = useI18n();
const container = ref<HTMLElement>();
const key = (row: ColumnCondition) => row.mode + ":" + row.columnIndex;
const order = ref<string[]>([]);
const dragged = ref<string>();
const ordered = computed(() => {
  const ranks = new Map(order.value.map((id, i) => [id, i]));
  return props.rows.filter((row) => !props.compact || !row.paused).sort((a, b) => (ranks.get(key(a)) ?? Infinity) - (ranks.get(key(b)) ?? Infinity));
});
function move(id: string | undefined, index: number) {
  const list = ordered.value.map(key);
  if (!id || !list.includes(id) || index < 0 || index >= list.length) return;
  list.splice(list.indexOf(id), 1);
  list.splice(index, 0, id);
  order.value = list;
}
function focusColumn(index: number) {
  const target = container.value?.querySelector<HTMLElement>('[data-column="' + index + '"]');
  if (!target) return false;
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: "nearest" });
  return true;
}
function locked(row: ColumnCondition) {
  return props.busy || (row.mode === "server" && props.serverLocked);
}
defineExpose({ focusColumn });
</script>
<template>
  <div v-if="ordered.length" ref="container" class="text-xs" :class="compact ? 'flex flex-wrap gap-1 border-b px-3 py-1 max-h-24 overflow-auto' : 'space-y-1 mb-2'">
    <div
      v-for="(row, index) in ordered"
      :key="key(row)"
      :data-column="row.columnIndex"
      tabindex="-1"
      class="flex items-start gap-2 rounded border bg-background px-2 py-1 focus:ring-2 focus:ring-primary/60"
      :class="[row.paused && 'text-muted-foreground', compact ? 'max-w-full' : 'min-w-[480px]']"
      @dragover.prevent
      @drop.prevent="move(dragged, index)"
    >
      <template v-if="!compact">
        <button type="button" class="cursor-grab mt-0.5" :aria-label="t('grid.filterBuilderReorderRule')" draggable="true" @dragstart="dragged = key(row)" @dragend="dragged = undefined" @keydown.up.prevent="move(key(row), index - 1)" @keydown.down.prevent="move(key(row), index + 1)">
          <GripVertical class="size-3.5" />
        </button>
        <input type="checkbox" class="mt-0.5" :checked="!row.paused" :disabled="locked(row)" :aria-label="t(row.paused ? 'grid.filterBuilderEnableRule' : 'grid.filterBuilderDisableRule')" @change="emit('toggle', row)" />
        <span class="shrink-0 rounded bg-muted px-1 text-muted-foreground">{{ t(row.mode === "local" ? "grid.localFilter" : "grid.databaseValueFilter") }}</span>
      </template>
      <button type="button" class="break-all text-left font-medium text-primary hover:underline disabled:text-muted-foreground" :disabled="!compact && (row.paused || locked(row))" @click="emit('edit', row)">
        {{ row.columnName }} IN {{ compact ? "(" + (row.count ?? row.labels.length) + ")" : "" }}
      </button>
      <details v-if="!compact" class="min-w-0 flex-1">
        <summary class="cursor-pointer break-all">
          {{ row.labels.slice(0, 3).join(", ") }}<span v-if="row.labels.length > 3"> … ({{ row.labels.length }})</span>
        </summary>
        <div class="flex flex-wrap gap-1 pt-1">
          <span v-for="(label, i) in row.labels" :key="i" class="break-all rounded bg-muted px-1.5 py-0.5">{{ label }}</span>
        </div>
      </details>
      <button type="button" :disabled="locked(row)" class="ml-auto mt-0.5 hover:text-destructive disabled:opacity-40" :aria-label="t('grid.clearFilter') + ' ' + row.columnName" @click="emit('remove', row)"><X class="size-3.5" /></button>
    </div>
  </div>
</template>
