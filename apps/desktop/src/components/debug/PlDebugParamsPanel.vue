<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePlDebugStore } from "@/stores/plDebugStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { bindPlDebugSourceDraft, plDebugSourceDraftState } from "./plDebugLaunch";
import type { PlDebugParam, PlDebugStartRequest } from "@/lib/backend/pl-debug-tauri";
import type { PlDebugArgument, PlDebugCompilePreview, PlDebugInspectRequest, PlDebugInspectResult } from "@/lib/debug/plDebugProtocol";
import { resolvePlDebugAnonymousBlockText } from "@/lib/debug/plDebugAnonymousBlock";
import { confirmedDebugCompilation, hasDebugCompilationObservation, matchesFrozenDebugCompilationSource } from "@/lib/debug/plDebugCompilationProof";
import { encodeRoutineParameters } from "@/lib/debug/plDebugParameters";
import { canonicalPlDebugScalarType, compositeArgumentShape, compositeInputComplete, compositeNode, emptyCompositeValue, type CompositeRoot, type CompositeValue } from "@/lib/debug/plDebugComposite";
import PlDebugCompositeEditor from "./PlDebugCompositeEditor.vue";

const { t } = useI18n();
const store = usePlDebugStore();
const connections = useConnectionStore();
let disposed = false;
onScopeDispose(() => {
  disposed = true;
});

const props = defineProps<{
  /** PROCEDURE | FUNCTION | ANONYMOUS */
  objectType: string;
  objectName?: string;
  packageName?: string;
  source?: string;
  schema?: string;
  preview: PlDebugInspectResult | null;
  /** True while the caller is still resolving `params` from database metadata. */
  loading?: boolean;
  /** Metadata lookup failure, reported instead of the empty-parameter hint. */
  loadError?: string | null;
  database: string;
  connectionId: string;
  connectionRevision: number | null;
  allowTypePreparation?: boolean;
}>();

const emit = defineEmits<{ started: [debugId: string]; refresh: []; recover: []; prepareTypes: [] }>();

const selectedIndex = ref("");
const drafts = ref<PlDebugParam[][]>([]);
const candidates = computed(() => props.preview?.targetPreview?.candidates ?? []);
const selected = computed(() => (selectedIndex.value === "" ? undefined : candidates.value[Number(selectedIndex.value)]));
const editableParams = computed(() => (selectedIndex.value === "" ? [] : (drafts.value[Number(selectedIndex.value)] ?? [])));
const anonymous = computed(() => props.objectType === "ANONYMOUS");
const anonymousSource = computed(() => resolvePlDebugAnonymousBlockText("", props.source ?? ""));
const resolvedSourceTarget = computed(() => {
  const target = store.workspaceTarget;
  return target ? { ...target, schema: target.schema ?? selected.value?.signature.schema } : null;
});
const starting = ref(false);
const errorMessage = ref<string | null>(null);
const signatureKey = (candidate: (typeof candidates.value)[number]) => store.workspaceSignatureKey(candidate.signature);
let compilationAnchor: { operationId: string; revision: string; database: string; preview: PlDebugCompilePreview } | undefined;

function parameterDraft(param: PlDebugArgument, signature: (typeof candidates.value)[number]["signature"]): PlDebugParam {
  const draft: PlDebugParam = { name: param.name ?? "", mode: param.mode, type: param.type, value: param.type === "PL/SQL BOOLEAN" ? "false" : "", ...(param.mode === "OUT" ? {} : { inputState: param.defaulted === "Y" ? "default" : "value" }) };
  if (param.mode !== "OUT") {
    const shape = compositeArgumentShape(signature, param);
    if (shape && compositeNode(signature, shape)) {
      draft.value = null;
      draft.typedValue = emptyCompositeValue(signature, shape) as CompositeRoot;
    }
    if (canonicalPlDebugScalarType(param.type) === "TIMESTAMP WITH TIME ZONE") draft.typedValue = { kind: "timestamp_tz", value: { local: "", offset: "+00:00", region: null } };
    if (canonicalPlDebugScalarType(param.type) === "TIMESTAMP WITH LOCAL TIME ZONE") draft.typedValue = { kind: "timestamp_ltz", value: { instant: "" } };
  }
  return draft;
}

