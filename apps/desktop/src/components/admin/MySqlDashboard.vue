<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Activity, ArrowDownUp, ChevronRight, Clock, Database, Gauge, Loader2, RefreshCcw, Search, Timer, TriangleAlert, Users } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useConnectionStore } from "@/stores/connectionStore";
import MetricCard from "@/components/common/MetricCard.vue";
import MetricLineChart from "@/components/chart/MetricLineChart.vue";
import DatabaseIcon from "@/components/icons/DatabaseIcon.vue";
import { connectionIconType, serverIdentityLabel } from "@/lib/connection/connectionPresentation";
import * as api from "@/lib/backend/api";
import {
  computeQps,
  computeRate,
  formatBytes,
  formatBytesPerSec,
  formatNumber,
  formatRate,
  formatUptime,
  GLOBAL_STATUS_SQL,
  GLOBAL_VARIABLES_SQL,
  innodbBufferHitRatio,
  MAX_SAMPLES,
  parseInnodbStatus,
  parseStatusResult,
  statusEntries,
  statusNumber,
  type StatusSample,
} from "@/lib/database/mysqlServerStatus";
import { useVerticalOverlayScrollbar } from "@/composables/useVerticalOverlayScrollbar";
import { useTabUiState } from "@/lib/tabs/tabUiState";

const props = defineProps<{
  connectionId: string;
  clientSessionId: string;
}>();

const { t } = useI18n();
const connectionStore = useConnectionStore();
const { initialState: restoredUiState, track: trackUiState } = useTabUiState<{ autoRefreshInterval?: number; statusSearch?: string; showStatusTable?: boolean }>({}, "MySqlDashboard");

const loading = ref(false);
const fetching = ref(false);
const error = ref("");
const variables = ref<Record<string, string>>({});
const samples = ref<StatusSample[]>([]);
const autoRefreshInterval = ref([0, 1, 2, 5, 10].includes(restoredUiState.autoRefreshInterval ?? -1) ? restoredUiState.autoRefreshInterval! : 5);
const statusSearch = ref(restoredUiState.statusSearch ?? "");
const showStatusTable = ref(restoredUiState.showStatusTable ?? true);
const scrollerRef = ref<HTMLElement | null>(null);
const scrollerContentRef = ref<HTMLElement | null>(null);
const scrollbarTrackRef = ref<HTMLElement | null>(null);
const {
  hasOverflow: hasScrollbarOverflow,
  isScrolling: isScrollbarScrolling,
  isDragging: isScrollbarDragging,
  thumbStyle: scrollbarThumbStyle,
  onScroll: onScrollerScroll,
  onTrackPointerDown: onScrollbarTrackPointerDown,
  onThumbPointerDown: onScrollbarThumbPointerDown,
} = useVerticalOverlayScrollbar(scrollerRef, scrollerContentRef, scrollbarTrackRef);
let refreshTimer: ReturnType<typeof setInterval> | null = null;

trackUiState(() => ({ autoRefreshInterval: autoRefreshInterval.value, statusSearch: statusSearch.value, showStatusTable: showStatusTable.value }));

const connection = computed(() => connectionStore.getConfig(props.connectionId));
const connectionName = computed(() => connection.value?.name ?? "");
const latest = computed(() => samples.value[samples.value.length - 1]);
const previous = computed(() => (samples.value.length >= 2 ? samples.value[samples.value.length - 2] : undefined));

function rate(key: string): number {
  const prev = previous.value;
  const curr = latest.value;
  return prev && curr ? computeRate(prev, curr, key) : 0;
}

const qps = computed(() => {
  const prev = previous.value;
  const curr = latest.value;
  return prev && curr ? computeQps(prev, curr) : 0;
});

const maxConnections = computed(() => statusNumber(variables.value, "max_connections"));
const serverVersion = computed(() => variables.value.version ?? "");

