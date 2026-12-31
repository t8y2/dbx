<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { AlertTriangle, CircleAlert, CircleCheck, Loader2, RefreshCw, RotateCcw, ShieldAlert } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { translateBackendError } from "@/i18n/backend-errors";
import { discoverBatchRefreshTables, forceRefreshSingleTableStructure } from "@/lib/sidebar/batchForceRefreshExecutor";
import {
  batchStructureRefreshScopeKind,
  createInitialBatchRefreshItems,
  DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY,
  isLargeBatchStructureRefresh,
  LARGE_BATCH_STRUCTURE_REFRESH_THRESHOLD,
  resetFailedItemsForRetry,
  runBatchForceRefresh,
  selectRetryFailedTargets,
  summarizeBatchRefreshItems,
  type BatchStructureRefreshItemState,
  type BatchStructureRefreshProgress,
  type BatchStructureRefreshTableTarget,
  type OpenTableViewSyncSummary,
} from "@/lib/sidebar/batchForceRefreshTableStructures";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { TreeNode } from "@/types/database";

const props = defineProps<{ node: TreeNode }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

type DialogPhase = "discovering" | "discover_error" | "empty" | "confirm" | "running" | "finished";

const phase = ref<DialogPhase>("discovering");
const discoverError = ref("");
const items = ref<BatchStructureRefreshItemState[]>([]);
const progress = ref<BatchStructureRefreshProgress>(summarizeBatchRefreshItems([]));
const runOutcome = ref<"completed" | "partial_failure" | "cancelled" | "empty">("completed");
const syncOpenViews = ref(true);
const filterMode = ref<"all" | "failed">("all");
const cancelRequested = ref(false);
const viewSyncSummary = ref<OpenTableViewSyncSummary | null>(null);

let activeController: AbortController | null = null;
let disposed = false;

const scopeKind = computed(() => batchStructureRefreshScopeKind(props.node.type));
const scopeKindLabel = computed(() => {
  if (scopeKind.value === "schema") return t("batchStructureRefresh.scopeSchema");
  if (scopeKind.value === "tables") return t("batchStructureRefresh.scopeTables");
  return t("batchStructureRefresh.scopeDatabase");
});

const scopeDisplayName = computed(() => {
  const parts = [props.node.catalog, props.node.database, props.node.schema].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(" / ") : props.node.label;
});

const allTargets = computed(() => items.value.map((item) => item.target));
const isLargeScope = computed(() => isLargeBatchStructureRefresh(items.value.length));
const matchingOpenViews = computed(() => (phase.value === "confirm" ? queryStore.findMatchingOpenTableViews(allTargets.value) : []));
const dirtyOpenViewsCount = computed(() => matchingOpenViews.value.filter((view) => view.dirty).length);

const failedCount = computed(() => progress.value.failed);
const visibleItems = computed(() => (filterMode.value === "failed" && failedCount.value > 0 ? items.value.filter((item) => item.status === "failed") : items.value));
const isBusy = computed(() => phase.value === "running");

const syncedOpenViewsTotal = computed(() => (viewSyncSummary.value ? viewSyncSummary.value.syncedStructureCount + viewSyncSummary.value.syncedDdlCount : 0));
const skippedDirtyTableNames = computed(() => viewSyncSummary.value?.skippedDirtyTabs.map((tab) => tab.tableName).join(", ") ?? "");

const progressBarClass = computed(() => {
  if (phase.value === "finished" && runOutcome.value === "completed") return "bg-emerald-600 dark:bg-emerald-500";
  if (failedCount.value > 0) return "bg-amber-500";
  return "bg-primary";
});

function mergeViewSyncSummary(previous: OpenTableViewSyncSummary | null, next: OpenTableViewSyncSummary): OpenTableViewSyncSummary {
  if (!previous) return next;
  const skippedByTabId = new Map<string, { tabId: string; title: string; tableName: string }>();
  for (const item of previous.skippedDirtyTabs) skippedByTabId.set(item.tabId, item);
  for (const item of next.skippedDirtyTabs) skippedByTabId.set(item.tabId, item);
  return {
    syncedStructureCount: previous.syncedStructureCount + next.syncedStructureCount,
    syncedDdlCount: previous.syncedDdlCount + next.syncedDdlCount,
    skippedDirtyTabs: [...skippedByTabId.values()],
    failedCount: previous.failedCount + next.failedCount,
  };
}