const shapeFor = (index: number) => compositeArgumentShape(selected.value?.signature, selected.value?.parameters[index]);
function argumentType(signature: (typeof candidates.value)[number]["signature"], argument: PlDebugArgument) {
  const reference = compositeArgumentShape(signature, argument)?.reference;
  return reference ? [reference.owner, reference.packageName, reference.typeName].filter(Boolean).join(".") : argument.type;
}
function compositeComplete(param: PlDebugParam, index: number) {
  if (param.mode !== "OUT" && param.inputState === "value") {
    if (param.type === "BINARY_FLOAT") return /^[0-9a-fA-F]{8}$/.test(param.value ?? "");
    if (param.type === "BINARY_DOUBLE") return /^[0-9a-fA-F]{16}$/.test(param.value ?? "");
  }
  const shape = shapeFor(index);
  return (
    !shape ||
    param.mode === "OUT" ||
    param.inputState === "default" ||
    (!!selected.value && !!param.typedValue && (param.typedValue.kind === "record" || param.typedValue.kind === "collection" || param.typedValue.kind === "object") && compositeInputComplete(selected.value.signature, shape, param.typedValue))
  );
}
function updateCompositeParam(param: PlDebugParam, value: CompositeValue) {
  if (value.kind === "record" || value.kind === "collection" || value.kind === "object") param.typedValue = value;
}

function updateTimezoneParam(param: PlDebugParam, field: "local" | "offset" | "region" | "instant", value: string | number) {
  const typed = param.typedValue;
  if (typed?.kind === "timestamp_tz" && field !== "instant") {
    if (field === "region") typed.value.region = String(value) || null;
    else typed.value[field] = String(value);
  }
  if (typed?.kind === "timestamp_ltz" && field === "instant") typed.value.instant = String(value);
}

watch(
  () => props.preview,
  () => {
    errorMessage.value = null;
    if (!props.preview) return;
    const selected = candidates.value.findIndex((candidate) => signatureKey(candidate) === store.workspaceParameters.selected);
    drafts.value = candidates.value.map((candidate) => {
      const key = signatureKey(candidate);
      const previous = store.workspaceParameters.drafts[key];
      const params = candidate.parameters.map((argument, index) => {
        const initial = parameterDraft(argument, candidate.signature);
        const saved = previous?.[index];
        if (!saved) return initial;
        const draft = JSON.parse(JSON.stringify(saved)) as PlDebugParam;
        if (candidate.signature.signatureVersion === 2 && !draft.typedValue && (initial.typedValue?.kind === "record" || initial.typedValue?.kind === "collection" || initial.typedValue?.kind === "object")) return { ...draft, value: null, typedValue: initial.typedValue };
        return draft;
      });
      store.workspaceParameters.drafts[key] = params;
      return store.workspaceParameters.drafts[key]!;
    });
    selectedIndex.value = selected >= 0 ? String(selected) : candidates.value.length === 1 ? "0" : "";
  },
  { immediate: true },
);
watch(selectedIndex, () => {
  if (props.preview) store.workspaceParameters.selected = selected.value ? signatureKey(selected.value) : "";
});

const title = computed(() => {
  const target = anonymous.value ? t("plDebug.launch.anonymousTitle") : props.packageName ? `${props.packageName}.${props.objectName}` : (props.objectName ?? "");
  return `${t("plDebug.start.title")} — ${target}`;
});

