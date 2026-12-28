<script setup lang="ts" generic="Row extends object">
import { ref, watch } from "vue";
import { useRecycleScroller, type UseRecycleScrollerOptions } from "vue-virtual-scroller/composables/useRecycleScroller";

const props = defineProps<{
  rows: Row[];
  viewport?: HTMLElement | null;
  keyField: UseRecycleScrollerOptions<Row>["keyField"];
  columns: number;
  rowHeight: number;
}>();

const body = ref<HTMLTableSectionElement>();
// The details pane scrolls its own table, while monitoring and clients scroll
// the entire panel. Measure the tbody against the existing scroll container.
const { visiblePool, startSpacerSize, endSpacerSize, handleResize } = useRecycleScroller({
  el: body,
  scrollParent: () => props.viewport ?? undefined,
  items: () => props.rows,
  keyField: props.keyField,
  itemSize: props.rowHeight,
  pageMode: true,
  flowMode: true,
  direction: "vertical",
  buffer: props.rowHeight * 5,
  minItemSize: null,
  typeField: "type",
  prerender: 0,
  emitUpdate: false,
  updateInterval: 0,
});

watch(
  [body, () => props.viewport],
  ([element, viewport], _, onCleanup) => {
    if (!element || !viewport) return;
    const observer = new ResizeObserver(handleResize);
    observer.observe(viewport);
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  },
  { flush: "post" },
);
</script>

<template>
  <tbody ref="body" class="kafka-rows" :style="{ '--row-height': rowHeight + 'px' }">
    <tr v-if="startSpacerSize" aria-hidden="true">
      <td :colspan="columns" :style="{ height: startSpacerSize + 'px' }" />
    </tr>
    <slot v-for="view in visiblePool" :key="view.nr.key" :row="view.item" :row-index="view.nr.index + 2" />
    <tr v-if="endSpacerSize" aria-hidden="true">
      <td :colspan="columns" :style="{ height: endSpacerSize + 'px' }" />
    </tr>
  </tbody>
</template>

<style scoped>
.kafka-rows {
  overflow-anchor: none;
}

.kafka-rows :deep(tr:not([aria-hidden])) {
  height: var(--row-height);
  white-space: nowrap;
}

.kafka-rows > tr[aria-hidden] > td {
  padding: 0;
  border: 0;
}
</style>