async function discoverTables() {
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  phase.value = "discovering";
  discoverError.value = "";
  items.value = [];
  progress.value = summarizeBatchRefreshItems([]);
  viewSyncSummary.value = null;
  filterMode.value = "all";

  const connection = props.node.connectionId ? connectionStore.getConfig(props.node.connectionId) : undefined;
  if (!connection) {
    discoverError.value = t("batchStructureRefresh.discoverFailed", { message: "Connection not found" });
    phase.value = "discover_error";
    return;
  }

  try {
    const discovered = await discoverBatchRefreshTables({
      node: props.node,
      connection,
      ensureConnected: (id) => connectionStore.ensureConnected(id),
      signal: controller.signal,
    });
    if (disposed || controller.signal.aborted) return;
    items.value = createInitialBatchRefreshItems(discovered);
    progress.value = summarizeBatchRefreshItems(items.value);
    phase.value = discovered.length === 0 ? "empty" : "confirm";
  } catch (error) {
    if (disposed || controller.signal.aborted) return;
    discoverError.value = translateBackendError(t, error);
    phase.value = "discover_error";
  } finally {
    if (activeController === controller) activeController = null;
  }
}

async function executeRefresh(targetKeys?: ReadonlySet<string>, preserveViewSummary = false) {
  const connection = props.node.connectionId ? connectionStore.getConfig(props.node.connectionId) : undefined;
  if (!connection) return;

  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  cancelRequested.value = false;
  phase.value = "running";
  if (!preserveViewSummary) viewSyncSummary.value = null;

  const result = await runBatchForceRefresh({
    items: items.value,
    targetKeys,
    concurrency: DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY,
    signal: controller.signal,
    formatError: (error) => translateBackendError(t, error),
    refreshTable: (target: BatchStructureRefreshTableTarget, signal: AbortSignal) =>
      forceRefreshSingleTableStructure({
        target,
        connection,
        signal,
        onTableRefreshed: async (refreshedTarget) => {
          connectionStore.invalidateCompletionTableCache(refreshedTarget.connectionId, refreshedTarget.database, refreshedTarget.tableName, refreshedTarget.schema || undefined, refreshedTarget.catalog);
          await connectionStore.refreshTableColumnsTree(refreshedTarget.connectionId, refreshedTarget.database, refreshedTarget.tableName, refreshedTarget.schema || undefined, refreshedTarget.catalog).catch(() => undefined);
        },
      }),
    onProgress: (snapshot) => {
      if (disposed) return;
      items.value = snapshot.items;
      progress.value = snapshot.progress;
    },
  });

  if (activeController === controller) activeController = null;
  if (disposed) return;

  items.value = result.items;
  progress.value = result.progress;
  runOutcome.value = result.status;
  cancelRequested.value = false;

  if (result.succeededTargets.length > 0 && props.node.connectionId) {
    connectionStore.invalidateCompletionCache(props.node.connectionId, props.node.database ?? "");
    if (syncOpenViews.value) {
      const nextSummary = await queryStore.syncRefreshedTableViews(result.succeededTargets);
      if (!disposed) {
        viewSyncSummary.value = preserveViewSummary ? mergeViewSyncSummary(viewSyncSummary.value, nextSummary) : nextSummary;
      }
    }
  }

  if (!disposed) {
    if (result.progress.failed === 0) filterMode.value = "all";
    phase.value = "finished";
  }
}

function startInitialRefresh() {
  void executeRefresh(undefined, false);
}

function retryFailedTables() {
  const failedTargets = selectRetryFailedTargets(items.value);
  if (failedTargets.length === 0) return;
  items.value = resetFailedItemsForRetry(items.value);
  progress.value = summarizeBatchRefreshItems(items.value);
  void executeRefresh(new Set(failedTargets.map((target) => target.key)), true);
}