const startRequest = computed<PlDebugStartRequest>(() => ({
  schema: props.schema ?? selected.value?.signature.schema ?? null,
  objectType: props.objectType,
  objectName: props.objectName ?? null,
  packageName: props.packageName ?? null,
  source: anonymous.value && anonymousSource.value.ok ? anonymousSource.value.source : null,
  ...(anonymous.value
    ? {}
    : {
        targetSignature: selected.value?.signature,
        ...(selected.value?.signature.signatureVersion === 2 ? { metadataPreparation: "type_only" as const } : {}),
        params: encodeRoutineParameters(editableParams.value, selected.value?.signature.signatureVersion === 2),
      }),
}));
const previewError = computed(() => {
  if (props.loadError) return props.loadError;
  if (props.schema && selected.value?.signature.schema && selected.value.signature.schema !== props.schema) return t("objects.sourceIdentityChanged");
  if (resolvedSourceTarget.value && plDebugSourceDraftState(resolvedSourceTarget.value).dirty) return t("objects.sourceIdentityChanged");
  if (!props.preview || props.loading) return null;
  if (props.preview.capabilities.supported !== true) return String(props.preview.capabilities.reason || t("plDebug.launch.unsupported"));
  if (anonymous.value) return anonymousSource.value.ok ? null : t(anonymousSource.value.reason === "empty" ? "plDebug.launch.anonymousEmpty" : "plDebug.launch.anonymousInvalid");
  if (candidates.value.length === 0) return props.preview.targetPreview?.message || t("plDebug.start.metadataUnavailable");
  if (selected.value?.signature.status !== undefined && selected.value.signature.status !== "VALID") return t("plDebug.launch.invalidObject");
  if (selected.value?.parameterTransport === "not_implemented") return selected.value.message || t("plDebug.start.metadataUnavailable");
  return null;
});
const canStart = computed(() => !starting.value && !store.workspaceProtected && !props.loading && !previewError.value && !!props.preview?.connectionRevision && props.preview.capabilities.supported === true && (anonymous.value || (!!selected.value && editableParams.value.every(compositeComplete))));

async function recoverDebug() {
  if (starting.value) return;
  starting.value = true;
  errorMessage.value = null;
  const connectionId = props.connectionId;
  const database = props.database;
  const fingerprint = JSON.stringify(startRequest.value);
  try {
    const result = await store.recover();
    if (result && !disposed && props.connectionId === connectionId && props.database === database && JSON.stringify(startRequest.value) === fingerprint) {
      emit("recover");
    }
  } catch (caught) {
    errorMessage.value = String(caught);
  } finally {
    starting.value = false;
  }
}

