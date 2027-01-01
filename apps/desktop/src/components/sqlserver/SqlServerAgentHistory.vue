<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, ChevronRight, Info, Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { formatSqlServerAgentDuration, SQLSERVER_AGENT_MAX_HISTORY_ROWS, type SqlServerAgentHistoryQuery, type SqlServerAgentHistoryRun, type SqlServerAgentJob, type SqlServerAgentRunStatus, type SqlServerAgentRunSteps } from "@/lib/sqlserver/sqlServerAgentJobs";
import { useTabUiState } from "@/lib/tabs/tabUiState";
import SqlServerAgentRunDetails from "./SqlServerAgentRunDetails.vue";
import SqlServerAgentStatusBadge from "./SqlServerAgentStatusBadge.vue";
import SqlServerSelect from "./SqlServerSelect.vue";

/** The runs of all jobs, newest first; the steps of a run are read when it is expanded. */
const props = defineProps<{ connectionId: string; jobs: SqlServerAgentJob[] }>();
const emit = defineEmits<{ open: [jobId: string] }>();
const { t } = useI18n();

type ResultFilter = "" | SqlServerAgentRunStatus;
interface HistoryFilter {
  jobId: string;
  status: ResultFilter;
  from: string;
  to: string;
}
const emptyFilter = (): HistoryFilter => ({ jobId: "", status: "", from: "", to: "" });
const { initialState, track } = useTabUiState<HistoryFilter>(emptyFilter(), "history");
const filter = ref<HistoryFilter>({ ...initialState });
track(() => ({ ...filter.value }));

const runs = ref<SqlServerAgentHistoryRun[]>([]);
const nextBefore = ref<number | null>(null);
const depthLimited = ref(false);
const loading = ref(false);
const error = ref("");
const expanded = ref(new Set<number>());
const steps = ref<Record<number, { result?: SqlServerAgentRunSteps; error?: string }>>({});
let request = 0;
let filterTimer: ReturnType<typeof setTimeout> | undefined;

const jobNames = computed(() => new Map(props.jobs.map((job) => [job.job_id, job.name])));
const jobIds = computed(() => [...jobNames.value.keys()]);
const resultOptions = computed<{ value: ResultFilter; label: string }[]>(() => [{ value: "", label: t("sqlServerAgent.allHistory.allResults") }, ...(["failed", "succeeded", "canceled"] as const).map((value) => ({ value, label: t(`sqlServerAgent.runStatus.${value}`) }))]);
const filtered = computed(() => Object.values(filter.value).some(Boolean));

async function load(more = false) {
  const current = ++request;
  const { jobId, status, from, to } = filter.value;
  const query: SqlServerAgentHistoryQuery = { job_id: jobId || undefined, status: status || undefined, from_date: from || undefined, to_date: to || undefined, before: more ? (nextBefore.value ?? undefined) : undefined };
  loading.value = true;
  error.value = "";
  if (!more) {
    runs.value = [];
    nextBefore.value = null;
    depthLimited.value = false;
    expanded.value = new Set();
    steps.value = {};
  }
  try {
    const page = await api.listSqlServerAgentHistory(props.connectionId, query);
    if (current !== request) return;
    runs.value = [...runs.value, ...page.runs];
    nextBefore.value = page.next_before;
    depthLimited.value = page.depth_limited;
  } catch (cause) {
    if (current === request) error.value = translateBackendError(t, cause);
  } finally {
    if (current === request) loading.value = false;
  }
}

async function loadSteps(run: SqlServerAgentHistoryRun) {
  delete steps.value[run.instance_id];
  let state: { result?: SqlServerAgentRunSteps; error?: string };
  try {
    state = { result: await api.getSqlServerAgentRunSteps(props.connectionId, { job_id: run.job_id, instance_id: run.instance_id, started_at: run.started_at ?? undefined, duration_seconds: run.duration_seconds ?? undefined }) };
  } catch (cause) {
    const message = translateBackendError(t, cause);
    state = { error: message.includes("no longer in the history") ? t("sqlServerAgent.allHistory.runMissing") : message };
  }
  // Loading more pages keeps the rows, a new search does not.
  if (runs.value.includes(run)) steps.value[run.instance_id] = state;
}

function toggle(run: SqlServerAgentHistoryRun) {
  const next = new Set(expanded.value);
  if (!next.delete(run.instance_id)) {
    next.add(run.instance_id);
    if (!steps.value[run.instance_id]?.result) void loadSteps(run);
  }
  expanded.value = next;
}

