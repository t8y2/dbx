<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, ChevronUp, FileDiff } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import SideBySideTextDiff, { type TextDiffSide } from "@/components/common/SideBySideTextDiff.vue";
import { computeObjectSourceLineDiff } from "@/lib/editor/objectSourceDiff";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useToast } from "@/composables/useToast";

const props = defineProps<{
  open: boolean;
  objectLabel: string;
  objectType: string;
  beforeText: string;
  afterText: string;
}>();

const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();

const { t } = useI18n();
const { toast } = useToast();
const showDiffPreview = ref(false);

const diffResult = computed(() => computeObjectSourceLineDiff(props.beforeText, props.afterText));

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) showDiffPreview.value = false;
  },
);

async function handleCopy(side: TextDiffSide) {
  await copyToClipboard(side === "before" ? props.beforeText : props.afterText);
  toast(t("common.copied"), 1500);
}
</script>

<template>
  <Dialog :open="open" @update:open="(value) => !value && emit('cancel')">
    <DialogContent :class="showDiffPreview ? 'flex h-[82vh] max-w-5xl flex-col gap-3' : 'max-w-lg gap-4'" data-test="object-source-save-confirm-dialog">
      <DialogHeader>
        <DialogTitle>{{ t("objects.sourceSaveConfirmTitle") }}</DialogTitle>
        <DialogDescription>
          {{ t("objects.sourceSaveConfirmDescription", { type: objectType, name: objectLabel }) }}
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
          <div v-if="diffResult.skipped" class="text-muted-foreground">
            {{ t("objects.sourceSaveConfirmLargeFile") }}
          </div>
          <div v-else class="flex flex-wrap items-center gap-2">
            <span class="text-muted-foreground">{{ t("objects.sourceSaveConfirmSummaryLabel") }}</span>
            <Badge variant="outline" class="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
              {{ t("objects.sourceSaveConfirmAdded", { count: diffResult.summary.added }) }}
            </Badge>
            <Badge variant="outline" class="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">
              {{ t("objects.sourceSaveConfirmModified", { count: diffResult.summary.modified }) }}
            </Badge>
            <Badge variant="outline" class="border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300">
              {{ t("objects.sourceSaveConfirmDeleted", { count: diffResult.summary.deleted }) }}
            </Badge>
          </div>
          <Button type="button" variant="outline" size="sm" class="h-7 gap-1.5 text-xs" data-test="object-source-toggle-diff-preview" @click="showDiffPreview = !showDiffPreview">
            <FileDiff class="h-3.5 w-3.5" />
            <span>{{ showDiffPreview ? t("objects.sourceSaveHideDiff") : t("objects.sourceSavePreviewDiff") }}</span>
            <ChevronUp v-if="showDiffPreview" class="h-3.5 w-3.5" />
            <ChevronDown v-else class="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div v-if="showDiffPreview" class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border" data-test="object-source-diff-preview">
        <SideBySideTextDiff :before-text="beforeText" :after-text="afterText" :before-label="t('objects.sourceSaveDiffBefore')" :after-label="t('objects.sourceSaveDiffAfter')" :copy-before-title="t('common.copy')" :copy-after-title="t('common.copy')" @copy="handleCopy" />
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" data-test="object-source-save-cancel" @click="emit('cancel')">
          {{ t("common.cancel") }}
        </Button>
        <Button type="button" data-test="object-source-save-confirm" @click="emit('confirm')">
          {{ t("objects.sourceSaveConfirmSubmit") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