async function prepareNamedStart(request: PlDebugStartRequest, context: { connectionId: string; database: string; revision: string; isCurrent: () => boolean; verifySource?: () => Promise<void> }) {
  const { connectionId, database, revision, isCurrent, verifySource } = context;
  const { objectType, objectName, schema, packageName, targetSignature } = request;
  if (objectType === "ANONYMOUS") return request;
  const unavailable = () => new Error(t("plDebug.compile.preparationUnavailable"));
  const changed = () => new Error(t("objects.sourceIdentityChanged"));
  if ((objectType !== "PROCEDURE" && objectType !== "FUNCTION") || !schema || !objectName || !targetSignature) throw unavailable();
  const target: NonNullable<PlDebugInspectRequest["target"]> = { schema, objectType, objectName, packageName: packageName ?? undefined, metadataPreparation: "debug_compile" };
  const matchesUnit = (unit?: Pick<PlDebugCompilePreview, "schema" | "objectType" | "objectName">) => unit?.schema === schema && unit.objectName === (packageName ?? objectName) && unit.objectType === (packageName ? "PACKAGE BODY" : objectType);
  const checkCurrent = (inspected: PlDebugInspectResult) => {
    if (!isCurrent() || inspected.connectionRevision !== revision) throw changed();
  };
  const inspected = await store.inspectTarget(connectionId, database, target);
  checkCurrent(inspected);
  const preview = inspected.compilePreview;
  if (!preview || !preview.settings) throw unavailable();
  if (!matchesUnit(preview) || (inspected.compileObservation && !matchesUnit(inspected.compileObservation))) throw changed();
  if (inspected.compileObservation?.readback?.status === "INVALID") throw new Error(t("plDebug.launch.invalidObject"));
  if (preview.settings.state === "ready") return request;

  const unobservable = preview.settings.state === "unknown" && store.workspaceTarget?.databaseType === "oceanbase-oracle";
  if (preview.settings.state !== "requires_compile" && !unobservable) throw unavailable();
  if (!preview.canCompile || preview.state !== "available") throw new Error(t("plDebug.compile.sourceUnavailable"));
  const key = store.workspaceSignatureKey(targetSignature);
  if (!preview.signatures?.some((signature) => store.workspaceSignatureKey(signature) === key)) throw changed();
  if (!hasDebugCompilationObservation(preview)) throw unavailable();
  if (targetSignature.signatureVersion === 2) {
    const current = await store.inspectTarget(connectionId, database, { ...target, metadataPreparation: "type_only" });
    checkCurrent(current);
    const matching = current.targetPreview?.candidates.find((candidate) => store.workspaceSignatureKey(candidate.signature) === key);
    if (!matching || matching.parameterTransport !== "implemented" || JSON.stringify(matching.signature) !== JSON.stringify(targetSignature) || !matchesFrozenDebugCompilationSource(targetSignature, preview)) throw changed();
  }

  let receipt = store.compilationReceipt;
  if (unobservable && receipt?.connectionId === connectionId && receipt.clientSessionId === store.clientSessionId && matchesUnit(receipt.target) && receipt.ddlState === "executed") {
    // A recovered write may be reused only with its original frozen source and the current observation.
    if (compilationAnchor?.operationId !== receipt.operationId || compilationAnchor.revision !== revision || compilationAnchor.database !== database || !confirmedDebugCompilation(receipt, compilationAnchor.preview, preview)) throw unavailable();
  } else {
    const previousOperation = store.compilationRef?.operationId;
    try {
      receipt = (await store.compileDebug({ connectionId, database, target, preview, expectedConnectionRevision: revision, confirmed: true }, isCurrent, verifySource)) ?? null;
    } finally {
      const reference = store.compilationRef;
      if (reference && reference.operationId !== previousOperation && reference.connectionId === connectionId && reference.clientSessionId === store.clientSessionId) {
        compilationAnchor = { operationId: reference.operationId, revision, database, preview };
      }
    }
    if (!receipt) return;
    const operationId = receipt.operationId;
    const deadline = performance.now() + 65_000;
    while ((!receipt.finished || (receipt.releaseState !== "released" && receipt.ddlState !== "unknown")) && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!isCurrent() || store.compilationRef?.operationId !== operationId) throw changed();
      const original = await store.recoverCompilation();
      if (!original || original.operationId !== operationId) throw changed();
      receipt = original;
    }
    if (!isCurrent()) throw changed();
    if (!receipt.finished || receipt.releaseState !== "released" || receipt.ddlState === "unknown") throw new Error(t("plDebug.compile.releasePending"));
    const readback = receipt.result?.readback as NonNullable<PlDebugInspectResult["compileObservation"]>["readback"];
    if (!receipt.dispatched || receipt.ddlState !== "executed" || receipt.error || receipt.cleanupError || !matchesUnit(receipt.target) || readback?.status !== "VALID") throw unavailable();
    if (!unobservable && readback.settings?.state !== "ready") throw unavailable();
    const observed = await store.inspectTarget(connectionId, database, target);
    checkCurrent(observed);
    if (!observed.compilePreview || !confirmedDebugCompilation(receipt, preview, observed.compilePreview) || (!unobservable && observed.compilePreview.settings?.state !== "ready")) throw unavailable();
  }

  const refreshed = await store.inspectTarget(connectionId, database, { ...target, metadataPreparation: request.metadataPreparation });
  checkCurrent(refreshed);
  const next = refreshed.targetPreview?.candidates.find((candidate) => store.workspaceSignatureKey(candidate.signature) === key);
  if (
    !next ||
    next.signature.status !== "VALID" ||
    next.parameterTransport !== "implemented" ||
    next.signature.signatureVersion !== targetSignature.signatureVersion ||
    JSON.stringify([next.signature.typeBindings, next.signature.typeGraph?.nodes, next.signature.targetVersion?.source]) !== JSON.stringify([targetSignature.typeBindings, targetSignature.typeGraph?.nodes, targetSignature.targetVersion?.source])
  )
    throw changed();
  return { ...request, targetSignature: next.signature };
}

