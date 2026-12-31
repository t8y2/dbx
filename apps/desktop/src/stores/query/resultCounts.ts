import * as api from "@/lib/backend/api";
import { isQueryExecutionErrorResult, queryResultFailure } from "@/lib/query/queryResultError";
import { uuid } from "@/lib/common/utils";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { sqlServerCountUsesLocalTempTable } from "@/lib/query/queryResultCountSession";
import { activeResultRunOwnsDisplayedResult } from "@/lib/query/results/resultRun";
import { queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { QueryTab, QueryResult, QueryResultRun } from "@/types/database";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";

interface CountContext {
  findExecutionTab: (id: string) => QueryTab | undefined;
  targetEpoch: (tab: QueryTab) => number;
  queryResultExecutionLocation: (tab: QueryTab) => MultiDbExecutionTarget;
  syncActiveResultRunFromDisplayed: (tab: QueryTab) => void;
  tabClientSessionId: (tab: QueryTab, suffix?: "count") => string;
  closeClientSessionId: (connectionId: string, database: string, sessionId: string, catalog: string | undefined, context: { tabId: string }) => Promise<void>;
  queryExecutionLog: (level: "info" | "warn", event: string, details: Record<string, unknown>) => void;
}

interface CountTarget extends MultiDbExecutionTarget {
  sql?: string;
  txnSessionId?: string;
  timeoutSecs: number;
}

interface BackgroundCount extends MultiDbExecutionTarget {
  tab: QueryTab;
  countSql?: string;
  countSqlTarget?: () => Promise<{ sql: string; schema?: string } | undefined>;
  executionId: string;
  traceId: string;
  elapsed: () => string;
  timeoutSecs: number;
  txnSessionId?: string;
  previousCountGeneration?: string;
  exactIncompletePageTotal?: number;
  worker: boolean;
}

interface CountOwner {
  tab: QueryTab;
  epoch: number;
  generation?: string;
  runId?: string;
  sql?: string;
  transaction?: string;
}

interface PendingCount {
  owner: CountOwner;
  target: CountTarget;
  promise: Promise<number | undefined>;
  publishing: boolean;
}

function sameTarget(a: CountTarget, b: CountTarget) {
  return !!a.sql && a.timeoutSecs === b.timeoutSecs && a.connectionId === b.connectionId && a.database === b.database && a.schema === b.schema && a.catalog === b.catalog && a.sql === b.sql && a.txnSessionId === b.txnSessionId;
}

export function createResultCounts({ findExecutionTab, targetEpoch, queryResultExecutionLocation, syncActiveResultRunFromDisplayed, tabClientSessionId, closeClientSessionId, queryExecutionLog }: CountContext) {
  // Only share work in flight. A new explicit recount must always see fresh data.
  const pending = new WeakMap<QueryTab, Map<string | undefined, PendingCount>>();
  const isolatedSessions = new Set<string>();

  function ownerOf(tab: QueryTab, run?: QueryResultRun): CountOwner {
    const view = run ?? tab;
    return { tab, epoch: targetEpoch(tab), generation: view.resultViewGeneration, runId: run?.id ?? tab.activeResultRunId, sql: view.resultCountSql, transaction: tab.autoCommit === false ? tab.txnSessionId : undefined };
  }

  function sameContext(owner: CountOwner) {
    const { tab } = owner;
    return findExecutionTab(tab.id) === tab && targetEpoch(tab) === owner.epoch && (tab.autoCommit === false ? tab.txnSessionId : undefined) === owner.transaction;
  }

  function stillDisplayed(owner: CountOwner) {
    const { tab } = owner;
    return sameContext(owner) && !!tab.result && tab.resultViewGeneration === owner.generation && tab.resultCountSql === owner.sql;
  }

  function register(request: PendingCount) {
    const { tab, generation } = request.owner;
    const counts = pending.get(tab) ?? new Map<string | undefined, PendingCount>();
    counts.set(generation, request);
    pending.set(tab, counts);
  }

  function unregister(request: PendingCount) {
    const { tab, generation } = request.owner;
    const counts = pending.get(tab);
    if (counts?.get(generation) === request) counts.delete(generation);
  }

  // Local sorting changes the view generation but not the underlying rows.
  // A multi-database result similarly survives removal of its worker.
  function transferResultCount(from: QueryTab, to: QueryTab, generation: string | undefined, run?: QueryResultRun) {
    const request = pending.get(from)?.get(generation);
    if (!request || !sameContext(request.owner)) return;
    unregister(request);
    // A worker can finish in the background without becoming the displayed run.
    Object.assign(request.owner, ownerOf(to, run));
    register(request);
  }

  async function executeCount(owner: CountOwner, target: CountTarget, background?: BackgroundCount): Promise<number | undefined> {
    const { connectionId, database, catalog, txnSessionId, timeoutSecs } = target;
    const built = target.sql ? { sql: target.sql, schema: target.schema } : await background?.countSqlTarget?.();
    if (!built?.sql || !stillDisplayed(owner)) return undefined;
    // The user can disable automatic counts while the backend builds table SQL.
    if (background?.countSqlTarget && !useSettingsStore().editorSettings.autoCalculateTotalRows) return undefined;
    const { sql, schema } = built;
    const tab = owner.tab;
    let result: QueryResult | undefined;
    if (txnSessionId) {
      const results = await api.executeInManualTransaction(txnSessionId, sql, database, schema, 1);
      result = results.find((item) => item.columns.length > 0) ?? results[results.length - 1];
    } else {
      const dbType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(connectionId));
      const usesQuerySession = sqlServerCountUsesLocalTempTable(dbType, sql);
      const base = tabClientSessionId(tab, "count");
      // Keep the tab prefix and :count suffix used by task tracking. A worker's
      // ordinary background sessions are torn down when its result is captured.
      const executionId = background ? background.executionId + ":count" : undefined;
      const needsIndependentSession = background?.worker || isolatedSessions.has(base);
      const clientSessionId = usesQuerySession ? tabClientSessionId(tab) : needsIndependentSession ? tab.id + ":" + uuid() + ":count" : base;
      if (!usesQuerySession) isolatedSessions.add(clientSessionId);
      try {
        result = await api.executeQuery(connectionId, database, sql, schema, executionId, { clientSessionId, catalog, timeoutSecs, ...(executionId ? {} : { maxRows: 1 }) });
      } finally {
        if (!usesQuerySession) void closeClientSessionId(connectionId, database, clientSessionId, catalog, { tabId: tab.id }).finally(() => isolatedSessions.delete(clientSessionId));
      }
    }
    if (result && isQueryExecutionErrorResult(result)) throw queryResultFailure(result);
    const value = result?.rows?.[0]?.[0];
    const total = Number(background ? (value ?? 0) : value);
    return Number.isFinite(total) && total >= 0 ? total : undefined;
  }

  function requestCount(owner: CountOwner, target: CountTarget, background?: BackgroundCount): PendingCount {
    const { tab } = owner;
    const generation = background?.previousCountGeneration ?? owner.generation;
    const previous = pending.get(tab)?.get(generation);
    if (previous && previous.owner.epoch === owner.epoch && previous.owner.runId === owner.runId && sameTarget(previous.target, target)) {
      if (generation !== owner.generation) {
        unregister(previous);
        previous.owner = owner;
        register(previous);
      }
      return previous;
    }
    const promise = executeCount(owner, target, background);
    const request = { owner, target, promise, publishing: false };
    register(request);
    const clear = () => unregister(request);
    void promise.then(clear, clear);
    return request;
  }

  function publish(owner: CountOwner, total: number | undefined) {
    const { tab, generation } = owner;
    if (findExecutionTab(tab.id) !== tab) return;
    const valid = sameContext(owner);
    // A later page can prove the exact total while an earlier COUNT is still
    // running. Matching SQL alone is insufficient, even on the same tab.
    if (tab.resultViewGeneration === generation && tab.resultCountSql === owner.sql && tab.resultTotalRowCountLoading) {
      if (valid && (tab.result || tab.resultEvicted)) tab.resultTotalRowCount = total;
      tab.resultTotalRowCountLoading = false;
      if (tab.result && activeResultRunOwnsDisplayedResult(tab)) syncActiveResultRunFromDisplayed(tab);
      if (!tab.resultEvicted) return;
    }
    // A saved run can be inactive or evicted by the time its count settles.
    const run = tab.resultRuns?.find((item) => item.resultViewGeneration === generation && item.resultCountSql === owner.sql);
    if (run?.resultTotalRowCountLoading) {
      if (valid) run.resultTotalRowCount = total;
      run.resultTotalRowCountLoading = false;
    }
  }

  async function countQueryTotalRowsInBackground(options: BackgroundCount) {
    const { tab, traceId, elapsed, connectionId, database, catalog, txnSessionId, timeoutSecs } = options;
    const owner = ownerOf(tab);
    if (!tab.result?.rows.length || options.exactIncompletePageTotal !== undefined || !useSettingsStore().editorSettings.autoCalculateTotalRows) {
      tab.resultTotalRowCount = tab.result?.rows.length ? options.exactIncompletePageTotal : undefined;
      tab.resultTotalRowCountLoading = false;
      if (activeResultRunOwnsDisplayedResult(tab)) syncActiveResultRunFromDisplayed(tab);
      return;
    }
    if (!tab.resultTotalRowCountLoading) return;
    const request = requestCount(owner, { connectionId, database, catalog, txnSessionId, timeoutSecs, sql: options.countSql, schema: options.schema }, options);
    // Page changes retarget the existing publication instead of installing
    // another completion handler and logging a second database request.
    if (request.publishing) return;
    request.publishing = true;
    queryExecutionLog("info", "count:start", { traceId, elapsed: elapsed() });
    try {
      const total = await request.promise;
      publish(request.owner, total);
      queryExecutionLog("info", "count:done", { traceId, total, elapsed: elapsed() });
    } catch (error) {
      publish(request.owner, undefined);
      queryExecutionLog("warn", "count:error", { traceId, elapsed: elapsed(), error });
    }
  }

  async function countTabResultRows(id: string): Promise<number | undefined> {
    const tab = findExecutionTab(id);
    if (!tab?.resultCountSql || !tab.result) return undefined;
    const owner = ownerOf(tab);
    const target = queryResultExecutionLocation(tab);
    const connection = useConnectionStore().getConfig(target.connectionId);
    const timeoutSecs = queryTimeoutSecsForConnection(connection, useSettingsStore().editorSettings.globalQueryTimeoutSecs);
    try {
      const total = await requestCount(owner, { ...target, sql: tab.resultCountSql, txnSessionId: owner.transaction, timeoutSecs }).promise;
      return stillDisplayed(owner) ? total : undefined;
    } catch (error) {
      if (stillDisplayed(owner)) throw error;
      return undefined;
    }
  }
  return { countTabResultRows, countQueryTotalRowsInBackground, transferResultCount };
}
