<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, ChevronLeft, ChevronRight } from "@lucide/vue";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import * as api from "@/lib/backend/api";
import { isSchemaAware } from "@/lib/database/databaseCapabilities";
import { labelColumns, loadForeignKeyChoices, type ForeignKeyLookup, type PickerChoice } from "@/lib/dataGrid/foreignKeyPicker";
import type { ColumnInfo } from "@/types/database";

const props = defineProps<{ lookup: ForeignKeyLookup }>();
const emit = defineEmits<{
  active: [source: ForeignKeyLookup, open: boolean];
  choose: [source: ForeignKeyLookup, key: string | number];
  outside: [source: ForeignKeyLookup];
}>();
const { t } = useI18n();
const open = ref(false);
const trigger = ref<HTMLButtonElement>();
const choices = shallowRef<PickerChoice[]>([]);
const columns = shallowRef<ColumnInfo[]>([]);
const labels = computed(() => labelColumns(columns.value, props.lookup));
const display = ref("");
const search = ref("");
const page = ref(0);
const busy = ref(false);
const error = ref("");
const hasMore = ref(false);
let request: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let restoreFocus = false;
function close(source: ForeignKeyLookup) {
  if (!open.value) return;
  open.value = false;
  clearTimeout(timer);
  request?.abort();
  emit("active", source, false);
}

function refresh(debounce = false) {
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  const source = props.lookup;
  const current = () => open.value && !signal.aborted && source === props.lookup;
  clearTimeout(timer);
  choices.value = [];
  busy.value = true;
  error.value = "";
  hasMore.value = false;
  async function load() {
    try {
      if (!columns.value.length) {
        const schema = source.schema || (isSchemaAware(source.databaseType) ? "" : source.database);
        const metadata = await api.getColumns(source.connectionId, source.database, schema, source.tableName, source.catalog);
        if (!current()) return;
        columns.value = metadata;
        display.value = labels.value.find((c) => c.name === source.displayColumn)?.name ?? labels.value.find((c) => /^(name|title|label)$/i.test(c.name))?.name ?? source.columnName;
      }
      const result = await loadForeignKeyChoices(source, columns.value, display.value, search.value, page.value, signal);
      if (!current()) return;
      choices.value = result.items;
      hasMore.value = result.hasMore;
    } catch (cause) {
      if (current()) error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (current()) busy.value = false;
    }
  }
  if (debounce) timer = setTimeout(() => void load(), 220);
  else void load();
}
function toggle(next: boolean) {
  if (!next) {
    close(props.lookup);
    return;
  }
  restoreFocus = true;
  open.value = true;
  emit("active", props.lookup, true);
  search.value = "";
  columns.value = [];
  page.value = 0;
  refresh();
}
function choose(option: PickerChoice) {
  if (!open.value || !choices.value.includes(option)) return;
  restoreFocus = false;
  const source = props.lookup;
  close(source);
  emit("choose", source, option.key);
}
function outside(event: CustomEvent<{ originalEvent: Event }>) {
  const target = event.detail.originalEvent.target;
  if (!(target instanceof Node) || trigger.value?.contains(target) || !open.value) return;
  restoreFocus = false;
  close(props.lookup);
  if (target !== trigger.value?.previousElementSibling) emit("outside", props.lookup);
}
function restoreInput() {
  if (restoreFocus && !open.value) (trigger.value?.previousElementSibling as HTMLElement | null)?.focus({ preventScroll: true });
}
watch(
  () => props.lookup,
  (_, old) => {
    restoreFocus = false;
    close(old);
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  restoreFocus = false;
  close(props.lookup);
});
</script>

<template>
  <Popover :open="open" @update:open="toggle">
    <PopoverTrigger as-child>
      <button
        ref="trigger"
        type="button"
        tabindex="-1"
        data-fk-picker-trigger
        class="absolute top-1/2 right-1 z-30 -translate-y-1/2 rounded bg-background px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        :aria-label="t('grid.pickForeignKey')"
        :title="t('grid.pickForeignKey') + ' (Alt+↓)'"
        @pointerdown.stop
        @mousedown.stop.prevent
        @dblclick.stop
        @click.stop
      >
        <ChevronDown class="size-4" />
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" class="w-80 max-w-[95vw] gap-2" :aria-label="t('grid.pickForeignKey')" @interact-outside="outside" @close-auto-focus.prevent="restoreInput" @keydown.stop @keydown.esc.prevent="close(lookup)" @wheel.stop @click.stop @mousedown.stop>
      <div class="truncate text-xs text-muted-foreground">{{ lookup.tableName }}.{{ lookup.columnName }}</div>
      <input
        v-model="search"
        type="search"
        autocomplete="off"
        class="rounded border bg-background px-2 py-1"
        :aria-label="t('grid.pickForeignKey')"
        :placeholder="t('grid.search')"
        @input="
          page = 0;
          refresh(true);
        "
      />
      <label v-if="labels.length" class="flex items-center gap-2 text-xs">
        {{ t("grid.formatterForeignKeyDisplayColumn") }}
        <select
          v-model="display"
          class="min-w-0 flex-1 rounded border bg-background p-1"
          @change="
            page = 0;
            refresh();
          "
        >
          <option :value="lookup.columnName">{{ lookup.columnName }}</option>
          <option v-for="c in labels" :key="c.name" :value="c.name">{{ c.name }}</option>
        </select>
      </label>
      <p v-if="busy" role="status" class="text-muted-foreground">{{ t("common.loading") }}</p>
      <p v-else-if="error" role="alert" class="max-h-32 overflow-auto break-words text-destructive">{{ error }}</p>
      <p v-else-if="!choices.length" role="status" class="text-muted-foreground">{{ t("grid.noSearchResults") }}</p>
      <div v-else class="max-h-56 overflow-auto">
        <button v-for="(option, i) in choices" :key="i" type="button" data-fk-choice class="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left hover:bg-accent focus-visible:bg-accent" :title="[option.label, option.key].join(' ')" @click="choose(option)">
          <span v-if="option.label" class="truncate">{{ option.label }}</span>
          <span class="min-w-0 truncate font-mono text-xs text-muted-foreground">{{ option.key }}</span>
        </button>
      </div>
      <div v-if="hasMore || page" class="flex items-center justify-end gap-2 text-xs">
        <button
          type="button"
          class="disabled:opacity-40"
          :aria-label="t('settings.shortcutGoToPreviousPage')"
          :disabled="busy || !page"
          @click="
            page--;
            refresh();
          "
        >
          <ChevronLeft class="size-4" />
        </button>
        <span>{{ page + 1 }}</span>
        <button
          type="button"
          class="disabled:opacity-40"
          :aria-label="t('settings.shortcutGoToNextPage')"
          :disabled="busy || !hasMore"
          @click="
            page++;
            refresh();
          "
        >
          <ChevronRight class="size-4" />
        </button>
      </div>
    </PopoverContent>
  </Popover>
</template>
