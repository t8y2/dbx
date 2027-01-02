<script lang="ts">
// 查找内容可能包含SQL片段，只在当前窗口内复用。
let editorHistory: string[] = [];
</script>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";
import { History, Trash2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { useElementBounding } from "@vueuse/core";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { useSettingsStore } from "@/stores/settingsStore";

const props = defineProps<{ scope: "sidebar" | "sidebar-regex" | "objects" | "editor"; disabled?: boolean }>();
const emit = defineEmits<{ select: [query: string] }>();
const { t } = useI18n();
const settingsStore = useSettingsStore();
const limit = 12;
const storageKey = computed(() => `dbx-object-search-history:${props.scope}`);
const historyDisabled = computed(() => props.disabled || !settingsStore.editorSettings.searchHistoryEnabled);
const recent = ref<string[]>([]);

function readHistory(): string[] {
  if (props.scope === "editor") return editorHistory;
  try {
    const stored: unknown = JSON.parse(safeLocalStorageGet(storageKey.value) ?? "[]");
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).slice(0, limit) : [];
  } catch {
    return [];
  }
}

function saveHistory(terms: string[]) {
  recent.value = terms;
  if (props.scope === "editor") editorHistory = terms;
  else safeLocalStorageSet(storageKey.value, JSON.stringify(terms));
}

function record(query: string) {
  if (historyDisabled.value) return;
  const term = props.scope === "editor" ? query : query.trim();
  if (term.length > 500 || !term.trim()) return;
  const previous = readHistory();
  if (previous[0] === term) return;
  saveHistory([term, ...previous.filter((entry) => entry !== term)].slice(0, limit));
}

const listId = useId();
const anchor = ref<HTMLInputElement>();
const { left, bottom, width } = useElementBounding(anchor);
const active = ref(-1);
const open = computed(() => !!anchor.value);
const options = computed(() => [...recent.value, ""]);

function close() {
  anchor.value = undefined;
  active.value = -1;
}

watch([storageKey, historyDisabled], close);

function show(input: HTMLInputElement) {
  if (historyDisabled.value || open.value) return;
  recent.value = readHistory();
  if (recent.value.length) anchor.value = input;
}

function showIfEmpty(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!input.value) show(input);
}

function select(query: string) {
  close();
  if (query) {
    record(query);
    emit("select", query);
  } else {
    saveHistory([]);
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === "ArrowDown") show(event.target as HTMLInputElement);
  if (!open.value) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const last = options.value.length - 1;
    active.value = event.key === "ArrowDown" ? Math.min(last, active.value + 1) : Math.max(-1, active.value - 1);
    nextTick(() => document.getElementById(listId + "-" + active.value)?.scrollIntoView({ block: "nearest" }));
  } else if (event.key === "Escape") {
    close();
  } else if (event.key === "Enter" && active.value >= 0) {
    select(options.value[active.value]!);
  } else {
    if (event.key === "Enter") close();
    return;
  }
  event.preventDefault();
  event.stopPropagation();
}

const inputProps = computed(() =>
  historyDisabled.value
    ? { autocomplete: "off" }
    : {
        role: "combobox",
        autocomplete: "off",
        "aria-expanded": open.value,
        "aria-controls": open.value ? listId : undefined,
        "aria-activedescendant": active.value >= 0 ? listId + "-" + active.value : undefined,
        onFocus: props.scope === "editor" ? undefined : showIfEmpty,
        onClick: showIfEmpty,
        onBlur: close,
        onInput: close,
        onCompositionstart: close,
        onKeydown,
      },
);

defineExpose({ record });
</script>

<template>
  <slot :input-props="inputProps" />
  <Teleport :to="(scope === 'editor' && anchor?.closest('[data-slot=dialog-content]')) || 'body'">
    <div
      v-if="open"
      :id="listId"
      role="listbox"
      :aria-label="t('common.searchHistory')"
      class="fixed z-50 max-w-80 rounded-md border bg-popover p-1 text-xs text-popover-foreground shadow-md"
      :style="{ left: left + 'px', top: bottom + 4 + 'px', width: Math.max(width, 160) + 'px' }"
      @mousedown.prevent
    >
      <div class="max-h-35 overflow-y-auto overscroll-contain">
        <div
          v-for="(query, index) in options"
          :id="listId + '-' + index"
          :key="query"
          role="option"
          :aria-selected="index === active"
          class="flex h-7 cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-accent"
          :class="{ 'bg-accent': index === active, 'border-t text-muted-foreground': !query }"
          :title="query || t('common.clearSearchHistory')"
          @click="select(query)"
        >
          <component :is="query ? History : Trash2" class="size-3 shrink-0 text-muted-foreground" />
          <span class="truncate">{{ query || t("common.clearSearchHistory") }}</span>
        </div>
      </div>
    </div>
  </Teleport>
</template>
