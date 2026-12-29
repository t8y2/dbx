<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { SidebarDangerConfirmDialog } from "./sidebarAsyncDialogs";
import { pendingSidebarTableMutations, sidebarDangerRunningDismiss, sidebarDangerRunningExecutionId, sidebarDangerTarget, type PendingSidebarTableMutation } from "./sidebarTreeDialogState";
import { findConflictingPendingSidebarEntries, registerSidebarDangerDialogHost, type SidebarDangerDialogOption, type SidebarDangerDialogRequest } from "@/lib/sidebar/sidebarDangerDialog";

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const sidebarDangerDialogRequest = ref<SidebarDangerDialogRequest | null>(null);
const sidebarDangerDialogOpen = ref(false);
const sidebarDangerDialogConfirming = ref(false);
const sidebarDangerDialogCancelling = ref(false);
const timedOutConflictIds = ref<string[]>([]);
const timedOutConflictNames = ref("");
const timedOutReconciled = ref(false);

function formatReconcileIdentifierPart(part: string): string {
  return part.includes(".") || part.includes('"') ? `"${part.replaceAll('"', '""')}"` : part;
}

function formatReconcileConflictNames(conflicts: ReadonlyArray<[string, PendingSidebarTableMutation]>): string {
  const labelsByKey = new Map<string, string>();
  for (const [, entry] of conflicts) {
    const schema = entry.target.schema || "";
    const table = entry.target.tableName || entry.target.label;
    const key = JSON.stringify([entry.target.connectionId || "", entry.target.database ?? "", entry.target.catalog || "", schema, table]);
    if (labelsByKey.has(key)) continue;
    labelsByKey.set(key, schema ? `${formatReconcileIdentifierPart(schema)}.${formatReconcileIdentifierPart(table)}` : formatReconcileIdentifierPart(table));
  }
  return [...labelsByKey.values()].join(", ");
}

type DangerTargets = Pick<SidebarDangerDialogRequest, "target" | "targets">;

function livePendingConflicts(request: DangerTargets, phase: PendingSidebarTableMutation["phase"]) {
  return findConflictingPendingSidebarEntries(
    request,
    [...pendingSidebarTableMutations.entries()].filter(([, entry]) => entry.phase === phase),
    connectionStore.treeNodes,
  );
}

function canOpenDangerDialog(request: DangerTargets): boolean {
  const runningConflicts = livePendingConflicts(request, "running");
  if (runningConflicts.length) {
    toast(t("contextMenu.tableOperationOutcomeUnknown", { name: runningConflicts[0]![1].target.label }), 6000);
    return false;
  }
  if (sidebarDangerRunningExecutionId.value || sidebarDangerDialogConfirming.value || (sidebarDangerDialogOpen.value && sidebarDangerDialogRequest.value?.loading)) {
    toast(t("contextMenu.dangerOperationAlreadyRunning"), 4000);
    return false;
  }
  return true;
}

function showSidebarDangerDialog(request: SidebarDangerDialogRequest) {
  if (!canOpenDangerDialog(request)) {
    if (sidebarDangerDialogOpen.value && sidebarDangerDialogRequest.value) {
      sidebarDangerTarget.value = sidebarDangerDialogRequest.value.target;
    }
    return;
  }
  const timedOutConflicts = livePendingConflicts(request, "reconcile");
  timedOutConflictIds.value = timedOutConflicts.map(([id]) => id);
  timedOutConflictNames.value = formatReconcileConflictNames(timedOutConflicts);
  timedOutReconciled.value = false;
  sidebarDangerDialogRequest.value = request;
  sidebarDangerTarget.value = request.target;
  sidebarDangerDialogConfirming.value = false;
  // Defense in depth: sidebarDangerDialogCancelling is a singleton shared
  // across every danger dialog. It should already settle on its own (see
  // confirmCancelWithRetryAndTimeout), but a fresh dialog must never inherit
  // a stuck "cancelling" state from a previous one.
  sidebarDangerDialogCancelling.value = false;
  sidebarDangerDialogOpen.value = true;
}

