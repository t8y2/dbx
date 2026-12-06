<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, CircleHelp, Eye, FileCode, Loader2, Play, RefreshCw, RotateCcw, Square } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useRoutineExecutionStore, type RoutineExecutionTarget } from "@/stores/routineExecutionStore";
import { useQueryStore } from "@/stores/queryStore";
import RoutineParameters from "./RoutineParameters.vue";
import RoutineResultsView from "./RoutineResultsView.vue";
import type { RoutinePageReader } from "@/lib/debug/plDebugResults";
import { compositeArgumentShape, compositeInputComplete } from "@/lib/debug/plDebugComposite";
import { encodeRoutineParameters } from "@/lib/debug/plDebugParameters";
import { formatError } from "@/lib/backend/errorUtils";
import { useManualTransactionControls } from "@/lib/editor/useManualTransactionControls";
import { formatElapsedSeconds } from "@/lib/common/elapsedTime";
import { formatQueryDuration } from "@/lib/format/duration";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

const props = defineProps<{ tabId: string; target: RoutineExecutionTarget }>();
const { t } = useI18n();
const store = useRoutineExecutionStore();
const query = useQueryStore();
const showTransactionControls = isTauriRuntime();
const queryTab = computed(() => query.tabs.find((tab) => tab.id === props.tabId));
const transactions = useManualTransactionControls(queryTab, { blocked: () => inputsLocked.value, owner: (tab) => store.workspaces[tab.id] });
const transactionInFlight = transactions.pending;
const transactionUnverified = computed(() => !!queryTab.value?.txnSessionId && queryTab.value.txnStatus === "unknown");
const transactionBusy = computed(() => locked.value || transactionInFlight.value || queryTab.value?.txnStatus === "opening" || queryTab.value?.txnStatus === "ending");
const transactionModeBusy = computed(() => inputsLocked.value || transactionInFlight.value || queryTab.value?.txnStatus === "opening" || queryTab.value?.txnStatus === "ending" || (locked.value && !(queryTab.value?.autoCommit === false && queryTab.value.txnSessionId)));
watch(
  () => props.tabId,
  (id) => {
    store.open(id, props.target);
    if (!store.workspaces[id]?.candidates.length) void store.inspect(id);
  },
  { immediate: true },
);
const workspace = computed(() => store.workspaces[props.tabId]);
const candidate = computed(() => (workspace.value?.selectedIndex === "" ? undefined : workspace.value?.candidates[Number(workspace.value.selectedIndex)]));
const params = computed(() => workspace.value?.params[Number(workspace.value.selectedIndex)] ?? []);
const locked = computed(() => store.isClosing(props.tabId) || workspace.value?.phase !== "ready");
const canEditSource = computed(() => !locked.value && !queryTab.value?.txnSessionId);

function openSource() {
  const { connectionId, database, packageName, objectName, objectType, schema } = props.target;
  if (!canEditSource.value || (objectType !== "PROCEDURE" && objectType !== "FUNCTION")) return;
  const name = packageName || objectName;
  query.openObjectSourceTabPending({
    connectionId,
    database,
    schema: candidate.value?.signature.schema ?? schema ?? undefined,
    title: name,
    initialEditing: true,
    request: { name, objectType: packageName ? "PACKAGE_BODY" : objectType },
  });
}

