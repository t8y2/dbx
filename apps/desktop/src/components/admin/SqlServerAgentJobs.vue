<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Activity, AlertTriangle, ArrowLeft, CalendarClock, ChevronDown, ChevronRight, History, Info, Loader2, Pencil, Play, Plus, Power, RefreshCcw, Search, Square, Trash2 } from "@lucide/vue";
import SqlServerAgentActivity from "@/components/sqlserver/SqlServerAgentActivity.vue";
import SqlServerAgentHistory from "@/components/sqlserver/SqlServerAgentHistory.vue";
import SqlServerAgentJobCommands from "@/components/sqlserver/SqlServerAgentJobCommands.vue";
import SqlServerAgentRunDetails from "@/components/sqlserver/SqlServerAgentRunDetails.vue";
import SqlServerAgentEnabledBadge from "@/components/sqlserver/SqlServerAgentEnabledBadge.vue";
import SqlServerPropertyList from "@/components/sqlserver/SqlServerPropertyList.vue";
import SqlServerAgentStatusBadge from "@/components/sqlserver/SqlServerAgentStatusBadge.vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { translateBackendError } from "@/i18n/backend-errors";
import { useSqlServerAgentRunFollow } from "@/composables/useSqlServerAgentRunFollow";
import * as api from "@/lib/backend/api";
import { sqlServerAgentJobActionBlocker, type SqlServerAgentJobCommand, type SqlServerAgentJobAction } from "@/lib/sqlserver/sqlServerAgentJobActions";
import {
  describeSqlServerAgentSchedule,
  describeSqlServerAgentStepAction,
  formatSqlServerAgentDuration,
  SQLSERVER_AGENT_HISTORY_ROWS,
  SQLSERVER_AGENT_MAX_HISTORY_ROWS,
  type SqlServerAgentInfo,
  type SqlServerAgentJob,
  type SqlServerAgentJobDetail,
  type SqlServerAgentListView,
  type SqlServerAgentPageTarget,
  type SqlServerAgentRunStatus,
} from "@/lib/sqlserver/sqlServerAgentJobs";
import { useTabUiState } from "@/lib/tabs/tabUiState";
import { sqlServerAgentJobsRevision, takeSqlServerAgentJobStarted } from "@/stores/connection/sqlServerAgent";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ConnectionConfig } from "@/types/database";

const SqlServerAgentJobCreateDialog = defineAsyncComponent(() => import("@/components/sqlserver/SqlServerAgentJobCreateDialog.vue"));
const props = defineProps<{ connection: ConnectionConfig; target?: SqlServerAgentPageTarget & { id: string } }>();
const { t, locale } = useI18n();
const connectionStore = useConnectionStore();
const detailTabs = ["general", "steps", "schedules", "history"] as const;
const { initialState, track } = useTabUiState<{ jobId?: string; listView?: SqlServerAgentListView; search?: string; detailTab?: string; targetId?: string }>({});

const info = ref<SqlServerAgentInfo>();
const jobs = ref<SqlServerAgentJob[]>([]);
const selectedJobId = ref(initialState.jobId);
/** Shown while no job is selected. */
const listView = ref<SqlServerAgentListView>(initialState.listView ?? "activity");
const historyOpened = ref(false);
const historyView = ref<InstanceType<typeof SqlServerAgentHistory>>();
const search = ref(initialState.search ?? "");
const detailTab = ref(initialState.detailTab ?? "general");
const detail = ref<SqlServerAgentJobDetail>();
const expandedRuns = ref(new Set<number>());
const loadingJobs = ref(false);
const loadingDetail = ref(false);
const creatingJob = ref(false);
const canCreateJob = computed(() => !!info.value?.supported && info.value.access !== "none");
const command = shallowRef<SqlServerAgentJobCommand & { connection: ConnectionConfig }>();
const listError = ref("");
const detailError = ref("");
let listRequest = 0;
let detailRequest = 0;
track(() => ({ jobId: selectedJobId.value, listView: listView.value, search: search.value, detailTab: detailTab.value, targetId: props.target?.id }));
// The page may have been closed when it was asked to show something else, so the restored state can be older.
if (props.target && props.target.id !== initialState.targetId) applyTarget(props.target);
watch(
  () => !selectedJobId.value && listView.value === "history",
  (shown) => {
    // Kept afterwards, so that returning from a job does not lose the loaded pages.
    if (shown) historyOpened.value = true;
  },
  { immediate: true },
);

