<script setup lang="ts">
import LightDropdown, { type LightDropdownItem } from "@/components/ui/LightDropdown.vue";
defineProps<{ menus: { data: LightDropdownItem[]; tools: LightDropdownItem[] }; labels: { data: string; tools: string }; triggerClass: string }>();
const emit = defineEmits<{ select: [value: string] }>();
const keys = ["data", "tools"] as const;
</script>
<template>
  <template v-for="key in keys" :key="key">
    <LightDropdown v-if="menus[key].length" model-value="" :items="menus[key]" :aria-label="labels[key]" :trigger-label="labels[key]" :trigger-class="triggerClass" show-trigger-label show-chevron check-position="none" align="start" @update:model-value="emit('select', $event)" />
  </template>
</template>
