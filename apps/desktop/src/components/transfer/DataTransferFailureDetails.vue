<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Check, ChevronRight, Copy } from "@lucide/vue";
import { dataTransferFailureCopyText } from "@/components/export/failureDetailCopyText";
import type { ExportTask } from "@/composables/useExportTracker";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import { copyToClipboard } from "@/lib/common/clipboard";

const props = defineProps<{ task: ExportTask }>();
const expanded = defineModel<boolean>("expanded", { default: false });
const count = computed(() => (props.task.transferFailures?.length ?? 0) + (props.task.transferFailuresOmitted ?? 0));
const { t } = useI18n();
const { toast } = useToast();
const copiedFailureDetailKey = ref("");
let copiedFailureDetailTimer: ReturnType<typeof setTimeout> | undefined;
let unmounted = false;
onBeforeUnmount(() => {
  unmounted = true;
  if (copiedFailureDetailTimer) clearTimeout(copiedFailureDetailTimer);
});

function dataTransferFailureDetailKey(taskId: string, table: string): string {
  return `data-transfer:${taskId}:${table}`;
}

async function copyFailureDetail(text: string, key: string): Promise<void> {
  try {
    await copyToClipboard(text);
    if (unmounted) return;
    copiedFailureDetailKey.value = key;
    if (copiedFailureDetailTimer) clearTimeout(copiedFailureDetailTimer);
    copiedFailureDetailTimer = setTimeout(() => {
      if (copiedFailureDetailKey.value === key) copiedFailureDetailKey.value = "";
      copiedFailureDetailTimer = undefined;
    }, 2000);
    toast(t("exportProgress.failureDetailCopied"));
  } catch (error: unknown) {
    if (unmounted) return;
    toast(t("exportProgress.failureDetailCopyFailed", { message: translateBackendError(t, error) }), 5000);
  }
}
</script>

<template>
  <div v-if="count" class="min-w-0 text-xs text-muted-foreground">
    <button type="button" class="mt-1.5 flex items-center gap-1 text-xs font-medium text-foreground hover:text-primary" :aria-expanded="expanded" @click="expanded = !expanded">
      <ChevronRight class="h-3.5 w-3.5 shrink-0 transition-transform" :class="{ 'rotate-90': expanded }" />
      {{ expanded ? t("exportProgress.hideFailureDetails") : t("exportProgress.showFailureDetails", { count: count }) }}
    </button>
    <div v-if="expanded" class="mt-1.5 max-h-44 overflow-y-auto rounded border border-destructive/20 bg-destructive/5">
      <div v-for="failure in task.transferFailures" :key="failure.table" class="border-b border-destructive/15 px-2.5 py-2 last:border-b-0">
        <div class="flex min-w-0 items-start justify-between gap-2">
          <div class="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <span class="truncate" :title="failure.table">{{ failure.table }}</span>
          </div>
          <button
            type="button"
            class="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-muted"
            :title="copiedFailureDetailKey === dataTransferFailureDetailKey(task.exportId, failure.table) ? t('exportProgress.failureDetailCopied') : t('exportProgress.copyFailureDetail')"
            :aria-label="copiedFailureDetailKey === dataTransferFailureDetailKey(task.exportId, failure.table) ? t('exportProgress.failureDetailCopied') : t('exportProgress.copyFailureDetail')"
            @click.stop="copyFailureDetail(dataTransferFailureCopyText(failure), dataTransferFailureDetailKey(task.exportId, failure.table))"
          >
            <Check v-if="copiedFailureDetailKey === dataTransferFailureDetailKey(task.exportId, failure.table)" class="h-3.5 w-3.5 text-green-500" aria-hidden="true" />
            <Copy v-else class="h-3.5 w-3.5 text-muted-foreground hover:text-foreground" aria-hidden="true" />
          </button>
        </div>
        <div class="mt-0.5 select-text whitespace-pre-wrap break-words text-destructive">{{ translateBackendError(t, failure.error) }}</div>
        <div v-if="failure.truncated" class="mt-0.5 text-muted-foreground">{{ t("exportProgress.failureDetailTruncated") }}</div>
      </div>
      <div v-if="task.transferFailuresOmitted" class="px-2.5 py-2 text-muted-foreground">{{ t("exportProgress.failureDetailsOmitted", { count: task.transferFailuresOmitted }) }}</div>
    </div>
  </div>
</template>
