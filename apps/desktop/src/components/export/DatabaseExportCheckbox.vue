<script setup lang="ts">
import { useId } from "vue";
import { CheckSquare, Square } from "@lucide/vue";

const checked = defineModel<boolean>({ required: true });
defineProps<{ disabled?: boolean }>();
const id = useId();
</script>

<template>
  <label :for="id" class="flex min-h-6 items-center gap-2 text-xs" :class="disabled ? 'cursor-not-allowed text-muted-foreground/50' : 'cursor-pointer'">
    <input :id="id" v-model="checked" type="checkbox" :disabled="disabled" class="peer sr-only" />
    <span class="shrink-0 rounded-sm peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring" aria-hidden="true">
      <CheckSquare v-if="checked" class="size-3.5" :class="disabled ? 'text-muted-foreground/40' : 'text-primary'" />
      <Square v-else class="size-3.5 text-muted-foreground/40" />
    </span>
    <slot />
  </label>
</template>
