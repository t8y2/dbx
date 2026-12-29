<script setup lang="ts">
import { computed } from "vue";
import { splitZeroWidthText } from "@/lib/dataGrid/zeroWidthChars";

const props = defineProps<{ text: string }>();
const segments = computed(() => splitZeroWidthText(props.text));
</script>

<template>
  <template v-if="segments">
    <template v-for="(segment, index) in segments" :key="index">
      <span v-if="segment.code" class="data-grid-zero-width-marker" :data-zero-width-code="segment.code">{{ segment.raw }}</span>
      <template v-else>{{ segment.raw }}</template>
    </template>
  </template>
  <template v-else>{{ text }}</template>
</template>

<style scoped>
.data-grid-zero-width-marker {
  display: inline-block;
  direction: ltr;
  margin: 0 1px;
  padding: 0 3px;
  border-radius: 3px;
  background-color: rgba(245, 158, 11, 0.16);
  color: rgb(180, 83, 9);
  line-height: 1.25;
}

/* 码位只参与显示，原生选区仍取得原始字符。 */
.data-grid-zero-width-marker::before {
  content: attr(data-zero-width-code);
}

/* 让 scoped 属性落在标记上，深色容器只作为祖先条件。 */
.dark .data-grid-zero-width-marker,
.data-grid--dark .data-grid-zero-width-marker {
  background-color: rgba(245, 158, 11, 0.22);
  color: rgb(253, 224, 71);
}
</style>
