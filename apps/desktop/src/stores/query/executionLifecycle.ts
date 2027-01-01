import { useToast } from "@/composables/useToast";
import * as api from "@/lib/backend/api";
import { useConnectionStore } from "@/stores/connectionStore";
import { canCancelQueryExecution } from "@/lib/sql/queryExecutionState";
import { translateBackendError } from "@/i18n/backend-errors";
import type { QueryTab, QueryResult } from "@/types/database";
import { recordQueryCancellationLatency } from "@/lib/diagnostics/resourceLifecycleDiagnostics";
import { normalizeBackendError } from "@/lib/backend/errorUtils";
import { markQueryResultRowsRaw } from "@/lib/query/results/resultPayload";
import { touchResult } from "@/lib/query/results/resultRun";
import { applyLocalSortView, publishResultGeneration } from "@/lib/query/results/resultViewState";
import { clearLegacySortBaseline } from "@/lib/query/results/resultOrder";
import { frontendQueryTimeoutDelayMs } from "@/lib/sql/queryTimeout";
import i18n from "@/i18n";

const CANCEL_QUERY_TIMEOUT_SECS = 10;
const CANCEL_ACK_SETTLE_TIMEOUT_MS = 2_000;

export async function withFrontendQueryTimeout<T>(promise: Promise<T>, timeoutSecs: number, message: string, onTimeout?: () => void): Promise<T> {
  const timeoutMs = frontendQueryTimeoutDelayMs(timeoutSecs);
  if (timeoutMs === undefined) return promise;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function toErrorResult(e: unknown): NonNullable<QueryTab["result"]> {
  // Single funnel for every query execution failure, so backend messages DBX
  // knows about are shown in the active locale rather than as raw English.
  const error = normalizeBackendError(e) ?? undefined;
  const message = translateBackendError(i18n.global.t, e, e instanceof Error ? e.message : undefined);
  return markQueryResultRowsRaw({
    columns: ["Error"],
    execution_error: true,
    error,
    rows: [[message]],
    affected_rows: 0,
    execution_time_ms: 0,
  });
}

interface ExecutionContext {
  findExecutionTab: (id: string) => QueryTab | undefined;
  targetEpoch: (tab: QueryTab) => number;
  restorePendingResultRun: (tab: QueryTab, executionId: string) => boolean;
  pendingResultRunRestores: Map<string, string>;
  releaseReplacedResultLargeValues: (tab: QueryTab, ...previous: Array<QueryResult | undefined>) => void;
  finishBatchSqlExecution: (tab: QueryTab, executionId: string, cancelled: boolean) => void;
  failBatchSqlExecution: (tab: QueryTab, executionId: string, error: unknown, cancelled: boolean) => void;
  clearLiveBatchSqlExecution: (tab: QueryTab, executionId: string) => void;
}

interface ExecutionOptions {
  preserveResult?: (tab: QueryTab) => boolean;
  onPageCancel?: () => void;
}

export function createExecutionLifecycle({ findExecutionTab, targetEpoch, restorePendingResultRun, pendingResultRunRestores, releaseReplacedResultLargeValues, finishBatchSqlExecution, failBatchSqlExecution, clearLiveBatchSqlExecution }: ExecutionContext) {
  const redisMonitors = new Map<string, () => void>();
  const pendingResultRunPreparations = new WeakMap<QueryTab, string>();

  const active = new WeakMap<QueryTab, ReturnType<typeof track>>();

  function reset(tab: QueryTab) {
    tab.isExecuting = !!tab.parallelResultRuns?.length;
    tab.isCancelling = false;
    tab.executionId = undefined;
    tab.executingResultRunId = tab.isExecuting ? null : undefined;
    tab.pendingResultRun = undefined;
    tab.queryExecutionStartedAt = tab.parallelResultRuns?.[0]?.createdAt;
  }

  // A target switch invalidates publication immediately. Only the owner of the
  // running slot can clear its flags, including when the old target is gone.
  function track(tab: QueryTab, executionId: string, connectionId: string, { preserveResult, onPageCancel }: ExecutionOptions = {}) {
    const epoch = targetEpoch(tab);
    const cancelCount = tab.cancelRequestCount ?? 0;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const ownsSlot = (): boolean => active.get(tab) === run && tab.executionId === executionId;
    const current = (): QueryTab | undefined => (ownsSlot() && targetEpoch(tab) === epoch && findExecutionTab(tab.id) === tab ? tab : undefined);
    const cancelled = (): boolean => !current() || !!tab.isCancelling || (tab.cancelRequestCount ?? 0) !== cancelCount;

    function retire() {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      if (active.get(tab) !== run) return;
      active.delete(tab);
      if (tab.pendingResultRun?.id === executionId) {
        // Target changes clear the old grid. Retain its selection without
        // publishing a previous connection's rows under the new target.
        const previous = tab.pendingResultRun.previousRunId;
        if (!tab.activeResultRunId && !tab.result && previous && tab.resultRuns?.some((item) => item.id === previous)) tab.activeResultRunId = previous;
        tab.pendingResultRun = undefined;
      }
      if (pendingResultRunPreparations.get(tab) === executionId) pendingResultRunPreparations.delete(tab);
      pendingResultRunRestores.delete(executionId);
      clearLiveBatchSqlExecution(tab, executionId);
    }

    function finish() {
      const owns = ownsSlot();
      retire();
      if (!owns) return;
      if (targetEpoch(tab) !== epoch) {
        tab.liveQueryMessages = undefined;
        if (tab.batchSqlExecution?.executionId === executionId) tab.batchSqlExecution = undefined;
      }
      reset(tab);
    }

    function settle(status: "acknowledged" | "missing" | "failed", error?: unknown) {
      // Cancellation of a follow-up read cannot change a published SQL outcome.
      if (!current() || run.resultFinalized) {
        finish();
        return;
      }
      if (status === "failed") {
        useConnectionStore().recordConnectionLostError(connectionId, error);
        if (!current()) {
          finish();
          return;
        }
        failBatchSqlExecution(tab, executionId, error, false);
      }
      finishBatchSqlExecution(tab, executionId, status === "acknowledged");
      if (!onPageCancel && !restorePendingResultRun(tab, executionId) && status !== "missing" && !preserveResult?.(tab)) {
        publishError(tab, status === "failed" ? error : new Error("Query canceled"));
      }
      finish();
    }

    // A cancellation acknowledgement only means the request reached DBX.
    // Keep ownership until MySQL replies, including a possible rollback result.
    function pendingMysqlCancel() {
      if (!current() || run.resultFinalized) return;
      tab.isCancelling = false;
      useToast().toast(i18n.global.t("contextMenu.tableOperationOutcomeUnknown", { name: tab.title || tab.database }), 6000);
    }

    function acknowledge() {
      // Allow a normal response to win before falling back to local cleanup.
      if (!current()) {
        finish();
        return;
      }
      settleTimer = setTimeout(() => (run.waitForMysqlResponse ? pendingMysqlCancel() : settle("acknowledged")), CANCEL_ACK_SETTLE_TIMEOUT_MS);
    }

    const run = { executionId, current, cancelled, retire, finish, settle, acknowledge, pendingMysqlCancel, onPageCancel, resultFinalized: false, waitForMysqlResponse: false };
    active.set(tab, run);
    return run;
  }

  function beginExecution(tab: QueryTab, executionId: string, connectionId = tab.connectionId, runId: string | null = null, startedAt = Date.now(), options?: ExecutionOptions) {
    // Transfer the slot without emitting a transient idle state to synchronous watchers.
    active.get(tab)?.retire();
    const run = track(tab, executionId, connectionId, options);
    tab.isExecuting = true;
    tab.isCancelling = false;
    tab.executingResultRunId = runId;
    tab.queryExecutionStartedAt = startedAt;
    tab.executionId = executionId;
    return run;
  }

  function setExecuting(id: string, isExecuting: boolean) {
    const tab = findExecutionTab(id);
    if (!tab) return;
    if (!isExecuting) {
      active.get(tab)?.retire();
      reset(tab);
      return;
    }
    tab.isExecuting = true;
    tab.executingResultRunId = null;
    tab.queryExecutionStartedAt = Date.now();
  }

  function setExecutingWithId(id: string, executionId: string) {
    const tab = findExecutionTab(id);
    if (tab) beginExecution(tab, executionId);
  }

  function publishError(tab: QueryTab, e: unknown) {
    const previousDisplayedResults = [tab.result, ...(tab.results ?? [])];
    tab.result = toErrorResult(e);
    tab.results = undefined;
    tab.activeResultIndex = undefined;
    if (tab.resultSortMode === "local") {
      clearLegacySortBaseline(tab);
      applyLocalSortView(tab);
    }
    if (previousDisplayedResults.some(Boolean)) {
      releaseReplacedResultLargeValues(tab, ...previousDisplayedResults);
    }
    // An error result is a replacement, not the previous dataset.
    publishResultGeneration(tab, "execute");
    tab.resultSessionId = undefined;
    tab.resultClientSessionId = undefined;
    touchResult(tab);
  }

  function setErrorResult(id: string, e: any) {
    const tab = findExecutionTab(id);
    if (!tab) return;
    publishError(tab, e);
    setExecuting(id, false);
  }

  async function cancelTabExecution(id: string) {
    const tab = findExecutionTab(id);
    if (!tab || !canCancelQueryExecution(tab) || !tab.executionId) return false;
    const executionId = tab.executionId;
    const tracked = active.get(tab);
    const run = tracked?.executionId === executionId ? tracked : track(tab, executionId, tab.connectionId);
    tab.isCancelling = true;
    // Navigation uses this monotonic count even after a failed cancellation.
    tab.cancelRequestCount = (tab.cancelRequestCount ?? 0) + 1;
    const stopMonitor = redisMonitors.get(executionId);
    if (stopMonitor) {
      stopMonitor();
      return true;
    }
    if (pendingResultRunPreparations.get(tab) === executionId) {
      run.finish();
      return true;
    }
    // A cancelled page keeps the displayed rows but cannot reuse its cursor.
    if (run.current()) run.onPageCancel?.();
    const cancellationStartedAt = performance.now();
    try {
      const canceled = await withFrontendQueryTimeout(api.cancelQuery(executionId), CANCEL_QUERY_TIMEOUT_SECS, "Cancel request timed out after 10s.");
      if (canceled) run.acknowledge();
      else if (run.waitForMysqlResponse) run.pendingMysqlCancel();
      else run.settle("missing");
      return canceled;
    } catch (error) {
      if (run.waitForMysqlResponse) run.pendingMysqlCancel();
      else run.settle("failed", error);
      return false;
    } finally {
      recordQueryCancellationLatency(performance.now() - cancellationStartedAt);
    }
  }
  return { beginExecution, setExecuting, setExecutingWithId, setErrorResult, cancelTabExecution, redisMonitors, pendingResultRunPreparations };
}
