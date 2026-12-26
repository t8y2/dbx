<script setup lang="ts" generic="T extends string | number">
import { computed } from "vue";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

defineOptions({ inheritAttrs: false });
const props = defineProps<{ options: { value: T; label: string }[]; disabled?: boolean }>();
const value = defineModel<T>({ required: true });

// Items are keyed by position, because the select does not accept an empty value.
const position = computed(() => props.options.findIndex((option) => option.value === value.value));

function select(next: unknown) {
  const option = props.options[Number(next)];
  if (option) value.value = option.value;
}
</script>

<template>
  <Select :model-value="position < 0 ? '' : String(position)" :disabled="disabled" @update:model-value="select">
    <SelectTrigger v-bind="$attrs" class="w-full min-w-0">
      <SelectValue class="truncate">{{ options[position]?.label }}</SelectValue>
    </SelectTrigger>
    <SelectContent>
      <SelectItem v-for="(option, index) in options" :key="option.value" :value="String(index)" class="text-xs">{{ option.label }}</SelectItem>
    </SelectContent>
  </Select>
</template>
