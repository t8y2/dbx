<script setup lang="ts">
import { computed, onMounted, reactive, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, ArrowDown, ArrowUp, Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { translateBackendError } from "@/i18n/backend-errors";
import { useToast } from "@/composables/useToast";
import * as api from "@/lib/backend/api";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import {
  buildSqlServerAgentJobScript,
  createSqlServerAgentJobDraft,
  createSqlServerAgentScheduleDraft,
  createSqlServerAgentStepDraft,
  encodeSqlServerAgentSchedule,
  encodeSqlServerAgentStepAction,
  isCaseSensitiveSqlServerCollation,
  moveSqlServerAgentStep,
  SQLSERVER_AGENT_DEFAULT_CATEGORY,
  sqlServerAgentStartStepIndex,
  validateSqlServerAgentJob,
  validateSqlServerAgentSchedule,
  type SqlServerAgentJobIssue,
  type SqlServerAgentScheduleDraft,
  type SqlServerAgentStepAction,
} from "@/lib/sqlserver/sqlServerAgentJobCreate";
import {
  buildSqlServerAgentJobEditScript,
  canEditSqlServerAgentSchedule,
  changedSharedSqlServerAgentSchedules,
  hasMovedSqlServerAgentSteps,
  isSqlServerAgentJobChangedError,
  isSqlServerAgentScheduleChangedError,
  sqlServerAgentJobToDraft,
  validateSqlServerAgentJobEdit,
  type SqlServerAgentJobSource,
} from "@/lib/sqlserver/sqlServerAgentJobEdit";
import { describeSqlServerAgentSchedule, describeSqlServerAgentStepAction, type SqlServerAgentInfo } from "@/lib/sqlserver/sqlServerAgentJobs";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";
import SqlServerAgentScheduleFields from "./SqlServerAgentScheduleFields.vue";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";
import SqlServerFormRow from "./SqlServerFormRow.vue";
import SqlServerPropertyList from "./SqlServerPropertyList.vue";
import SqlServerSelect from "./SqlServerSelect.vue";

/** With a job id the dialog shows that job and saves only what was changed. */
const props = defineProps<{ connection: ConnectionConfig; jobId?: string }>();
const emit = defineEmits<{ close: [] }>();

/** Every login may use master; the script names the msdb procedures in full. */
const DATABASE = "master";
const SUBSYSTEMS = ["TSQL", "CmdExec", "PowerShell"];

// Same look as the Input component.
const textareaClass = "block w-full resize-none rounded-md border border-input bg-transparent px-2.5 py-1.5 text-xs outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";
const stepColumns = "grid w-full grid-cols-[1.5rem_minmax(0,3fr)_5.5rem_minmax(0,3fr)_minmax(0,3fr)] gap-2 px-2.5 py-1.5 text-left";
const scheduleColumns = "grid w-full grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 px-2.5 py-1.5 text-left";

const { t, locale } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const draft = reactive(createSqlServerAgentJobDraft());
const selectedStepKey = ref("");
const selectedScheduleKey = ref("");
const source = shallowRef<SqlServerAgentJobSource>();
const loading = ref(props.jobId !== undefined);
const confirmingShared = ref(false);
const proxies = ref(new Map<number, string>());
const submitting = ref(false);
const error = ref("");
const info = ref<SqlServerAgentInfo>();
const currentLogin = ref("");
const isSysadmin = ref(false);
/** Most servers ignore the case; the server checks the names again. */
const caseSensitiveNames = ref(false);
const databases = ref<string[]>([]);
const categories = ref<string[]>([]);
const today = ref(localDate());

const label = (key: string, values: Record<string, string | number> = {}) => t(`sqlServerAgent.create.${key}`, values);
const pages = computed(() => (["general", "steps", "schedules"] as const).map((id) => ({ id, label: t(`sqlServerAgent.tabs.${id}`) })));
const editing = computed(() => props.jobId !== undefined);
const title = computed(() => (editing.value ? t("sqlServerAgent.manage.properties") : label("title")));
const readOnly = computed(() => editing.value && !source.value?.detail.job.can_edit);
const issues = computed(() => {
  if (readOnly.value) return [];
  return source.value ? validateSqlServerAgentJobEdit(source.value, draft, caseSensitiveNames.value) : validateSqlServerAgentJob(draft, caseSensitiveNames.value);
});
/** Undefined while an existing job is unchanged. */
const script = computed(() => {
  if (readOnly.value) return undefined;
  return source.value ? buildSqlServerAgentJobEditScript(source.value, draft) : buildSqlServerAgentJobScript(draft, currentLogin.value);
});
const sharedChanges = computed(() => (source.value ? changedSharedSqlServerAgentSchedules(source.value, draft) : []));
const stepsMoved = computed(() => hasMovedSqlServerAgentSteps(draft));
const stepIndex = computed(() => draft.steps.findIndex((step) => step.key === selectedStepKey.value));
const step = computed(() => draft.steps[stepIndex.value]);
const scheduleIndex = computed(() => draft.schedules.findIndex((schedule) => schedule.key === selectedScheduleKey.value));
const serviceStopped = computed(() => !editing.value && !!info.value && info.value.service_status !== "running" && info.value.service_status !== "unknown");
const databaseOptions = computed(() => [...new Set([...databases.value, step.value?.database ?? ""])].filter(Boolean).map((name) => ({ value: name, label: name })));
const categoryOptions = computed(() => [{ value: "", label: SQLSERVER_AGENT_DEFAULT_CATEGORY }, ...[...new Set([...categories.value, draft.category])].filter(Boolean).map((name) => ({ value: name, label: name }))]);
const subsystemOptions = computed(() => {
  const options = SUBSYSTEMS.map((value) => ({ value, label: label(`subsystems.${value}`) }));
  const current = step.value?.subsystem;
  return current && !SUBSYSTEMS.includes(current) ? [...options, { value: current, label: current }] : options;
});
const originalStep = computed(() => source.value?.detail.steps.find((item) => item.step_id === step.value?.stepId));
const commandFixed = computed(() => !!originalStep.value && !SUBSYSTEMS.includes(originalStep.value.subsystem));
/** What the form cannot change, so that nobody assumes it is gone. */
const keptStepSettings = computed(() => {
  const original = originalStep.value;
  if (!original) return [];
  const edit = (key: string) => t(`sqlServerAgent.edit.${key}`);
  const logging = [original.flags & 2 && "appendFile", original.flags & (4 | 32) && "stepHistory", original.flags & (8 | 16) && "logTable"].filter((key): key is string => !!key);
  return [
    { key: "runAs", label: t("sqlServerAgent.fields.runAs"), value: original.database_user_name },
    { key: "proxy", label: edit("proxy"), value: original.proxy_id === null ? null : (proxies.value.get(original.proxy_id) ?? `#${original.proxy_id}`) },
    { key: "server", label: edit("server"), value: original.server },
    { key: "outputFile", label: edit("outputFile"), value: original.output_file_name },
    { key: "logging", label: edit("logging"), value: logging.map(edit).join(", ") },
    { key: "exitCode", label: edit("exitCode"), value: original.cmdexec_success_code ? String(original.cmdexec_success_code) : null },
  ].filter((item) => item.value);
});
const originalSchedule = computed(() => source.value?.detail.schedules.find((item) => item.schedule_id === draft.schedules[scheduleIndex.value]?.scheduleId));
const scheduleFixed = computed(() => !!originalSchedule.value && !canEditSqlServerAgentSchedule(originalSchedule.value));
const startStepOptions = computed(() => draft.steps.map((item, index) => ({ value: item.key, label: `${index + 1}. ${item.name}`.trimEnd() })));
/** The dialog shows it under every page, because the page with the problem may not be the open one. */
const hint = computed(() => {
  if (issues.value[0]) return issueText(issues.value[0]);
  const job = source.value?.detail.job;
  return job && readOnly.value ? t(`sqlServerAgent.manage.${job.from_master_server ? "fromMaster" : "noPermission"}`) : "";
});
const startStepKey = computed({
  get: () => draft.steps[sqlServerAgentStartStepIndex(draft)]?.key ?? "",
  set: (key) => (draft.startStepKey = key),
});
const lastStepContinues = computed(() => {
  const last = draft.steps[draft.steps.length - 1];
  return last?.onSuccess === "next" || last?.onFailure === "next";
});

function localDate(): string {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

function issueText(issue: SqlServerAgentJobIssue): string {
  const message = label(`issues.${issue.code}`);
  if (issue.position === undefined) return message;
  return label(issue.page === "steps" ? "stepIssue" : "scheduleIssue", { n: issue.position, message });
}

function stepActionText(index: number, outcome: "onSuccess" | "onFailure"): string {
  const { action, stepId } = encodeSqlServerAgentStepAction(draft.steps, index, outcome);
  return action === 4 && stepId === 0 ? label("missingStep") : describeSqlServerAgentStepAction(action, stepId, t);
}

function stepActionOptions(outcome: "onSuccess" | "onFailure"): { value: SqlServerAgentStepAction; label: string }[] {
  const options: { value: SqlServerAgentStepAction; label: string }[] = [
    { value: "next", label: t("sqlServerAgent.actions.nextStep") },
    { value: "quitSuccess", label: t("sqlServerAgent.actions.quitSuccess") },
    { value: "quitFailure", label: t("sqlServerAgent.actions.quitFailure") },
  ];
  draft.steps.forEach((target, index) => {
    if (index !== stepIndex.value) options.push({ value: `goto:${target.key}`, label: `${t("sqlServerAgent.actions.goToStep", { step: index + 1 })} ${target.name}`.trimEnd() });
  });
  const current = step.value?.[outcome];
  if (current && !options.some((option) => option.value === current)) options.push({ value: current, label: label("missingStep") });
  return options;
}

function scheduleSummary(schedule: SqlServerAgentScheduleDraft): string {
  const original = source.value?.detail.schedules.find((item) => item.schedule_id === schedule.scheduleId);
  if (original && !canEditSqlServerAgentSchedule(original)) return describeSqlServerAgentSchedule(original, t, locale.value);
  return validateSqlServerAgentSchedule(schedule).some((code) => code !== "nameRequired") ? "—" : describeSqlServerAgentSchedule(encodeSqlServerAgentSchedule(schedule), t, locale.value);
}

function addStep() {
  const added = createSqlServerAgentStepDraft();
  draft.steps.push(added);
  selectedStepKey.value = added.key;
}

function removeStep() {
  const index = stepIndex.value;
  draft.steps.splice(index, 1);
  selectedStepKey.value = (draft.steps[index] ?? draft.steps[draft.steps.length - 1])?.key ?? "";
}

function moveStep(offset: -1 | 1) {
  draft.steps = moveSqlServerAgentStep(draft.steps, stepIndex.value, offset);
}

function addSchedule() {
  const added = createSqlServerAgentScheduleDraft(today.value);
  draft.schedules.push(added);
  selectedScheduleKey.value = added.key;
}

function removeSchedule() {
  const index = scheduleIndex.value;
  draft.schedules.splice(index, 1);
  selectedScheduleKey.value = (draft.schedules[index] ?? draft.schedules[draft.schedules.length - 1])?.key ?? "";
}

async function readRows(sql: string): Promise<Record<string, unknown>[]> {
  const result = await api.executeQuery(props.connection.id, DATABASE, sql);
  return result.rows.map((row) => Object.fromEntries(result.columns.map((column, index) => [column, row[index]])));
}

/** Only fills the lists and defaults; the form stays usable when the login may not read some of them. */
async function loadChoices() {
  const optional = async (load: () => Promise<void>) => {
    try {
      await load();
    } catch (cause) {
      console.debug("[DBX][sqlserver-agent:create-choices-failed]", cause);
    }
  };
  await optional(async () => {
    info.value = await api.getSqlServerAgentInfo(props.connection.id);
  });
  await optional(async () => {
    const [row] = await readRows("SELECT SUSER_SNAME() AS login_name, IS_SRVROLEMEMBER(N'sysadmin') AS is_sysadmin, CONVERT(char(10), GETDATE(), 120) AS today, CONVERT(nvarchar(128), DATABASEPROPERTYEX(N'msdb', 'Collation')) AS msdb_collation");
    if (!row) return;
    currentLogin.value = String(row.login_name ?? "");
    isSysadmin.value = Number(row.is_sysadmin) === 1;
    caseSensitiveNames.value = isCaseSensitiveSqlServerCollation(String(row.msdb_collation ?? ""));
    today.value = String(row.today ?? today.value);
    if (!editing.value) draft.owner ||= currentLogin.value;
  });
  await optional(async () => {
    databases.value = (await readRows("SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name")).map((row) => String(row.name));
  });
  await optional(async () => {
    categories.value = (await readRows("EXEC msdb.dbo.sp_help_category @class = N'JOB', @type = N'LOCAL'")).map((row) => String(row.name)).filter((name) => name !== SQLSERVER_AGENT_DEFAULT_CATEGORY);
  });
  if (editing.value)
    await optional(async () => {
      proxies.value = new Map((await readRows("SELECT proxy_id, name FROM msdb.dbo.sysproxies")).map((row) => [Number(row.proxy_id), String(row.name)]));
    });
}

function errorText(cause: unknown): string {
  // The number that RAISERROR adds says nothing when the original one is there.
  const message = translateBackendError(t, cause).replace(/( \(\d+\)) \(50000\)/, "$1");
  if (isSqlServerAgentJobChangedError(message)) return t("sqlServerAgent.edit.changedElsewhere");
  if (isSqlServerAgentScheduleChangedError(message)) return t("sqlServerAgent.edit.scheduleChangedElsewhere");
  return message.includes("no longer exists or is not visible") ? t("sqlServerAgent.jobMissing") : message;
}

async function loadJob(jobId: string) {
  try {
    await connectionStore.ensureConnected(props.connection.id);
    const detail = await api.getSqlServerAgentJob(props.connection.id, jobId, 1);
    const original = sqlServerAgentJobToDraft(detail, today.value);
    Object.assign(draft, structuredClone(original));
    selectedStepKey.value = draft.steps[0]?.key ?? "";
    selectedScheduleKey.value = draft.schedules[0]?.key ?? "";
    source.value = { detail, draft: original };
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    loading.value = false;
  }
}

function openScript() {
  if (!script.value) return;
  queryStore.createTab(props.connection.id, DATABASE, title.value, "query", undefined, formatSqlServerCreateScript(script.value), undefined, { forceNew: true });
  emit("close");
}

function requestSubmit() {
  if (sharedChanges.value.length) confirmingShared.value = true;
  else void submit();
}

async function submit() {
  const statements = script.value;
  if (!statements) return;
  submitting.value = true;
  error.value = "";
  try {
    await connectionStore.ensureConnected(props.connection.id);
    const created = await executeSqlServerCreate({
      connection: props.connection,
      database: DATABASE,
      buildScript: () => statements,
      source: title.value,
      scope: "connection",
    });
    if (!created) return;
    const values = { name: draft.name.trim() };
    toast(editing.value ? t("sqlServerAgent.edit.saved", values) : label("created", values), 3000);
    void connectionStore.refreshSqlServerAgentJobs(props.connection.id);
    emit("close");
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    submitting.value = false;
  }
}

onMounted(() => {
  void loadChoices();
  if (props.jobId) void loadJob(props.jobId);
});
</script>

<template>
  <SqlServerCreateDialog open :title="title" :pages="pages" :can-submit="!issues.length && !!script" :read-only="readOnly" :loading="loading" :submitting="submitting" :error="error" :hint="hint" @update:open="(open) => !open && emit('close')" @submit="requestSubmit" @script="openScript">
    <template #general>
      <p v-if="serviceStopped" role="status" data-agent-notice="service" class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        {{ t("sqlServerAgent.serviceNotRunning", { status: t(`sqlServerAgent.serviceStatus.${info?.service_status}`) }) }}
      </p>
      <SqlServerFormRow :label="label('name')" for="agent-job-name">
        <Input id="agent-job-name" v-model="draft.name" class="w-full" maxlength="128" :disabled="readOnly" />
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('sqlServerAgent.fields.owner')" for="agent-job-owner" top>
        <Input id="agent-job-owner" v-model="draft.owner" class="w-full" maxlength="128" :disabled="readOnly || !isSysadmin" />
        <p v-if="currentLogin && !isSysadmin && !readOnly" class="mt-1 text-xs text-muted-foreground">{{ label("ownerFixed") }}</p>
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('sqlServerAgent.fields.category')" for="agent-job-category">
        <SqlServerSelect id="agent-job-category" v-model="draft.category" :options="categoryOptions" :disabled="readOnly" />
      </SqlServerFormRow>
      <SqlServerFormRow :label="t('sqlServerAgent.fields.description')" for="agent-job-description" top>
        <textarea id="agent-job-description" v-model="draft.description" maxlength="512" rows="5" :readonly="readOnly" :class="textareaClass" />
      </SqlServerFormRow>
      <SqlServerFormRow>
        <label class="flex items-center gap-2"><input v-model="draft.enabled" type="checkbox" :disabled="readOnly" class="h-3.5 w-3.5 shrink-0 accent-primary" />{{ t("sqlServerAgent.enabled") }}</label>
      </SqlServerFormRow>
      <SqlServerFormRow v-if="editing"
        ><p class="text-xs text-muted-foreground" data-kept-note>{{ t("sqlServerAgent.edit.jobKept") }}</p></SqlServerFormRow
      >
    </template>

    <template #steps>
      <div v-if="!readOnly" class="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" data-action="add-step" @click="addStep"><Plus />{{ label("new") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="remove-step" :disabled="!step" @click="removeStep"><Trash2 />{{ t("common.delete") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="step-up" :disabled="stepIndex < 1" @click="moveStep(-1)"><ArrowUp />{{ label("moveUp") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="step-down" :disabled="!step || stepIndex === draft.steps.length - 1" @click="moveStep(1)"><ArrowDown />{{ label("moveDown") }}</Button>
      </div>
      <p v-if="stepsMoved" role="status" data-moved-note class="text-xs text-amber-700 dark:text-amber-300">{{ t("sqlServerAgent.edit.moved") }}</p>
      <p v-if="!draft.steps.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSteps") }}</p>
      <template v-else>
        <div class="max-h-36 overflow-y-auto rounded-md border text-xs">
          <div class="sticky top-0 border-b bg-muted text-muted-foreground" :class="stepColumns">
            <span />
            <span class="truncate">{{ label("stepName") }}</span>
            <span class="truncate">{{ t("sqlServerAgent.fields.subsystem") }}</span>
            <span class="truncate">{{ t("sqlServerAgent.fields.onSuccess") }}</span>
            <span class="truncate">{{ t("sqlServerAgent.fields.onFailure") }}</span>
          </div>
          <button v-for="(item, index) in draft.steps" :key="item.key" type="button" data-step-row class="border-b last:border-b-0 hover:bg-accent" :class="[stepColumns, { 'bg-accent': item.key === selectedStepKey }]" :aria-pressed="item.key === selectedStepKey" @click="selectedStepKey = item.key">
            <span>{{ index + 1 }}</span>
            <span class="truncate" :title="item.name">{{ item.name || "—" }}</span>
            <span class="truncate">{{ item.subsystem }}</span>
            <span class="truncate" :title="stepActionText(index, 'onSuccess')">{{ stepActionText(index, "onSuccess") }}</span>
            <span class="truncate" :title="stepActionText(index, 'onFailure')">{{ stepActionText(index, "onFailure") }}</span>
          </button>
        </div>
        <SqlServerFormRow :label="t('sqlServerAgent.startStep')" for="agent-start-step" top>
          <SqlServerSelect id="agent-start-step" v-model="startStepKey" :options="startStepOptions" :disabled="readOnly" data-field="start-step" />
          <p v-if="lastStepContinues && !readOnly" class="mt-1 text-xs text-muted-foreground" data-last-step-note>{{ label("lastStepNote") }}</p>
        </SqlServerFormRow>
      </template>
      <div v-if="step" :key="step.key" class="space-y-3 border-t pt-3">
        <SqlServerFormRow :label="label('stepName')" for="agent-step-name">
          <Input id="agent-step-name" v-model="step.name" class="w-full" maxlength="128" :disabled="readOnly" />
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerAgent.fields.subsystem')" for="agent-step-type" top>
          <SqlServerSelect id="agent-step-type" v-model="step.subsystem" :options="subsystemOptions" :disabled="readOnly || !!originalStep" />
          <p v-if="originalStep && !readOnly" class="mt-1 text-xs text-muted-foreground">{{ t("sqlServerAgent.edit.typeFixed") }}</p>
        </SqlServerFormRow>
        <SqlServerFormRow v-if="step.subsystem === 'TSQL'" :label="t('sqlServerAgent.fields.database')" for="agent-step-database">
          <SqlServerSelect id="agent-step-database" v-model="step.database" :options="databaseOptions" :disabled="readOnly" />
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerAgent.fields.command')" for="agent-step-command" top>
          <textarea id="agent-step-command" v-model="step.command" rows="6" spellcheck="false" class="font-mono" :class="textareaClass" :readonly="readOnly || commandFixed" />
          <p v-if="commandFixed && !readOnly" class="mt-1 text-xs text-muted-foreground" data-command-fixed>{{ t("sqlServerAgent.edit.commandFixed") }}</p>
        </SqlServerFormRow>
        <SqlServerFormRow v-for="outcome in ['onSuccess', 'onFailure'] as const" :key="outcome" :label="t(`sqlServerAgent.fields.${outcome}`)" :for="`agent-step-${outcome}`">
          <SqlServerSelect :id="`agent-step-${outcome}`" v-model="step[outcome]" :options="stepActionOptions(outcome)" :disabled="readOnly" />
        </SqlServerFormRow>
        <SqlServerFormRow :label="t('sqlServerAgent.fields.retries')" for="agent-step-retries">
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Input id="agent-step-retries" v-model="step.retryAttempts" type="number" min="0" class="w-20" :disabled="readOnly" />
            <label class="flex items-center gap-2">{{ label("retryInterval") }}<Input v-model="step.retryInterval" type="number" min="0" class="w-20" :disabled="readOnly" data-field="retry-interval" /></label>
          </div>
        </SqlServerFormRow>
        <div v-if="keptStepSettings.length" class="space-y-2" data-kept-settings>
          <p class="text-xs text-muted-foreground">{{ t("sqlServerAgent.edit.stepKept") }}</p>
          <SqlServerPropertyList :items="keptStepSettings" plain />
        </div>
      </div>
    </template>

    <template #schedules>
      <div v-if="!readOnly" class="flex gap-2">
        <Button type="button" size="sm" variant="outline" data-action="add-schedule" @click="addSchedule"><Plus />{{ label("new") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="remove-schedule" :disabled="scheduleIndex < 0" @click="removeSchedule"><Trash2 />{{ t("common.delete") }}</Button>
      </div>
      <p v-if="!draft.schedules.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSchedules") }}</p>
      <div v-else class="max-h-36 overflow-y-auto rounded-md border text-xs">
        <div class="sticky top-0 border-b bg-muted text-muted-foreground" :class="scheduleColumns">
          <span class="truncate">{{ label("name") }}</span>
          <span class="truncate">{{ label("summary") }}</span>
        </div>
        <button
          v-for="item in draft.schedules"
          :key="item.key"
          type="button"
          data-schedule-row
          class="border-b last:border-b-0 hover:bg-accent"
          :class="[scheduleColumns, { 'bg-accent': item.key === selectedScheduleKey, 'text-muted-foreground': !item.enabled }]"
          :aria-pressed="item.key === selectedScheduleKey"
          @click="selectedScheduleKey = item.key"
        >
          <span class="truncate" :title="item.name">{{ item.name || "—" }}</span>
          <span class="truncate" :title="scheduleSummary(item)">{{ scheduleSummary(item) }}</span>
        </button>
      </div>
      <p v-if="originalSchedule && originalSchedule.job_count > 1" role="status" data-shared-note class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />{{ t("sqlServerAgent.edit.shared", { count: originalSchedule.job_count - 1 }) }}
      </p>
      <p v-if="scheduleFixed" class="text-xs text-muted-foreground" data-schedule-fixed>{{ t("sqlServerAgent.edit.scheduleFixed") }}</p>
      <SqlServerAgentScheduleFields v-else-if="draft.schedules[scheduleIndex]" :key="selectedScheduleKey" v-model="draft.schedules[scheduleIndex]!" :disabled="readOnly" class="border-t pt-3" />
    </template>
  </SqlServerCreateDialog>
  <DangerConfirmDialog v-model:open="confirmingShared" :title="t('sqlServerAgent.edit.sharedTitle')" :message="t('sqlServerAgent.edit.sharedConfirm', { names: sharedChanges.join(', ') })" :confirm-label="t('common.confirm')" @confirm="submit" />
</template>
