<script setup lang="ts">
import { ref, useId, watch } from "vue";
import { loadDataGridConditionHistory, type DataGridConditionHistoryScope } from "@/lib/dataGrid/dataGridConditionHistory";
const props = defineProps<{ value?: string; scope: DataGridConditionHistoryScope; columns: string[]; disabled: boolean }>();
const emit = defineEmits<{ apply: [value: string] }>();
const draft = ref(props.value ?? "");
watch(
  () => props.value,
  (v) => {
    draft.value = v ?? "";
  },
);
const list = useId();
const history = ref<string[]>([]);
function submit(event: KeyboardEvent) {
  if (event.isComposing || props.disabled) return;
  event.preventDefault();
  emit("apply", draft.value);
}
function clear() {
  draft.value = "";
  emit("apply", "");
}
</script>
<template>
  <label class="flex min-w-0 shrink items-center gap-1 px-1 text-xs" data-grid-projection>
    <span class="shrink-0 font-mono text-muted-foreground">SELECT</span>
    <input
      v-model="draft"
      aria-label="SELECT"
      type="text"
      :list="list"
      class="h-6 w-32 min-w-12 border-b bg-transparent font-mono outline-none focus:border-primary"
      placeholder="* / COUNT(1)"
      :disabled="disabled"
      @focus="history = loadDataGridConditionHistory('select', scope)"
      @keydown.enter.stop="submit"
      @keydown.esc.stop="draft = value ?? ''"
    />
    <button type="button" :disabled="disabled" class="text-muted-foreground hover:text-foreground" aria-label="SELECT *" @click="clear">×</button>
    <datalist :id="list">
      <option v-for="item in history" :key="'h' + item" :value="item" />
      <option v-for="name in columns" :key="'c' + name" :value="'`' + name.replaceAll('`', '``') + '`'" />
      <option value="COUNT(1)" />
    </datalist>
  </label>
</template>
