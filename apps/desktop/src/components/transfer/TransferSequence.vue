<script setup lang="ts">
import { ref, computed, onBeforeUnmount, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import { useTransferTaskStore } from "@/stores/transferTaskStore";
import { useExportTracker } from "@/composables/useExportTracker";
import { productionDatabases } from "@/lib/database/productionSafety";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { uuid } from "@/lib/common/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import * as api from "@/lib/backend/api";
import { runManualSequence, sequenceRequest, type SequenceStep, type SequenceOutcome } from "./manualSequence";
defineProps<{ disabled: boolean }>();
const desktop = isTauriRuntime();
const { t } = useI18n();
const tasks = useTransferTaskStore();
const store = useConnectionStore();
const tracker = useExportTracker();
const opened = ref(false),
  running = ref(false),
  review = ref(""),
  error = ref(""),
  selected = ref(""),
  status = ref("");
const steps = ref<SequenceStep[]>([]);
const index = ref(0);
const total = ref(0);
let cancelled = false;
let answer: ((choice: boolean) => void) | undefined;
let preview = "";
const read = (file: string) => api.readExternalSqlFile(file, 1024 * 1024, "utf8");
function approval(id: string) {
  const task = tasks.getTask(id);
  if (!task || !sequenceRequest(task, "check")) return "";
  const source = store.getConfig(task.config.sourceConnectionId);
  const target = store.getConfig(task.config.targetConnectionId);
  if (
    !source ||
    !target ||
    target.read_only ||
    target.is_production ||
    productionDatabases(target).length ||
    source.db_type !== "mysql" ||
    target.db_type !== "mysql" ||
    source.init_script?.trim() ||
    target.init_script?.trim() ||
    mysqlDataCharsetEnabled(source) ||
    mysqlDataCharsetEnabled(target) ||
    !store.connectedIds.has(source.id) ||
    !store.connectedIds.has(target.id)
  )
    return "";
  return JSON.stringify([task.config, task.updatedAt, connectionConfigFingerprint(source), connectionConfigFingerprint(target)]);
}
const choices = computed(() => tasks.allTasks.filter((item) => approval(item.id)));
async function add(sql: boolean) {
  const saved = tasks.getTask(selected.value);
  if (!saved || running.value) return;
  const stamp = approval(saved.id);
  if (!stamp) return;
  error.value = "";
  try {
    const file = sql ? await (await import("@tauri-apps/plugin-dialog")).open({ multiple: false, filters: [{ name: "SQL", extensions: ["sql"] }] }) : undefined;
    if (!opened.value || running.value || (sql && (typeof file !== "string" || !/\.sql$/i.test(file)))) return;
    steps.value.push({ taskId: saved.id, approval: stamp, name: saved.name, file: typeof file === "string" ? file : undefined });
    status.value = "";
  } catch (reason) {
    error.value = String(reason);
  }
}
function cancel() {
  cancelled = true;
  answer?.(false);
}
onBeforeUnmount(cancel);
watch(opened, (value) => {
  if (!value) cancel();
});
async function approve(step: SequenceStep, i: number) {
  index.value = i;
  const task = tasks.getTask(step.taskId)!;
  const c = task.config;
  preview = step.file ? await read(step.file) : "";
  if (cancelled) return false;
  review.value = [store.getConfig(c.targetConnectionId)?.name, c.targetDatabase, step.file || c.objects.TABLE?.join(", "), preview].join("\n");
  return new Promise<boolean>((resolve) => {
    answer = (choice) => {
      answer = undefined;
      review.value = "";
      resolve(choice);
    };
  });
}
async function execute(step: SequenceStep): Promise<SequenceOutcome> {
  const task = tasks.getTask(step.taskId)!;
  const req = sequenceRequest(task, uuid());
  if (!req) return "changed";
  const changed = () => step.approval !== approval(step.taskId);
  if (!step.file) {
    const check = await api.previewTransferOwnership(req);
    if (cancelled) return "cancelled";
    if (changed() || check.missingOwners.length || check.rebuild || check.structure || check.oraclePackages) return "changed";
    const transfer = tracker.startDataTransferTask(req, task.name);
    const finished = () => ["Done", "Error", "Cancelled", "Unknown"].includes(transfer.status);
    if (!finished())
      await new Promise<void>((resolve) => {
        const stop = watch(
          () => transfer.status,
          () => {
            if (finished()) {
              stop();
              resolve();
            }
          },
        );
      });
    if (transfer.errorMessage) error.value = transfer.errorMessage;
    return transfer.status === "Done" ? "done" : transfer.status === "Cancelled" ? "cancelled" : "failed";
  }
  const file = step.file;
  const id = uuid();
  let finish!: (status: SequenceOutcome) => void;
  const done = new Promise<SequenceOutcome>((resolve) => {
    finish = resolve;
  });
  const unlisten = await api.listenSqlFileProgress((event) => {
    if (event.executionId !== id) return;
    tracker.updateSqlFileTask(id, event);
    if (event.error) error.value = event.error;
    if (event.status === "cancelled") finish("cancelled");
    else if (event.status === "error" || event.status === "done") finish(event.status === "done" && !event.failureCount ? "done" : "failed");
  });
  try {
    const current = await read(file);
    if (cancelled) return "cancelled";
    if (current !== preview || changed()) return "changed";
    tracker.addSqlFileTask(id, file.split(/[\\/]/).pop() || "SQL", file);
    await api.executeSqlFiles({ executionId: id, connectionId: req.targetConnectionId, database: req.targetDatabase, schema: req.targetSchema, filePath: file, encoding: "utf8", continueOnError: false, resolveIncludes: false }, [file]);
    return await done;
  } catch (reason) {
    tracker.updateSqlFileTask(id, { executionId: id, status: "error", statementIndex: 0, statementSummary: "", affectedRows: 0, successCount: 0, failureCount: 1, elapsedMs: 0, error: String(reason) });
    throw reason;
  } finally {
    unlisten();
  }
}
async function run() {
  if (running.value || !steps.value.length) return;
  running.value = true;
  total.value = steps.value.length;
  cancelled = false;
  error.value = "";
  status.value = "";
  try {
    const result = await runManualSequence(steps.value, { current: (step) => approval(step.taskId), stopped: () => cancelled, approve, execute });
    index.value = result.completed;
    steps.value.splice(0, result.completed);
    status.value = result.status;
    if (result.error) error.value = result.error;
  } finally {
    running.value = false;
    preview = "";
    review.value = "";
  }
}
</script>
<template>
  <div v-if="desktop" class="shrink-0">
    <Button size="sm" variant="outline" :disabled="disabled" @click="opened = true">{{ t("transfer.sequenceTitle") }}</Button>
    <Dialog v-model:open="opened">
      <DialogContent class="max-h-[80vh] overflow-y-auto sm:max-w-2xl" @interact-outside.prevent>
        <DialogHeader
          ><DialogTitle>{{ t("transfer.sequenceTitle") }}</DialogTitle></DialogHeader
        >
        <p class="text-xs text-muted-foreground">{{ t("transfer.sequenceHint") }}</p>
        <div v-if="!running" class="flex flex-wrap items-center gap-2">
          <select v-model="selected" :aria-label="t('transfer.pickSavedTask')" class="max-w-56 rounded border bg-background px-2 py-1 text-sm">
            <option value="">{{ t("transfer.pickSavedTask") }}</option>
            <option v-for="item in choices" :key="item.id" :value="item.id">{{ item.name }} · {{ item.config.targetDatabase }}</option>
          </select>
          <Button size="sm" :disabled="!approval(selected)" @click="add(false)">{{ t("transfer.addTransferStep") }}</Button>
          <Button size="sm" :disabled="!approval(selected)" @click="add(true)">{{ t("transfer.addFileStep") }}</Button>
        </div>
        <ol class="space-y-2">
          <li v-for="(step, i) in steps" :key="i" class="flex items-center gap-2 rounded border p-2 text-xs" :class="{ 'border-primary': running && index === i }">
            <span class="min-w-0 flex-1 break-all">{{ i + 1 }}. {{ step.name }} {{ step.file }}</span>
            <Button
              v-if="!running"
              size="sm"
              variant="outline"
              @click="
                steps.splice(i, 1);
                status = '';
              "
              >{{ t("transfer.removeStep") }}</Button
            >
          </li>
        </ol>
        <p v-if="status" class="text-sm">{{ t(`transfer.sequenceState.${status}`) }} · {{ index }} / {{ total }}</p>
        <p v-if="error" class="break-all text-sm text-destructive">{{ error }}</p>
        <pre v-if="review" class="max-h-52 overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{{ review }}</pre>
        <div class="flex flex-wrap gap-2">
          <Button v-if="!running" :disabled="!steps.length" @click="run">{{ t("transfer.sequenceStart") }}</Button>
          <Button v-else-if="review" @click="answer?.(true)">{{ t("transfer.approveStep") }}</Button>
          <Button v-if="running" variant="outline" @click="cancel">{{ t("transfer.stopSequence") }}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </div>
</template>