// Server identity in the redis/valkey dashboard header style: product artwork
// plus a "Product Version" badge. MariaDB/TiDB/OceanBase ride the mysql db_type
// via a driver profile, so the profile decides icon and fallback name.
const serverIdentity = computed(() => {
  const info = connection.value?.database_info;
  const iconType = connectionIconType(connection.value);
  const fallbackName = iconType === "mariadb" ? "MariaDB" : iconType === "tidb" ? "TiDB" : iconType === "oceanbase" ? "OceanBase" : "MySQL";
  const name = info?.productName?.trim() || fallbackName;
  const version = serverVersion.value || info?.productVersion || "";
  return { iconType, label: serverIdentityLabel(name, version) };
});
const threadsConnected = computed(() => (latest.value ? statusNumber(latest.value.status, "Threads_connected") : 0));
const threadsRunning = computed(() => (latest.value ? statusNumber(latest.value.status, "Threads_running") : 0));
const slowQueries = computed(() => (latest.value ? statusNumber(latest.value.status, "Slow_queries") : 0));
const uptimeSeconds = computed(() => (latest.value ? statusNumber(latest.value.status, "Uptime") : 0));
const innodbHit = computed(() => (latest.value ? innodbBufferHitRatio(latest.value.status) : null));

// Rate series are computed between consecutive samples, so labels/data start at
// the second sample.
const chartLabels = computed(() => samples.value.slice(1).map((s) => formatClock(s.at)));

function rateSeries(key: string): number[] {
  const out: number[] = [];
  for (let i = 1; i < samples.value.length; i++) {
    out.push(computeRate(samples.value[i - 1], samples.value[i], key));
  }
  return out;
}

const qpsSeries = computed(() => {
  const out: number[] = [];
  for (let i = 1; i < samples.value.length; i++) out.push(computeQps(samples.value[i - 1], samples.value[i]));
  return [{ name: "QPS", data: out, color: "#3b82f6" }];
});

const trafficSeries = computed(() => [
  { name: t("serverDashboard.in"), data: rateSeries("Bytes_received"), color: "#3b82f6" },
  { name: t("serverDashboard.out"), data: rateSeries("Bytes_sent"), color: "#8b5cf6" },
]);

const commandSeries = computed(() => [
  { name: "SELECT", data: rateSeries("Com_select"), color: "#3b82f6" },
  { name: "INSERT", data: rateSeries("Com_insert"), color: "#22c55e" },
  { name: "UPDATE", data: rateSeries("Com_update"), color: "#f59e0b" },
  { name: "DELETE", data: rateSeries("Com_delete"), color: "#ef4444" },
]);

// New sessions per second — the `Connections` status var is the cumulative count
// of connection attempts, so its rate is the sessions-established-per-second.
const sessionsSeries = computed(() => [{ name: t("serverDashboard.sessions"), data: rateSeries("Connections"), color: "#14b8a6" }]);

const statusRows = computed(() => {
  if (!latest.value) return [];
  const query = statusSearch.value.trim().toLowerCase();
  const rows = statusEntries(latest.value.status);
  if (!query) return rows;
  return rows.filter((row) => row.name.toLowerCase().includes(query) || row.value.toLowerCase().includes(query));
});

