<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { CircleHelp, Loader2 } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { loadOraclePackageProcedureParameters, loadRoutineParameters, type OraclePackageProcedureTarget } from "@/lib/table/routineParameters";
import { acceptsRoutineInput, buildProcedureExecutionSqlFromValues, type RoutineParameter, type RoutineParameterValue } from "@/lib/table/routineExecutionSql";
import type { DatabaseType } from "@/types/database";

const { t } = useI18n();

const open = defineModel<boolean>("open", { default: false });

const props = defineProps<{
  connectionId: string;
  database: string;
  databaseType?: DatabaseType;
  schema?: string;
  routineName: string;
  routineSignature?: string;
  packageProcedure?: OraclePackageProcedureTarget;
}>();

const emit = defineEmits<{
  execute: [sql: string];
  openSql: [sql: string];
}>();

const loading = ref(false);
const loadError = ref(false);
const packageError = ref<"notCallable" | "overloaded">();
const parameters = ref<RoutineParameterValue[]>([]);
const sqlDraft = ref("");
const manualSqlDirty = ref(false);
let loadToken = 0;

const isGaussFamily = computed(() => props.databaseType === "gaussdb" || props.databaseType === "opengauss");
const canEditSql = computed(() => {
  if (props.packageProcedure) return !loading.value && !loadError.value && !packageError.value;
  return !isGaussFamily.value || !loading.value;
});
const generatedSql = computed(() => {
  if (!canEditSql.value || (isGaussFamily.value && loadError.value)) return "";
  return buildProcedureExecutionSqlFromValues({
    databaseType: props.databaseType,
    schema: props.schema || (isGaussFamily.value ? "public" : undefined),
    packageName: props.packageProcedure?.packageName,
    routineName: props.routineName,
    parameters: parameters.value,
  });
});
const qualifiedName = computed(() => [props.schema, props.packageProcedure?.packageName, props.routineName].filter(Boolean).join("."));
const canSubmit = computed(() => canEditSql.value && !!sqlDraft.value.trim());

const loadErrorMessage = computed(() => {
  if (packageError.value === "overloaded") return t("objects.packageProcedureOverloaded");
  if (packageError.value === "notCallable") return t("objects.packageProcedureNotCallable");
  return t(props.packageProcedure ? "objects.packageProcedureMetadataUnavailable" : "contextMenu.procedureParametersUnavailable");
});

const inputParameterCount = computed(() => parameters.value.filter(acceptsRoutineInput).length);
const outputParameterCount = computed(() => parameters.value.filter((parameter) => parameter.mode === "OUT" || ((props.packageProcedure || props.databaseType === "xugu" || isGaussFamily.value) && parameter.mode === "INOUT")).length);
const isXugu = computed(() => props.databaseType === "xugu");

watch(
  () => [open.value, props.connectionId, props.database, props.databaseType, props.schema, props.routineName, props.routineSignature, props.packageProcedure] as const,
  ([isOpen]) => {
    if (!isOpen || !props.connectionId || !props.database || !props.routineName) {
      loadToken += 1;
      return;
    }
    void refreshParameters();
  },
  { immediate: true },
);

watch(
  generatedSql,
  (sql) => {
    if (!manualSqlDirty.value) sqlDraft.value = sql;
  },
  { immediate: true },
);

async function refreshParameters() {
  const token = ++loadToken;
  loading.value = true;
  loadError.value = false;
  packageError.value = undefined;
  parameters.value = [];
  manualSqlDirty.value = false;
  sqlDraft.value = generatedSql.value;
  try {
    const options = {
      connectionId: props.connectionId,
      database: props.database,
      databaseType: props.databaseType,
      schema: props.schema,
      routineName: props.routineName,
      routineSignature: props.routineSignature,
    };
    const result = props.packageProcedure ? await loadOraclePackageProcedureParameters(props.packageProcedure) : { parameters: await loadRoutineParameters(options) };
    if (token !== loadToken) return;
    if ("unavailable" in result) {
      packageError.value = result.unavailable;
      return;
    }
    parameters.value = result.parameters.map((parameter) => ({
      ...parameter,
      value: "",
      useNull: false,
      useDefault: canOmitDefault(parameter, result.parameters),
    }));
  } catch {
    if (token !== loadToken) return;
    loadError.value = true;
  } finally {
    if (token === loadToken) {
      loading.value = false;
      sqlDraft.value = generatedSql.value;
    }
  }
}