function cancelActiveRefresh() {
  cancelRequested.value = true;
  activeController?.abort();
}

function handleDialogOpenChange(open: boolean) {
  if (!open && !isBusy.value) {
    activeController?.abort();
    emit("close");
  }
}

onMounted(() => {
  void discoverTables();
});

onBeforeUnmount(() => {
  disposed = true;
  activeController?.abort();
});
</script>

<template>
  <Dialog :open="true" @update:open="handleDialogOpenChange">
    <DialogContent :show-close-button="!isBusy" class="grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-[560px]" data-testid="batch-force-refresh-structures-dialog">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <RefreshCw class="h-4 w-4 text-primary" :class="{ 'animate-spin': phase === 'discovering' || phase === 'running' }" />
          <span>{{ t("batchStructureRefresh.title") }}</span>
        </DialogTitle>
        <DialogDescription class="flex flex-wrap items-center gap-1.5" aria-live="polite">
          <span class="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">{{ scopeKindLabel }}</span>
          <span class="truncate font-mono text-xs" :title="scopeDisplayName">{{ scopeDisplayName }}</span>
        </DialogDescription>
      </DialogHeader>

      <!-- Discovering -->
      <div v-if="phase === 'discovering'" class="flex items-center gap-3 rounded-md border bg-muted/30 px-4 py-6 text-sm text-muted-foreground">
        <Loader2 class="h-4 w-4 shrink-0 animate-spin text-primary" />
        <span>{{ t("batchStructureRefresh.discovering", { scope: scopeDisplayName }) }}</span>
      </div>

      <!-- Discovery failed -->
      <div v-else-if="phase === 'discover_error'" class="flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-4 text-sm text-destructive">
        <CircleAlert class="mt-0.5 h-4 w-4 shrink-0" />
        <p class="break-words">{{ t("batchStructureRefresh.discoverFailed", { message: discoverError }) }}</p>
      </div>

      <!-- Empty scope -->
      <div v-else-if="phase === 'empty'" class="rounded-md border bg-muted/30 px-4 py-6 text-center">
        <p class="text-sm font-medium">{{ t("batchStructureRefresh.emptyTitle") }}</p>
        <p class="mt-1 text-xs text-muted-foreground">{{ t("batchStructureRefresh.emptyDescription", { scope: scopeDisplayName }) }}</p>
      </div>

      <!-- Confirm & options -->
      <div v-else-if="phase === 'confirm'" class="grid gap-3">
        <div class="rounded-md border bg-muted/30 px-3.5 py-3 text-sm">
          <p class="text-foreground">{{ t("batchStructureRefresh.confirmDescription", { count: items.length }) }}</p>
          <p class="mt-1.5 text-xs text-muted-foreground">{{ t("batchStructureRefresh.concurrencyHint", { concurrency: DEFAULT_BATCH_STRUCTURE_REFRESH_CONCURRENCY }) }}</p>
        </div>

        <div v-if="isLargeScope" class="flex items-start gap-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3.5 py-3 text-xs text-amber-800 dark:text-amber-200" data-testid="batch-refresh-large-warning">
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div class="grid gap-0.5">
            <p class="font-medium">{{ t("batchStructureRefresh.largeScopeTitle") }}</p>
            <p class="leading-relaxed">{{ t("batchStructureRefresh.largeScopeWarning", { count: items.length, threshold: LARGE_BATCH_STRUCTURE_REFRESH_THRESHOLD }) }}</p>
          </div>
        </div>

        <div class="flex items-start justify-between gap-3 rounded-md border px-3.5 py-3">
          <div class="grid gap-1">
            <label for="batch-refresh-sync-open-views" class="cursor-pointer text-sm font-medium">{{ t("batchStructureRefresh.syncOpenViewsLabel") }}</label>
            <p class="text-xs text-muted-foreground">{{ t("batchStructureRefresh.syncOpenViewsHint") }}</p>
            <p v-if="matchingOpenViews.length > 0" class="text-xs text-foreground/80">
              {{ t("batchStructureRefresh.openViewsDetected", { count: matchingOpenViews.length }) }}
            </p>
            <p v-if="dirtyOpenViewsCount > 0" class="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300" data-testid="batch-refresh-dirty-preview">
              <ShieldAlert class="h-3.5 w-3.5 shrink-0" />
              <span>{{ t("batchStructureRefresh.dirtyOpenViewsHint", { dirty: dirtyOpenViewsCount }) }}</span>
            </p>
          </div>
          <Switch id="batch-refresh-sync-open-views" class="mt-0.5" :model-value="syncOpenViews" @update:model-value="(val) => (syncOpenViews = Boolean(val))" />
        </div>
      </div>

      <!-- Running & Finished -->
      <div v-else class="grid min-h-0 gap-3">
        <div class="grid gap-2">
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="font-medium text-foreground" aria-live="polite" data-testid="batch-refresh-progress-text">
              {{ t("batchStructureRefresh.progressSummary", { completed: progress.completed, total: progress.total, percent: progress.percent }) }}
            </span>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-emerald-600 dark:text-emerald-400">{{ t("batchStructureRefresh.succeededCount", { count: progress.succeeded }) }}</span>
              <span v-if="progress.failed > 0" class="text-destructive">{{ t("batchStructureRefresh.failedCount", { count: progress.failed }) }}</span>
              <span v-if="progress.cancelled > 0" class="text-muted-foreground">{{ t("batchStructureRefresh.cancelledCount", { count: progress.cancelled }) }}</span>
            </div>
          </div>
          <div class="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" :aria-valuenow="progress.percent" aria-valuemin="0" aria-valuemax="100">
            <div class="h-full rounded-full transition-all duration-200" :class="progressBarClass" :style="{ width: `${progress.percent}%` }" />
          </div>
        </div>

        <div v-if="phase === 'finished'" class="grid gap-1.5">
          <div
            class="flex items-start gap-2 rounded-md border px-3 py-2 text-xs"
            :class="runOutcome === 'completed' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200' : runOutcome === 'partial_failure' ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200' : 'border-border bg-muted/40 text-muted-foreground'"
            data-testid="batch-refresh-outcome-banner"
          >
            <CircleCheck v-if="runOutcome === 'completed'" class="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <AlertTriangle v-else-if="runOutcome === 'partial_failure'" class="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <CircleAlert v-else class="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {{
                runOutcome === "completed"
                  ? t("batchStructureRefresh.completedAll", { count: progress.succeeded })
                  : runOutcome === "partial_failure"
                    ? t("batchStructureRefresh.completedPartial", { succeeded: progress.succeeded, failed: progress.failed })
                    : t("batchStructureRefresh.completedCancelled", { succeeded: progress.succeeded, failed: progress.failed, cancelled: progress.cancelled })
              }}
            </span>
          </div>

          <div v-if="viewSyncSummary && syncedOpenViewsTotal > 0" class="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-1.5 text-xs text-foreground/85" data-testid="batch-refresh-synced-views">
            <CircleCheck class="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{{ t("batchStructureRefresh.syncedOpenViewsSummary", { synced: syncedOpenViewsTotal }) }}</span>
          </div>

          <div v-if="viewSyncSummary && viewSyncSummary.skippedDirtyTabs.length > 0" class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200" data-testid="batch-refresh-skipped-dirty-views">
            <ShieldAlert class="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span class="break-words">{{ t("batchStructureRefresh.skippedDirtyViewsNotice", { dirty: viewSyncSummary.skippedDirtyTabs.length, tables: skippedDirtyTableNames }) }}</span>
          </div>

          <div v-if="viewSyncSummary && viewSyncSummary.failedCount > 0" class="flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs text-destructive">
            <CircleAlert class="h-3.5 w-3.5 shrink-0" />
            <span>{{ t("batchStructureRefresh.failedViewSyncNotice", { count: viewSyncSummary.failedCount }) }}</span>
          </div>
        </div>

        <div v-if="failedCount > 0" class="flex items-center gap-1.5">
          <Button size="sm" :variant="filterMode === 'all' ? 'secondary' : 'ghost'" class="h-7 px-2.5 text-xs" @click="filterMode = 'all'">
            {{ t("batchStructureRefresh.filterAll", { count: progress.total }) }}
          </Button>
          <Button size="sm" :variant="filterMode === 'failed' ? 'secondary' : 'ghost'" class="h-7 px-2.5 text-xs text-destructive" data-testid="batch-refresh-filter-failed" @click="filterMode = 'failed'">
            {{ t("batchStructureRefresh.filterFailed", { count: failedCount }) }}
          </Button>
        </div>

        <ul class="max-h-[42vh] min-h-0 overflow-y-auto rounded-md border" data-testid="batch-refresh-table-list">
          <li v-for="item in visibleItems" :key="item.target.key" class="grid gap-1 border-b px-3 py-2 last:border-b-0">
            <div class="flex min-w-0 items-center justify-between gap-3">
              <span class="truncate font-mono text-xs font-medium" :title="item.target.displayName">{{ item.target.displayName }}</span>
              <span v-if="item.status === 'succeeded'" class="flex shrink-0 items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
                <CircleCheck class="h-3.5 w-3.5" />
                {{ t("batchStructureRefresh.statusSucceeded") }}
              </span>
              <span v-else-if="item.status === 'failed'" class="flex shrink-0 items-center gap-1 text-xs text-destructive">
                <CircleAlert class="h-3.5 w-3.5" />
                {{ t("batchStructureRefresh.statusFailed") }}
              </span>
              <span v-else-if="item.status === 'running'" class="flex shrink-0 items-center gap-1 text-xs text-primary">
                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                {{ t("batchStructureRefresh.statusRunning") }}
              </span>
              <span v-else-if="item.status === 'cancelled'" class="shrink-0 text-xs text-muted-foreground">
                {{ t("batchStructureRefresh.statusCancelled") }}
              </span>
              <span v-else class="shrink-0 text-xs text-muted-foreground">
                {{ t("batchStructureRefresh.statusPending") }}
              </span>
            </div>
            <p v-if="item.error" class="break-words text-xs text-destructive">{{ item.error }}</p>
          </li>
        </ul>
      </div>

      <DialogFooter class="gap-2">
        <template v-if="phase === 'discovering'">
          <Button variant="outline" @click="handleDialogOpenChange(false)">{{ t("common.cancel") }}</Button>
        </template>
        <template v-else-if="phase === 'discover_error'">
          <Button variant="outline" @click="handleDialogOpenChange(false)">{{ t("common.close") }}</Button>
          <Button @click="discoverTables">
            <RotateCcw class="mr-1.5 h-3.5 w-3.5" />
            {{ t("batchStructureRefresh.retryDiscover") }}
          </Button>
        </template>
        <template v-else-if="phase === 'empty'">
          <Button @click="handleDialogOpenChange(false)">{{ t("common.close") }}</Button>
        </template>
        <template v-else-if="phase === 'confirm'">
          <Button variant="outline" @click="handleDialogOpenChange(false)">{{ t("common.cancel") }}</Button>
          <Button data-testid="batch-refresh-start-btn" @click="startInitialRefresh">
            <RefreshCw class="mr-1.5 h-3.5 w-3.5" />
            {{ isLargeScope ? t("batchStructureRefresh.confirmLargeRefresh", { count: items.length }) : t("batchStructureRefresh.startRefresh") }}
          </Button>
        </template>
        <template v-else-if="phase === 'running'">
          <Button variant="outline" :disabled="cancelRequested" data-testid="batch-refresh-cancel-btn" @click="cancelActiveRefresh">
            {{ cancelRequested ? t("batchStructureRefresh.cancelling") : t("batchStructureRefresh.cancelRefresh") }}
          </Button>
        </template>
        <template v-else>
          <Button v-if="failedCount > 0" variant="outline" data-testid="batch-refresh-retry-failed-btn" @click="retryFailedTables">
            <RotateCcw class="mr-1.5 h-3.5 w-3.5" />
            {{ t("batchStructureRefresh.retryFailed", { count: failedCount }) }}
          </Button>
          <Button data-testid="batch-refresh-close-btn" @click="handleDialogOpenChange(false)">{{ t("common.close") }}</Button>
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
