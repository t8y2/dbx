import { resultPaginationFailures } from "@/lib/query/queryResultError";
import { buildRunSnapshot } from "./resultSnapshot";
import { createResultSelection, restoreCachedResultPayload } from "./resultRestore";
import { toRaw } from "vue";
import type { QueryResult, QueryTab, QueryResultRun } from "@/types/database";
import type { MultiDbResultRunExecution } from "@/types/sqlExecution";
import type { DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";
import { clearDataGridViewSnapshotsForTab } from "@/lib/dataGrid/dataGridViewStateCache";
import { uuid } from "@/lib/common/utils";
import * as api from "@/lib/backend/api";
import { buildTabResultSnapshot, deleteTabResultSnapshot, readTabResultSnapshot, tabResultCacheKey, writeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import { estimateResultOrderBytes, estimateQueryResultsBytes, selectInactiveResultEvictions } from "@/lib/tabs/queryResultSize";
import { encodeQueryResultArchive } from "@/lib/query/queryResultArchive";
import { clearLegacySortBaseline, sortResultRows, startResultSort } from "./resultOrder";
import { touchResult, clearResultRuns, clearResultRunPayload, mergeCachedRunMetadata, nextResultRunSequence, insertResultRun, resultRunHasPayload, captureRunState, projectResultRun } from "./resultRun";
import { publishResultGeneration, applyLocalSortView } from "./resultViewState";
import { captureResultPayload, assignDisplayedResult, releaseTabResultObjectPayloads } from "./resultPayload";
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
  transferResultCount: (from: QueryTab, to: QueryTab, generation: string | undefined, run?: QueryResultRun) => void;
}

export function createResultLifecycle({ tabs, isVisible, findExecutionTab, multiDbExecutionWorkers, closeResultSession, pendingResultRunRestores, transferResultCount }: ResultLifecycleContext) {
  const pendingSorts = new WeakMap<QueryTab, () => void>();
  const selection = createResultSelection(findExecutionTab, evictInactiveResultRunPayloads);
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
    selection.invalidate(tab);
    pendingSorts.get(tab)?.();
    pendingSorts.delete(tab);
    pendingEvictions.get(tab)?.clear();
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
    if (tab.pendingResultRun?.id === executionId && tab.pendingResultRun.parallel) {
      if (tab.activeResultRunId) return true;
      const sibling = tab.parallelResultRuns?.[tab.parallelResultRuns.length - 1];
      if (sibling) {
        selection.invalidate(tab);
        projectResultRun(tab, sibling);
        return true;
      }
    }
    if (!runId) return false;
    const run = tab.resultRuns?.find((item) => item.id === runId);
    if (!run || !resultRunHasPayload(run)) return false;
    selection.invalidate(tab);
    projectResultRun(tab, run);
    evictInactiveResultRunPayloads(tab);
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

  async function closeResultRange(id: string, keepId: string, side: "left" | "right" | "both") {
    const tab = tabs.value.find((item) => item.id === id);
    const runs = tab?.resultRuns;
    if (!tab || !runs) return false;
    const index = runs.findIndex((run) => run.id === keepId);
    if (index < 0) return false;
    const targets = runs.filter((_, i) => (i < index ? side !== "right" : i > index && side !== "left"));
    return closeResultTargets(tab, [keepId], targets);
  }

  async function closeAllResultRuns(id: string, runId: string) {
    const tab = tabs.value.find((item) => item.id === id);
    const runs = tab?.resultRuns;
    const clicked = runs?.find((run) => run.id === runId);
    if (!tab || tab.mode !== "query" || tab.isExecuting || !runs || !clicked) return false;

    // 与编辑器标签一致，批量关闭仅作用于右键所在的固定或未固定组。
    const pinned = Boolean(clicked.pinned);
    const survivors = runs.filter((run) => Boolean(run.pinned) !== pinned);
    if (!survivors.length) return clearQueryResults(id);
    const preferred = survivors.find((run) => run.id === tab.activeResultRunId) ?? survivors.find(resultRunHasPayload);
    const candidates = survivors.filter((run) => run !== preferred).map((run) => run.id);
    if (preferred) candidates.unshift(preferred.id);
    const targets = runs.filter((run) => Boolean(run.pinned) === pinned);
    return closeResultTargets(tab, candidates, targets, () => !tab.isExecuting && survivors.every((run) => Boolean(run.pinned) !== pinned) && targets.every((run) => Boolean(run.pinned) === pinned));
  }

  async function closeResultTargets(tab: QueryTab, candidates: string[], targets: QueryResultRun[], guard?: () => boolean) {
    if (!targets.length) return false;
    // Capture the exact owners before disk I/O. A missing snapshot or a
    // superseding choice must never cause a destructive fallback.
    const action = selection.begin(tab, guard);
    let keepId: string | undefined;
    for (const id of candidates) {
      if (!action.current()) return false;
      if (await action.select(id, false)) {
        keepId = id;
        break;
      }
    }
    if (!keepId) return false;
    for (const run of targets) {
      if (!action.current() || tab.activeResultRunId !== keepId) return false;
      if (tab.resultRuns?.includes(run)) await removeResultRun(tab.id, run.id);
    }
    if (!action.current() || tab.activeResultRunId !== keepId) return false;
    evictInactiveResultRunPayloads(tab);
    return true;
  }

  function closeOtherResultRuns(id: string, keepRunId: string) {
    return closeResultRange(id, keepRunId, "both");
  }

  function closeResultRunsToLeft(id: string, runId: string) {
    return closeResultRange(id, runId, "left");
  }

  function closeResultRunsToRight(id: string, runId: string) {
    return closeResultRange(id, runId, "right");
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

    const action = selection.begin(tab);
    const adjacentIndex = Math.min(runIndex, remainingRuns.length - 1);
    for (let offset = 0; offset < remainingRuns.length; offset += 1) {
      const candidate = remainingRuns[(adjacentIndex + offset) % remainingRuns.length];
      // Disk-backed runs may have missing or unreadable snapshots; keep searching before clearing output.
      if (candidate && (await action.select(candidate.id))) return true;
      if (!action.current()) return true;
    }

    const pending = tab.parallelResultRuns?.[tab.parallelResultRuns.length - 1] ?? (tab.pendingResultRun?.parallel ? tab.pendingResultRun : undefined);
    if (pending && (await action.select(pending.id))) return true;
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
    const { result, resultSessionId, resultClientSessionId } = run;
    const target = run.multiDbExecution?.target;
    // Preserve the editor ID so closing the cursor cannot also close the
    // shared editor client. A worker's private client still has its own ID.
    const sessionOwner = {
      ...tab,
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
    if (run.result !== result || run.resultSessionId !== resultSessionId || run.resultClientSessionId !== resultClientSessionId) return;
    if (tab.activeResultRunId === run.id && tab.result === result && tab.resultSessionId === resultSessionId && tab.resultClientSessionId === resultClientSessionId) {
      tab.resultSessionId = undefined;
      tab.resultClientSessionId = undefined;
    }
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

  // Queue owners, not snapshots. Build at most one inactive snapshot per
  // tab at a time and recheck ownership after each asynchronous boundary.
  const pendingEvictions = new WeakMap<QueryTab, Set<QueryResultRun>>();
  const pendingParallelMetadata = new WeakSet<QueryResult>();

  function awaitingMetadata(run: QueryResultRun) {
    return !!run.result && pendingParallelMetadata.has(toRaw(run.result));
  }

  // Cancelling a pending run restores its predecessor synchronously, even
  // when the user inspected a different result while waiting.
  function canEvictRun(tab: QueryTab, run: QueryResultRun) {
    return run.id !== tab.activeResultRunId && run.id !== tab.pendingResultRun?.previousRunId && !awaitingMetadata(run);
  }

  function evictInactiveResultRunPayloads(tab: QueryTab) {
    if ((!tab.activeResultRunId && !tab.pendingResultRun) || !tab.resultRuns?.length) return;
    const pending = pendingEvictions.get(tab);
    const queue = pending ?? new Set<QueryResultRun>();
    for (const run of tab.resultRuns) {
      if (canEvictRun(tab, run) && resultRunHasPayload(run)) queue.add(run);
    }
    if (pending || !queue.size) return;
    pendingEvictions.set(tab, queue);
    void drainEvictions(tab, queue);
  }

  async function drainEvictions(tab: QueryTab, queue: Set<QueryResultRun>) {
    for (const run of queue) {
      try {
        const { result, results, resultGridRevision, resultViewGeneration } = run;
        const stillInactive = () => queue.has(run) && findExecutionTab(tab.id) === tab && tab.resultRuns?.includes(run) && canEvictRun(tab, run) && run.result === result && run.results === results && run.resultGridRevision === resultGridRevision && run.resultViewGeneration === resultViewGeneration;
        if (!stillInactive() || !resultRunHasPayload(run)) continue;
        await closeResultRunSession(tab, run);
        if (!stillInactive()) continue;
        const cached = await persistResultRun(tab, run);
        if (cached && stillInactive()) clearResultRunPayload(run, { evicted: true });
      } catch (error) {
        console.warn("[DBX][result-run:evict:error]", error);
      } finally {
        queue.delete(run);
      }
    }
    pendingEvictions.delete(tab);
  }

  type ResultRunCaptureOptions = {
    pending?: QueryResultRun;
    reuseResultCacheKey?: boolean;
    title?: string;
    multiDbExecution?: MultiDbResultRunExecution;
    persist?: boolean;
  };

  function captureDisplayedResultRun(tab: QueryTab, sql: string, createdAt = Date.now(), options: ResultRunCaptureOptions = {}) {
    if (tab.mode !== "query" || !tab.result) return;
    selection.invalidate(tab);
    const sequence = options.pending?.sequence ?? nextResultRunSequence(tab);
    // 批次级来源：非活动批次的 payload 会被回收，结果标签命名需要独立保存来源
    const primaryResult = tab.results?.[0] ?? tab.result;
    const run: QueryResultRun = {
      id: options.pending?.id ?? uuid(),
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
    tab.resultRuns = insertResultRun(tab.resultRuns ?? [], run);
    tab.activeResultRunId = run.id;
    if (options.reuseResultCacheKey === false) {
      tab.resultCacheKey = run.resultCacheKey;
      tab.resultCacheState = run.resultCacheState;
    }
    evictInactiveResultRunPayloads(tab);
  }

  // A completion fills only its reserved slot. The user may already be
  // inspecting another result, including another request still in flight.
  function captureParallelResult(source: QueryTab, worker: QueryTab, pending: QueryResultRun, analyze?: (tabId: string, runId: string) => Promise<void>) {
    const primary = worker.results?.[0] ?? worker.result;
    const run: QueryResultRun = {
      id: pending.id,
      title: pending.title,
      sequence: pending.sequence,
      sql: pending.sql,
      createdAt: pending.createdAt,
      connectionId: pending.connectionId,
      ...captureRunState(worker),
      sourceLabel: primary?.sourceLabel,
      sourceLabelKind: primary?.sourceLabelKind,
      sourceName: primary?.sourceName,
      resultCacheKey: undefined,
      resultGridRevision: uuid(),
    };
    source.resultRuns = insertResultRun(source.resultRuns ?? [], run);
    if (source.pendingResultRun && source.pendingResultRun.id !== run.id && !source.pendingResultRun.previousRunId) {
      source.pendingResultRun.previousRunId = run.id;
      pendingResultRunRestores.set(source.pendingResultRun.id, run.id);
    }
    if ((source.activeResultRunId ?? source.pendingResultRun?.id) === run.id) {
      selection.invalidate(source);
      void persistResultRun(source, run);
      projectResultRun(source, run);
    }
    transferResultCount(worker, source, worker.resultViewGeneration, run);
    // The original read has now published. Its cancellation fallback must
    // be eligible for eviction even if the user switched back to this run.
    if (source.pendingResultRun?.id === run.id) source.pendingResultRun = undefined;
    // Keep the payload resident until both the display and editability
    // metadata can be included in the snapshot used for later restoration.
    if (analyze && run.result) {
      const result = toRaw(run.result);
      pendingParallelMetadata.add(result);
      void analyze(source.id, run.id).finally(() => {
        pendingParallelMetadata.delete(result);
        if (findExecutionTab(source.id) !== source) return;
        const retained = source.resultRuns?.find((item) => item.id === run.id && toRaw(item.result) === result);
        if (!retained) return;
        if (source.pendingResultRun?.previousRunId === run.id && source.activeResultRunId !== run.id) void persistResultRun(source, retained);
        evictInactiveResultRunPayloads(source);
        scheduleResultCacheTrim();
      });
    }
    evictInactiveResultRunPayloads(source);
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
    if (!source.pendingResultRun) {
      selection.invalidate(source);
      projectResultRun(source, run);
      void persistResultRun(source, run);
    }
    transferResultCount(worker, source, worker.resultViewGeneration, run);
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
      const pending = tab.pendingResultRun;
      tab.pendingResultRun = undefined;
      captureDisplayedResultRun(tab, sql, pending?.createdAt, { ...options, pending, reuseResultCacheKey: false });
    } else if (tab.activeResultRunId) {
      syncActiveResultRunFromDisplayed(tab, sql);
    } else if (tab.resultAutoSave) {
      captureDisplayedResultRun(tab, sql);
    }
  }

  async function sortTabResultLocally(id: string, column: string, columnIndex: number, direction: DataGridSortDirection | null) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab?.result) return;

    pendingSorts.get(tab)?.();
    pendingSorts.delete(tab);
    const result = tab.result;
    const job = direction && startResultSort(toRaw(result), tab, column, columnIndex, direction);
    let sortedIndexes: number[] | undefined;
    if (job) {
      const { resultGridRevision, resultViewGeneration, activeResultRunId, executionId, resultSortMode } = tab;
      const rows = result.rows;
      pendingSorts.set(tab, job.cancel);
      sortedIndexes = await job.pending;
      if (pendingSorts.get(tab) !== job.cancel) return;
      pendingSorts.delete(tab);
      if (!tabs.value.includes(tab) || tab.result !== result || tab.activeResultRunId !== activeResultRunId || tab.executionId !== executionId || tab.resultViewGeneration !== resultViewGeneration || tab.resultSortMode !== resultSortMode) return;
      if (tab.resultGridRevision !== resultGridRevision || result.rows !== rows || tab.hasPendingDataEditorDraft || tab.pendingDataChangeCount || tab.hasPendingNestedDraft || !job.unchanged()) {
        applyLocalSortView(tab);
        return;
      }
    }
    const wasSorted = !!tab.result.local_sort;
    const paginationFailure = resultPaginationFailures.get(tab.result);
    assignDisplayedResult(tab, sortResultRows(toRaw(tab.result), tab, column, columnIndex, direction, sortedIndexes));
    if (paginationFailure) resultPaginationFailures.set(tab.result, paginationFailure);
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
    return !isVisible(tab.id) && !tab.resultRuns?.some(awaitingMetadata) && !tab.isExecuting && !tab.isCancelling && !tab.isExplaining && !tab.hasPendingDataEditorDraft && !tab.pendingDataChangeCount && !!(tab.result || tab.results);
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

  async function hydrateResultRunsForArchive(tab: QueryTab, snapshot: NonNullable<ReturnType<typeof buildTabResultSnapshot>>) {
    if (!snapshot.resultRuns?.length) return snapshot;
    // A cache key can hold several siblings. Read each distinct snapshot
    // once and release its unused payloads before decoding the next one.
    const resultRuns = snapshot.resultRuns.slice();
    const liveKeys = new Map(tab.resultRuns?.map((run) => [run.id, run.resultCacheKey]));
    const pending = new Map<string, number[]>();
    resultRuns.forEach((run, index) => {
      if (resultRunHasPayload(run)) return;
      const key = run.resultCacheKey ?? liveKeys.get(run.id);
      if (!key) return;
      const group = pending.get(key);
      if (group) group.push(index);
      else pending.set(key, [index]);
    });
    for (const [key, indices] of pending) {
      const cached = await readTabResultSnapshot(key);
      if (!cached?.resultRuns) continue;
      const byId = new Map(cached.resultRuns.map((run) => [run.id, run]));
      for (const index of indices) {
        const run = resultRuns[index]!;
        resultRuns[index] = byId.get(run.id) ?? run;
      }
    }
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

  async function exportResultArchive(id: string, compact = false): Promise<Uint8Array | undefined> {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "query") return undefined;
    const snapshot = await resultArchiveSnapshotForTab(tab);
    if (!snapshot || findExecutionTab(id) !== tab) return undefined;
    return encodeQueryResultArchive(tab, snapshot, compact);
  }

  return {
    invalidateResultEstimateForPayload,
    clearResultPayload,
    clearResultRunSnapshots,
    restorePendingResultRun,
    selection,
    setActiveResultRun: selection.setActiveResultRun,
    toggleResultRunPinned,
    renameResultRun,
    unpinAllResultRuns,
    closeAllResultRuns,
    closeOtherResultRuns,
    closeResultRunsToLeft,
    closeResultRunsToRight,
    removeResultRun,
    closeQueryResult,
    clearQueryResults,
    releaseResultLargeValues,
    releaseReplacedResultLargeValues,
    captureDisplayedResultRun,
    captureParallelResult,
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