function onSqlInput(event: Event) {
  manualSqlDirty.value = true;
  sqlDraft.value = (event.target as HTMLTextAreaElement).value;
}

function resetSqlPreview() {
  manualSqlDirty.value = false;
  sqlDraft.value = generatedSql.value;
}

function close() {
  open.value = false;
}

function openSql() {
  const sql = sqlDraft.value.trim();
  if (!canSubmit.value) return;
  close();
  emit("openSql", sql);
}

function execute() {
  const sql = sqlDraft.value.trim();
  if (!canSubmit.value) return;
  close();
  emit("execute", sql);
}

function canEditParameter(parameter: RoutineParameterValue): boolean {
  return acceptsRoutineInput(parameter);
}

function canOmitDefault(parameter: RoutineParameter, allParameters: readonly RoutineParameter[] = parameters.value): boolean {
  return !!parameter.hasDefault && (!isGaussFamily.value || !allParameters.some((later) => later.ordinal > parameter.ordinal && later.isUnnamed));
}

function displayParameterDefault(parameter: RoutineParameterValue): string {
  if (!parameter.hasDefault) return "-";
  return parameter.defaultValue?.trim() || "DEFAULT";
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[86vh] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[780px]">
      <DialogHeader>
        <DialogTitle>{{ t("contextMenu.confirmExecuteProcedureTitle") }}</DialogTitle>
      </DialogHeader>

      <div class="grid max-h-[calc(86vh-8rem)] gap-4 overflow-y-auto pr-1">
        <div class="flex min-w-0 items-start justify-between gap-3">
          <div class="min-w-0 space-y-1">
            <p class="truncate text-sm text-muted-foreground">
              {{ t("contextMenu.confirmExecuteProcedureMessage", { name: props.routineName }) }}
            </p>
            <p class="truncate font-mono text-xs text-muted-foreground">
              {{ qualifiedName }}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <Badge v-if="inputParameterCount" variant="outline">
              {{ t("contextMenu.inputParameters", { count: inputParameterCount }) }}
            </Badge>
            <Badge v-if="outputParameterCount" variant="outline">
              {{ t("contextMenu.outputParameters", { count: outputParameterCount }) }}
            </Badge>
          </div>
        </div>

        <div v-if="loading" class="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          {{ t("contextMenu.loadingProcedureParameters") }}
        </div>

        <div v-else-if="parameters.length" class="overflow-x-auto rounded-md border bg-background">
          <div :class="isXugu ? 'min-w-[720px]' : 'min-w-[650px]'">
            <div
              class="grid border-b bg-muted px-3 py-2 text-xs font-medium text-muted-foreground"
              :class="isXugu ? 'grid-cols-[minmax(120px,1.2fr)_minmax(96px,1fr)_72px_minmax(150px,1.4fr)_56px_minmax(130px,1.1fr)]' : 'grid-cols-[minmax(120px,1.2fr)_minmax(96px,1fr)_72px_minmax(160px,1.5fr)_64px_86px]'"
            >
              <div>{{ t("contextMenu.parameterName") }}</div>
              <div>{{ t("contextMenu.parameterType") }}</div>
              <div>{{ t("contextMenu.parameterMode") }}</div>
              <div>{{ t("contextMenu.parameterValue") }}</div>
              <div>{{ t("contextMenu.parameterNull") }}</div>
              <div class="flex items-center gap-1">
                {{ t("contextMenu.parameterDefault") }}
                <LightTooltip :text="t('contextMenu.parameterDefaultHint')" side="top" :delay="150">
                  <button type="button" class="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground" :aria-label="t('contextMenu.parameterDefaultHint')">
                    <CircleHelp class="h-3.5 w-3.5" />
                  </button>
                </LightTooltip>
              </div>
            </div>
            <div
              v-for="parameter in parameters"
              :key="`${parameter.ordinal}:${parameter.name}`"
              class="grid items-center gap-2 border-b px-3 py-2 text-sm last:border-b-0"
              :class="isXugu ? 'grid-cols-[minmax(120px,1.2fr)_minmax(96px,1fr)_72px_minmax(150px,1.4fr)_56px_minmax(130px,1.1fr)]' : 'grid-cols-[minmax(120px,1.2fr)_minmax(96px,1fr)_72px_minmax(160px,1.5fr)_64px_86px]'"
            >
              <div class="min-w-0 truncate font-medium">{{ parameter.name }}</div>
              <div class="min-w-0 truncate text-muted-foreground">{{ parameter.dataType || "-" }}</div>
              <div class="text-xs text-muted-foreground">{{ parameter.mode }}</div>
              <Input
                v-model="parameter.value"
                class="h-8 bg-background font-mono text-xs"
                :disabled="!canEditParameter(parameter) || parameter.useNull || parameter.useDefault"
                :placeholder="canEditParameter(parameter) ? (isGaussFamily && parameter.dataType.endsWith('[]') ? '{…}' : t('contextMenu.parameterValuePlaceholder')) : t('contextMenu.outputOnly')"
              />
              <input type="checkbox" class="h-4 w-4 accent-primary" :checked="!!parameter.useNull" :disabled="!canEditParameter(parameter) || parameter.useDefault" @change="(event: Event) => (parameter.useNull = (event.target as HTMLInputElement).checked)" />
              <label v-if="isXugu" class="flex min-w-0 items-center gap-2" :title="displayParameterDefault(parameter)">
                <input
                  type="checkbox"
                  class="h-4 w-4 shrink-0 accent-primary"
                  :checked="!!parameter.useDefault"
                  :disabled="!canEditParameter(parameter) || !canOmitDefault(parameter) || parameter.useNull"
                  @change="(event: Event) => (parameter.useDefault = (event.target as HTMLInputElement).checked)"
                />
                <span class="truncate font-mono text-xs text-muted-foreground">{{ displayParameterDefault(parameter) }}</span>
              </label>
              <input v-else type="checkbox" class="h-4 w-4 accent-primary" :checked="!!parameter.useDefault" :disabled="!canEditParameter(parameter) || !canOmitDefault(parameter) || parameter.useNull" @change="(event: Event) => (parameter.useDefault = (event.target as HTMLInputElement).checked)" />
            </div>
          </div>
        </div>

        <p v-else-if="loadError || packageError" class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {{ loadErrorMessage }}
        </p>

        <p v-else class="rounded-md border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
          {{ t("contextMenu.noProcedureParameters") }}
        </p>

        <div v-if="canEditSql" class="grid gap-2">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-medium text-muted-foreground">{{ t("contextMenu.sqlPreview") }}</div>
            <Button v-if="manualSqlDirty" variant="ghost" size="sm" class="h-7 px-2 text-xs" @click="resetSqlPreview">
              {{ t("contextMenu.resetSqlPreview") }}
            </Button>
          </div>
          <textarea :value="sqlDraft" class="min-h-28 w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-xs outline-none transition-colors focus:border-ring focus:ring-1 focus:ring-ring/40" spellcheck="false" @input="onSqlInput"></textarea>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="close">{{ t("dangerDialog.cancel") }}</Button>
        <Button variant="outline" :disabled="!canSubmit" @click="openSql">
          {{ t("contextMenu.openInSqlEditor") }}
        </Button>
        <Button :disabled="!canSubmit" @click="execute">
          {{ t("contextMenu.executeProcedure") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
