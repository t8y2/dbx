<script setup lang="ts">
import { computed, ref } from "vue";
import { History, Trash2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

const props = defineProps<{ scope: "sidebar" | "sidebar-regex" | "objects" }>();
const emit = defineEmits<{ select: [query: string] }>();
const { t } = useI18n();
const limit = 12;
const storageKey = computed(() => `dbx-object-search-history:${props.scope}`);
const recent = ref<string[]>([]);

const items = computed(() => {
  if (recent.value.length === 0) return [{ label: t("common.searchHistoryEmpty"), value: "", disabled: true }];
  return [...recent.value.map((query) => ({ label: query, value: query, title: query })), { label: t("common.clearSearchHistory"), value: "", icon: Trash2, separatorBefore: true }];
});

function readHistory(): string[] {
  try {
    const stored: unknown = JSON.parse(safeLocalStorageGet(storageKey.value) ?? "[]");
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).slice(0, limit) : [];
  } catch {
    return [];
  }
}

function record(query: string) {
  const term = query.trim();
  if (!term || term.length > 500) return;
  const previous = readHistory();
  if (previous[0] === term) return;
  recent.value = [term, ...previous.filter((entry) => entry !== term)].slice(0, limit);
  safeLocalStorageSet(storageKey.value, JSON.stringify(recent.value));
}

function select(query: string) {
  if (query) {
    record(query);
    emit("select", query);
  } else {
    recent.value = [];
    safeLocalStorageSet(storageKey.value, "[]");
  }
}

function onOpen(open: boolean) {
  if (open) recent.value = readHistory();
}

defineExpose({ record });
</script>

<template>
  <span class="inline-flex">
    <LightDropdown
      model-value=""
      :items="items"
      :aria-label="t('common.searchHistory')"
      :trigger-title="t('common.searchHistory')"
      :trigger-icon="History"
      trigger-class="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
      content-class="min-w-[11rem] max-w-[min(20rem,calc(100vw-16px))]"
      :show-trigger-label="false"
      :show-chevron="false"
      :highlight-selected="false"
      check-position="none"
      align="end"
      @update:open="onOpen"
      @update:model-value="select"
    />
  </span>
</template>
