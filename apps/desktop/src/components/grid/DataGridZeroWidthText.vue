<script setup lang="ts">
import { computed } from "vue";
import { formatZeroWidthCharTooltip, tokenizeZeroWidthCharacters } from "@/lib/dataGrid/zeroWidthChars";

const props = defineProps<{
  text: string;
}>();

const segments = computed(() => tokenizeZeroWidthCharacters(props.text));
</script>

<template>
  <template v-for="(segment, index) in segments" :key="index">
    <span v-if="segment.kind === 'zero-width'" class="data-grid-zero-width-marker" :data-zero-width-code="segment.info.codePointHex" :title="formatZeroWidthCharTooltip(segment.info)">{{ segment.raw }}</span>
    <template v-else>{{ segment.text }}</template>
  </template>
</template>

<style scoped>
.data-grid-zero-width-marker {
  display: inline-block;
  margin: 0 1.5px;
  padding: 0 3px;
  border-radius: 3px;
  border: 1px solid rgba(217, 119, 6, 0.55);
  background-color: rgba(245, 158, 11, 0.16);
  color: rgb(180, 83, 9);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.78em;
  font-weight: 500;
  line-height: 1.3;
  vertical-align: baseline;
  cursor: help;
}

.data-grid-zero-width-marker::after {
  content: attr(data-zero-width-code);
}

:global(.dark) .data-grid-zero-width-marker,
:global(.data-grid--dark) .data-grid-zero-width-marker {
  border-color: rgba(251, 191, 36, 0.55);
  background-color: rgba(245, 158, 11, 0.22);
  color: rgb(253, 224, 71);
}
</style>
