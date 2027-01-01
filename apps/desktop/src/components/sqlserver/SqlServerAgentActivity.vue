<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { filterSqlServerAgentJobs, sortSqlServerAgentJobs, type SqlServerAgentJob, type SqlServerAgentJobSort, type SqlServerAgentJobSortKey, type SqlServerAgentResultFilter } from "@/lib/sqlserver/sqlServerAgentJobs";
import { useTabUiState } from "@/lib/tabs/tabUiState";
import SqlServerAgentEnabledBadge from "./SqlServerAgentEnabledBadge.vue";
import SqlServerAgentStatusBadge from "./SqlServerAgentStatusBadge.vue";
import SqlServerSelect from "./SqlServerSelect.vue";

/** All jobs with their current state, like the Job Activity Monitor of SSMS. */
const props = defineProps<{ jobs: SqlServerAgentJob[]; loading: boolean; emptyText: string }>();
const emit = defineEmits<{ open: [jobId: string] }>();
const { t, locale } = useI18n();

type EnabledFilter = "all" | "enabled" | "disabled";
const { initialState, track } = useTabUiState<{ enabled: EnabledFilter; result: SqlServerAgentResultFilter; sort: SqlServerAgentJobSort }>({ enabled: "all", result: "all", sort: { key: "name", descending: false } }, "activity");
const enabled = ref(initialState.enabled);
const result = ref(initialState.result);
const sort = ref(initialState.sort);
track(() => ({ enabled: enabled.value, result: result.value, sort: sort.value }));

const columns = computed<{ key: SqlServerAgentJobSortKey; label: string }[]>(() => [
  { key: "name", label: t("sqlServerAgent.create.name") },
  { key: "enabled", label: t("sqlServerAgent.enabled") },
  { key: "running", label: t("sqlServerAgent.fields.enabled") },
  { key: "lastResult", label: t("sqlServerAgent.activity.lastResult") },
  { key: "lastRun", label: t("sqlServerAgent.fields.lastRun") },
  { key: "nextRun", label: t("sqlServerAgent.fields.nextRun") },
  { key: "category", label: t("sqlServerAgent.fields.category") },
]);
const enabledOptions = computed<{ value: EnabledFilter; label: string }[]>(() => [
  { value: "all", label: t("sqlServerAgent.allHistory.allJobs") },
  { value: "enabled", label: t("sqlServerAgent.enabled") },
  { value: "disabled", label: t("sqlServerAgent.disabled") },
]);
const resultOptions = computed<{ value: SqlServerAgentResultFilter; label: string }[]>(() => [
  { value: "all", label: t("sqlServerAgent.allHistory.allResults") },
  ...(["failed", "succeeded", "canceled"] as const).map((value) => ({ value, label: t(`sqlServerAgent.runStatus.${value}`) })),
  { value: "never", label: t("sqlServerAgent.neverRun") },
]);
const rows = computed(() => sortSqlServerAgentJobs(filterSqlServerAgentJobs(props.jobs, { enabled: enabled.value, result: result.value }), sort.value, t, locale.value));

function toggleSort(key: SqlServerAgentJobSortKey) {
  sort.value = { key, descending: sort.value.key === key && !sort.value.descending };
}

function ariaSort(key: SqlServerAgentJobSortKey) {
  if (sort.value.key !== key) return "none";
  return sort.value.descending ? "descending" : "ascending";
}
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col" data-agent-activity>
    <div class="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
      <h2 class="mr-auto truncate text-sm font-semibold">{{ t("sqlServerAgent.activity.title") }}</h2>
      <Loader2 v-if="loading" class="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
      <span class="text-[11px] text-muted-foreground">{{ t("sqlServerAgent.serverTime") }}</span>
      <div class="w-32"><SqlServerSelect v-model="enabled" :options="enabledOptions" class="h-8 text-xs" :aria-label="t('sqlServerAgent.enabled')" data-field="enabled" /></div>
      <div class="w-32"><SqlServerSelect v-model="result" :options="resultOptions" class="h-8 text-xs" :aria-label="t('sqlServerAgent.activity.lastResult')" data-field="result" /></div>
    </div>
    <div class="min-h-0 flex-1 overflow-auto">
      <table class="w-full text-xs">
        <thead class="sticky top-0 z-10 bg-muted text-muted-foreground">
          <tr class="border-b">
            <th v-for="column in columns" :key="column.key" class="px-3 py-2 text-left font-medium text-nowrap" :aria-sort="ariaSort(column.key)">
              <button type="button" class="inline-flex cursor-pointer select-none items-center gap-1" :data-sort="column.key" @click="toggleSort(column.key)">
                {{ column.label }} <span class="w-2 text-[10px]">{{ sort.key === column.key ? (sort.descending ? "▼" : "▲") : "" }}</span>
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="job in rows" :key="job.job_id" data-agent-activity-row class="cursor-pointer border-b hover:bg-muted/40" :class="{ 'bg-destructive/5': job.last_run_status === 'failed' }" @click="emit('open', job.job_id)">
            <td class="max-w-80 px-3 py-2">
              <button type="button" class="block max-w-full truncate text-left font-medium hover:underline" :class="{ 'text-muted-foreground': !job.enabled }" :title="job.name">{{ job.name }}</button>
            </td>
            <td class="px-3 py-2"><SqlServerAgentEnabledBadge :enabled="job.enabled" /></td>
            <td class="px-3 py-2">
              <SqlServerAgentStatusBadge v-if="job.running" status="in_progress" />
              <Badge v-else variant="outline" class="h-5 rounded-full px-1.5 text-[10px] font-normal text-muted-foreground">{{ t("sqlServerAgent.activity.idle") }}</Badge>
            </td>
            <td class="px-3 py-2"><SqlServerAgentStatusBadge :status="job.last_run_status" /></td>
            <td class="px-3 py-2 tabular-nums text-nowrap">{{ job.last_run_at ?? "—" }}</td>
            <td class="px-3 py-2 tabular-nums text-nowrap">{{ job.next_run_at ?? "—" }}</td>
            <td class="max-w-56 truncate px-3 py-2" :title="job.category ?? undefined">{{ job.category ?? "—" }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!loading && !rows.length" class="p-6 text-center text-xs text-muted-foreground">{{ jobs.length ? t("sqlServerAgent.noMatches") : emptyText }}</p>
    </div>
  </section>
</template>
