<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { HelpTooltip } from "@/components/ui/tooltip";
import type { XlsxExportOptions, XlsxExportScope, XlsxHeaderMode } from "@/lib/export/xlsxHeader";
import ExportExecutionMode from "./ExportExecutionMode.vue";
import ExportAdvancedSettings from "./ExportAdvancedSettings.vue";
import type { ManualExportMode } from "@/lib/export/manualExportQueue";
import { normalizeExportBatchSize, normalizeTableExportConcurrency } from "@/lib/export/exportReadOptions";

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    showHeaderOptions?: boolean;
    showBigintAsText?: boolean;
    showExecutionMode?: boolean;
    initialExecutionMode?: ManualExportMode;
    showExportScope?: boolean;
    loadedRowCount?: number;
    defaultBatchSize?: number;
    tableCount?: number;
  }>(),
  {
    showHeaderOptions: true,
    showBigintAsText: true,
    initialExecutionMode: "immediate",
    showExportScope: false,
    loadedRowCount: 0,
    tableCount: 1,
  },
);
const open = defineModel<boolean>("open", { default: false });
const selected = ref<XlsxHeaderMode>("name");
const autoFilter = ref(false);
const bigintAsText = ref(false);
const executionMode = ref<ManualExportMode>(props.initialExecutionMode);
const exportScope = ref<XlsxExportScope>("all");
const batchSize = ref(props.defaultBatchSize ?? 0);
const concurrency = ref(1);

const emit = defineEmits<{
  confirm: [options: XlsxExportOptions];
  cancel: [];
}>();

function onConfirm() {
  const selectedBatchSize = props.defaultBatchSize === undefined ? undefined : normalizeExportBatchSize(batchSize.value, props.defaultBatchSize);
  open.value = false;
  emit("confirm", {
    headerMode: selected.value,
    autoFilter: autoFilter.value,
    ...(props.showBigintAsText && bigintAsText.value ? { bigintAsText: true } : {}),
    ...(props.showExecutionMode ? { executionMode: executionMode.value } : {}),
    ...(props.showExportScope ? { exportScope: exportScope.value } : {}),
    ...(selectedBatchSize !== props.defaultBatchSize && exportScope.value === "all" ? { batchSize: selectedBatchSize } : {}),
    ...(props.tableCount > 1 ? { concurrency: normalizeTableExportConcurrency(concurrency.value, props.tableCount) } : {}),
  });
}

function onCancel() {
  open.value = false;
  emit("cancel");
}

function onOpenChange(value: boolean) {
  if (!value) onCancel();
}
</script>

<template>
  <Dialog v-model:open="open" @update:open="onOpenChange">
    <DialogContent class="grid-rows-[auto_minmax(0,1fr)_auto]" :class="props.showExportScope ? 'sm:max-w-md' : 'sm:max-w-sm'" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle>{{ t("grid.xlsxExportTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="min-h-0 space-y-5 overflow-y-auto py-2">
        <div v-if="props.showExportScope" data-xlsx-export-scope class="space-y-2.5">
          <p class="text-sm text-muted-foreground">{{ t("grid.xlsxExportScopePrompt") }}</p>
          <div class="flex flex-col gap-2.5">
            <label class="flex cursor-pointer items-center gap-2">
              <input v-model="exportScope" type="radio" value="all" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxExportScopeAll") }}</span>
            </label>
            <label class="flex cursor-pointer items-center gap-2">
              <input v-model="exportScope" type="radio" value="loaded" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxExportScopeLoaded", { count: props.loadedRowCount.toLocaleString() }) }}</span>
            </label>
          </div>
          <p class="text-xs leading-relaxed text-muted-foreground">
            {{ exportScope === "all" ? t("grid.xlsxExportScopeAllHint", { count: props.loadedRowCount.toLocaleString() }) : t("grid.xlsxExportScopeLoadedHint", { count: props.loadedRowCount.toLocaleString() }) }}
          </p>
        </div>
        <div v-if="props.showHeaderOptions">
          <p class="mb-3 text-sm text-muted-foreground">{{ t("grid.xlsxHeaderPrompt") }}</p>
          <div class="flex flex-col gap-3">
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="radio" v-model="selected" value="name" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxHeaderOriginal") }}</span>
            </label>
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="radio" v-model="selected" value="comment" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxHeaderComment") }}</span>
            </label>
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="radio" v-model="selected" value="name-comment" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxHeaderNameAndComment") }}</span>
            </label>
            <label class="flex items-center gap-2 cursor-pointer">
              <input type="radio" v-model="selected" value="name-comment-rows" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxHeaderNameAndCommentRows") }}</span>
            </label>
            <p v-if="selected === 'name-comment-rows'" class="text-xs text-muted-foreground">{{ t("grid.xlsxHeaderNameAndCommentRowsHint") }}</p>
          </div>
        </div>
        <div class="space-y-3">
          <p class="text-sm text-muted-foreground">{{ t("grid.xlsxFilterPrompt") }}</p>
          <div class="flex items-center gap-1.5" data-xlsx-include-auto-filter>
            <label class="flex cursor-pointer items-center gap-2">
              <input v-model="autoFilter" type="checkbox" class="h-4 w-4" />
              <span class="text-sm">{{ t("grid.xlsxIncludeAutoFilter") }}</span>
            </label>
            <HelpTooltip :label="t('grid.xlsxIncludeAutoFilterHint')" />
          </div>
        </div>
        <label v-if="props.showBigintAsText" class="flex cursor-pointer items-center gap-2">
          <input v-model="bigintAsText" type="checkbox" class="h-4 w-4" />
          <span class="text-sm">{{ t("grid.xlsxBigintAsText") }}</span>
        </label>
        <ExportExecutionMode v-if="props.showExecutionMode" v-model="executionMode" />
        <ExportAdvancedSettings v-if="(props.defaultBatchSize !== undefined || props.tableCount > 1) && exportScope === 'all'" v-model="batchSize" v-model:concurrency="concurrency" :default-batch-size="props.defaultBatchSize" :table-count="props.tableCount" />
      </div>
      <DialogFooter>
        <Button variant="outline" @click="onCancel">{{ t("common.cancel") }}</Button>
        <Button data-xlsx-header-confirm @click="onConfirm">{{ t("common.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
