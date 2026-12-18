<script setup lang="ts">
import { computed } from "vue";

const props = defineProps<{ label: string }>();
// Both halves shrink with the available width. Clip the tail from the left
// so the suffix stays visible and only the first half paints an ellipsis.
const parts = computed(() => {
  const chars = Array.from(props.label);
  const split = Math.ceil(chars.length / 2);
  return [chars.slice(0, split).join(""), chars.slice(split).join("")];
});
</script>

<template>
  <span class="flex min-w-0 whitespace-pre">
    <span class="overflow-hidden text-ellipsis">{{ parts[0] }}</span>
    <span dir="rtl" class="overflow-hidden"
      ><bdi dir="ltr">{{ parts[1] }}</bdi></span
    >
  </span>
</template>
