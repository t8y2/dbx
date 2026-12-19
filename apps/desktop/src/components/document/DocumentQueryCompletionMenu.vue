<script setup lang="ts">
import type { CSSProperties } from "vue";
import { computed } from "vue";
import type { DataGridConditionSuggestionPosition } from "@/lib/dataGrid/dataGridConditionSuggestionPosition";
import type { MongoCompletionItem } from "@/lib/mongo/mongoCompletion";
import { documentQueryMenuDetail } from "@/lib/mongo/documentQueryMenu";
import CompletionFieldLabel from "@/components/ui/CompletionFieldLabel.vue";
import KeyCap from "@/components/ui/KeyCap.vue";

defineOptions({ name: "DocumentQueryCompletionMenu" });

const props = defineProps<{
  items: MongoCompletionItem[];
  selectedIndex: number;
  listboxId: string;
  label: string;
  /** Viewport coordinates of the input this menu hangs under. */
  position: DataGridConditionSuggestionPosition;
}>();

const emit = defineEmits<{
  (e: "select", index: number): void;
  (e: "accept", index: number): void;
}>();

/** Mirrors the query editor's completion icons: fields read as columns, operators as keywords. */
const TYPE_GLYPH: Record<MongoCompletionItem["type"], string> = {
  column: "#",
  function: "ƒ",
  keyword: "$",
  snippet: "{}",
  table: "▤",
};

const style = computed<CSSProperties>(() => ({
  left: `${props.position.left}px`,
  top: `${props.position.top}px`,
  width: `${props.position.width}px`,
}));

const rows = computed(() => props.items.map((item) => ({ item, detail: documentQueryMenuDetail(item) })));

function glyph(item: MongoCompletionItem): string {
  return TYPE_GLYPH[item.type] ?? "#";
}

function isSelected(index: number): boolean {
  return props.selectedIndex === index;
}
</script>

<template>
  <!--
    The grid's toolbar clips both axes and is only 32px tall, so a dropdown
    positioned inside it would never be visible. Teleporting to fixed viewport
    coordinates is what the grid's own condition suggestions do.
  -->
  <Teleport to="body">
    <!--
      The container takes the same `mousedown.prevent` as its options: the list
      scrolls, and a press on its scrollbar or padding would otherwise blur the
      input and unmount the menu mid-drag, leaving everything below the fold
      reachable by keyboard only.
    -->
    <div :id="listboxId" role="listbox" :aria-label="label" class="fixed z-[90] max-h-64 overflow-y-auto overflow-x-hidden rounded-md border bg-popover py-1 text-popover-foreground shadow-md" :style="style" @mousedown.prevent>
      <button
        v-for="({ item, detail }, index) in rows"
        :id="`${listboxId}-option-${index}`"
        :key="`${item.type}:${item.label}:${index}`"
        type="button"
        role="option"
        :aria-selected="isSelected(index)"
        :aria-label="item.label"
        :aria-description="[item.detail, item.info].filter(Boolean).join(' · ')"
        :title="[item.label, item.detail, item.info].filter(Boolean).join('\n')"
        class="dbx-code-text flex min-h-7 w-full items-center gap-2 px-2 py-1 text-left leading-[1.5]"
        :class="isSelected(index) ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50'"
        @pointerenter="emit('select', index)"
        @mousedown.prevent
        @click.stop="emit('accept', index)"
      >
        <span class="w-[1.3em] shrink-0 text-center text-px-10 text-muted-foreground">{{ glyph(item) }}</span>
        <!-- A hint that cannot fit wraps outside the single visible line. -->
        <span class="flex h-[1.5em] min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 overflow-hidden">
          <CompletionFieldLabel v-if="item.type === 'column'" :label="item.label" class="max-w-full shrink-0 font-mono" />
          <span v-else class="max-w-full shrink-0 truncate font-mono">{{ item.label }}</span>
          <span v-if="detail" class="shrink-0 whitespace-nowrap text-px-11 text-muted-foreground">{{ detail }}</span>
        </span>
        <!-- The slot keeps its width on every row so the hint never shifts the text. -->
        <span class="flex w-[3ch] shrink-0 justify-end">
          <KeyCap v-if="isSelected(index)" label="Tab" />
        </span>
      </button>
    </div>
  </Teleport>
</template>
