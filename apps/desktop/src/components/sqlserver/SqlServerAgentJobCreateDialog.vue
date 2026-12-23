<script setup lang="ts">
import { computed, h, onMounted, reactive, ref } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, ArrowDown, ArrowUp, Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
  moveSqlServerAgentStep,
  sqlServerAgentStartStepIndex,
  validateSqlServerAgentJob,
  validateSqlServerAgentSchedule,
  type SqlServerAgentJobIssue,
  type SqlServerAgentScheduleDraft,
  type SqlServerAgentStepAction,
} from "@/lib/sqlserver/sqlServerAgentJobCreate";
import { describeSqlServerAgentSchedule, describeSqlServerAgentStepAction, type SqlServerAgentInfo } from "@/lib/sqlserver/sqlServerAgentJobs";
import { formatSqlServerCreateScript } from "@/lib/sqlserver/sqlServerCreateScript";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";
import SqlServerAgentScheduleFields from "./SqlServerAgentScheduleFields.vue";
import SqlServerCreateDialog from "./SqlServerCreateDialog.vue";

const props = defineProps<{ connection: ConnectionConfig }>();
const emit = defineEmits<{ close: [] }>();

/** Every login may use master; the script names the msdb procedures in full. */
const DATABASE = "master";
const DEFAULT_CATEGORY = "[Uncategorized (Local)]";
const subsystems = ["TSQL", "CmdExec", "PowerShell"] as const;
const selectClass = "h-8 w-full min-w-0 rounded-md border bg-background px-2 text-sm disabled:opacity-50";

const { t, locale } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const draft = reactive(createSqlServerAgentJobDraft());
const selectedStepKey = ref("");
const selectedScheduleKey = ref("");
const submitting = ref(false);
const error = ref("");
const info = ref<SqlServerAgentInfo>();
const currentLogin = ref("");
const isSysadmin = ref(false);
const databases = ref<string[]>([]);
const categories = ref<string[]>([]);
const today = ref(localDate());

const label = (key: string, values: Record<string, string | number> = {}) => t(`sqlServerAgent.create.${key}`, values);
const pages = computed(() => (["general", "steps", "schedules"] as const).map((id) => ({ id, label: t(`sqlServerAgent.tabs.${id}`) })));
const issues = computed(() => validateSqlServerAgentJob(draft));
const stepIndex = computed(() => draft.steps.findIndex((step) => step.key === selectedStepKey.value));
const step = computed(() => draft.steps[stepIndex.value]);
const scheduleIndex = computed(() => draft.schedules.findIndex((schedule) => schedule.key === selectedScheduleKey.value));
const serviceStopped = computed(() => !!info.value && info.value.service_status !== "running" && info.value.service_status !== "unknown");
const databaseOptions = computed(() => [...new Set([...databases.value, step.value?.database ?? ""])].filter(Boolean));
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

/** Shown on every page, because the page with the problem may not be the open one. */
function IssueList() {
  if (!issues.value.length) return null;
  return h(
    "ul",
    { class: "space-y-0.5 text-xs text-amber-700 dark:text-amber-300", "data-issues": "" },
    issues.value.map((issue) => h("li", { key: `${issue.page}:${issue.position}:${issue.code}` }, issueText(issue))),
  );
}

function stepActionText(index: number, outcome: "onSuccess" | "onFailure"): string {
  const { action, stepId } = encodeSqlServerAgentStepAction(draft.steps, index, outcome);
  return action === 4 && stepId === 0 ? label("missingStep") : describeSqlServerAgentStepAction(action, stepId, t);
}

function stepActionOptions(outcome: "onSuccess" | "onFailure"): { value: SqlServerAgentStepAction; text: string }[] {
  const options: { value: SqlServerAgentStepAction; text: string }[] = [
    { value: "next", text: t("sqlServerAgent.actions.nextStep") },
    { value: "quitSuccess", text: t("sqlServerAgent.actions.quitSuccess") },
    { value: "quitFailure", text: t("sqlServerAgent.actions.quitFailure") },
  ];
  draft.steps.forEach((target, index) => {
    if (index !== stepIndex.value) options.push({ value: `goto:${target.key}`, text: `${t("sqlServerAgent.actions.goToStep", { step: index + 1 })} ${target.name}`.trimEnd() });
  });
  const current = step.value?.[outcome];
  if (current && !options.some((option) => option.value === current)) options.push({ value: current, text: label("missingStep") });
  return options;
}

