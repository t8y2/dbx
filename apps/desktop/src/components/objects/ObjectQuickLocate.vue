<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ScanSearch } from "@lucide/vue";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { createSidebarLabelMatcher } from "@/lib/sidebar/sidebarSearch";

const props = defineProps<{ items: readonly { id: string; name: string }[] }>();
const query = defineModel<string>({ required: true });
const emit = defineEmits<{ locate: [id: string] }>();
const { t } = useI18n();
const open = ref(false);

const matchId = computed(() => {
  const text = query.value.trim();
  if (!open.value || !text) return undefined;
  const matchName = createSidebarLabelMatcher(text, { matchMode: "fuzzy" });
  return props.items.find((item) => matchName(item.name))?.id;
});

watch(matchId, (id) => {
  if (id) emit("locate", id);
});

watch(open, (visible) => {
  if (!visible) query.value = "";
});
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <button type="button" class="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground data-open:bg-accent" :aria-label="t('common.quickLocateByName')" :title="t('common.quickLocateByName')">
        <ScanSearch class="h-3.5 w-3.5" />
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" class="w-56 gap-1.5 p-2" :aria-label="t('common.quickLocateByName')">
      <Input v-model="query" class="h-7 text-xs" :aria-label="t('common.quickLocatePlaceholder')" :placeholder="t('common.quickLocatePlaceholder')" spellcheck="false" @keydown.enter="!$event.isComposing && (open = false)" />
      <p v-if="query.trim() && !matchId" role="status" class="px-1 text-xs text-muted-foreground">{{ t("common.noResults") }}</p>
    </PopoverContent>
  </Popover>
</template>
