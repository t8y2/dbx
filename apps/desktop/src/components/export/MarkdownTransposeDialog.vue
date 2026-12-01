<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

const props = withDefaults(defineProps<{ recordCount: number; hasComments: boolean; initialIncludeComment?: boolean }>(), {
  recordCount: 0,
  hasComments: true,
  initialIncludeComment: true,
});
const open = defineModel<boolean>("open", { default: false });
const { t } = useI18n();
const includeComment = ref(props.initialIncludeComment && (props.hasComments || props.initialIncludeComment));

watch(
  () => [props.hasComments, props.initialIncludeComment] as const,
  ([hasComments, initial]) => {
    includeComment.value = initial && (hasComments || initial);
  },
);

const emit = defineEmits<{ confirm: [includeComment: boolean]; cancel: [] }>();

function onConfirm() {
  open.value = false;
  emit("confirm", includeComment.value && props.hasComments);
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
    <DialogContent class="sm:max-w-sm" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle>{{ t("grid.markdownTransposeTitle") }}</DialogTitle>
      </DialogHeader>
      <div class="space-y-4 py-2">
        <p class="text-sm text-muted-foreground">{{ t("grid.markdownTransposeRowsHint", { count: props.recordCount }) }}</p>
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
