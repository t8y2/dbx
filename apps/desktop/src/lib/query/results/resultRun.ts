import { toRaw } from "vue";
import type { QueryResult, BatchSqlExecution, QueryResultRun, QueryTab, ResultResidency } from "@/types/database";
import { uuid } from "@/lib/common/utils";
import { estimateQueryResultsBytes } from "@/lib/tabs/queryResultSize";
import { clearLegacySortBaseline } from "./resultOrder";
import { captureResultPayload, releaseResultObjectPayload } from "./resultPayload";
import { captureResultViewState } from "./resultViewState";

export function cloneBatchSqlExecution(batch: BatchSqlExecution | undefined): BatchSqlExecution | undefined {
  return batch ? { ...batch, executionTarget: batch.executionTarget ? { ...batch.executionTarget } : undefined, items: batch.items.map((item) => ({ ...item })) } : undefined;
}

export function touchResult(tab: QueryTab | undefined, accessedAt = Date.now(), options: { reuseEstimatedBytes?: boolean } = {}) {
  if (tab?.result || tab?.results) {
    tab.resultAccessedAt = accessedAt;
    // 纯访问路径（如切换标签页）可复用已算好的估算值：estimateQueryResultsBytes
    // 会同步深遍历整份结果集，挂在 sync watch 上会直接阻塞切页交互。
    if (!options.reuseEstimatedBytes || tab.resultEstimatedBytes === undefined) {
      tab.resultEstimatedBytes = estimateQueryResultsBytes(tab.result, tab.results);
    }
    tab.resultCacheState = "memory";
    tab.resultEvicted = undefined;
  }
}

export function clearResultRuns(tab: QueryTab) {
  for (const run of tab.resultRuns ?? []) clearResultRunPayload(run);
  tab.resultRuns = undefined;
  tab.activeResultRunId = undefined;
}

export function clearResultRunPayload(run: QueryResultRun, options: { evicted?: boolean; retained?: ReadonlySet<QueryResult> } = {}) {
  // Eviction drops this owner's references. Other runs and the displayed
  // page can still share individual results even with different arrays.
  if (!options.evicted) {
    for (const result of new Set([run.result, ...(run.results ?? [])])) {
      if (result && !options.retained?.has(toRaw(result))) releaseResultObjectPayload(result);
    }
  }
  Object.assign(run, captureResultPayload({}));
  clearLegacySortBaseline(run);
  run.resultSessionId = undefined;
  run.resultClientSessionId = undefined;
  run.resultEstimatedBytes = undefined;
  run.resultEvicted = options.evicted ? true : undefined;
  run.resultCacheState = options.evicted ? "disk" : undefined;
}

// The open-tabs record owns these fields. Its edits can be newer than
// the row snapshot, including an explicit unpin (undefined).
export function withCurrentRunMetadata(cached: QueryResultRun, current: QueryResultRun | undefined): QueryResultRun {
  if (!current) return cached;
  // An in-flight count can complete after eviction. Only the same live
  // page can supersede the count recorded alongside the cached rows.
  const samePage = current.resultViewGeneration && current.resultViewGeneration === cached.resultViewGeneration && current.resultCountSql === cached.resultCountSql;
  return { ...cached, title: current.title, customTitle: current.customTitle, pinned: current.pinned, ...(samePage && current.resultTotalRowCountLoading !== undefined ? { resultTotalRowCount: current.resultTotalRowCount, resultTotalRowCountLoading: current.resultTotalRowCountLoading } : {}) };
}

export function mergeCachedRunMetadata(tab: QueryTab, runs: QueryResultRun[]): QueryResultRun[] {
  // A whole-tab snapshot can outlive a closed sibling. When available,
  // the open tab owns membership, display order and edits.
  if (!tab.resultRuns) return runs;
  const cached = new Map(runs.map((run) => [run.id, run]));
  return tab.resultRuns.flatMap((run) => {
    const snapshot = cached.get(run.id);
    return snapshot ? [withCurrentRunMetadata(snapshot, run)] : [];
  });
}

export function nextResultRunSequence(tab: QueryTab): number {
  const pending = (tab.parallelResultRuns ?? []).reduce((max, run) => Math.max(max, run.sequence), tab.pendingResultRun?.sequence ?? 0);
  return (tab.resultRuns ?? []).reduce((max, run) => Math.max(max, run.sequence), pending) + 1;
}

// Background workers can finish after a foreground tab reserves its position.
// Show the pending tab and commit its result in the same slot.
export function insertResultRun(runs: QueryResultRun[], run: QueryResultRun): QueryResultRun[] {
  const index = runs.findIndex((item) => item.sequence > run.sequence);
  return index < 0 ? [...runs, run] : [...runs.slice(0, index), run, ...runs.slice(index)];
}

/**
 * Whether the active result run currently owns the displayed result object.
 * Background follow-ups (metadata analysis, row counts) may only persist their
 * updates into a run that still displays the result they analyzed; a run the
 * user switched to mid-execution must not receive that result.
 */
export function activeResultRunOwnsDisplayedResult(tab: QueryTab): boolean {
  if (!tab.activeResultRunId) return false;
  const run = tab.resultRuns?.find((item) => item.id === tab.activeResultRunId);
  return run?.result === tab.result || !!run?.results?.some((item) => item === tab.result);
}

export function resultRunHasPayload(run: QueryResultRun): boolean {
  return !!run.result || !!run.results?.length;
}

export function captureResultResidency(owner: ResultResidency): ResultResidency {
  return {
    resultSessionId: owner.resultSessionId,
    resultClientSessionId: owner.resultClientSessionId,
    resultAccessedAt: owner.resultAccessedAt,
    resultEstimatedBytes: owner.resultEstimatedBytes,
    resultCacheKey: owner.resultCacheKey,
    resultCacheState: owner.resultCacheState,
    resultEvicted: owner.resultEvicted,
  } satisfies Record<keyof ResultResidency, unknown>;
}

// Capture, update and projection share one exhaustive field list per owner.
// Explicit undefined values clear metadata from the previously displayed run.
export function captureRunState(owner: QueryTab | QueryResultRun) {
  return {
    ...captureResultPayload(owner),
    ...captureResultViewState(owner),
    ...captureResultResidency(owner),
    batchSqlExecution: cloneBatchSqlExecution(owner.batchSqlExecution),
  };
}

export function projectResultRun(tab: QueryTab, run: QueryResultRun) {
  const state = captureRunState(run);
  state.result ??= state.results?.[state.activeResultIndex ?? 0];
  state.resultViewGeneration ??= uuid();
  tab.activeResultRunId = run.id;
  Object.assign(tab, state);
  const selectedView = state.resultOutput?.selectedViewWhileRunning;
  if (selectedView) tab.uiState = { ...tab.uiState, activeOutputView: selectedView };
  touchResult(tab, Date.now(), { reuseEstimatedBytes: true });
}
