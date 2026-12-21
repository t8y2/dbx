import { buildRunSnapshot } from "./resultSnapshot";
import { markRaw, toRaw } from "vue";
import type { QueryResult, QueryTab, QueryResultRun } from "@/types/database";
import type { MultiDbResultRunExecution } from "@/types/sqlExecution";
import type { DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";
import { clearDataGridViewSnapshotsForTab } from "@/lib/dataGrid/dataGridViewStateCache";
import { uuid } from "@/lib/common/utils";
import * as api from "@/lib/backend/api";
import { buildTabResultSnapshot, deleteTabResultSnapshot, readTabResultSnapshot, tabResultCacheKey, writeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import { estimateResultOrderBytes, estimateQueryResultsBytes, selectInactiveResultEvictions } from "@/lib/tabs/queryResultSize";
import { encodeQueryResultArchive } from "@/lib/query/queryResultArchive";
import { clearLegacySortBaseline, sortResultRows } from "./resultOrder";
import { touchResult, clearResultRuns, clearResultRunPayload, withCurrentRunMetadata, mergeCachedRunMetadata, nextResultRunSequence, resultRunHasPayload, captureRunState, projectResultRun } from "./resultRun";
import { publishResultGeneration, applyLocalSortView } from "./resultViewState";
import { captureResultPayload, markQueryResultRowsRaw, markQueryResultsRowsRaw, markQueryResultRunsRowsRaw, assignDisplayedResult, releaseTabResultObjectPayloads } from "./resultPayload";
function resultRunCacheKey(tabId: string, runId: string): string {
  return `tab:${tabId}:run:${runId}`;
}

interface ResultLifecycleContext {
  tabs: { readonly value: QueryTab[] };
  isVisible: (id: string) => boolean;
  findExecutionTab: (id: string) => QueryTab | undefined;
  multiDbExecutionWorkers: ReadonlyMap<string, QueryTab>;
  closeResultSession: (tab: QueryTab) => Promise<void>;
  pendingResultRunRestores: Map<string, string>;
  transferResultCount: (from: QueryTab, to: QueryTab, generation: string | undefined) => void;
}

export function createResultLifecycle({ tabs, isVisible, findExecutionTab, multiDbExecutionWorkers, closeResultSession, pendingResultRunRestores, transferResultCount }: ResultLifecycleContext) {
  const MAX_CACHED_RESULTS = 5;
  const MAX_CACHED_RESULT_BYTES = 128 * 1024 * 1024;
  let resultCacheTrimScheduled = false;
  let resultCacheTrimRunning = false;
  let resultCacheTrimRequested = false;
  /** Invalidate estimates for every owner when an edit modifies a shared payload. */
  function invalidateResultEstimateForPayload(result: QueryResult | undefined) {
    if (!result) return;
    for (const tab of tabs.value) {
      if (tab.result === result || tab.results?.includes(result)) tab.resultEstimatedBytes = undefined;
      for (const run of tab.resultRuns ?? []) {
        if (run.result === result || run.results?.includes(result)) run.resultEstimatedBytes = undefined;
      }
    }
  }

  function clearResultPayload(tab: QueryTab, options: { evicted?: boolean; preserveCacheSnapshot?: boolean } = {}) {
    if (!tab.isExecuting) tab.liveQueryMessages = undefined;
    Object.assign(tab, captureResultPayload({ tableMeta: tab.mode === "query" ? undefined : tab.tableMeta }));
    tab.activeResultIndex = undefined;
    tab.batchSqlExecution = undefined;
    tab.resultEditorFingerprint = undefined;
    clearLegacySortBaseline(tab);
    tab.resultSortMode = undefined;
    tab.resultSessionId = undefined;
    tab.resultClientSessionId = undefined;
    tab.resultAccessedAt = undefined;
    tab.resultEstimatedBytes = undefined;
    tab.resultEvicted = options.evicted ? true : undefined;
    tab.resultCacheState = options.evicted ? tab.resultCacheState : undefined;
    if (!options.evicted) {
      if (tab.resultCacheKey && !options.preserveCacheSnapshot) void deleteTabResultSnapshot(tab.resultCacheKey);
      tab.resultCacheKey = undefined;
      // Drop the stale view snapshot but do NOT tombstone: ordinary execution
      // clears the payload before running, and the replacement result must stay
      // free to capture a fresh snapshot when the user switches away. Tab
      // closure (closeTab/closeTabsWhere/releaseTabsWhere) uses the tombstone.
      // An evicted result keeps its snapshot so returning to the tab can replay it.
      clearDataGridViewSnapshotsForTab(tab.id);
    }
  }

  function clearResultRunSnapshots(tab: QueryTab) {
    for (const run of tab.resultRuns ?? []) {
      if (run.resultSessionId) void closeResultRunSession(tab, run);
      if (run.resultCacheKey) void deleteTabResultSnapshot(run.resultCacheKey);
    }
  }

  function restorePendingResultRun(tab: QueryTab, executionId: string): boolean {
    const runId = pendingResultRunRestores.get(executionId);
    pendingResultRunRestores.delete(executionId);
    if (!runId) return false;
    const run = tab.resultRuns?.find((item) => item.id === runId);
    if (!run || !resultRunHasPayload(run)) return false;
    projectResultRun(tab, run);
    evictInactiveResultRunPayloads(tab);
    return true;
  }

  async function restoreResultRunPayload(tab: QueryTab, runId: string, isCurrent?: () => boolean) {
    const run = tab.resultRuns?.find((item) => item.id === runId);
    if (!run || run.result || run.results?.length) return run;

    const cacheKey = run.resultCacheKey ?? tab.resultCacheKey;
    if (!cacheKey) return run;

    const snapshot = await readTabResultSnapshot(cacheKey);
    if (isCurrent && !isCurrent()) return undefined;
    if (findExecutionTab(tab.id) !== tab || !tab.resultRuns?.includes(run) || (run.resultCacheKey ?? tab.resultCacheKey) !== cacheKey) return undefined;
    if (resultRunHasPayload(run)) return run;
    const snapshotRun = snapshot?.resultRuns?.find((item) => item.id === runId);
    if (!snapshotRun) return run;

    const restoredRun = markQueryResultRunsRowsRaw([
      {
        ...run,
        ...withCurrentRunMetadata(snapshotRun, run),
        id: run.id,
        sequence: run.sequence,
        sql: run.sql,
        createdAt: run.createdAt,
        activeResultIndex: run.activeResultIndex,
        resultCacheKey: run.resultCacheKey ?? snapshotRun.resultCacheKey,
        result: snapshotRun.result ? markQueryResultRowsRaw(snapshotRun.result) : undefined,
        results: snapshotRun.results ? markQueryResultsRowsRaw(snapshotRun.results) : undefined,
        resultCacheState: "memory" as const,
        resultEvicted: undefined,
        // 快照编解码会重建负载（如省略 session_id），落盘前的估算值不再对应
        // 恢复后的对象，置空以便 projectResultRun 按当前负载重算
        resultEstimatedBytes: undefined,
      },
    ])[0]!;
    tab.resultRuns = tab.resultRuns?.map((item) => (item.id === runId ? restoredRun : item));
    return restoredRun;
  }

  async function setActiveResultRun(id: string, runId: string, options: { evictInactive?: boolean; isCurrent?: () => boolean } = {}) {
    const tab = findExecutionTab(id);
    if (!tab) return false;
    const existingRun = tab.resultRuns?.find((item) => item.id === runId);
    const run = existingRun && resultRunHasPayload(existingRun) ? existingRun : await restoreResultRunPayload(tab, runId, options.isCurrent);
    if (options.isCurrent && !options.isCurrent()) return false;
    if (!run?.result && !run?.results?.length) return false;
    projectResultRun(tab, run);
    if (options.evictInactive !== false) evictInactiveResultRunPayloads(tab);
    return true;
  }

  function toggleResultRunPinned(id: string, runId: string): boolean | undefined {
    const tab = tabs.value.find((item) => item.id === id);
    const run = tab?.resultRuns?.find((item) => item.id === runId);
    if (!run) return undefined;
    run.pinned = run.pinned ? undefined : true;
    return run.pinned === true;
  }

  function renameResultRun(id: string, runId: string, title: string): boolean {
    const trimmed = title.trim();
    if (!trimmed) return false;
    const tab = tabs.value.find((item) => item.id === id);
    const run = tab?.resultRuns?.find((item) => item.id === runId);
    if (!tab || !run) return false;
    run.title = trimmed;
    run.customTitle = true;
    return true;
  }

  function unpinAllResultRuns(id: string): number {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.resultRuns?.length) return 0;

    let changed = 0;
    for (const run of tab.resultRuns) {
      if (!run.pinned) continue;
      run.pinned = undefined;
      changed += 1;
    }
    return changed;
  }

  async function closeOtherResultRuns(id: string, keepRunId: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.resultRuns?.some((run) => run.id === keepRunId)) return false;

    const runIds = tab.resultRuns.filter((run) => run.id !== keepRunId).map((run) => run.id);
    if (runIds.length === 0) return false;
    // Do not delete otherwise usable runs until the run the user chose to keep
    // has been restored successfully. Disk-backed snapshots can be unavailable.
    if (!(await setActiveResultRun(id, keepRunId, { evictInactive: false }))) return false;
    for (const runId of runIds) {
      await removeResultRun(id, runId);
    }
    return true;
  }

  async function closeResultRunsToLeft(id: string, runId: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab?.resultRuns || runIndex <= 0) return false;

    if (!(await setActiveResultRun(id, runId, { evictInactive: false }))) return false;
    for (const run of tab.resultRuns.slice(0, runIndex)) {
      await removeResultRun(id, run.id);
    }
    return true;
  }

  async function closeResultRunsToRight(id: string, runId: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab?.resultRuns || runIndex < 0 || runIndex >= tab.resultRuns.length - 1) return false;

    if (!(await setActiveResultRun(id, runId, { evictInactive: false }))) return false;
    for (const run of tab.resultRuns.slice(runIndex + 1)) {
      await removeResultRun(id, run.id);
    }
    return true;
  }

  async function removeResultRun(id: string, runId: string) {
    const tab = tabs.value.find((t) => t.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab || !tab.resultRuns || runIndex < 0) return false;

    const removedRun = tab.resultRuns[runIndex]!;
    const wasActive = tab.activeResultRunId === runId;
    const remainingRuns = tab.resultRuns.filter((run) => run.id !== runId);
    // The displayed result is an alias of the active run. A sibling can
    // still own a subset of its results or reference the same large values.
    const owners = wasActive ? remainingRuns : [tab, ...remainingRuns];
    const retained = new Set<QueryResult>();
    for (const owner of owners) {
      if (owner.result) retained.add(toRaw(owner.result));
      for (const result of owner.results ?? []) retained.add(toRaw(result));
    }
    releaseUnretainedLargeValues([...retained], [removedRun.result, ...(removedRun.results ?? [])]);
    if (removedRun.resultSessionId && !owners.some((owner) => cursorKey(tab, owner) === cursorKey(tab, removedRun))) void closeResultRunSession(tab, removedRun);
    if (removedRun.resultCacheKey && !owners.some((owner) => owner.resultCacheKey === removedRun.resultCacheKey)) void deleteTabResultSnapshot(removedRun.resultCacheKey);
    clearResultRunPayload(removedRun, { retained });
    tab.resultRuns = remainingRuns;

    if (!wasActive) return true;

    const adjacentIndex = Math.min(runIndex, remainingRuns.length - 1);
    for (let offset = 0; offset < remainingRuns.length; offset += 1) {
      const candidate = remainingRuns[(adjacentIndex + offset) % remainingRuns.length];
      // Disk-backed runs may have missing or unreadable snapshots; keep searching before clearing output.
      if (candidate && (await setActiveResultRun(id, candidate.id))) return true;
    }

    tab.activeResultRunId = undefined;
    clearResultPayload(tab);
    return true;
  }

  async function closeQueryResult(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mode !== "query" || tab.isExecuting) return false;

    if (tab.activeResultRunId) return removeResultRun(id, tab.activeResultRunId);
    if (!tab.result && !tab.results?.length && !tab.resultEvicted) return false;

    const closeSession = closeResultSession(tab);
    const releaseValues = releaseResultLargeValues(tab.result, ...(tab.results ?? []));
    releaseTabResultObjectPayloads(tab);
    clearResultPayload(tab);
    await Promise.all([closeSession, releaseValues]);
    return true;
  }

  function cursorKey(tab: QueryTab, owner: Pick<QueryTab, "result" | "resultClientSessionId" | "resultSessionId">) {
    return JSON.stringify([owner.result?.manual_transaction_session_id, owner.resultClientSessionId ?? tab.id, owner.resultSessionId ?? owner.result?.session_id]);
  }

  async function clearQueryResults(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mode !== "query" || tab.isExecuting) return false;

    const resultRuns = tab.resultRuns ?? [];
    if (!tab.result && !tab.results?.length && !tab.resultEvicted && resultRuns.length === 0) return false;

    const closedSessionIds = new Set<string>();
    const currentSessionId = tab.resultSessionId ?? tab.result?.session_id;
    if (currentSessionId) closedSessionIds.add(cursorKey(tab, tab));
    const closeOperations = [closeResultSession(tab)];
    closeOperations.push(releaseResultLargeValues(tab.result, ...(tab.results ?? []), ...resultRuns.flatMap((run) => [run.result, ...(run.results ?? [])])));

    for (const run of resultRuns) {
      if (run.resultCacheKey) void deleteTabResultSnapshot(run.resultCacheKey);
      if (!run.resultSessionId || closedSessionIds.has(cursorKey(tab, run))) continue;
      closedSessionIds.add(cursorKey(tab, run));
      closeOperations.push(closeResultRunSession(tab, run));
    }

    releaseTabResultObjectPayloads(tab);
    clearResultRuns(tab);
    clearResultPayload(tab);
    await Promise.all(closeOperations);
    return true;
  }

  function resultLargeValueKey(result: QueryResult, valueRef: string): string {
    const context = result.large_value_context;
    return JSON.stringify([context?.connectionId, context?.database, context?.clientSessionId, context?.txnSessionId, context?.catalog, valueRef]);
  }

  function resultLargeValueKeys(result?: QueryResult): string[] {
    if (!result?.large_value_context) return [];
    return [...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))].map((ref) => resultLargeValueKey(result, ref));
  }

  async function releaseResultLargeValues(...results: Array<QueryResult | undefined>) {
    const released = new Set<string>();
    for (const result of results) {
      if (!result?.large_value_context) continue;
      const context = result.large_value_context;
      const refs = new Set([...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))]);
      for (const valueRef of refs) {
        const key = resultLargeValueKey(result, valueRef);
        if (released.has(key)) continue;
        released.add(key);
        try {
          await api.releaseLargeValue({ ...context, valueRef });
        } catch (error) {
          console.warn("[DBX][large-value:release:error]", error);
        }
      }
    }
  }

  function releaseReplacedResultLargeValues(tab: QueryTab, ...previousResults: Array<QueryResult | undefined>) {
    const retainedResults = [tab.result, ...(tab.results ?? []), ...(tab.resultRuns ?? []).flatMap((run) => [run.result, ...(run.results ?? [])])];
    releaseUnretainedLargeValues(retainedResults, previousResults);
  }

  function releaseUnretainedLargeValues(retainedResults: Array<QueryResult | undefined>, previousResults: Array<QueryResult | undefined>) {
    const retainedRefs = new Set(retainedResults.flatMap((result) => resultLargeValueKeys(result)));
    const discardedResults = previousResults.map((result) => {
      if (!result?.large_value_context) return undefined;
      const refs = [...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))];
      return { ...result, large_value_cells: [], large_value_refs: refs.filter((valueRef) => !retainedRefs.has(resultLargeValueKey(result, valueRef))) };
    });
    void releaseResultLargeValues(...discardedResults);
  }

  async function closeResultRunSession(tab: QueryTab, run: QueryResultRun) {
    if (!run.resultSessionId) return;
    const target = run.multiDbExecution?.target;
    const sessionOwner = {
      ...tab,
      id: `result-run:${run.id}`,
      connectionId: target?.connectionId ?? tab.connectionId,
      database: target?.database ?? tab.database,
      schema: target?.schema ?? tab.schema,
      catalog: target?.catalog ?? tab.catalog,
      result: run.result,
      resultSessionId: run.resultSessionId,
      resultClientSessionId: run.resultClientSessionId,
      activeResultRunId: undefined,
    } as QueryTab;
    await closeResultSession(sessionOwner);
    run.resultSessionId = undefined;
    run.resultClientSessionId = undefined;
  }

  function persistResultRun(tab: QueryTab, run: QueryResultRun): Promise<boolean> {
    // An evicted run only has metadata in memory. Writing it back here would
    // replace its valid disk snapshot with an empty payload.
    if (!resultRunHasPayload(run)) return Promise.resolve(false);
    const key = run.resultCacheKey ?? resultRunCacheKey(tab.id, run.id);
    run.resultCacheKey = key;
    run.resultCacheState = "memory";
    return writeTabResultSnapshot(key, buildRunSnapshot(run), tab.connectionId);
  }

  const evictingRuns = new WeakSet<QueryResultRun>();

  function evictInactiveResultRunPayloads(tab: QueryTab) {
    if (!tab.activeResultRunId || !tab.resultRuns?.length) return;
    for (const run of tab.resultRuns) {
      if (run.id === tab.activeResultRunId || !resultRunHasPayload(run) || evictingRuns.has(run)) continue;
      const { result, results, resultGridRevision, resultViewGeneration } = run;
      const stillInactive = () => tab.resultRuns?.includes(run) && run.id !== tab.activeResultRunId && run.result === result && run.results === results && run.resultGridRevision === resultGridRevision && run.resultViewGeneration === resultViewGeneration;
      evictingRuns.add(run);
      void closeResultRunSession(tab, run)
        .then(() => stillInactive() && persistResultRun(tab, run))
        .then((cached) => {
          if (cached && stillInactive()) clearResultRunPayload(run, { evicted: true });
        })
        .catch((error) => console.warn("[DBX][result-run:evict:error]", error))
        .finally(() => evictingRuns.delete(run));
    }
  }

  type ResultRunCaptureOptions = {
    reuseResultCacheKey?: boolean;
    title?: string;
    multiDbExecution?: MultiDbResultRunExecution;
    persist?: boolean;
  };

  function captureDisplayedResultRun(tab: QueryTab, sql: string, createdAt = Date.now(), options: ResultRunCaptureOptions = {}) {
    if (tab.mode !== "query" || !tab.result) return;
    const sequence = nextResultRunSequence(tab);
    // 批次级来源：非活动批次的 payload 会被回收，结果标签命名需要独立保存来源
    const primaryResult = tab.results?.[0] ?? tab.result;
    const run: QueryResultRun = {
      id: uuid(),
      connectionId: tab.connectionId,
      title: options.title ?? `Run ${sequence}`,
      customTitle: !!options.title,
      sequence,
      sql,
      createdAt,
      sourceLabel: primaryResult?.sourceLabel,
      sourceName: primaryResult?.sourceName,
      sourceLabelKind: primaryResult?.sourceLabelKind,
      ...captureRunState(tab),
      resultCacheKey: options.reuseResultCacheKey === false ? undefined : tab.resultCacheKey,
      multiDbExecution: options.multiDbExecution,
    };
    if (options.persist !== false) void persistResultRun(tab, run);
    tab.resultRuns = [...(tab.resultRuns ?? []), run];
    tab.activeResultRunId = run.id;
    if (options.reuseResultCacheKey === false) {
      tab.resultCacheKey = run.resultCacheKey;
      tab.resultCacheState = run.resultCacheState;
    }
    evictInactiveResultRunPayloads(tab);
  }

  function captureMultiDbExecutionWorkerResult(sourceTabId: string, workerId: string, sql: string, execution: MultiDbResultRunExecution): string | undefined {
    const source = tabs.value.find((tab) => tab.id === sourceTabId);
    const worker = multiDbExecutionWorkers.get(workerId);
    if (!source || !worker?.result) return undefined;

    // Preserve a pre-existing displayed result once, so the source tab can
    // show the original result alongside the multi-db result pages.
    if (source.result && !source.activeResultRunId) {
      captureDisplayedResultRun(source, source.resultBaseSql ?? source.lastExecutedSql ?? source.sql);
    }

    const title = execution.title ?? (execution.target.database || execution.target.connectionId);
    captureDisplayedResultRun(worker, sql, Date.now(), { title, multiDbExecution: execution, persist: false });
    const workerRun = worker.resultRuns?.find((run) => run.id === worker.activeResultRunId);
    if (!workerRun) return undefined;

    const runId = uuid();
    const run = {
      ...workerRun,
      id: runId,
      title,
      customTitle: true,
      sequence: nextResultRunSequence(source),
      multiDbExecution: execution,
      resultCacheKey: undefined,
      resultCacheState: "memory" as const,
      resultEvicted: undefined,
    };
    source.resultRuns = [...(source.resultRuns ?? []), run];
    projectResultRun(source, run);
    transferResultCount(worker, source, worker.resultViewGeneration);
    void persistResultRun(source, run);
    evictInactiveResultRunPayloads(source);
    return runId;
  }

  function toggleResultAutoSave(id: string): boolean {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "query") return false;
    setResultAutoSave(tab, tab.resultAutoSave !== true);
    return tab.resultAutoSave === true;
  }

  function setResultAutoSave(tab: QueryTab, enabled: boolean) {
    tab.resultAutoSave = enabled;
    if (enabled && !tab.isExecuting && tab.result && !tab.activeResultRunId) {
      captureDisplayedResultRun(tab, tab.resultBaseSql ?? tab.lastExecutedSql ?? tab.sql);
    }
  }

  function syncActiveResultRunFromDisplayed(tab: QueryTab, sql?: string) {
    if (!tab.activeResultRunId || !tab.resultRuns?.length) return;
    const index = tab.resultRuns.findIndex((run) => run.id === tab.activeResultRunId);
    if (index < 0) return;
    const previousRun = tab.resultRuns[index];
    const run = {
      ...tab.resultRuns[index],
      ...(sql ? { sql } : {}),
      connectionId: sql ? tab.connectionId : tab.resultRuns[index].connectionId,
      ...captureRunState(tab),
    };
    void persistResultRun(tab, run);
    tab.resultRuns[index] = run;
    releaseReplacedResultLargeValues(tab, previousRun.result, ...(previousRun.results ?? []));
  }

  function syncDisplayedResultRun(tab: QueryTab, sql: string, captureNewRun = false, options: ResultRunCaptureOptions = {}) {
    if (tab.mode !== "query" || !tab.result) return;
    if (captureNewRun) {
      captureDisplayedResultRun(tab, sql, Date.now(), { ...options, reuseResultCacheKey: false });
    } else if (tab.activeResultRunId) {
      syncActiveResultRunFromDisplayed(tab, sql);
    } else if (tab.resultAutoSave) {
      captureDisplayedResultRun(tab, sql);
    }
  }

  function sortTabResultLocally(id: string, column: string, columnIndex: number, direction: DataGridSortDirection | null) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab?.result) return;

    const columnType = (tab.result.column_types?.[columnIndex]?.trim() || undefined) ?? (tab.tableMeta?.columns?.find((c) => c.name.toLowerCase() === column.toLowerCase())?.data_type?.trim() || undefined) ?? (tab.resultColumnTypeLabels?.[columnIndex]?.trim() || undefined);
    const wasSorted = !!tab.result.local_sort;
    assignDisplayedResult(tab, sortResultRows(toRaw(tab.result), tab, column, columnIndex, direction, columnType));
    clearLegacySortBaseline(tab);
    // Reordering rows invalidates source-index view snapshots.
    const previousGeneration = tab.resultViewGeneration;
    publishResultGeneration(tab, "local-sort");
    transferResultCount(tab, tab, previousGeneration);

    applyLocalSortView(tab);
    // Include the same numeric slots used by queryResultSize without re-scanning all cells.
    if (tab.resultEstimatedBytes !== undefined && wasSorted !== !!direction) {
      tab.resultEstimatedBytes += (direction ? 1 : -1) * estimateResultOrderBytes(tab.result.rows.length);
    }
    touchResult(tab, Date.now(), { reuseEstimatedBytes: true });
    syncDisplayedResultRun(tab, tab.resultBaseSql ?? tab.lastExecutedSql ?? tab.sql);
  }

  function resultSnapshotHasPayload(snapshot: NonNullable<ReturnType<typeof buildTabResultSnapshot>>): boolean {
    return !!snapshot.result || !!snapshot.results?.length || !!snapshot.resultRuns?.some(resultRunHasPayload);
  }

  function mayEvictResult(tab: QueryTab) {
    return !isVisible(tab.id) && !tab.isExecuting && !tab.isCancelling && !tab.isExplaining && !tab.hasPendingDataEditorDraft && !tab.pendingDataChangeCount && !!(tab.result || tab.results);
  }

  function resultEvictionCandidate(tab: QueryTab) {
    const { result, results, resultViewGeneration, resultGridRevision, activeResultRunId, resultRuns, resultAccessedAt } = tab;
    // The tab may be reactivated, edited, rerun, moved or closed at either
    // await (or while an earlier candidate is being written).
    const current = () =>
      tabs.value.includes(tab) &&
      mayEvictResult(tab) &&
      tab.result === result &&
      tab.results === results &&
      tab.resultViewGeneration === resultViewGeneration &&
      tab.resultGridRevision === resultGridRevision &&
      tab.activeResultRunId === activeResultRunId &&
      tab.resultRuns === resultRuns &&
      tab.resultAccessedAt === resultAccessedAt;
    return async () => {
      if (!current()) return;
      await closeResultSession(tab);
      if (!current()) return;
      const cacheKey = tabResultCacheKey(tab.id);
      const cached = await writeTabResultSnapshot(cacheKey, buildTabResultSnapshot(tab), tab.connectionId);
      if (!current()) return;
      tab.resultCacheKey = cached ? cacheKey : undefined;
      tab.resultCacheState = cached ? "disk" : "missing";
      // The active run normally aliases the displayed rows. Drop its strong
      // references only once the complete tab snapshot is recoverable.
      const run = resultRuns?.find((item) => item.id === activeResultRunId);
      if (cached && run && run.result === result && run.results === results) {
        clearResultRunPayload(run, { evicted: true });
      }
      clearResultPayload(tab, { evicted: true });
    };
  }

  async function trimResultCache() {
    const inactive = tabs.value.filter(mayEvictResult);
    const evictionIds = new Set(
      selectInactiveResultEvictions(
        inactive.map((tab) => ({
          id: tab.id,
          estimatedBytes: (tab.resultEstimatedBytes ??= estimateQueryResultsBytes(tab.result, tab.results)),
          accessedAt: tab.resultAccessedAt ?? 0,
        })),
        MAX_CACHED_RESULT_BYTES,
        MAX_CACHED_RESULTS,
      ),
    );
    // Bound peak memory to one snapshot and its encoded payload at a time.
    // Consume closures as we go: each captures the original row references
    // for the stale-write check and must not keep earlier evictions alive.
    const candidates = inactive
      .filter((tab) => evictionIds.has(tab.id))
      .reverse()
      .map(resultEvictionCandidate);
    while (candidates.length) await candidates.pop()!();
  }

  function scheduleResultCacheTrim() {
    resultCacheTrimRequested = true;
    if (resultCacheTrimScheduled || resultCacheTrimRunning) return;
    resultCacheTrimScheduled = true;

    const run = () => {
      resultCacheTrimScheduled = false;
      void runRequestedResultCacheTrim();
    };

    // Eviction serializes large result payloads; schedule it after the result
    // assignment so the grid can paint before cache maintenance starts.
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      window.requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, 0);
    }
  }

  async function runRequestedResultCacheTrim() {
    if (resultCacheTrimRunning) return;
    resultCacheTrimRunning = true;
    try {
      while (resultCacheTrimRequested) {
        resultCacheTrimRequested = false;
        await trimResultCache();
      }
    } finally {
      resultCacheTrimRunning = false;
      if (resultCacheTrimRequested) scheduleResultCacheTrim();
    }
  }

  function restoreCachedResultPayload(tab: QueryTab, snapshot: Awaited<ReturnType<typeof readTabResultSnapshot>>) {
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
    tab.resultRuns = snapshot.resultRuns ? mergeCachedRunMetadata(tab, markQueryResultRunsRowsRaw(snapshot.resultRuns)).map((run) => ({ ...run, resultEstimatedBytes: undefined })) : tab.resultRuns;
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

  async function hydrateResultRunsForArchive(tab: QueryTab, snapshot: NonNullable<ReturnType<typeof buildTabResultSnapshot>>) {
    if (!snapshot.resultRuns?.length) return snapshot;
    const resultRuns = await Promise.all(
      snapshot.resultRuns.map(async (run) => {
        if (resultRunHasPayload(run)) return run;
        const cacheKey = run.resultCacheKey ?? tab.resultRuns?.find((item) => item.id === run.id)?.resultCacheKey;
        if (!cacheKey) return run;
        const cached = await readTabResultSnapshot(cacheKey);
        return cached?.resultRuns?.find((item) => item.id === run.id) ?? run;
      }),
    );
    return { ...snapshot, resultRuns: mergeCachedRunMetadata(tab, resultRuns) };
  }

  async function resultArchiveSnapshotForTab(tab: QueryTab) {
    let snapshot = buildTabResultSnapshot(tab);
    if (tab.resultCacheKey && (!snapshot || tab.resultEvicted || !resultSnapshotHasPayload(snapshot))) {
      snapshot = (await readTabResultSnapshot(tab.resultCacheKey)) ?? snapshot;
    }
    if (snapshot) snapshot = await hydrateResultRunsForArchive(tab, snapshot);
    return snapshot && resultSnapshotHasPayload(snapshot) ? snapshot : undefined;
  }

  async function exportResultArchive(id: string): Promise<Uint8Array | undefined> {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "query") return undefined;
    const snapshot = await resultArchiveSnapshotForTab(tab);
    if (!snapshot) return undefined;
    return encodeQueryResultArchive(tab, snapshot);
  }

  return {
    invalidateResultEstimateForPayload,
    clearResultPayload,
    clearResultRunSnapshots,
    restorePendingResultRun,
    setActiveResultRun,
    toggleResultRunPinned,
    renameResultRun,
    unpinAllResultRuns,
    closeOtherResultRuns,
    closeResultRunsToLeft,
    closeResultRunsToRight,
    removeResultRun,
    closeQueryResult,
    clearQueryResults,
    releaseResultLargeValues,
    releaseReplacedResultLargeValues,
    captureDisplayedResultRun,
    captureMultiDbExecutionWorkerResult,
    toggleResultAutoSave,
    setResultAutoSave,
    syncActiveResultRunFromDisplayed,
    syncDisplayedResultRun,
    sortTabResultLocally,
    scheduleResultCacheTrim,
    restoreCachedResultPayload,
    exportResultArchive,
  };
}