const filteredJobs = computed(() => {
  const query = search.value.trim().toLowerCase();
  return query ? jobs.value.filter((job) => [job.name, job.category, job.owner].some((value) => value?.toLowerCase().includes(query))) : jobs.value;
});
const listViews = computed(() => [
  { id: "activity" as const, label: t("sqlServerAgent.activity.title"), icon: Activity },
  { id: "history" as const, label: t("sqlServerAgent.allHistory.title"), icon: History },
]);
const canLoadMoreHistory = computed(() => !!detail.value?.history_truncated && detail.value.history_row_limit < SQLSERVER_AGENT_MAX_HISTORY_ROWS);
const generalFields = computed(() => {
  const job = detail.value?.job;
  if (!job) return [];
  const fields = [
    ["owner", job.owner],
    ["category", job.category],
    ["enabled", t(job.enabled ? "sqlServerAgent.enabled" : "sqlServerAgent.disabled")],
    ["description", job.description],
    ["createdAt", job.created_at],
    ["modifiedAt", job.modified_at],
    ["lastRun", job.last_run_at ?? t("sqlServerAgent.neverRun")],
    ["nextRun", job.next_run_at],
  ] as const;
  return fields.map(([field, value]) => ({ key: field, label: t(`sqlServerAgent.fields.${field}`), value }));
});

const jobActions = computed(() => {
  const job = detail.value?.job;
  if (!job) return [];
  const action = (id: SqlServerAgentJobAction, icon: typeof Play) => {
    const blocker = sqlServerAgentJobActionBlocker(job, id, info.value?.service_status);
    return { id, icon, label: t(`sqlServerAgent.manage.${id}`), blocker: blocker && t(blocker) };
  };
  return [{ id: "properties" as const, icon: Pencil, label: t("sqlServerAgent.manage.properties"), blocker: undefined }, action("start", Play), action("stop", Square), action(job.enabled ? "disable" : "enable", Power), action("delete", Trash2)];
});
/** Why the whole job is read-only; shown as text, because a disabled button cannot explain it to everyone. */
const readOnlyReason = computed(() => {
  const job = detail.value?.job;
  return job && !job.can_operate ? t(`sqlServerAgent.manage.${job.from_master_server ? "fromMaster" : "noPermission"}`) : "";
});
const { follow } = useSqlServerAgentRunFollow({
  connectionId: () => props.connection.id,
  historyRows: (jobId) => (detailTab.value === "history" && detail.value?.job.job_id === jobId ? detail.value.history_row_limit : 1),
  onDetail: (next) => {
    const { job } = next;
    jobs.value = jobs.value.map((item) => (item.job_id === job.job_id ? job : item));
    const shown = detail.value;
    // Finished steps appear while the run goes on, but only a history as long as the shown one may replace it.
    if (shown?.job.job_id === job.job_id) showDetail(next.history_row_limit === shown.history_row_limit ? next : { ...shown, job });
    connectionStore.updateSqlServerAgentJob(props.connection.id, job);
  },
  onFinished: () => void connectionStore.refreshSqlServerAgentJobs(props.connection.id),
  onError: (error) => (detailError.value = errorText(error)),
});

function runCommand(id: SqlServerAgentJobCommand["command"]) {
  const job = detail.value?.job;
  if (job) command.value = { connection: props.connection, job: { id: job.job_id, name: job.name }, command: id };
}

function errorText(error: unknown): string {
  const message = translateBackendError(t, error);
  return message.includes("no longer exists or is not visible") ? t("sqlServerAgent.jobMissing") : message;
}

function jobStatus(job: SqlServerAgentJob): SqlServerAgentRunStatus | null {
  return job.running ? "in_progress" : job.last_run_status;
}

function showDetail(next: SqlServerAgentJobDetail) {
  const [before] = detail.value?.runs ?? [];
  const [newest] = next.runs;
  // Until its outcome is written, shortly after the job has stopped, a run is identified by its newest step.
  const unfinished = before?.status === "in_progress" || before?.status === "unknown";
  if (unfinished && newest && expandedRuns.value.has(before.instance_id)) expandedRuns.value = new Set([...expandedRuns.value, newest.instance_id]);
  detail.value = next;
}