async function confirmSidebarDangerDialog() {
  const request = sidebarDangerDialogRequest.value;
  if (!request || !sidebarDangerDialogOpen.value || sidebarDangerDialogConfirming.value) return;
  // Recheck live conflicts before dispatch: tree reloads or newly loaded
  // partitions while the dialog was open can expose running or reconcile guards.
  const runningConflicts = livePendingConflicts(request, "running");
  if (runningConflicts.length) {
    toast(t("contextMenu.tableOperationOutcomeUnknown", { name: runningConflicts[0]![1].target.label }), 6000);
    return;
  }
  if (sidebarDangerRunningExecutionId.value) {
    toast(t("contextMenu.dangerOperationAlreadyRunning"), 4000);
    return;
  }
  const liveReconcileConflicts = livePendingConflicts(request, "reconcile");
  const acknowledgedIds = timedOutReconciled.value ? new Set(timedOutConflictIds.value) : new Set<string>();
  const hasUnacknowledgedConflict = liveReconcileConflicts.some(([id]) => !acknowledgedIds.has(id));
  if (hasUnacknowledgedConflict) {
    timedOutConflictIds.value = liveReconcileConflicts.map(([id]) => id);
    timedOutConflictNames.value = formatReconcileConflictNames(liveReconcileConflicts);
    timedOutReconciled.value = false;
    return;
  }
  if (liveReconcileConflicts.length || timedOutConflictIds.value.length) {
    for (const [id] of liveReconcileConflicts) pendingSidebarTableMutations.delete(id);
    timedOutConflictIds.value = [];
    timedOutConflictNames.value = "";
    timedOutReconciled.value = false;
  }
  sidebarDangerTarget.value = request.target;
  if (request.closeOnConfirm !== false) sidebarDangerDialogOpen.value = false;
  sidebarDangerDialogConfirming.value = true;
  let completed: void | boolean = undefined;
  try {
    completed = await request.confirm();
  } finally {
    // A dismissed operation can finish after another dialog has opened.
    // A timeout keeps Cancel Query available until dismissal or acknowledgement.
    if (request === sidebarDangerDialogRequest.value && !sidebarDangerRunningExecutionId.value) {
      sidebarDangerDialogConfirming.value = false;
      if (completed !== false) sidebarDangerDialogOpen.value = false;
    }
  }
}

// Release the modal on explicit dismissal or query completion even if the query
// never returns or a post-mutation grid refresh is still running.
watch(
  sidebarDangerRunningExecutionId,
  (value) => {
    if (!value && sidebarDangerDialogConfirming.value) {
      sidebarDangerDialogConfirming.value = false;
      sidebarDangerDialogOpen.value = false;
    }
  },
  { flush: "sync" },
);

async function cancelSidebarDangerDialogRunning() {
  const request = sidebarDangerDialogRequest.value;
  if (!request?.cancelRunning || sidebarDangerDialogCancelling.value) return;
  sidebarDangerDialogCancelling.value = true;
  try {
    await request.cancelRunning();
  } catch (error: any) {
    // Current cancelRunning implementations already swallow their own
    // rejections; this is a defensive fallback so the user still gets
    // feedback if a future implementation throws instead.
    toast(t("contextMenu.tableOperationFailed", { message: error?.message || String(error) }), { persistent: true });
  } finally {
    if (request === sidebarDangerDialogRequest.value) sidebarDangerDialogCancelling.value = false;
  }
}

function updateSidebarDangerDialogOption(event: Event, optionOverride?: SidebarDangerDialogOption) {
  const option = optionOverride ?? sidebarDangerDialogRequest.value?.option;
  if (!option) return;
  option.checked = (event.target as HTMLInputElement).checked;
  void option.onChange?.(option.checked);
}

function updateSidebarDangerDialogTextInput(value: string | number) {
  const input = sidebarDangerDialogRequest.value?.textInput;
  if (!input) return;
  input.value = String(value);
  void input.onInput?.(input.value);
}

function updateSidebarDangerDialogSelect(value: unknown) {
  const select = sidebarDangerDialogRequest.value?.select;
  if (!select || typeof value !== "string") return;
  select.value = value;
  void select.onChange?.(value);
}

const unregister = registerSidebarDangerDialogHost({
  show: showSidebarDangerDialog,
  // With no existing dialog, the normal open-time check is sufficient.
  canPrepare: (request) => (!sidebarDangerDialogOpen.value && !sidebarDangerDialogConfirming.value) || canOpenDangerDialog(request),
});
onBeforeUnmount(unregister);
</script>

