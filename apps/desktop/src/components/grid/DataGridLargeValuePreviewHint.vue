<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { isBinaryCellColumnType } from "@/lib/dataGrid/binaryCellDownload";
import type { DataGridCellDetail } from "@/lib/dataGrid/dataGridDetail";

const props = defineProps<{ detail: DataGridCellDetail }>();
const { t } = useI18n();
const open = ref(false);
const canViewFullText = computed(() => {
  const { value, type, isSourceTruncated, rawValue, rawValuePreview } = props.detail;
  return typeof value === "string" && !isBinaryCellColumnType(type) && !isSourceTruncated && rawValue.length > rawValuePreview.length;
});

watch([() => props.detail.rowId, () => props.detail.colIndex, canViewFullText], () => {
  open.value = false;
});
</script>

<template>
  <div class="flex shrink-0 flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
    <span>{{ t("grid.largeValuePreviewHint", { count: detail.rawValuePreview.length }) }}</span>
    <Dialog v-if="canViewFullText" v-model:open="open">
      <DialogTrigger as-child>
        <Button variant="link" size="sm" class="h-auto px-0 py-0.5 text-xs">{{ t("grid.viewFullTextValue") }}</Button>
      </DialogTrigger>
      <DialogContent class="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{{ t("grid.viewFullTextValue") }}</DialogTitle>
          <DialogDescription class="break-all">{{ detail.column }}</DialogDescription>
        </DialogHeader>
        <textarea :value="detail.rawValue" :aria-label="t('grid.viewFullTextValue')" data-native-clipboard readonly spellcheck="false" wrap="off" class="dbx-data-grid-value-font h-[50vh] min-h-0 w-full resize-none rounded border bg-muted/20 p-3 text-xs" />
      </DialogContent>
    </Dialog>
  </div>
</template>