const inputsLocked = computed(() => store.isClosing(props.tabId) || workspace.value?.loading || workspace.value?.phase === "starting");
const inputsComplete = computed(() =>
  params.value.every((param, index) => {
    if (param.mode === "OUT" || param.inputState !== "value") return true;
    if (param.type === "BINARY_FLOAT") return /^[0-9a-fA-F]{8}$/.test(param.value ?? "");
    if (param.type === "BINARY_DOUBLE") return /^[0-9a-fA-F]{16}$/.test(param.value ?? "");
    const selected = candidate.value;
    if (!selected) return false;
    const shape = compositeArgumentShape(selected.signature, selected.parameters[index]);
    if (shape || ["TIMESTAMP WITH TIME ZONE", "TIMESTAMP WITH LOCAL TIME ZONE"].includes(param.type)) return !!param.typedValue && compositeInputComplete(selected.signature, shape ?? { type: param.type }, param.typedValue);
    return true;
  }),
);
const canStart = computed(() => workspace.value?.canExecute === true && !transactionBusy.value && !transactionUnverified.value && !workspace.value.loading && inputsComplete.value && candidate.value?.parameterTransport === "implemented");
const canStop = computed(() => !store.isClosing(props.tabId) && ["running", "unknown"].includes(workspace.value?.phase ?? ""));
const selectedTab = ref("results");
const snapshot = computed(() => workspace.value?.snapshot);
const runningSince = computed(() => (workspace.value?.phase === "running" || workspace.value?.phase === "stopping" ? workspace.value.startedAt : undefined));
const runningElapsed = ref(0);
watch(
  runningSince,
  (startedAt, _previous, onCleanup) => {
    if (startedAt === undefined) return;
    const update = () => (runningElapsed.value = performance.now() - startedAt);
    update();
    const timer = setInterval(update, 100);
    onCleanup(() => clearInterval(timer));
  },
  { immediate: true },
);
const elapsedText = computed(() => {
  if (runningSince.value !== undefined) return `${formatElapsedSeconds(runningElapsed.value)} s`;
  const elapsedMs = snapshot.value?.elapsedMs;
  if (workspace.value?.phase === "ready" && snapshot.value?.state === "ended" && typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0) return formatQueryDuration(elapsedMs);
  return undefined;
});
const rows = computed(() => [...(snapshot.value?.outParams ?? []).map((param, index) => ({ ...param, key: `param-${index}` })), ...(snapshot.value?.returnValue ? [{ ...snapshot.value.returnValue, key: "return", name: t("plDebug.outcome.returnLabel"), mode: "RETURN" }] : [])]);
const resultOwner = computed(() => JSON.stringify([props.tabId, workspace.value?.executionId]));
const readPage = computed<RoutinePageReader | undefined>(() => {
  const executionId = workspace.value?.executionId;
  const id = props.tabId;
  return executionId ? (request) => store.readPage(id, executionId, request) : undefined;
});
const stateText = computed(() => {
  const phase = workspace.value?.phase ?? "ready";
  if (phase === "running" && snapshot.value?.waitExpired) return `${t("routineExecution.stoppedWaiting")} · ${t("routineExecution.unknown")}`;
  if (phase !== "ready") return t(`routineExecution.${phase}`);
  if (workspace.value?.executionId && snapshot.value?.state !== "ended") return t("routineExecution.stoppedWaiting");
  return snapshot.value?.executionOutcome ? t(`routineExecution.${snapshot.value.executionOutcome}`) : t("routineExecution.ready");
});
const preview = computed(() => {
  const selected = candidate.value;
  if (!selected) return "";
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  const signature = selected.signature;
  const name = [signature.schema, signature.packageName, signature.objectName]
    .filter((value): value is string => !!value)
    .map(quote)
    .join(".");
  const inputs = encodeRoutineParameters(params.value, signature.signatureVersion === 2, selected.parameters, selected.signature, selected.constructorParameterDefinitions);
  const args = selected.parameters.flatMap((param, index) => (inputs[index]?.inputState === "default" ? [] : [`${param.name ? `${quote(param.name)} => ` : ""}:p${index + 1}`]));
  return `BEGIN\n  ${signature.objectType === "FUNCTION" ? ":return_value := " : ""}${name}(${args.join(", ")});\nEND;`;
});
</script>