<template>
  <SidebarDangerConfirmDialog
    v-if="sidebarDangerDialogRequest"
    v-model:open="sidebarDangerDialogOpen"
    :title="sidebarDangerDialogRequest.title"
    :message="sidebarDangerDialogRequest.message"
    :sql="sidebarDangerDialogRequest.sql"
    :copy-sql="sidebarDangerDialogRequest.copySql"
    :details="sidebarDangerDialogRequest.details"
    :details-text="sidebarDangerDialogRequest.detailsText"
    :confirm-label="sidebarDangerDialogRequest.confirmLabel"
    :loading="sidebarDangerDialogConfirming || sidebarDangerDialogRequest.loading"
    :confirm-disabled="sidebarDangerDialogRequest.confirmDisabled || (timedOutConflictIds.length > 0 && !timedOutReconciled)"
    :close-on-confirm="false"
    :cancelable="!!sidebarDangerDialogRequest.cancelRunning"
    :cancel-running-loading="sidebarDangerDialogCancelling"
    @confirm="confirmSidebarDangerDialog"
    @cancel-running="cancelSidebarDangerDialogRunning"
    @dismiss-running="sidebarDangerRunningDismiss?.()"
  >
    <template #options>
      <label v-if="timedOutConflictIds.length" data-testid="danger-dialog-timeout-reconcile" class="mb-3 flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm">
        <input v-model="timedOutReconciled" :disabled="sidebarDangerDialogConfirming" type="checkbox" class="mt-0.5 h-3.5 w-3.5 shrink-0 accent-destructive" />
        <span class="grid gap-0.5">
          <span class="font-medium text-destructive">{{ t("contextMenu.tableOperationTimeoutReconcileLabel", { name: timedOutConflictNames }) }}</span>
          <span class="text-xs leading-5 text-muted-foreground">{{ t("contextMenu.tableOperationTimeoutReconcileHint", { name: timedOutConflictNames }) }}</span>
        </span>
      </label>
      <div v-if="sidebarDangerDialogRequest.progress" class="mb-3 rounded-md border bg-muted/20 px-3 py-2.5">
        <div class="mb-1.5 flex items-center justify-between text-xs tabular-nums text-muted-foreground">
          <span>{{ sidebarDangerDialogRequest.progress.phase === "preparing" ? t("databaseEmpty.preparing", { database: sidebarDangerDialogRequest.target.database }) : "" }} {{ sidebarDangerDialogRequest.progress.completed }} / {{ sidebarDangerDialogRequest.progress.total }}</span>
          <span>{{ Math.round((sidebarDangerDialogRequest.progress.completed / sidebarDangerDialogRequest.progress.total) * 100) }}%</span>
        </div>
        <div class="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" :aria-valuemin="0" :aria-valuemax="sidebarDangerDialogRequest.progress.total" :aria-valuenow="sidebarDangerDialogRequest.progress.completed">
          <div class="h-full bg-primary transition-[width] duration-200" :style="{ width: `${Math.round((sidebarDangerDialogRequest.progress.completed / sidebarDangerDialogRequest.progress.total) * 100)}%` }" />
        </div>
      </div>
      <div v-if="sidebarDangerDialogRequest.options?.length" class="mb-3 flex flex-wrap gap-2">
        <template v-for="(option, optionIndex) in sidebarDangerDialogRequest.options ?? []" :key="`danger-option-${optionIndex}`">
          <label class="flex items-start gap-2 rounded-md border px-3 py-2 text-sm" :class="[option.compact ? 'min-w-32 flex-1' : 'w-full', option.danger && option.checked ? 'border-destructive/50 bg-destructive/10' : 'bg-muted/20']" :title="option.compact ? option.hint : undefined">
            <input :checked="option.checked" :disabled="sidebarDangerDialogConfirming" type="checkbox" class="mt-0.5 h-3.5 w-3.5 shrink-0" :class="option.danger ? 'accent-destructive' : 'accent-primary'" @change="updateSidebarDangerDialogOption($event, option)" />
            <span class="grid gap-0.5">
              <span class="font-medium" :class="option.danger && option.checked ? 'text-destructive' : 'text-foreground'">{{ option.label }}</span>
              <span v-if="!option.compact" class="text-xs leading-5 text-muted-foreground">{{ option.hint }}</span>
            </span>
          </label>
        </template>
      </div>
      <label v-if="sidebarDangerDialogRequest.option" class="mb-3 flex items-start gap-2 rounded-md border bg-muted/20 px-3 py-2 text-sm">
        <input :checked="sidebarDangerDialogRequest.option.checked" :disabled="sidebarDangerDialogConfirming" type="checkbox" class="mt-0.5 h-3.5 w-3.5 shrink-0 accent-primary" @change="updateSidebarDangerDialogOption" />
        <span class="grid gap-0.5">
          <span class="font-medium text-foreground">{{ sidebarDangerDialogRequest.option.label }}</span>
          <span class="text-xs leading-5 text-muted-foreground">{{ sidebarDangerDialogRequest.option.hint }}</span>
        </span>
      </label>
      <label v-if="sidebarDangerDialogRequest.textInput" class="mb-3 grid gap-1.5 rounded-md border bg-muted/20 px-3 py-2 text-sm">
        <span class="font-medium text-foreground">{{ sidebarDangerDialogRequest.textInput.label }}</span>
        <Input :model-value="sidebarDangerDialogRequest.textInput.value" :inputmode="sidebarDangerDialogRequest.textInput.inputMode" :placeholder="sidebarDangerDialogRequest.textInput.placeholder" @update:model-value="updateSidebarDangerDialogTextInput" />
      </label>
      <div v-if="sidebarDangerDialogRequest.select" class="mb-3 grid gap-1 rounded-md border bg-muted/20 px-3 py-2 text-sm" data-testid="danger-dialog-select">
        <div class="flex items-center gap-3">
          <span class="font-medium text-foreground">{{ sidebarDangerDialogRequest.select.label }}</span>
          <Select :model-value="sidebarDangerDialogRequest.select.value" :disabled="sidebarDangerDialogConfirming" @update:model-value="updateSidebarDangerDialogSelect">
            <SelectTrigger class="h-7 w-32 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem v-for="choice in sidebarDangerDialogRequest.select.choices" :key="choice.value" :value="choice.value">{{ choice.label }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <span v-if="sidebarDangerDialogRequest.select.hint" class="text-xs leading-5 text-muted-foreground">{{ sidebarDangerDialogRequest.select.hint }}</span>
      </div>
    </template>
  </SidebarDangerConfirmDialog>
</template>