// A date field reports every digit of the year, so wait until the input has settled.
watch(
  filter,
  () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => void load(), 300);
  },
  { deep: true },
);
// The history of a job is deleted together with the job.
watch(
  () => props.jobs,
  (jobs, before) => {
    const left = new Set(jobs.map((job) => job.job_id));
    const deleted = new Set(before.map((job) => job.job_id).filter((id) => !left.has(id)));
    if (!deleted.size) return;
    if (deleted.has(filter.value.jobId)) filter.value.jobId = "";
    // A page that is still on its way may have been read before the job was deleted.
    if (loading.value) void load();
    else runs.value = runs.value.filter((run) => !deleted.has(run.job_id));
  },
);
onMounted(() => void load());
onScopeDispose(() => {
  clearTimeout(filterTimer);
  request++;
});
defineExpose({ reload: () => load() });
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col" data-agent-history>
    <div class="flex h-12 shrink-0 items-center gap-2 border-b px-3">
      <h2 class="mr-auto truncate text-sm font-semibold">{{ t("sqlServerAgent.allHistory.title") }}</h2>
      <span class="text-[11px] text-muted-foreground">{{ t("sqlServerAgent.serverTime") }}</span>
    </div>
    <div class="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
      <SearchableSelect
        v-model="filter.jobId"
        :options="jobIds"
        :display-name="(id) => jobNames.get(id) ?? id"
        :placeholder="t('sqlServerAgent.allHistory.allJobs')"
        :search-placeholder="t('sqlServerAgent.create.name')"
        :empty-text="t('sqlServerAgent.noMatches')"
        clearable
        trigger-class="h-8 w-48 justify-between px-2.5 text-xs font-normal"
        item-class="text-xs"
      />
      <div class="w-32"><SqlServerSelect v-model="filter.status" :options="resultOptions" class="h-8 text-xs" :aria-label="t('sqlServerAgent.activity.lastResult')" data-field="result" /></div>
      <div class="flex shrink-0 items-center gap-2">
        <Input v-model="filter.from" type="date" class="h-8 w-32 px-2.5 text-xs md:text-xs" :max="filter.to || undefined" :aria-label="t('sqlServerAgent.fields.startDate')" :title="t('sqlServerAgent.fields.startDate')" data-field="from" />
        <span class="text-muted-foreground">–</span>
        <Input v-model="filter.to" type="date" class="h-8 w-32 px-2.5 text-xs md:text-xs" :min="filter.from || undefined" :aria-label="t('sqlServerAgent.fields.endDate')" :title="t('sqlServerAgent.fields.endDate')" data-field="to" />
      </div>
      <Button size="sm" variant="ghost" class="h-8 px-2 text-xs" :disabled="!filtered" data-agent-clear-filter @click="filter = emptyFilter()">{{ t("sqlServerAgent.allHistory.clearFilters") }}</Button>
    </div>
    <div class="min-h-0 flex-1 overflow-auto p-3 text-xs">
      <div v-for="run in runs" :key="run.instance_id" data-agent-history-run class="mb-2 rounded border">
        <button type="button" class="flex w-full items-center gap-2 px-2 py-2 text-left hover:bg-accent" :aria-expanded="expanded.has(run.instance_id)" @click="toggle(run)">
          <ChevronDown v-if="expanded.has(run.instance_id)" class="h-3.5 w-3.5 shrink-0" />
          <ChevronRight v-else class="h-3.5 w-3.5 shrink-0" />
          <SqlServerAgentStatusBadge :status="run.status" />
          <span class="shrink-0 tabular-nums">{{ run.started_at ?? "—" }}</span>
          <span class="shrink-0 tabular-nums text-muted-foreground">{{ formatSqlServerAgentDuration(run.duration_seconds) }}</span>
          <span class="max-w-72 shrink-0 truncate font-medium" :title="run.job_name">{{ run.job_name }}</span>
          <span class="min-w-0 truncate text-muted-foreground">{{ run.message }}</span>
        </button>
        <SqlServerAgentRunDetails v-if="expanded.has(run.instance_id)" :message="run.message" :steps="steps[run.instance_id]?.result?.steps ?? []">
          <Loader2 v-if="!steps[run.instance_id]" class="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          <p v-else-if="steps[run.instance_id]?.error" role="alert" class="select-text break-words text-destructive">{{ steps[run.instance_id]?.error }}</p>
          <p v-else-if="steps[run.instance_id]?.result?.truncated" class="text-muted-foreground">{{ t("sqlServerAgent.allHistory.stepsLimited", { count: SQLSERVER_AGENT_MAX_HISTORY_ROWS }) }}</p>
          <Button size="sm" variant="outline" class="h-7 px-2 text-xs" @click="emit('open', run.job_id)">{{ t("sqlServerAgent.open") }}</Button>
        </SqlServerAgentRunDetails>
      </div>
      <div v-if="error" role="alert" class="select-text break-words rounded border border-destructive/30 bg-destructive/5 p-3 text-destructive">{{ error }}</div>
      <p v-else-if="!loading && !runs.length" class="p-6 text-center text-muted-foreground">{{ t(filtered ? "sqlServerAgent.allHistory.noRuns" : "sqlServerAgent.noHistory") }}</p>
      <div v-if="depthLimited" data-agent-notice="depth" class="flex items-center gap-2 py-2 text-muted-foreground">
        <Info class="h-3.5 w-3.5 shrink-0" />
        {{ t("sqlServerAgent.allHistory.depthLimited", { count: SQLSERVER_AGENT_MAX_HISTORY_ROWS }) }}
      </div>
      <Loader2 v-if="loading" class="mx-auto my-2 h-4 w-4 animate-spin text-muted-foreground" />
      <Button v-else-if="nextBefore !== null" size="sm" variant="outline" class="h-7" data-agent-more @click="load(true)">{{ t("sqlServerAgent.loadMore") }}</Button>
    </div>
  </section>
</template>
