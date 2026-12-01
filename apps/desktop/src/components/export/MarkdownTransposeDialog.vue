<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { TransposedMarkdownDialogOptions, TransposedMarkdownNameMode } from "@/lib/export/transposedMarkdownExport";

const props = withDefaults(defineProps<{ recordCount: number; hasComments: boolean; hasAliases?: boolean; initialIncludeComment?: boolean; initialNameMode?: TransposedMarkdownNameMode }>(), {
  recordCount: 0,
  hasComments: true,
  hasAliases: false,
  initialIncludeComment: true,
  initialNameMode: "alias",
});
const open = defineModel<boolean>("open", { default: false });
const { t } = useI18n();
const includeComment = ref(props.initialIncludeComment && (props.hasComments || props.initialIncludeComment));
const nameMode = ref<TransposedMarkdownNameMode>(props.initialNameMode);

watch(
  () => [props.hasComments, props.initialIncludeComment] as const,
  ([hasComments, initial]) => {
    includeComment.value = initial && (hasComments || initial);
  },
);

const emit = defineEmits<{ confirm: [options: TransposedMarkdownDialogOptions]; cancel: [] }>();

function onConfirm() {
  open.value = false;
  emit("confirm", { includeComment: includeComment.value && props.hasComments, nameMode: props.hasAliases ? nameMode.value : "alias" });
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
    <DialogContent class="sm:max-w-md" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle>{{ t("grid.markdownTransposeTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="space-y-5 py-2">
        <p class="text-sm text-muted-foreground">{{ t("grid.markdownTransposeRowsHint", { count: props.recordCount }) }}</p>
        <div v-if="props.hasAliases" class="space-y-2">
          <p class="text-sm text-muted-foreground">{{ t("grid.markdownTransposeNameMode") }}</p>
          <label class="flex cursor-pointer items-start gap-2">
            <input v-model="nameMode" type="radio" value="alias" class="mt-0.5 h-4 w-4" data-markdown-transpose-name-mode="alias" />
            <span class="text-sm">{{ t("grid.markdownTransposeNameModeAlias") }}</span>
          </label>
          <label class="flex cursor-pointer items-start gap-2">
            <input v-model="nameMode" type="radio" value="description" class="mt-0.5 h-4 w-4" data-markdown-transpose-name-mode="description" />
            <span class="text-sm">{{ t("grid.markdownTransposeNameModeDescription") }}</span>
          </label>
        </div>
        <label class="flex items-start gap-2 cursor-pointer" :class="{ 'opacity-60': !props.hasComments }">
          <input v-model="includeComment" type="checkbox" class="mt-0.5 h-4 w-4" :disabled="!props.hasComments" data-markdown-transpose-comment />
          <span>
            <span class="text-sm">{{ t("grid.markdownTransposeIncludeComment") }}</span>
            <span class="mt-1 block text-xs text-muted-foreground">{{ props.hasComments ? t("grid.markdownTransposeCommentHint") : t("grid.markdownTransposeCommentsUnavailable") }}</span>
          </span>
        </label>
      </div>
      <DialogFooter>
        <Button variant="outline" @click="onCancel">{{ t("common.cancel") }}</Button>
        <Button data-markdown-transpose-confirm @click="onConfirm">{{ t("common.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