async function loadDetail(historyRows = SQLSERVER_AGENT_HISTORY_ROWS) {
  const jobId = selectedJobId.value;
  const request = ++detailRequest;
  detailError.value = "";
  if (detail.value?.job.job_id !== jobId) {
    detail.value = undefined;
    expandedRuns.value = new Set();
  }
  if (!jobId || !info.value || info.value.access === "none") {
    loadingDetail.value = false;
    return;
  }
  loadingDetail.value = true;
  try {
    const result = await api.getSqlServerAgentJob(props.connection.id, jobId, historyRows);
    if (request !== detailRequest) return;
    // Open the newest run the first time, so its steps are visible without a click.
    if (!detail.value && result.runs[0]) expandedRuns.value = new Set([result.runs[0].instance_id]);
    showDetail(result);
    const started = takeSqlServerAgentJobStarted(props.connection.id, jobId);
    if (started || result.job.running) follow(result, started);
  } catch (error) {
    if (request === detailRequest) detailError.value = errorText(error);
  } finally {
    if (request === detailRequest) loadingDetail.value = false;
  }
}

async function loadJobs() {
  const request = ++listRequest;
  loadingJobs.value = true;
  listError.value = "";
  try {
    await connectionStore.ensureConnected(props.connection.id);
    const result = await api.listSqlServerAgentJobs(props.connection.id);
    if (request !== listRequest) return;
    info.value = result.info;
    const exists = (list: SqlServerAgentJob[]) => list.some((job) => job.job_id === selectedJobId.value);
    // Deleted since the last time; a job that was never listed gets the message about it instead.
    if (exists(jobs.value) && !exists(result.jobs)) selectedJobId.value = undefined;
    jobs.value = result.jobs;
    await loadDetail(detail.value?.history_row_limit);
  } catch (error) {
    if (request === listRequest) listError.value = errorText(error);
  } finally {
    if (request === listRequest) loadingJobs.value = false;
  }
}

function selectJob(jobId: string) {
  if (selectedJobId.value === jobId && detail.value) return;
  selectedJobId.value = jobId;
  void loadDetail();
}

function showList(view: SqlServerAgentListView) {
  listView.value = view;
  selectedJobId.value = undefined;
  void loadDetail();
}

function applyTarget(target: SqlServerAgentPageTarget) {
  selectedJobId.value = target.jobId;
  if (!target.jobId) listView.value = target.view ?? "activity";
  else if (target.view === "history") detailTab.value = "history";
}

function refresh() {
  void loadJobs();
  if (!selectedJobId.value && listView.value === "history") void historyView.value?.reload();
}

function toggleRun(instanceId: number) {
  const next = new Set(expandedRuns.value);
  if (!next.delete(instanceId)) next.add(instanceId);
  expandedRuns.value = next;
}

function loadMoreHistory() {
  void loadDetail(Math.min(SQLSERVER_AGENT_MAX_HISTORY_ROWS, (detail.value?.history_row_limit ?? SQLSERVER_AGENT_HISTORY_ROWS) * 2));
}

