import { markRaw } from "vue";
import type { QueryTab } from "@/types/database";
import { readTabResultSnapshot, type TabResultSnapshot } from "@/lib/tabs/tabResultCache";
import { markQueryResultRowsRaw, markQueryResultsRowsRaw, markQueryResultRunsRowsRaw } from "./resultPayload";
import { mergeCachedRunMetadata, projectResultRun, resultRunHasPayload, touchResult, withCurrentRunMetadata } from "./resultRun";
import { applyLocalSortView } from "./resultViewState";

// A user action can span several reads (e.g. looking for the first available
// sibling after closing a result). Only a new action may claim the tab.
export function createResultSelection(findTab: (id: string) => QueryTab | undefined, evictInactive: (tab: QueryTab) => void) {
  const selections = new WeakMap<QueryTab, { reading: boolean }>();

  function invalidate(tab: QueryTab) {
    selections.set(tab, { reading: false });
  }

  // A background reload must yield to an explicit choice, including one
  // already waiting for disk when the tab becomes visible.
  function observe(tab: QueryTab) {
    const selection = selections.get(tab);
    const reading = selection?.reading;
    return () => !reading && selections.get(tab) === selection && findTab(tab.id) === tab;
  }

  function begin(tab: QueryTab, guard?: () => boolean) {
    const selection = { reading: false };
    selections.set(tab, selection);
    const current = () => selections.get(tab) === selection && findTab(tab.id) === tab && (!guard || guard());

    async function select(runId: string, trim = true) {
      const parallel = tab.parallelResultRuns?.find((run) => run.id === runId);
      if (parallel && current()) {
        projectResultRun(tab, parallel);
        return true;
      }
      if (tab.pendingResultRun?.id === runId && current()) {
        // A pending tab has no snapshot. Project its loading state without
        // making it the active owner of a saved result.
        if (tab.activeResultRunId) {
          projectResultRun(tab, tab.pendingResultRun);
          // Projection clones saved batches, but progress events still update the live batch.
          tab.batchSqlExecution = tab.pendingResultRun.batchSqlExecution;
          tab.activeResultRunId = undefined;
        }
        return true;
      }
      let run = tab.resultRuns?.find((item) => item.id === runId);
      if (!run || !current()) return false;
      if (!resultRunHasPayload(run)) {
        const key = run.resultCacheKey ?? tab.resultCacheKey;
        if (!key) return false;
        const { resultViewGeneration, activeResultRunId } = tab;
        selection.reading = true;
        let snapshot: TabResultSnapshot | undefined;
        try {
          snapshot = await readTabResultSnapshot(key, tab);
        } finally {
          selection.reading = false;
        }
        // A closed candidate is unavailable, but the same close action
        // can still look for its next sibling.
        if (!current() || !tab.resultRuns?.includes(run)) return false;
        if (tab.resultViewGeneration !== resultViewGeneration || tab.activeResultRunId !== activeResultRunId || (run.resultCacheKey ?? tab.resultCacheKey) !== key) {
          invalidate(tab);
          return false;
        }
        if (!resultRunHasPayload(run)) {
          const cached = snapshot?.resultRuns?.find((item) => item.id === runId);
          if (!cached || !resultRunHasPayload(cached)) return false;
          // Validate before installing any payload. No await between replacing
          // the metadata-only run and projecting its rows into the grid.
          const restored = {
            ...run,
            ...withCurrentRunMetadata(cached, run),
            id: run.id,
            sequence: run.sequence,
            sql: run.sql,
            createdAt: run.createdAt,
            activeResultIndex: run.activeResultIndex,
            resultCacheKey: run.resultCacheKey ?? cached.resultCacheKey,
            resultCacheState: "memory" as const,
            resultEvicted: undefined,
            resultEstimatedBytes: undefined,
          };
          markQueryResultRunsRowsRaw([restored]);
          tab.resultRuns = tab.resultRuns.map((item) => (item === run ? restored : item));
          run = restored;
        }
      }
      projectResultRun(tab, run);
      if (trim) evictInactive(tab);
      return true;
    }
    return { current, select };
  }

  async function setActiveResultRun(id: string, runId: string, options: { evictInactive?: boolean; isCurrent?: () => boolean } = {}) {
    const tab = findTab(id);
    if (!tab || (options.isCurrent && !options.isCurrent())) return false;
    return begin(tab, options.isCurrent).select(runId, options.evictInactive);
  }
  return { begin, observe, invalidate, setActiveResultRun };
}

