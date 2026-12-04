<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useOracleRoutineWriteRecoveryStore } from "@/stores/oracleRoutineWriteRecoveryStore";
import { oracleRoutineOperationVerified } from "@/lib/table/oracleRoutineWrite";

const { t } = useI18n();
const store = useOracleRoutineWriteRecoveryStore();
const confirmingAbandon = ref(false);

const open = computed({
  get: () => !!store.pending,
  set: (value: boolean) => {
    if (!value) {
      confirmingAbandon.value = false;
      store.cancel();
    }
  },
});

const operation = computed(() => store.pending?.operation ?? store.pending?.error.operation ?? null);
const readbackState = computed(() => operation.value?.readback?.state ?? null);
const likelyApplied = computed(() => {
  const current = operation.value;
  return !!current && (oracleRoutineOperationVerified(current) || current.readback?.state === "verified");
});
const details = computed(() => {
  const request = store.pending;
  if (!request) return "";
  const lines = [t("objects.routineWriteRecoveryOperation", { operationId: request.error.operationId }), readbackState.value ? t("objects.routineWriteRecoveryReadback", { state: readbackState.value }) : null, operation.value?.error || null, request.error.message];
  return lines.filter(Boolean).join("\n");
});
const message = computed(() => {
  if (likelyApplied.value) return t("objects.routineWriteRecoveryVerifiedMessage");
  if (readbackState.value === "definition-mismatch") return t("objects.routineWriteRecoveryMismatchMessage");
  return t("objects.routineWriteRecoveryPendingMessage");
});

function dismiss() {
  confirmingAbandon.value = false;
  store.choose("dismiss");
}

function reload() {
  confirmingAbandon.value = false;
  store.choose("reload");
}

function requestAbandon() {
  if (!confirmingAbandon.value) {
    confirmingAbandon.value = true;
    return;
  }
  confirmingAbandon.value = false;
  store.choose("abandon");
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-w-lg">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <AlertTriangle class="size-4 text-amber-600" />
          {{ t("objects.routineWriteRecoveryTitle") }}
        </DialogTitle>
      </DialogHeader>
      <div class="space-y-3 text-sm">
        <p class="whitespace-pre-wrap text-foreground">{{ message }}</p>
        <pre class="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">{{ details }}</pre>
        <p v-if="confirmingAbandon" class="text-amber-700 dark:text-amber-400">{{ t("objects.routineWriteRecoveryAbandonConfirm") }}</p>
      </div>
      <DialogFooter class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" @click="dismiss">{{ t("objects.routineWriteRecoveryDismiss") }}</Button>
        <Button variant="outline" @click="reload">{{ t("objects.routineWriteRecoveryReload") }}</Button>
        <Button :variant="confirmingAbandon ? 'destructive' : 'secondary'" @click="requestAbandon">
          {{ confirmingAbandon ? t("objects.routineWriteRecoveryAbandonConfirmAction") : t("objects.routineWriteRecoveryAbandon") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