function scheduleSummary(schedule: SqlServerAgentScheduleDraft): string {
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
    const [row] = await readRows("SELECT SUSER_SNAME() AS login_name, IS_SRVROLEMEMBER(N'sysadmin') AS is_sysadmin, CONVERT(char(10), GETDATE(), 120) AS today");
    if (!row) return;
    currentLogin.value = String(row.login_name ?? "");
    isSysadmin.value = Number(row.is_sysadmin) === 1;
    today.value = String(row.today ?? today.value);
    draft.owner ||= currentLogin.value;
  });
  await optional(async () => {
    databases.value = (await readRows("SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name")).map((row) => String(row.name));
  });
  await optional(async () => {
    categories.value = (await readRows("EXEC msdb.dbo.sp_help_category @class = N'JOB', @type = N'LOCAL'")).map((row) => String(row.name)).filter((name) => name !== DEFAULT_CATEGORY);
  });
}

function openScript() {
  const sql = formatSqlServerCreateScript(buildSqlServerAgentJobScript(draft, currentLogin.value));
  queryStore.createTab(props.connection.id, DATABASE, label("title"), "query", undefined, sql, undefined, { forceNew: true });
  emit("close");
}

async function submit() {
  submitting.value = true;
  error.value = "";
  try {
    await connectionStore.ensureConnected(props.connection.id);
    const created = await executeSqlServerCreate({
      connection: props.connection,
      database: DATABASE,
      buildScript: () => buildSqlServerAgentJobScript(draft, currentLogin.value),
      source: label("title"),
      scope: "connection",
    });
    if (!created) return;
    toast(label("created", { name: draft.name.trim() }), 3000);
    void connectionStore.refreshSqlServerAgentJobs(props.connection.id);
    emit("close");
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    submitting.value = false;
  }
}

onMounted(() => void loadChoices());
</script>

