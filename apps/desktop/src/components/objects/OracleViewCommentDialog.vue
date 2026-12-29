<script setup lang="ts">
import { computed, onMounted, ref, useId } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { oracleViewCommentSql, type OracleViewCommentSnapshot, type OracleViewCommentTarget } from "@/lib/database/oracleViewComment";

const props = defineProps<{
  target: OracleViewCommentTarget;
  load: (target: OracleViewCommentTarget) => Promise<OracleViewCommentSnapshot>;
  save: (target: OracleViewCommentTarget, previous: OracleViewCommentSnapshot, comment: string) => Promise<boolean>;
}>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const inputId = useId();
const previous = ref<OracleViewCommentSnapshot>();
const text = ref("");
const error = ref("");
const saving = ref(false);
const sql = computed(() => oracleViewCommentSql(props.target, text.value));
const canSave = computed(() => !!previous.value && !saving.value && !!sql.value && text.value !== previous.value.comment);

onMounted(async () => {
  try {
    previous.value = await props.load(props.target);
    text.value = previous.value.comment;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  }
});

async function submit() {
  if (!canSave.value || !previous.value) return;
  saving.value = true;
  error.value = "";
  try {
    if (await props.save(props.target, previous.value, text.value)) emit("close");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Dialog
    :open="true"
    @update:open="
      (open) => {
        if (!open && !saving) emit('close');
      }
    "
  >
    <DialogContent class="max-w-lg" @escape-key-down="saving && $event.preventDefault()" @interact-outside="saving && $event.preventDefault()">
      <DialogHeader>
        <DialogTitle>{{ t("structureEditor.editComment") }}</DialogTitle>
        <DialogDescription class="break-all font-mono">{{ target.schema }}.{{ target.name }}</DialogDescription>
      </DialogHeader>
      <div v-if="previous" class="space-y-2">
        <label :for="inputId" class="text-sm font-medium">{{ t("structureEditor.comment") }}</label>
        <textarea :id="inputId" v-model="text" rows="4" :disabled="saving" class="w-full resize-y rounded-md border bg-background p-2 text-sm" data-view-comment-input />
        <pre v-if="sql" class="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">{{ sql }}</pre>
      </div>
      <span v-else-if="!error" class="text-sm text-muted-foreground">{{ t("common.loading") }}</span>
      <p v-if="error" role="alert" class="break-words text-sm text-destructive">{{ error }}</p>
      <DialogFooter>
        <Button variant="outline" :disabled="saving" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button :disabled="!canSave" data-view-comment-save @click="submit">{{ t(saving ? "contextMenu.schemaCommentSaving" : "common.save") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
