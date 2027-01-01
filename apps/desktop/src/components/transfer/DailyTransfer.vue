<script lang="ts">
import { reactive, effectScope, type EffectScope } from "vue";
import type { DailyPlan } from "./dailyTransfer";
// Approval lives only for the current desktop window. Closing a dialog does
// not stop the plan, restarting DBX requires confirming it again.
const plans = reactive(new Map<string, DailyPlan>());
const approvals = new Map<string, EffectScope>();
const timers = new Map<string, ReturnType<typeof setInterval>>();
function pause(id: string) {
  const plan = plans.get(id);
  if (plan) plan.enabled = false;
  approvals.get(id)?.stop();
  approvals.delete(id);
  clearInterval(timers.get(id));
  timers.delete(id);
}
</script>
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useTransferTaskStore } from "@/stores/transferTaskStore";
import { useExportTracker } from "@/composables/useExportTracker";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { uuid } from "@/lib/common/utils";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/backend/api";
import { nextLocalTransfer, scheduledAppend, tickTransfer } from "./dailyTransfer";
const props = defineProps<{ taskId: string; disabled: boolean }>();
const { t } = useI18n();
const tasks = useTransferTaskStore();
const connections = useConnectionStore();
const { startDataTransferTask } = useExportTracker();
const desktop = isTauriRuntime();
const id = props.taskId;
const task = computed(() => tasks.getTask(id));
const plan = computed(() => plans.get(id));
const time = ref(plan.value?.time ?? "02:00");
const review = ref("");
const opened = ref(false);
function signature() {
  const saved = tasks.getTask(id);
  if (!saved || !scheduledAppend(saved.config, "check")) return "";
  const c = saved.config;
  const source = connections.getConfig(c.sourceConnectionId);
  const target = connections.getConfig(c.targetConnectionId);
  if (
    !source ||
    !target ||
    target.read_only ||
    source.db_type !== "mysql" ||
    target.db_type !== "mysql" ||
    target.init_script?.trim() ||
    source.init_script?.trim() ||
    mysqlDataCharsetEnabled(source) ||
    mysqlDataCharsetEnabled(target) ||
    productionContextForDatabase(target, c.targetDatabase).active ||
    !connections.connectedIds.has(target.id) ||
    !connections.connectedIds.has(source.id)
  )
    return "";
  return JSON.stringify([saved.updatedAt, c, connectionConfigFingerprint(source), connectionConfigFingerprint(target)]);
}
const stamp = computed(signature);
watch([stamp, time, () => props.disabled], () => {
  review.value = "";
});
async function execute(p: DailyPlan) {
  const saved = tasks.getTask(id);
  const req = saved && scheduledAppend(saved.config, uuid());
  if (!req || !saved) {
    pause(id);
    return "changed";
  }
  const preview = await api.previewTransferOwnership(req);
  if (!p.enabled || p.approved !== signature() || preview.missingOwners.length || preview.rebuild || preview.oraclePackages || preview.structure) {
    pause(id);
    return "changed";
  }
  const counts = new Map<string, number>();
  const run = startDataTransferTask(req, saved.name, {
    onTransferProgress(event) {
      if (event.status === "tableDone") counts.set(event.table, event.rowsTransferred);
    },
  });
  if (!["Done", "Error", "Cancelled", "Unknown"].includes(run.status))
    await new Promise<void>((resolve) => {
      const stop = watch(
        () => run.status,
        (status) => {
          if (["Done", "Error", "Cancelled", "Unknown"].includes(status)) {
            stop();
            resolve();
          }
        },
      );
    });
  const duration = Math.floor((Date.now() - p.last) / 1000);
  p.details = [duration + "s", ...Array.from(counts, ([name, count]) => name + " (" + count + ")"), run.errorMessage].filter(Boolean).join(" · ");
  return run.status === "Done" ? "success" : run.status === "Cancelled" ? "cancelled" : counts.size ? "partial" : "failed";
}
function enable() {
  const next = nextLocalTransfer(time.value);
  if (!next || !review.value || review.value !== signature() || props.disabled || plan.value?.running) return;
  pause(id);
  const p = reactive<DailyPlan>({ enabled: true, time: time.value, approved: review.value, next: next.getTime(), running: false, status: "waiting", details: "", last: 0 });
  plans.set(id, p);
  // The plan outlives this dialog. Invalidate it even if the user disconnects
  // and reconnects between two timer ticks while the dialog is closed.
  const scope = effectScope(true);
  approvals.set(id, scope);
  scope.run(() => {
    watch(
      signature,
      (value) => {
        if (p.approved === value || p !== plans.get(id)) return;
        p.status = "changed";
        pause(id);
        if (!tasks.getTask(id)) plans.delete(id);
      },
      { flush: "sync" },
    );
  });
  review.value = "";
  timers.set(
    id,
    setInterval(() => {
      if (!tasks.getTask(id)) {
        pause(id);
        plans.delete(id);
        return;
      }
      void tickTransfer(p, Date.now(), signature, () => execute(p)).then(() => {
        if (!p.enabled && p === plans.get(id)) pause(id);
      });
    }, 10000),
  );
}
</script>
<template>
  <div v-if="desktop" class="shrink-0 space-y-1 border-t pt-2 text-xs">
    <div class="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" @click="opened = !opened">{{ t("transfer.dailyTitle") }}</Button>
      <span v-if="plan?.enabled">{{ t("transfer.dailyNext", { time: new Date(plan.next).toLocaleString() }) }}</span>
      <Button v-if="plan?.enabled" size="sm" variant="outline" @click="pause(id)">{{ t("transfer.dailyPause") }}</Button>
      <span v-if="plan">{{ t(`transfer.dailyStatus.${plan.status}`) }}</span>
    </div>
    <template v-if="opened">
      <p v-if="plan?.last" class="max-h-16 overflow-auto break-all">{{ new Date(plan.last).toLocaleString() }} · {{ plan.details }}</p>
      <p class="text-muted-foreground">{{ t("transfer.dailyHint") }}</p>
      <div v-if="!plan?.enabled" class="flex flex-wrap items-center gap-2">
        <input v-model="time" type="time" class="rounded border bg-background p-1" :aria-label="t('transfer.dailyTitle')" />
        <Button v-if="!review" size="sm" :disabled="disabled || !stamp || !nextLocalTransfer(time) || plan?.running" @click="review = stamp">{{ t("transfer.dailyReview") }}</Button>
        <template v-else-if="task">
          <span class="max-h-16 max-w-xl overflow-auto break-all">{{ connections.getConfig(task.config.targetConnectionId)?.name }} / {{ task.config.targetDatabase }} · {{ task.config.objects.TABLE?.join(", ") }}</span>
          <Button size="sm" @click="enable">{{ t("transfer.dailyEnable") }}</Button>
        </template>
      </div>
    </template>
  </div>
</template>
