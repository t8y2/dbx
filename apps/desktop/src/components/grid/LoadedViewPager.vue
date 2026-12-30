<script setup lang="ts">
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
const props = defineProps<{ rows: number; stride: number; disabled: boolean }>();
const emit = defineEmits<{ reveal: [index: number] }>();
const { t } = useI18n();
const pages = computed(() => (props.stride > 0 ? Math.ceil(props.rows / props.stride) : 0));
const page = ref(pages.value);
watch(pages, () => {
  page.value = pages.value;
});
function navigate(direction: "first" | "previous" | "next" | "last") {
  if (props.disabled || pages.value <= 1) return;
  const target = direction === "first" ? 1 : direction === "last" ? pages.value : page.value + (direction === "next" ? 1 : -1);
  if (target < 1 || target > pages.value || target === page.value) return;
  page.value = target;
  emit("reveal", (target - 1) * props.stride);
}
defineExpose({ navigate });
</script>
<template>
  <div v-if="pages > 1" class="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums" role="group" :aria-label="t('grid.loadedViewPages')" :title="t('grid.loadedViewPages')">
    <button type="button" class="rounded p-1 hover:bg-accent disabled:opacity-40" :aria-label="t('settings.shortcutGoToFirstPage')" :disabled="disabled || page <= 1" @click="navigate('first')"><ChevronsLeft class="size-3" /></button>
    <button type="button" class="rounded p-1 hover:bg-accent disabled:opacity-40" :aria-label="t('settings.shortcutGoToPreviousPage')" :disabled="disabled || page <= 1" @click="navigate('previous')"><ChevronLeft class="size-3" /></button>
    <span>{{ t("grid.loadedViewPage", { page, pages }) }}</span>
    <button type="button" class="rounded p-1 hover:bg-accent disabled:opacity-40" :aria-label="t('settings.shortcutGoToNextPage')" :disabled="disabled || page >= pages" @click="navigate('next')"><ChevronRight class="size-3" /></button>
    <button type="button" class="rounded p-1 hover:bg-accent disabled:opacity-40" :aria-label="t('settings.shortcutGoToLastPage')" :disabled="disabled || page >= pages" @click="navigate('last')"><ChevronsRight class="size-3" /></button>
  </div>
</template>