function formatClock(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const innodb = ref<ReturnType<typeof parseInnodbStatus>>(null);
const innodbLoading = ref(false);
const innodbError = ref("");
let innodbRequest = 0;

function clearInnodb() {
  innodbRequest++;
  innodb.value = null;
  innodbError.value = "";
  innodbLoading.value = false;
}
watch(() => [props.connectionId, props.clientSessionId], clearInnodb);

async function fetchInnodb() {
  clearInnodb();
  const request = innodbRequest;
  const { connectionId, clientSessionId } = props;
  innodbLoading.value = true;
  try {
    await connectionStore.ensureConnected(connectionId, { skipIfClosedByUser: true });
    if (request !== innodbRequest) return;
    const result = await api.executeQuery(connectionId, "", "SHOW ENGINE INNODB STATUS", undefined, undefined, { maxRows: 1, clientSessionId });
    if (request !== innodbRequest) return;
    innodb.value = parseInnodbStatus(result);
    if (!innodb.value) innodbError.value = t("serverDashboard.innodbMissing");
  } catch (error) {
    if (request === innodbRequest) innodbError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (request === innodbRequest) innodbLoading.value = false;
  }
}

async function fetchVariables() {
  try {
    const result = await api.executeQuery(props.connectionId, "", GLOBAL_VARIABLES_SQL, undefined, undefined, { maxRows: 2000, clientSessionId: props.clientSessionId });
    variables.value = parseStatusResult(result);
  } catch {
    // Non-fatal: cards that depend on variables (max_connections/version) degrade.
  }
}

async function fetchStatus(options: { silent?: boolean } = {}) {
  if (fetching.value) return;
  fetching.value = true;
  if (!options.silent) loading.value = true;
  error.value = "";
  try {
    // 轮询/静默刷新走被动重连：失败后退避，避免后台每次 tick 都新建连接
    // （企业安全/零信任客户端会为每次新连接弹一次授权框）。手动刷新不受影响。
    await connectionStore.ensureConnected(props.connectionId, { skipIfClosedByUser: true, ...(options.silent === true ? { passive: true } : {}) });
    const result = await api.executeQuery(props.connectionId, "", GLOBAL_STATUS_SQL, undefined, undefined, { maxRows: 2000, clientSessionId: props.clientSessionId });
    const sample: StatusSample = { at: Date.now(), status: parseStatusResult(result) };
    const next = [...samples.value, sample];
    samples.value = next.length > MAX_SAMPLES ? next.slice(next.length - MAX_SAMPLES) : next;
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    loading.value = false;
    fetching.value = false;
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  if (autoRefreshInterval.value <= 0) return;
  refreshTimer = setInterval(() => {
    if (document.hidden) return;
    void fetchStatus({ silent: true });
  }, autoRefreshInterval.value * 1000);
}

function stopAutoRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

function onIntervalChange(value: unknown) {
  autoRefreshInterval.value = Number(value);
  startAutoRefresh();
}

async function handleRefresh() {
  await fetchStatus();
}

onMounted(async () => {
  await fetchStatus();
  if (!error.value) await fetchVariables();
  startAutoRefresh();
});

onUnmounted(stopAutoRefresh);
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-background">
    <!-- Header toolbar: server identity on the left, refresh controls on the right -->
    <div class="flex h-11 shrink-0 items-center gap-2 border-b bg-muted/20 px-3">
      <DatabaseIcon :db-type="serverIdentity.iconType" class="h-4 w-4 shrink-0" />
      <Badge v-if="connectionName" variant="outline" class="h-5 max-w-48 truncate rounded-md px-1.5 text-[11px]" :title="connectionName">{{ connectionName }}</Badge>
      <Badge v-if="serverIdentity.label" variant="secondary" class="h-5 max-w-64 truncate rounded-md px-1.5 text-[11px]" :title="serverIdentity.label">{{ serverIdentity.label }}</Badge>
      <div class="ml-auto flex items-center gap-2">
        <Button v-if="connection?.db_type === 'mysql' && (!connection.driver_profile || ['mysql', 'mariadb'].includes(connection.driver_profile))" variant="outline" size="sm" class="h-7 text-xs" :disabled="innodbLoading" @click="fetchInnodb">
          <Loader2 v-if="innodbLoading" class="size-3 animate-spin" />{{ t("serverDashboard.innodbStatus") }}
        </Button>
        <Select :model-value="String(autoRefreshInterval)" @update:model-value="onIntervalChange">
          <SelectTrigger class="h-7 w-auto min-w-24 text-xs">
            <Clock class="mr-1 size-3" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="0">{{ t("serverDashboard.off") }}</SelectItem>
            <SelectItem value="1">1s</SelectItem>
            <SelectItem value="2">2s</SelectItem>
            <SelectItem value="5">5s</SelectItem>
            <SelectItem value="10">10s</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" size="sm" class="h-7 gap-1.5 px-2 text-xs" :disabled="loading" @click="handleRefresh">
          <Loader2 v-if="loading" class="h-3.5 w-3.5 animate-spin" />
          <RefreshCcw v-else class="h-3.5 w-3.5" />
          {{ t("grid.refresh") }}
        </Button>
      </div>
    </div>

    <div v-if="error" class="border-b bg-destructive/10 px-3 py-2 text-xs text-destructive">{{ error }}</div>

    <div class="relative min-h-0 flex-1">
      <div ref="scrollerRef" class="mysql-dashboard-scroller h-full min-h-0 overflow-y-auto" @scroll.passive="onScrollerScroll">
        <div ref="scrollerContentRef" class="flex flex-col gap-3 p-3">
          <div v-if="innodb || innodbError" class="space-y-2 rounded-lg border p-3 text-xs">
            <div class="flex items-center justify-between">
              <strong>{{ t("serverDashboard.innodbStatus") }}</strong
              ><Button variant="ghost" size="sm" class="h-6" @click="clearInnodb">{{ t("common.close") }}</Button>
            </div>
            <p v-if="innodbError" role="alert" class="text-destructive">{{ innodbError }}</p>
            <template v-if="innodb">
              <p>{{ t("serverDashboard.innodbPages", { pages: innodb.pages ?? "—", free: innodb.free ?? "—", dirty: innodb.dirty ?? "—", hit: innodb.hit == null ? "—" : innodb.hit.toFixed(2) + "%" }) }}</p>
              <p>{{ t("serverDashboard.innodbPending", { reads: innodb.reads ?? "—", writes: innodb.writes ?? "—" }) }}</p>
              <p v-if="innodb.reads || innodb.writes" class="text-muted-foreground">{{ t("serverDashboard.innodbIoHint") }}</p>
              <template v-if="innodb.deadlock">
                <p class="font-medium text-destructive">{{ t("serverDashboard.innodbDeadlock") }}</p>
                <pre class="max-h-44 overflow-auto rounded bg-muted p-2">{{ innodb.deadlock }}</pre>
              </template>
              <details>
                <summary class="cursor-pointer">{{ t("serverDashboard.innodbRaw") }}</summary>
                <pre class="mt-2 max-h-72 overflow-auto bg-muted p-2">{{ innodb.raw }}</pre>
              </details>
            </template>
          </div>
          <div class="grid shrink-0 grid-cols-2 gap-3 sm:grid-cols-4">
            <MetricCard :label="t('serverDashboard.qps')" :value="formatRate(qps)" :icon="Gauge" />
            <MetricCard :label="t('serverDashboard.connections')" :value="`${formatNumber(threadsConnected)}${maxConnections ? ' / ' + formatNumber(maxConnections) : ''}`" :icon="Users" />
            <MetricCard :label="t('serverDashboard.running')" :value="formatNumber(threadsRunning)" :icon="Activity" />
            <MetricCard :label="t('serverDashboard.trafficIn')" :value="formatBytesPerSec(rate('Bytes_received'))" :icon="ArrowDownUp" />
            <MetricCard :label="t('serverDashboard.trafficOut')" :value="formatBytesPerSec(rate('Bytes_sent'))" :icon="ArrowDownUp" />
            <MetricCard :label="t('serverDashboard.slowQueries')" :value="formatNumber(slowQueries)" :icon="TriangleAlert" />
            <MetricCard :label="t('serverDashboard.uptime')" :value="formatUptime(uptimeSeconds)" :icon="Timer" />
            <MetricCard :label="t('serverDashboard.innodbHit')" :value="innodbHit === null ? '—' : innodbHit.toFixed(2) + '%'" :icon="Database" />
          </div>

          <div class="grid shrink-0 grid-cols-1 gap-3 xl:grid-cols-2">
            <MetricLineChart :title="t('serverDashboard.qpsChart')" :labels="chartLabels" :series="qpsSeries" :value-formatter="formatRate" />
            <MetricLineChart :title="t('serverDashboard.sessionsChart')" :labels="chartLabels" :series="sessionsSeries" :value-formatter="formatRate" />
            <MetricLineChart :title="t('serverDashboard.trafficChart')" :labels="chartLabels" :series="trafficSeries" :value-formatter="formatBytes" />
            <MetricLineChart :title="t('serverDashboard.commandChart')" :labels="chartLabels" :series="commandSeries" :value-formatter="formatRate" />
          </div>

          <div class="flex shrink-0 flex-col rounded-lg border bg-card">
            <button type="button" class="flex w-full shrink-0 items-center gap-2 px-3 py-2 text-left text-xs font-medium hover:bg-accent/40" @click="showStatusTable = !showStatusTable">
              <ChevronRight class="h-3.5 w-3.5 transition-transform" :class="{ 'rotate-90': showStatusTable }" />
              {{ t("serverDashboard.rawStatus") }}
              <Badge variant="secondary" class="ml-1 h-4 rounded px-1 text-[10px]">{{ statusRows.length }}</Badge>
            </button>
            <div v-if="showStatusTable" class="flex flex-col border-t">
              <div class="flex h-9 shrink-0 items-center gap-1.5 border-b px-3">
                <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <input v-model="statusSearch" class="h-full w-full min-w-0 bg-transparent text-xs outline-none placeholder:text-muted-foreground" :placeholder="t('serverDashboard.filterStatus')" />
              </div>
              <div class="max-h-96 overflow-auto">
                <table class="w-full border-collapse text-xs">
                  <tbody>
                    <tr v-for="row in statusRows" :key="row.name" class="border-b last:border-0 hover:bg-accent/40">
                      <td class="whitespace-nowrap px-3 py-1 font-mono text-muted-foreground">{{ row.name }}</td>
                      <td class="px-3 py-1 font-mono tabular-nums">{{ row.value }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="hasScrollbarOverflow" ref="scrollbarTrackRef" class="mysql-dashboard-scrollbar" :class="{ 'mysql-dashboard-scrollbar--scrolling': isScrollbarScrolling, 'mysql-dashboard-scrollbar--dragging': isScrollbarDragging }" @pointerdown="onScrollbarTrackPointerDown">
        <div class="mysql-dashboard-scrollbar__thumb" :style="scrollbarThumbStyle" @pointerdown.stop="onScrollbarThumbPointerDown" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.mysql-dashboard-scroller {
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.mysql-dashboard-scroller::-webkit-scrollbar {
  width: 0;
  height: 0;
}

.mysql-dashboard-scrollbar {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 10;
  width: 12px;
  cursor: default;
  opacity: 0;
  transition: opacity 120ms ease;
}

.mysql-dashboard-scrollbar--scrolling,
.mysql-dashboard-scrollbar:hover,
.mysql-dashboard-scrollbar--dragging {
  opacity: 1;
}

.mysql-dashboard-scrollbar__thumb {
  position: absolute;
  right: 2px;
  width: 6px;
  min-height: 24px;
  border-radius: 999px;
  background: color-mix(in oklch, var(--foreground) 30%, transparent);
  transition:
    background-color 120ms ease,
    width 120ms ease,
    right 120ms ease;
}

.mysql-dashboard-scrollbar:hover .mysql-dashboard-scrollbar__thumb,
.mysql-dashboard-scrollbar--dragging .mysql-dashboard-scrollbar__thumb {
  right: 1px;
  width: 8px;
  background: color-mix(in oklch, var(--foreground) 48%, transparent);
}
</style>