async function startDebug() {
  if (!canStart.value) return;
  starting.value = true;
  errorMessage.value = null;
  try {
    const request = JSON.parse(JSON.stringify(startRequest.value)) as PlDebugStartRequest;
    const connectionId = props.connectionId;
    const database = props.database;
    const revision = props.preview!.connectionRevision;
    const fingerprint = JSON.stringify(request);
    const workspace = store.workspaceTarget;
    const workspaceIntentRevision = store.workspaceIntentRevision;
    const owner = store.clientSessionId;
    const connectionRevision = connections.connectionStateRevision(connectionId);
    const sourceTarget = resolvedSourceTarget.value;
    const source = sourceTarget && bindPlDebugSourceDraft(sourceTarget, () => t("objects.sourceIdentityChanged"));
    const isCurrent = () =>
      !disposed &&
      store.workspaceTarget === workspace &&
      store.workspaceIntentRevision === workspaceIntentRevision &&
      store.clientSessionId === owner &&
      props.connectionId === connectionId &&
      props.database === database &&
      props.preview?.connectionRevision === revision &&
      props.connectionRevision === connectionRevision &&
      connections.connectionStateRevision(connectionId) === connectionRevision &&
      JSON.stringify(startRequest.value) === fingerprint &&
      (!source || source.isCurrent());
    if (!isCurrent()) return;
    const confirmed = await prepareNamedStart(request, { connectionId, database, revision, isCurrent, verifySource: source?.verifySource });
    if (!confirmed || !isCurrent()) return;
    const result = await store.start(connectionId, database, confirmed, { riskAccepted: true, expectedConnectionRevision: revision, isCurrent, verifySource: source?.verifySource });
    if (!disposed && store.workspaceTarget === workspace) emit("started", result.debugId ?? "");
  } catch (caught) {
    errorMessage.value = String(caught);
  } finally {
    starting.value = false;
  }
}
</script>