watch(
  () => props.target,
  (target) => {
    if (!target) return;
    applyTarget(target);
    // Opened from the tree, which can know a job that was created after this list was loaded.
    if (info.value && target.jobId && !jobs.value.some((job) => job.job_id === target.jobId)) void loadJobs();
    else if (detail.value?.job.job_id !== target.jobId) void loadDetail();
  },
);
watch(
  () => sqlServerAgentJobsRevision[props.connection.id],
  () => void loadJobs(),
);
onMounted(() => void loadJobs());
onScopeDispose(() => {
  listRequest++;
  detailRequest++;
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-background">
    <div class="flex h-11 shrink-0 items-center gap-2 border-b bg-muted/20 px-3">
      <CalendarClock class="h-4 w-4 shrink-0 text-primary" />
      <div class="min-w-0 truncate text-sm font-semibold">{{ t("sqlServerAgent.pageTitle") }}</div>
      <div class="ml-auto flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="outline" class="h-7 gap-1.5 px-2 text-xs" :disabled="loadingJobs" @click="refresh">
          <Loader2 v-if="loadingJobs" class="h-3.5 w-3.5 animate-spin" />
          <RefreshCcw v-else class="h-3.5 w-3.5" />
          {{ t("contextMenu.refreshChildren") }}
        </Button>
        <Button v-if="canCreateJob" size="sm" class="h-7 gap-1.5 px-2 text-xs" data-agent-create @click="creatingJob = true">
          <Plus class="h-3.5 w-3.5" />
          {{ t("sqlServerAgent.create.title") }}
        </Button>
      </div>
    </div>

    <div v-if="listError" role="alert" class="flex shrink-0 items-start gap-2 border-b border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span class="select-text break-all">{{ listError }}</span>
    </div>
    <div v-if="info && !info.supported" data-agent-notice="unsupported" class="m-4 rounded border border-dashed p-4 text-sm text-muted-foreground">{{ t("sqlServerAgent.unsupported") }}</div>
    <div v-else-if="info?.access === 'none'" data-agent-notice="no-permission" class="m-4 rounded border border-dashed p-4 text-sm text-muted-foreground">{{ t("sqlServerAgent.noPermission") }}</div>
    <template v-else>
      <div v-if="info && info.service_status !== 'running' && info.service_status !== 'unknown'" data-agent-notice="service" role="status" class="flex shrink-0 items-center gap-2 border-b border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
        <AlertTriangle class="h-3.5 w-3.5 shrink-0" />
        {{ t("sqlServerAgent.serviceNotRunning", { status: t(`sqlServerAgent.serviceStatus.${info.service_status}`) }) }}
      </div>
      <div v-if="info?.access === 'procedures'" data-agent-notice="limited" class="flex shrink-0 items-center gap-2 border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <Info class="h-3.5 w-3.5 shrink-0" />
        {{ t("sqlServerAgent.limitedAccess") }}
      </div>

      <div class="grid min-h-0 flex-1 grid-cols-[280px_minmax(0,1fr)]">
        <aside class="flex min-h-0 flex-col border-r bg-muted/10">
          <nav class="shrink-0 space-y-1 border-b p-2">
            <button
              v-for="view in listViews"
              :key="view.id"
              type="button"
              :data-agent-view="view.id"
              class="flex h-8 w-full items-center gap-2 rounded border px-2 text-left text-xs transition hover:bg-accent"
              :class="!selectedJobId && listView === view.id ? 'border-primary bg-primary/10' : 'border-transparent'"
              :aria-current="!selectedJobId && listView === view.id"
              @click="showList(view.id)"
            >
              <component :is="view.icon" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span class="truncate font-medium">{{ view.label }}</span>
            </button>
          </nav>
          <div class="flex h-12 shrink-0 items-center border-b px-2">
            <div class="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border bg-background px-2">
              <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input v-model="search" class="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground" :aria-label="t('sqlServerAgent.searchJobs')" :placeholder="t('sqlServerAgent.searchJobs')" />
            </div>
          </div>
          <div class="min-h-0 flex-1 overflow-auto p-2">
            <button
              v-for="job in filteredJobs"
              :key="job.job_id"
              type="button"
              data-agent-job
              class="mb-1 w-full rounded border px-2 py-2 text-left text-xs transition hover:bg-accent"
              :class="selectedJobId === job.job_id ? 'border-primary bg-primary/10' : 'border-transparent'"
              :aria-current="selectedJobId === job.job_id"
              @click="selectJob(job.job_id)"
            >
              <span class="flex items-center gap-2">
                <span class="min-w-0 flex-1 truncate font-medium" :title="job.name">{{ job.name }}</span>
                <SqlServerAgentEnabledBadge :enabled="job.enabled" />
              </span>
              <span class="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <SqlServerAgentStatusBadge :status="jobStatus(job)" />
                <span class="min-w-0 truncate tabular-nums">{{ job.last_run_at }}</span>
              </span>
            </button>
            <div v-if="!loadingJobs && !listError && filteredJobs.length === 0" class="p-6 text-center text-xs text-muted-foreground">{{ t(jobs.length ? "sqlServerAgent.noMatches" : "sqlServerAgent.emptyJobs") }}</div>
          </div>
        </aside>

        <main v-if="!selectedJobId || historyOpened" v-show="!selectedJobId" class="flex min-h-0 min-w-0 flex-col">
          <SqlServerAgentActivity v-if="listView === 'activity'" :jobs="filteredJobs" :loading="loadingJobs" :empty-text="t(jobs.length ? 'sqlServerAgent.noMatches' : 'sqlServerAgent.emptyJobs')" @open="selectJob" />
          <SqlServerAgentHistory v-if="info && historyOpened" v-show="listView === 'history'" ref="historyView" :connection-id="connection.id" :jobs="jobs" @open="selectJob" />
        </main>
        <main v-if="selectedJobId" class="flex min-h-0 min-w-0 flex-col">
          <div v-if="detailError" role="alert" class="m-3 select-text break-words rounded border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">{{ detailError }}</div>
          <div v-if="!detail && !detailError" class="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
            <Loader2 v-if="loadingDetail || loadingJobs" class="h-4 w-4 animate-spin" />
          </div>
          <template v-if="detail">
            <div class="flex h-12 shrink-0 items-center gap-2 border-b px-3">
              <Button
                size="sm"
                variant="ghost"
                class="h-7 w-7 shrink-0 p-0"
                :aria-label="t(`sqlServerAgent.${listView === 'history' ? 'allHistory' : 'activity'}.title`)"
                :title="t(`sqlServerAgent.${listView === 'history' ? 'allHistory' : 'activity'}.title`)"
                data-agent-back
                @click="showList(listView)"
                ><ArrowLeft class="h-3.5 w-3.5"
              /></Button>
              <h2 class="min-w-0 truncate text-sm font-semibold" :title="detail.job.name">{{ detail.job.name }}</h2>
              <SqlServerAgentStatusBadge :status="jobStatus(detail.job)" />
              <Loader2 v-if="loadingDetail" class="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
              <span class="ml-auto shrink-0 text-[11px] text-muted-foreground">{{ t("sqlServerAgent.serverTime") }}</span>
            </div>
            <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
              <!-- The title sits on a wrapper, because a disabled button shows none. -->
              <span v-for="action in jobActions" :key="action.id" :title="action.blocker">
                <Button size="sm" :variant="action.id === 'delete' ? 'destructive' : 'outline'" class="h-7 gap-1.5 px-2 text-xs" :disabled="!!action.blocker" :data-agent-action="action.id" @click="runCommand(action.id)">
                  <component :is="action.icon" class="h-3.5 w-3.5" />
                  {{ action.label }}
                </Button>
              </span>
              <p v-if="readOnlyReason" data-agent-notice="read-only" class="w-full text-xs text-muted-foreground">{{ readOnlyReason }}</p>
            </div>
            <Tabs v-model="detailTab" class="flex min-h-0 flex-1 flex-col gap-0">
              <TabsList class="w-full shrink-0 justify-start gap-1 rounded-none border-b bg-transparent px-3 group-data-horizontal/tabs:h-10">
                <TabsTrigger v-for="tab in detailTabs" :key="tab" :value="tab" class="h-7 flex-none px-2 text-xs data-active:bg-secondary group-data-[variant=default]/tabs-list:data-active:shadow-none">{{ t(`sqlServerAgent.tabs.${tab}`) }}</TabsTrigger>
              </TabsList>

              <TabsContent value="general" class="min-h-0 flex-1 overflow-auto p-3">
                <SqlServerPropertyList :items="generalFields" />
              </TabsContent>

              <TabsContent value="steps" class="min-h-0 flex-1 space-y-3 overflow-auto p-3">
                <p v-if="!detail.steps.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSteps") }}</p>
                <section v-for="step in detail.steps" :key="step.step_id" data-agent-step class="overflow-hidden rounded-md border text-xs">
                  <div class="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-3 py-2">
                    <span class="font-medium">{{ step.step_id }}. {{ step.name }}</span>
                    <Badge v-if="step.step_id === detail.job.start_step_id" variant="outline" class="h-5 px-1.5 text-[10px] font-normal">{{ t("sqlServerAgent.startStep") }}</Badge>
                    <SqlServerAgentStatusBadge :status="step.last_run_status" />
                    <span v-if="step.last_run_at" class="text-muted-foreground">{{ step.last_run_at }} · {{ formatSqlServerAgentDuration(step.last_run_duration_seconds) }}</span>
                  </div>
                  <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 px-3 py-2">
                    <dt class="text-muted-foreground">{{ t("sqlServerAgent.fields.subsystem") }}</dt>
                    <dd>{{ step.subsystem }}</dd>
                    <template v-if="step.database_name">
                      <dt class="text-muted-foreground">{{ t("sqlServerAgent.fields.database") }}</dt>
                      <dd class="select-text break-words">{{ step.database_name }}</dd>
                    </template>
                    <template v-if="step.database_user_name">
                      <dt class="text-muted-foreground">{{ t("sqlServerAgent.fields.runAs") }}</dt>
                      <dd class="select-text break-words">{{ step.database_user_name }}</dd>
                    </template>
                    <dt class="text-muted-foreground">{{ t("sqlServerAgent.fields.onSuccess") }}</dt>
                    <dd>{{ describeSqlServerAgentStepAction(step.on_success_action, step.on_success_step_id, t) }}</dd>
                    <dt class="text-muted-foreground">{{ t("sqlServerAgent.fields.onFailure") }}</dt>
                    <dd>{{ describeSqlServerAgentStepAction(step.on_fail_action, step.on_fail_step_id, t) }}</dd>
                    <template v-if="step.retry_attempts > 0">
                      <dt class="text-muted-foreground">{{ t("sqlServerAgent.fields.retries") }}</dt>
                      <dd>{{ t("sqlServerAgent.retryPolicy", { count: step.retry_attempts, minutes: step.retry_interval_minutes }) }}</dd>
                    </template>
                  </dl>
                  <pre class="max-h-96 select-text overflow-auto whitespace-pre-wrap break-words border-t bg-muted/20 p-3 font-mono leading-5" tabindex="0" :aria-label="t('sqlServerAgent.fields.command')">{{ step.command }}</pre>
                </section>
              </TabsContent>

              <TabsContent value="schedules" class="min-h-0 flex-1 space-y-3 overflow-auto p-3">
                <p v-if="!detail.schedules.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noSchedules") }}</p>
                <section v-for="schedule in detail.schedules" :key="schedule.schedule_id" data-agent-schedule class="rounded border px-3 py-2.5 text-xs">
                  <div class="flex items-center gap-2">
                    <span class="font-medium" :class="{ 'text-muted-foreground': !schedule.enabled }">{{ schedule.name }}</span>
                    <SqlServerAgentEnabledBadge :enabled="schedule.enabled" />
                  </div>
                  <p class="mt-1.5 select-text">{{ describeSqlServerAgentSchedule(schedule, t, locale) }}</p>
                  <dl class="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1 text-muted-foreground">
                    <dt>{{ t("sqlServerAgent.fields.startDate") }}</dt>
                    <dd>{{ schedule.active_start_date ?? "—" }}</dd>
                    <dt>{{ t("sqlServerAgent.fields.endDate") }}</dt>
                    <dd>{{ schedule.active_end_date ?? t("sqlServerAgent.noEndDate") }}</dd>
                    <dt>{{ t("sqlServerAgent.fields.nextRun") }}</dt>
                    <dd>{{ schedule.next_run_at ?? "—" }}</dd>
                  </dl>
                </section>
              </TabsContent>

              <TabsContent value="history" class="min-h-0 flex-1 overflow-auto p-3">
                <p v-if="!detail.runs.length" class="text-xs text-muted-foreground">{{ t("sqlServerAgent.noHistory") }}</p>
                <div v-for="run in detail.runs" :key="run.instance_id" data-agent-run class="mb-2 rounded border text-xs">
                  <button type="button" class="flex w-full items-center gap-2 px-2 py-2 text-left hover:bg-accent" :aria-expanded="expandedRuns.has(run.instance_id)" @click="toggleRun(run.instance_id)">
                    <ChevronDown v-if="expandedRuns.has(run.instance_id)" class="h-3.5 w-3.5 shrink-0" />
                    <ChevronRight v-else class="h-3.5 w-3.5 shrink-0" />
                    <SqlServerAgentStatusBadge :status="run.status" />
                    <span class="shrink-0 tabular-nums">{{ run.started_at ?? "—" }}</span>
                    <span class="shrink-0 tabular-nums text-muted-foreground">{{ formatSqlServerAgentDuration(run.duration_seconds) }}</span>
                    <span class="min-w-0 truncate text-muted-foreground">{{ run.message }}</span>
                  </button>
                  <SqlServerAgentRunDetails v-if="expandedRuns.has(run.instance_id)" :message="run.message" :steps="run.steps" />
                </div>
                <div v-if="detail.history_truncated" class="flex items-center gap-3 py-2 text-xs text-muted-foreground">
                  <span>{{ t("sqlServerAgent.historyLimited", { count: detail.history_row_limit }) }}</span>
                  <Button v-if="canLoadMoreHistory" size="sm" variant="outline" class="h-7" :disabled="loadingDetail" @click="loadMoreHistory">{{ t("sqlServerAgent.loadMore") }}</Button>
                </div>
              </TabsContent>
            </Tabs>
          </template>
        </main>
      </div>
    </template>
    <SqlServerAgentJobCreateDialog v-if="creatingJob" :connection="connection" @close="creatingJob = false" />
    <SqlServerAgentJobCommands :request="command" />
  </div>
</template>
