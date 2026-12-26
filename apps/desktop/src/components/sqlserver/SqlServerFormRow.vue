<script setup lang="ts">
import { Label } from "@/components/ui/label";

/** One label and its control, laid out like the connection form. */
defineProps<{
  label?: string;
  for?: string;
  /** For controls taller than one line. */
  top?: boolean;
}>();
</script>

<template>
  <div class="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4" :class="top ? 'items-start' : 'items-center'">
    <Label v-if="label" :for="$props.for" class="min-w-0 break-words leading-5" :class="{ 'pt-1.5': top }">{{ label }}</Label>
    <span v-else />
    <div class="min-w-0"><slot /></div>
  </div>
</template>