export function restoreCachedResultPayload(tab: QueryTab, snapshot: TabResultSnapshot | undefined) {
  if (!snapshot) return false;
  // The cached rows may predate a background count. Keep its live state
  // through eviction, but never carry it across unrelated snapshots.
  const keepCount = tab.resultEvicted && tab.resultTotalRowCountLoading !== undefined && tab.resultViewGeneration && tab.resultViewGeneration === snapshot.resultViewGeneration && tab.resultCountSql === snapshot.resultCountSql;
  const results = snapshot.results ? markQueryResultsRowsRaw(snapshot.results) : undefined;
  const activeIndex = snapshot.activeResultIndex ?? 0;
  tab.results = results;
  tab.activeResultIndex = snapshot.activeResultIndex;
  tab.resultEditorFingerprint = snapshot.resultEditorFingerprint;
  tab.result = snapshot.result ? markQueryResultRowsRaw(snapshot.result) : results?.[activeIndex] ? markQueryResultRowsRaw(results[activeIndex]) : undefined;
  if (tab.result?.local_sort) applyLocalSortView(tab);
  tab.resultLocalSortOriginalRows = snapshot.resultLocalSortOriginalRows ? markRaw(snapshot.resultLocalSortOriginalRows) : undefined;
  tab.resultLocalSortOriginalLargeValueCells = snapshot.resultLocalSortOriginalLargeValueCells?.map((cell) => ({ ...cell }));
  tab.resultLocalSortOriginalRawKeyCells = snapshot.resultLocalSortOriginalRawKeyCells?.map((cell) => ({ ...cell }));
  tab.resultLocalSortOriginalMongoDocuments = snapshot.resultLocalSortOriginalMongoDocuments ? markRaw(snapshot.resultLocalSortOriginalMongoDocuments) : undefined;
  tab.resultLocalSortOriginalMongoCopyDocuments = snapshot.resultLocalSortOriginalMongoCopyDocuments ? markRaw(snapshot.resultLocalSortOriginalMongoCopyDocuments) : undefined;
  // 快照编解码会重建负载，落盘前的各 run 估算值不再对应恢复后的对象，
  // 置空让 projectResultRun 按需重算
  if (snapshot.resultRuns) {
    const runs = mergeCachedRunMetadata(tab, snapshot.resultRuns).map((run) => ({ ...run, resultEstimatedBytes: undefined }));
    markQueryResultRunsRowsRaw(runs);
    const byId = new Map(runs.map((run) => [run.id, run]));
    tab.resultRuns = tab.resultRuns?.map((run) => byId.get(run.id) ?? run) ?? runs;
  }
  tab.activeResultRunId = snapshot.activeResultRunId ?? tab.activeResultRunId;
  // Disk restore is the same logical result: keep the captured view identity.
  tab.resultViewGeneration = snapshot.resultViewGeneration ?? tab.resultViewGeneration;
  if (!tab.result && !tab.results && !tab.resultRuns) return false;

  tab.queryAnalysis = snapshot.queryAnalysis;
  tab.querySourceColumns = snapshot.querySourceColumns;
  tab.queryWriteTargets = snapshot.queryWriteTargets;
  tab.resultColumnComments = snapshot.resultColumnComments;
  tab.resultColumnTypeLabels = snapshot.resultColumnTypeLabels;
  tab.queryDisplaySourceColumns = snapshot.queryDisplaySourceColumns;
  tab.queryEditabilityReason = snapshot.queryEditabilityReason;
  tab.mongoEditTarget = snapshot.mongoEditTarget;
  // Data tab 的结果快照可能早于最近一次结构变更。已持有真实元数据时，
  // 不允许旧快照回滚列名或主键；若恢复后仍没有真实列，重新挂起编辑门控。
  if (tab.mode === "data" && tab.tableMeta?.columns.length) {
    // 保留当前真实元数据
  } else {
    tab.tableMeta = snapshot.tableMeta;
  }
  if (tab.mode === "data" && !tab.tableMeta?.columns.length) {
    tab.tableMetaPending = true;
  }
  tab.resultPageSql = snapshot.resultPageSql;
  // Cached rows and their pagination metadata describe the same result page.
  // Restoring this state must not change the global page-size defaults.
  tab.resultPageLimit = snapshot.resultPageLimit;
  tab.resultPageOffset = snapshot.resultPageOffset;
  tab.resultExecutedPageLimit = snapshot.resultExecutedPageLimit;
  tab.resultExecutedPageOffset = snapshot.resultExecutedPageOffset;
  tab.resultQueryResultMaxRowsOverride = undefined;
  tab.resultCountSql = snapshot.resultCountSql;
  if (!keepCount) {
    tab.resultTotalRowCount = snapshot.resultTotalRowCount;
    tab.resultTotalRowCountLoading = false;
  }
  tab.resultSessionId = undefined;
  tab.resultClientSessionId = undefined;
  tab.resultEvicted = undefined;
  tab.resultCacheState = "memory";
  touchResult(tab);
  return true;
}
