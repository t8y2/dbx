<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronLeft, FileDiff } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import SideBySideTextDiff from "@/components/common/SideBySideTextDiff.vue";
import { buildSourceChangeSet, type SourceChangeSummary } from "@/lib/editor/sourceChangeMarkers";

/**
 * Confirmation shown before an object-source DDL is committed.
 *
 * Deliberately not a full DDL preview: the dialog stays a short summary plus an
 * explicit "view changes" step, so a routine save does not throw a wall of
 * generated SQL at the operator. The diff is one click away for the cases that
 * need it.
 */
const props = defineProps<{
  open: boolean;
  /** `OWNER.NAME (KIND)`, already formatted for display. */
  targetLabel: string;
  baseline: string;
  current: string;
  baselineLabel: string;
  currentLabel: string;
  copyBaselineTitle: string;
  copyCurrentTitle: string;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  confirm: [];
  copy: [side: "before" | "after"];
}>();

const { t } = useI18n();
const previewOpen = ref(false);

const changeSet = computed(() => buildSourceChangeSet(props.baseline, props.current));

const summaryText = computed(() => {
  if (changeSet.value.skipped) return t("objects.saveConfirmSummaryUnavailable");
  const summary: SourceChangeSummary = changeSet.value.summary;
  const parts: string[] = [];
  if (summary.added > 0) parts.push(t("objects.saveConfirmAdded", { count: summary.added }));
  if (summary.modified > 0) parts.push(t("objects.saveConfirmModified", { count: summary.modified }));
  if (summary.removed > 0) parts.push(t("objects.saveConfirmRemoved", { count: summary.removed }));
  return parts.length > 0 ? parts.join(t("objects.saveConfirmSummarySeparator")) : t("objects.saveConfirmNoChanges");
});

function setOpen(value: boolean) {
  if (!value) previewOpen.value = false;
  emit("update:open", value);
}
</script>

<template>
  <Dialog :open="open" @update:open="setOpen">
    <DialogContent class="flex max-h-[min(88vh,860px)] min-h-0 flex-col sm:max-w-[min(1180px,calc(100vw-32px))]">
      <DialogHeader class="shrink-0">
        <DialogTitle class="flex min-w-0 items-center gap-2 text-sm">
          <FileDiff class="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
          <span class="min-w-0 truncate">{{ t("objects.saveConfirmTitle") }}</span>
        </DialogTitle>
      </DialogHeader>

      <div v-if="!previewOpen" class="min-w-0 space-y-3 py-2 text-sm">
        <p class="break-words">{{ t("objects.saveConfirmMessage", { target: targetLabel }) }}</p>
        <p class="text-muted-foreground">{{ summaryText }}</p>
      </div>

      <div v-else class="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
        <div class="flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" class="h-7 gap-1 px-2 text-xs" @click="previewOpen = false">
            <ChevronLeft class="h-3.5 w-3.5" />
            {{ t("objects.saveConfirmBackToSummary") }}
          </Button>
        </div>
        <SideBySideTextDiff class="min-h-0 flex-1" :before-text="baseline" :after-text="current" :before-label="baselineLabel" :after-label="currentLabel" :copy-before-title="copyBaselineTitle" :copy-after-title="copyCurrentTitle" show-change-rail @copy="emit('copy', $event)" />
      </div>

      <DialogFooter class="shrink-0">
        <Button variant="outline" @click="setOpen(false)">{{ t("common.cancel") }}</Button>
        <Button v-if="!previewOpen" variant="outline" @click="previewOpen = true">
          <FileDiff class="h-4 w-4" />
          {{ t("objects.saveConfirmViewChanges") }}
        </Button>
        <Button @click="emit('confirm')">{{ t("objects.saveConfirmCommit") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
