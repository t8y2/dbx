<script setup lang="ts">
import { ref } from "vue";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverTrigger } from "@/components/ui/popover";

const props = defineProps<{ menu?: boolean; defer: boolean }>();
// Keep the real trigger mounted after first use so Reka can restore focus on close.
const mounted = ref(!props.defer);
const open = ref(false);

function activate(event: MouseEvent | KeyboardEvent) {
  if (event.defaultPrevented) return;
  if (event instanceof KeyboardEvent) {
    if (!props.menu || event.key !== "ArrowDown") return;
    event.preventDefault();
  } else if (props.menu && (event.ctrlKey || event.button !== 0)) return;
  mounted.value = true;
  open.value = true;
}
</script>

<template>
  <slot v-if="!mounted" name="trigger" :attrs="{ 'aria-haspopup': menu ? 'menu' : 'dialog', 'aria-expanded': false, onClick: activate, onKeydown: activate }" />
  <component :is="menu ? DropdownMenu : Popover" v-else v-model:open="open">
    <component :is="menu ? DropdownMenuTrigger : PopoverTrigger" as-child>
      <slot name="trigger" :attrs="{}" />
    </component>
    <slot />
  </component>
</template>