<template>
  <div v-if="workspace" class="flex min-h-0 flex-1 flex-col overflow-hidden">
    <div class="flex flex-wrap items-center gap-1 border-b px-2 py-1">
      <Button variant="ghost" size="icon" class="h-8 w-8" :disabled="!canStart" :title="t('contextMenu.executeProcedure')" :aria-label="t('contextMenu.executeProcedure')" @click="store.start(tabId)"
        ><Loader2 v-if="workspace.phase === 'starting'" class="h-4 w-4 animate-spin" /><Play v-else class="h-4 w-4"
      /></Button>
      <Button variant="ghost" size="icon" class="h-8 w-8" :disabled="!canStop" :title="t('plDebug.trace.stop')" :aria-label="t('plDebug.trace.stop')" @click="store.stop(tabId)"><Loader2 v-if="workspace.phase === 'stopping'" class="h-4 w-4 animate-spin" /><Square v-else class="h-4 w-4" /></Button>
      <Button variant="ghost" size="icon" class="h-8 w-8" :disabled="!canEditSource" :title="t('contextMenu.viewSource')" :aria-label="t('contextMenu.viewSource')" @click="openSource"><FileCode class="h-4 w-4" /></Button>
      <div v-if="showTransactionControls && queryTab" class="ml-1 flex items-center gap-0.5 border-l pl-1">
        <Button variant="ghost" size="sm" :disabled="transactionModeBusy" :aria-label="t(queryTab.autoCommit === false ? 'toolbar.manualTransaction' : 'toolbar.autoCommit')" :aria-pressed="queryTab.autoCommit === false" @click="transactions.setAutoCommit(queryTab.autoCommit === false)"
          ><span class="dbx-editor-font-family text-xs">Tx:{{ queryTab.autoCommit === false ? "M" : "A" }}</span></Button
        >
        <Button v-if="queryTab.txnSessionId || transactionInFlight" variant="ghost" size="icon" class="h-7 w-7" :disabled="transactionBusy || transactionUnverified" :aria-label="t('toolbar.commit')" :title="t('toolbar.commit')" @click="transactions.finish(true)"
          ><Loader2 v-if="transactionInFlight" class="h-3.5 w-3.5 animate-spin" /><Check v-else class="h-3.5 w-3.5"
        /></Button>
        <Button v-if="queryTab.txnSessionId || transactionInFlight" variant="ghost" size="icon" class="h-7 w-7" :disabled="transactionBusy" :aria-label="t('toolbar.rollback')" :title="t('toolbar.rollback')" @click="transactions.finish(false)"
          ><Loader2 v-if="transactionInFlight" class="h-3.5 w-3.5 animate-spin" /><RotateCcw v-else class="h-3.5 w-3.5"
        /></Button>
      </div>
      <span class="ml-2 text-xs text-muted-foreground" role="status">{{ stateText }}</span>
      <span v-if="elapsedText" class="text-xs tabular-nums text-muted-foreground" data-routine-elapsed>· {{ elapsedText }}</span>
      <span class="ml-auto truncate px-2 dbx-editor-font-family text-xs" :title="[target.schema, target.packageName, target.objectName].filter(Boolean).join('.')">{{ [target.schema, target.packageName, target.objectName].filter(Boolean).join(".") }}</span>
    </div>
    <div class="min-h-0 flex-1 overflow-auto">
      <div class="flex items-center justify-between border-b px-3 py-1">
        <span class="text-xs font-medium">{{ t("oracleType.parameters") }}</span>
        <div class="flex items-center gap-1">
          <Dialog
            ><DialogTrigger as-child
              ><Button variant="ghost" size="icon" class="h-7 w-7" :disabled="!preview" :aria-label="t('toolbar.previewSql')"><Eye class="h-3.5 w-3.5" /></Button></DialogTrigger
            ><DialogContent class="max-w-[min(40rem,90vw)]" :aria-describedby="undefined"
              ><DialogHeader
                ><DialogTitle>{{ t("toolbar.previewSql") }}</DialogTitle></DialogHeader
              >
              <pre class="max-h-[60vh] overflow-auto whitespace-pre-wrap dbx-editor-font-family text-sm">{{ preview }}</pre>
            </DialogContent></Dialog
          >
          <Button variant="ghost" size="icon" class="h-7 w-7" :disabled="locked || workspace.loading" :aria-label="t('plDebug.start.refresh')" @click="store.inspect(tabId)"><RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': workspace.loading }" /></Button>
          <Tooltip
            ><TooltipTrigger as-child
              ><Button variant="ghost" size="icon" class="h-7 w-7" :aria-label="t('routineExecution.helpLabel')"><CircleHelp class="h-3.5 w-3.5" /></Button></TooltipTrigger
            ><TooltipContent class="max-w-sm text-sm">{{ t("routineExecution.help") }}</TooltipContent></Tooltip
          >
        </div>
      </div>
      <div v-if="workspace.loading" class="flex items-center gap-2 p-3 text-xs text-muted-foreground"><Loader2 class="h-4 w-4 animate-spin" />{{ t("contextMenu.loadingProcedureParameters") }}</div>
      <select v-if="workspace.candidates.length > 1" v-model="workspace.selectedIndex" :disabled="inputsLocked" :aria-label="t('plDebug.start.signature')" class="m-2 h-8 max-w-[calc(100%-1rem)] rounded border bg-background px-2 text-xs">
        <option value="" disabled>{{ t("plDebug.start.chooseSignature") }}</option>
        <option v-for="(entry, index) in workspace.candidates" :key="index" :value="String(index)">{{ entry.signature.objectName }}({{ entry.parameters.map((param) => `${param.name} ${param.mode} ${param.type}`).join(", ") }})</option>
      </select>
      <RoutineParameters v-if="candidate" :candidate="candidate" :params="params" :disabled="inputsLocked" />
      <p v-if="!inputsComplete" class="p-3 text-sm text-destructive" role="alert">{{ t("plDebug.start.compositeInvalid") }}</p>
      <p v-if="candidate?.signature.typeBindings?.length" class="p-3 text-sm text-muted-foreground">{{ t("plDebug.start.compositeInitializerWarning") }}</p>
      <p v-if="candidate?.parameterTransport === 'not_implemented'" class="p-3 text-sm text-destructive" role="alert">{{ candidate.message || t("routineExecution.signatureUnavailable") }}</p>
      <p v-if="workspace.error" class="whitespace-pre-wrap break-words p-3 text-sm text-destructive" role="alert">{{ workspace.error }}</p>
      <p v-if="queryTab?.txnNotice" class="whitespace-pre-wrap break-words border-amber-500/20 bg-amber-500/10 px-3 py-1 text-xs text-amber-700 dark:text-amber-300" role="alert">
        {{ queryTab.txnNotice }}
      </p>
      <p v-if="snapshot?.executionError" class="whitespace-pre-wrap break-words p-3 text-sm text-destructive" role="alert">{{ formatError(snapshot.executionError) }}</p>
      <p v-if="snapshot?.releaseError" class="whitespace-pre-wrap break-words p-3 text-sm text-destructive" role="alert">{{ formatError(snapshot.releaseError) }}</p>
      <div class="mt-3 flex gap-1 border-y px-2 py-1" role="tablist">
        <Button v-for="tab in ['results', 'output']" :key="tab" variant="ghost" size="sm" role="tab" :aria-selected="selectedTab === tab" class="h-7 text-xs" :class="{ 'bg-muted': selectedTab === tab }" @click="selectedTab = tab">{{
          t(tab === "results" ? "plDebug.outcome.title" : "plDebug.panel.output")
        }}</Button>
      </div>
      <div v-if="selectedTab === 'results'" class="p-2">
        <p v-if="snapshot?.businessError" class="whitespace-pre-wrap break-words pb-2 text-sm text-destructive" role="alert">{{ snapshot.businessError }}</p>
        <p v-if="snapshot?.resultError" class="whitespace-pre-wrap break-words pb-2 text-sm text-destructive" role="alert">{{ snapshot.resultError }}</p>
        <RoutineResultsView :rows="rows" :result-owner="resultOwner" :read-page="readPage" :execution-stopped="snapshot?.executionStopped === true || snapshot?.state === 'ended'" />
      </div>
      <div v-else class="p-3">
        <p v-if="snapshot?.outputError" class="whitespace-pre-wrap text-sm text-destructive" role="alert">{{ snapshot.outputError }}</p>
        <p v-if="snapshot?.outputTruncated || snapshot?.outputComplete === false" class="text-xs text-muted-foreground">{{ t("plDebug.results.partial") }}</p>
        <pre class="whitespace-pre-wrap break-all dbx-editor-font-family text-xs">{{ snapshot?.output ?? "" }}</pre>
      </div>
    </div>
  </div>
</template>
