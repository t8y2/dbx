<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";

const props = defineProps<{ history: string[]; placeholder: string; disabled?: boolean }>();
const model = defineModel<string>({ required: true });
const emit = defineEmits<{ submit: [] }>();

const listId = useId();
const open = ref(false);
const active = ref(-1);
const options = computed(() => {
  const query = model.value.trim().toLowerCase();
  return props.history.filter((entry) => entry.toLowerCase().includes(query));
});
const visible = computed(() => open.value && options.value.length > 0 && !props.disabled);

function close() {
  open.value = false;
  active.value = -1;
}

watch(() => props.disabled, close);

function show() {
  open.value = true;
  active.value = -1;
}

function select(value: string) {
  close();
  model.value = value;
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled || event.defaultPrevented || event.isComposing || event.key === "Process" || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
  if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.value.length > 0) {
    open.value = true;
    const last = options.value.length - 1;
    active.value = event.key === "ArrowDown" ? Math.min(last, active.value + 1) : active.value < 0 ? last : Math.max(-1, active.value - 1);
    void nextTick(() => document.getElementById(`${listId}-${active.value}`)?.scrollIntoView({ block: "nearest" }));
  } else if (event.key === "Escape" && visible.value) {
    close();
  } else if (event.key === "Enter" && visible.value && active.value >= 0 && options.value[active.value] !== undefined) {
    // Selecting a suggestion must consume Enter before the subscription can run.
    select(options.value[active.value]!);
  } else {
    if (event.key === "Enter") {
      close();
      emit("submit");
    }
    return;
  }
  event.preventDefault();
  event.stopPropagation();
}
</script>

<template>
  <div class="min-w-0">
    <Popover :open="visible" @update:open="$event ? show() : close()">
      <PopoverAnchor as-child>
        <input
          v-model="model"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          :aria-expanded="visible"
          :aria-controls="visible ? listId : undefined"
          :aria-activedescendant="visible && active >= 0 ? `${listId}-${active}` : undefined"
          :aria-label="placeholder"
          :disabled="disabled"
          :placeholder="placeholder"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="h-7 w-full rounded border bg-background px-2 text-xs"
          @focus="show"
          @input="show"
          @blur="close"
          @compositionstart="close"
          @keydown="onKeydown"
        />
      </PopoverAnchor>
      <PopoverContent align="start" class="max-h-36 w-(--reka-popover-trigger-width) overflow-y-auto p-1" @open-auto-focus.prevent @close-auto-focus.prevent @mousedown.prevent>
        <div :id="listId" role="listbox" :aria-label="placeholder" class="text-xs">
          <div v-for="(value, index) in options" :id="`${listId}-${index}`" :key="value" role="option" :aria-selected="active === index" :class="{ 'bg-accent': active === index }" class="cursor-pointer truncate rounded px-2 py-1 hover:bg-accent" :title="value" @click="select(value)">
            {{ value }}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  </div>
</template>