<template>
  <SqlServerCreateDialog open :title="label('title')" :target="connection.name" :pages="pages" :can-submit="!issues.length" :submitting="submitting" :error="error" @update:open="(open) => !open && emit('close')" @submit="submit" @script="openScript">
    <template #general>
      <p v-if="serviceStopped" role="status" data-agent-notice="service" class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        {{ t("sqlServerAgent.serviceNotRunning", { status: t(`sqlServerAgent.serviceStatus.${info?.service_status}`) }) }}
      </p>
      <div class="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-x-3 gap-y-3 text-sm">
        <label for="agent-job-name">{{ label("name") }}</label>
        <Input id="agent-job-name" v-model="draft.name" maxlength="128" />
        <label for="agent-job-owner">{{ t("sqlServerAgent.fields.owner") }}</label>
        <div>
          <Input id="agent-job-owner" v-model="draft.owner" maxlength="128" :disabled="!isSysadmin" />
          <p v-if="currentLogin && !isSysadmin" class="mt-1 text-xs text-muted-foreground">{{ label("ownerFixed") }}</p>
        </div>
        <label for="agent-job-category">{{ t("sqlServerAgent.fields.category") }}</label>
        <select id="agent-job-category" v-model="draft.category" :class="selectClass">
          <option value="">{{ DEFAULT_CATEGORY }}</option>
          <option v-for="category in categories" :key="category" :value="category">{{ category }}</option>
        </select>
        <label for="agent-job-description" class="self-start pt-1.5">{{ t("sqlServerAgent.fields.description") }}</label>
        <textarea id="agent-job-description" v-model="draft.description" maxlength="512" rows="5" class="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" />
        <span />
        <label class="flex items-center gap-1.5"><input v-model="draft.enabled" type="checkbox" class="accent-primary" />{{ t("sqlServerAgent.enabled") }}</label>
      </div>
      <IssueList />
    </template>

    <template #steps>
      <div class="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" data-action="add-step" @click="addStep"><Plus class="h-3.5 w-3.5" />{{ label("new") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="remove-step" :disabled="!step" @click="removeStep"><Trash2 class="h-3.5 w-3.5" />{{ t("common.delete") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="step-up" :disabled="stepIndex < 1" @click="moveStep(-1)"><ArrowUp class="h-3.5 w-3.5" />{{ label("moveUp") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="step-down" :disabled="!step || stepIndex === draft.steps.length - 1" @click="moveStep(1)"><ArrowDown class="h-3.5 w-3.5" />{{ label("moveDown") }}</Button>
      </div>
      <p v-if="!draft.steps.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSteps") }}</p>
      <template v-else>
        <div class="max-h-36 overflow-y-auto rounded-md border text-xs">
          <button
            v-for="(item, index) in draft.steps"
            :key="item.key"
            type="button"
            data-step-row
            class="grid w-full grid-cols-[1.5rem_minmax(0,2fr)_5rem_minmax(0,2fr)_minmax(0,2fr)] gap-2 border-b px-2 py-1.5 text-left last:border-b-0 hover:bg-accent"
            :class="{ 'bg-accent': item.key === selectedStepKey }"
            :aria-pressed="item.key === selectedStepKey"
            @click="selectedStepKey = item.key"
          >
            <span>{{ index + 1 }}</span>
            <span class="truncate" :title="item.name">{{ item.name || "—" }}</span>
            <span class="truncate">{{ item.subsystem }}</span>
            <span class="truncate" :title="stepActionText(index, 'onSuccess')">{{ stepActionText(index, "onSuccess") }}</span>
            <span class="truncate" :title="stepActionText(index, 'onFailure')">{{ stepActionText(index, "onFailure") }}</span>
          </button>
        </div>
        <label class="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-3 text-sm">
          {{ t("sqlServerAgent.startStep") }}
          <select v-model="startStepKey" :class="selectClass" data-field="start-step">
            <option v-for="(item, index) in draft.steps" :key="item.key" :value="item.key">{{ index + 1 }}. {{ item.name }}</option>
          </select>
        </label>
        <p v-if="lastStepContinues" class="text-xs text-muted-foreground" data-last-step-note>{{ label("lastStepNote") }}</p>
      </template>
      <IssueList />
      <div v-if="step" :key="step.key" class="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-t pt-3 text-sm">
        <label for="agent-step-name">{{ label("stepName") }}</label>
        <Input id="agent-step-name" v-model="step.name" maxlength="128" />
        <label for="agent-step-type">{{ t("sqlServerAgent.fields.subsystem") }}</label>
        <select id="agent-step-type" v-model="step.subsystem" :class="selectClass">
          <option v-for="subsystem in subsystems" :key="subsystem" :value="subsystem">{{ label(`subsystems.${subsystem}`) }}</option>
        </select>
        <template v-if="step.subsystem === 'TSQL'">
          <label for="agent-step-database">{{ t("sqlServerAgent.fields.database") }}</label>
          <select id="agent-step-database" v-model="step.database" :class="selectClass">
            <option v-for="database in databaseOptions" :key="database" :value="database">{{ database }}</option>
          </select>
        </template>
        <label for="agent-step-command" class="self-start pt-1.5">{{ t("sqlServerAgent.fields.command") }}</label>
        <textarea id="agent-step-command" v-model="step.command" rows="6" spellcheck="false" class="w-full rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs" />
        <template v-for="outcome in ['onSuccess', 'onFailure'] as const" :key="outcome">
          <label :for="`agent-step-${outcome}`">{{ t(`sqlServerAgent.fields.${outcome}`) }}</label>
          <select :id="`agent-step-${outcome}`" v-model="step[outcome]" :class="selectClass">
            <option v-for="option in stepActionOptions(outcome)" :key="option.value" :value="option.value">{{ option.text }}</option>
          </select>
        </template>
        <label for="agent-step-retries">{{ t("sqlServerAgent.fields.retries") }}</label>
        <div class="flex items-center gap-3">
          <Input id="agent-step-retries" v-model="step.retryAttempts" type="number" min="0" class="w-24" />
          <label class="flex items-center gap-2">{{ label("retryInterval") }}<Input v-model="step.retryInterval" type="number" min="0" class="w-24" data-field="retry-interval" /></label>
        </div>
      </div>
    </template>

    <template #schedules>
      <div class="flex gap-2">
        <Button type="button" size="sm" variant="outline" data-action="add-schedule" @click="addSchedule"><Plus class="h-3.5 w-3.5" />{{ label("new") }}</Button>
        <Button type="button" size="sm" variant="outline" data-action="remove-schedule" :disabled="scheduleIndex < 0" @click="removeSchedule"><Trash2 class="h-3.5 w-3.5" />{{ t("common.delete") }}</Button>
      </div>
      <p v-if="!draft.schedules.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSchedules") }}</p>
      <div v-else class="max-h-36 overflow-y-auto rounded-md border text-xs">
        <button
          v-for="item in draft.schedules"
          :key="item.key"
          type="button"
          data-schedule-row
          class="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 border-b px-2 py-1.5 text-left last:border-b-0 hover:bg-accent"
          :class="{ 'bg-accent': item.key === selectedScheduleKey, 'text-muted-foreground': !item.enabled }"
          :aria-pressed="item.key === selectedScheduleKey"
          @click="selectedScheduleKey = item.key"
        >
          <span class="truncate" :title="item.name">{{ item.name || "—" }}</span>
          <span class="truncate" :title="scheduleSummary(item)">{{ scheduleSummary(item) }}</span>
        </button>
      </div>
      <IssueList />
      <SqlServerAgentScheduleFields v-if="draft.schedules[scheduleIndex]" :key="selectedScheduleKey" v-model="draft.schedules[scheduleIndex]!" class="border-t pt-3" />
    </template>
  </SqlServerCreateDialog>
</template>