<template>
  <section class="space-y-3 p-3" :aria-label="title">
    <div class="flex items-center gap-2">
      <select v-if="!anonymous" v-model="selectedIndex" class="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm" :disabled="starting || loading" :aria-label="t('plDebug.start.signature')">
        <option value="" disabled>{{ t("plDebug.start.chooseSignature") }}</option>
        <option v-for="(candidate, index) in candidates" :key="`${candidate.signature.objectId}:${candidate.signature.subprogramId}`" :value="String(index)">
          {{ candidate.signature.schema }}.{{ candidate.signature.packageName ? `${candidate.signature.packageName}.` : "" }}{{ candidate.signature.objectName }}({{ candidate.parameters.map((param) => `${param.name} ${param.mode} ${argumentType(candidate.signature, param)}`).join(", ") }})
        </option>
      </select>
      <Button variant="outline" size="sm" :disabled="starting || loading" @click="emit('refresh')">{{ t("plDebug.start.refresh") }}</Button>
      <Button v-if="allowTypePreparation && selected?.signature.signatureVersion !== 2" variant="outline" size="sm" :disabled="starting || loading" @click="emit('prepareTypes')">{{ t("plDebug.start.prepareTypes") }}</Button>
    </div>
    <p v-if="selected?.returnValue" class="text-sm">
      {{ t("plDebug.start.returnType") }}: <span class="break-all font-mono">{{ argumentType(selected.signature, selected.returnValue) }}</span>
    </p>
    <div class="max-h-80 overflow-auto">
      <table class="w-full table-fixed text-xs">
        <thead class="text-left text-muted-foreground">
          <tr>
            <th class="w-20 px-2 py-1 font-normal">{{ t("plDebug.params.name") }}</th>
            <th class="w-16 px-2 py-1 font-normal">{{ t("plDebug.params.mode") }}</th>
            <th class="w-28 px-2 py-1 font-normal">{{ t("plDebug.params.type") }}</th>
            <th class="px-2 py-1 font-normal">{{ t("plDebug.params.value") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(param, index) in editableParams" :key="`${param.name}-${index}`" class="border-t">
            <td class="break-all px-2 py-1 align-top font-mono">{{ param.name }}</td>
            <td class="whitespace-nowrap px-2 py-1 align-top">{{ param.mode }}</td>
            <td class="max-w-36 px-2 py-1 align-top font-mono" :class="shapeFor(index) ? 'min-w-28 break-words' : ''" :title="selected ? argumentType(selected.signature, selected.parameters[index]!) : param.type">{{ shapeFor(index)?.reference?.typeName ?? param.type }}</td>
            <td class="min-w-0 px-2 py-1">
              <div v-if="param.mode !== 'OUT'" class="flex flex-wrap gap-1">
                <select v-if="!shapeFor(index) || selected?.parameters[index]?.defaulted === 'Y'" v-model="param.inputState" class="h-8 rounded-md border bg-background px-1 text-sm" :disabled="starting" :aria-label="`${param.name}: ${t('plDebug.start.inputState')}`">
                  <option value="value">{{ t("plDebug.start.textValue") }}</option>
                  <option v-if="!shapeFor(index)" value="null">SQL NULL</option>
                  <option v-if="selected?.parameters[index]?.defaulted === 'Y'" value="default">{{ t("plDebug.start.defaultValue") }}</option>
                </select>
                <code v-if="param.inputState === 'default' && selected?.parameters[index]?.defaultExpression" class="min-w-0 self-center whitespace-pre-wrap break-all font-mono text-sm">{{ selected.parameters[index]?.defaultExpression }}</code>
                <div v-if="param.inputState === 'value' && shapeFor(index) && selected && (param.typedValue?.kind === 'record' || param.typedValue?.kind === 'collection' || param.typedValue?.kind === 'object')" class="min-w-0 basis-full space-y-2 py-1">
                  <PlDebugCompositeEditor :model-value="param.typedValue" :signature="selected.signature" :shape="shapeFor(index)!" :label="param.name" :disabled="starting" @update:model-value="updateCompositeParam(param, $event)" />
                  <p v-if="!compositeComplete(param, index)" role="alert" class="text-sm text-destructive">{{ t("plDebug.start.compositeInvalid") }}</p>
                </div>
                <div v-else-if="param.inputState === 'value' && param.typedValue?.kind === 'timestamp_tz'" class="flex min-w-0 flex-1 flex-wrap gap-2">
                  <label class="min-w-48 flex-1 text-muted-foreground"
                    >{{ t("plDebug.start.localTime")
                    }}<Input :model-value="param.typedValue.value.local" class="mt-1 h-8 font-mono text-sm" :disabled="starting" :aria-label="`${param.name}: local`" placeholder="YYYY-MM-DDTHH:mm:ss.fffffffff" @update:model-value="updateTimezoneParam(param, 'local', $event)"
                  /></label>
                  <label class="w-24 text-muted-foreground"
                    >{{ t("plDebug.start.utcOffset") }}<Input :model-value="param.typedValue.value.offset" class="mt-1 h-8 font-mono text-sm" :disabled="starting" :aria-label="`${param.name}: offset`" placeholder="+00:00" @update:model-value="updateTimezoneParam(param, 'offset', $event)"
                  /></label>
                  <label class="min-w-40 flex-1 text-muted-foreground"
                    >{{ t("plDebug.start.optionalRegion")
                    }}<Input :model-value="param.typedValue.value.region ?? ''" class="mt-1 h-8 font-mono text-sm" :disabled="starting" :aria-label="`${param.name}: region`" placeholder="America/New_York" @update:model-value="updateTimezoneParam(param, 'region', $event)"
                  /></label>
                </div>
                <Input
                  v-else-if="param.inputState === 'value' && param.typedValue?.kind === 'timestamp_ltz'"
                  :model-value="param.typedValue.value.instant"
                  class="h-8 min-w-48 flex-1 font-mono text-sm"
                  :disabled="starting"
                  :aria-label="`${param.name}: instant`"
                  placeholder="YYYY-MM-DDTHH:mm:ss.fffffffffZ"
                  @update:model-value="updateTimezoneParam(param, 'instant', $event)"
                />
                <select v-else-if="param.inputState === 'value' && param.type === 'PL/SQL BOOLEAN'" v-model="param.value" class="h-8 rounded-md border bg-background px-2 font-mono text-sm" :disabled="starting" :aria-label="param.name">
                  <option value="false">false</option>
                  <option value="true">true</option>
                </select>
                <label v-else-if="param.inputState === 'value' && (param.type === 'CLOB' || param.type === 'NCLOB' || param.type === 'BLOB' || param.type === 'RAW')" class="min-w-48 flex-1">
                  <span v-if="param.type === 'BLOB' || param.type === 'RAW'" class="text-muted-foreground">Base64</span>
                  <textarea
                    :value="param.value ?? ''"
                    rows="3"
                    class="w-full resize-y rounded-md border bg-background px-2 py-1 font-mono text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    :disabled="starting"
                    :aria-label="param.type === 'BLOB' || param.type === 'RAW' ? `${param.name}: Base64` : param.name"
                    spellcheck="false"
                    autocapitalize="off"
                    @input="param.value = ($event.target as HTMLTextAreaElement).value"
                  />
                </label>
                <Input
                  v-else-if="param.inputState === 'value'"
                  :model-value="param.value ?? ''"
                  class="h-8 min-w-24 flex-1 font-mono text-sm"
                  :disabled="starting"
                  :aria-label="param.name"
                  :placeholder="
                    param.type === 'BINARY_FLOAT' ? 'IEEE 754 hex: 3F800000' : param.type === 'BINARY_DOUBLE' ? 'IEEE 754 hex: 3FF0000000000000' : param.type === 'DATE' ? 'YYYY-MM-DDTHH:mm:ss' : param.type === 'TIMESTAMP' ? 'YYYY-MM-DDTHH:mm:ss.fffffffff' : t('plDebug.params.valuePlaceholder')
                  "
                  @update:model-value="param.value = String($event)"
                />
              </div>
              <span v-else class="text-muted-foreground">OUT</span>
            </td>
          </tr>
          <tr v-if="loading && editableParams.length === 0">
            <td colspan="4" class="px-2 py-3 text-center text-muted-foreground"><Loader2 class="mr-1 inline h-3 w-3 animate-spin" />{{ t("plDebug.launch.loading") }}</td>
          </tr>
          <tr v-else-if="editableParams.length === 0 && (anonymous || selected)">
            <td colspan="4" class="px-2 py-3 text-center text-muted-foreground">{{ t("plDebug.params.empty") }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="previewError" role="alert" class="text-sm text-destructive">{{ previewError }}</p>
    <slot name="compilation" :starting="starting" />
    <p v-if="selected?.signature.typeBindings?.length" class="text-sm text-muted-foreground">{{ t("plDebug.start.compositeInitializerWarning") }}</p>
    <p class="text-xs text-muted-foreground">{{ t("plDebug.start.executionHelp") }}</p>
    <p v-if="!anonymous" class="text-xs text-muted-foreground">{{ t("plDebug.compile.onStart") }}</p>
    <p v-if="errorMessage" class="text-xs text-destructive">{{ errorMessage }}</p>
    <div class="flex items-center justify-end gap-2">
      <Button v-if="store.recoveryRequired || store.pendingStart" variant="outline" :disabled="starting" @click="recoverDebug">{{ t("plDebug.start.recover") }}</Button>
      <Button :disabled="!canStart" @click="startDebug">
        <Loader2 v-if="starting" class="mr-1 h-4 w-4 animate-spin" />
        {{ t("plDebug.start.confirm") }}
      </Button>
    </div>
  </section>
</template>
