import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PERSISTED_TAB_SQL_CHARS, restoreOpenTabsPayload, serializeOpenTabs } from "@/lib/app/openTabsPersistence";

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  beginManualTransaction: vi.fn(),
  cancelQuery: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  ensureConnected: vi.fn(),
  executeMulti: vi.fn(),
  executeMultiWithProgress: vi.fn(),
  executeQuery: vi.fn(),
  executeInManualTransaction: vi.fn(),
  getConnectionConfig: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveOpenTabsState: vi.fn(),
  clearDataGridPendingSnapshot: vi.fn(),
  clearDataGridPendingSnapshotsForTab: vi.fn(),
  readTabResultSnapshot: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  editorSettings: { autoCalculateTotalRows: false, pageSize: 100, continueOnErrorOnBatch: false, defaultAutoKeepResults: false, queryResultMaxRowsEnabled: false, queryResultMaxRows: 1000 },
  tabResultSnapshots: new Map<string, unknown>(),
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  beginManualTransaction: mocks.beginManualTransaction,
  cancelQuery: mocks.cancelQuery,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  executeMulti: mocks.executeMulti,
  executeMultiWithProgress: mocks.executeMultiWithProgress,
  executeQuery: mocks.executeQuery,
  executeInManualTransaction: mocks.executeInManualTransaction,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: mocks.ensureConnected,
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: mocks.editorSettings,
  }),
}));

vi.mock("@/composables/useDataGridEditor", () => ({
  clearDataGridPendingSnapshot: mocks.clearDataGridPendingSnapshot,
  clearDataGridPendingSnapshotsForTab: mocks.clearDataGridPendingSnapshotsForTab,
}));

vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tabs/tabResultCache")>();
  return {
    ...actual,
    writeTabResultSnapshot: vi.fn(async (key: string, snapshot: unknown) => {
      mocks.tabResultSnapshots.set(key, actual.decodeTabResultSnapshot(actual.encodeTabResultSnapshot(snapshot as Parameters<typeof actual.encodeTabResultSnapshot>[0])));
      return true;
    }),
    readTabResultSnapshot: (key: string) => mocks.readTabResultSnapshot(key),
    deleteTabResultSnapshot: vi.fn(async (key: string) => {
      mocks.tabResultSnapshots.delete(key);
    }),
  };
});

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function resultOf(rows: unknown[][]) {
  return { columns: ["value"], rows, affected_rows: rows.length, execution_time_ms: 1 };
}

const directConfig = { id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app", host: "test.local", port: 3306, username: "tester", password: "example-only", query_timeout_secs: 30 };

async function createStore() {
  const { useQueryStore } = await import("@/stores/queryStore");
  const store = useQueryStore();
  const tabId = store.createTab("mysql-1", "app", "Query");
  return { store, tabId };
}

describe("queryStore reloads evicted results after restart", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tabResultSnapshots.clear();
    mocks.readTabResultSnapshot.mockImplementation(async (key: string) => mocks.tabResultSnapshots.get(key));
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.getConnectionConfig.mockReturnValue(directConfig);
    mocks.ensureConnected.mockRejectedValue(new Error("Unexpected attempt to execute"));
    mocks.executeQuery.mockResolvedValue(resultOf([[1]]));
  });

  it("does not execute silently when the cache key is missing", async () => {
    const { store, tabId } = await createStore();
    const tab = store.tabs[0]!;
    tab.sql = "SELECT 1";
    tab.lastExecutedSql = "SELECT 1";
    tab.resultEvicted = true;

    await store.reloadEvictedTab(tabId);

    expect(tab.resultEvicted).toBe(true);
    expect(tab.resultCacheState).toBe("missing");
    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it.each([MAX_PERSISTED_TAB_SQL_CHARS, MAX_PERSISTED_TAB_SQL_CHARS - 1])("blocks explicit rerun of an ambiguous legacy %d-character preview", async (length) => {
    const { store, tabId } = await createStore();
    const originalPreview = `SELECT 1 /*${"x".repeat(length - "SELECT 1 /**/".length)}*/`;
    const restored = restoreOpenTabsPayload({
      activeTabId: tabId,
      tabs: [
        {
          id: tabId,
          title: "Query",
          connectionId: "mysql-1",
          database: "app",
          sql: "SELECT 99",
          resultCacheKey: "lost-result",
          resultEvicted: true,
          lastExecutedSql: originalPreview,
          resultBaseSql: originalPreview,
        },
      ],
    });
    store.tabs.splice(0, 1, restored.tabs[0]!);

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(store.tabs[0]?.resultEvicted).toBe(true);
    expect(store.tabs[0]?.resultCacheState).toBe("missing");
    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });
});

describe("queryStore refreshActiveResultRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mocks.tabResultSnapshots.clear();
    mocks.readTabResultSnapshot.mockImplementation(async (key: string) => mocks.tabResultSnapshots.get(key));
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.cancelQuery.mockResolvedValue(true);
    mocks.getConnectionConfig.mockReturnValue(directConfig);
    mocks.editorSettings.queryResultMaxRowsEnabled = false;
    mocks.editorSettings.queryResultMaxRows = 1000;
    mocks.ensureConnected.mockResolvedValue(undefined);
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options: { sql: string }) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "multiple-statements" });
    mocks.executeMultiWithProgress.mockImplementation(async (connectionId: string, database: string, sql: string, onProgress: (progress: Record<string, unknown>) => void, schema: string | undefined, options: { executionId?: string } = {}) => {
      const results = await mocks.executeMulti(connectionId, database, sql, schema, options.executionId, options);
      const total = results.length;
      results.forEach((result: { statement_index?: number; execution_error?: boolean; execution_time_ms?: number; affected_rows?: number; error?: unknown }, index: number) => {
        const statementIndex = result.statement_index ?? index;
        const success = result.execution_error !== true;
        onProgress({
          executionId: options.executionId,
          statementIndex,
          completed: index + 1,
          total,
          success,
          executionTimeMs: result.execution_time_ms,
          affectedRows: result.affected_rows,
          error: success ? undefined : result.error,
        });
      });
      return results;
    });
  });

  it("updates the active result run in place on refresh while auto-keep is enabled", async () => {
    mocks.executeMulti
      .mockResolvedValueOnce([resultOf([[1]])])
      .mockResolvedValueOnce([resultOf([[2]])])
      .mockResolvedValueOnce([resultOf([[3]])]);
    const { store, tabId } = await createStore();
    expect(store.toggleResultAutoSave(tabId)).toBe(true);

    // Two explicit executions keep two result runs (auto-keep semantics).
    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "SELECT value FROM t");
    let tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(2);
    const activeRunId = tab.activeResultRunId!;
    expect(activeRunId).toBeTruthy();
    expect(tab.result?.rows).toEqual([[2]]);

    // A refresh re-runs the displayed SQL but updates the active run instead of
    // appending another result tab (issue #13043).
    await store.executeTabSql(tabId, "SELECT value FROM t", {
      resultBaseSql: "SELECT value FROM t",
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
    });

    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(2);
    expect(tab.activeResultRunId).toBe(activeRunId);
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.resultRuns?.find((run) => run.id === activeRunId)?.result?.rows).toEqual([[3]]);
  });

  it("reruns the selected historical result's full dispatched SQL after restart without a cache", async () => {
    const original = `SELECT 10 /*${"x".repeat(MAX_PERSISTED_TAB_SQL_CHARS)}*/ + 42`;
    const dispatched = `${original} /* executed */`;
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async ({ sql }: { sql: string }) => ({
      sqlToExecute: sql === original ? dispatched : sql,
      useAgentResultSession: false,
    }));
    const { store, tabId } = await createStore();
    expect(store.toggleResultAutoSave(tabId)).toBe(true);
    await store.executeTabSql(tabId, original);
    const firstRunId = store.tabs[0]?.activeResultRunId;
    expect(firstRunId).toBeTruthy();
    expect(mocks.executeMulti.mock.calls.at(-1)?.[2] === dispatched).toBe(true);
    await store.executeTabSql(tabId, "SELECT 7");
    const secondRunId = store.tabs[0]?.activeResultRunId;
    expect(await store.setActiveResultRun(tabId, firstRunId!)).toBe(true);
    expect(store.toggleResultRunPinned(tabId, firstRunId!)).toBe(true);
    expect(store.toggleResultAutoSave(tabId)).toBe(false);

    const live = store.tabs[0]!;
    live.sql = `${original} + 9001`;
    const [saved] = serializeOpenTabs([live]);
    const restart = restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId });
    store.tabs.splice(0, 1, restart.tabs[0]!);
    mocks.executeMulti.mockClear();
    mocks.prepareQueryPaginationExecutionPlan.mockClear();
    mocks.prepareQueryPaginationExecutionPlan.mockResolvedValueOnce({ sqlToExecute: "SELECT 404", useAgentResultSession: false });
    mocks.tabResultSnapshots.clear();

    await store.reloadEvictedTab(tabId);
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(mocks.executeMulti.mock.calls[0]?.[2] === dispatched).toBe(true);
    expect(mocks.prepareQueryPaginationExecutionPlan).not.toHaveBeenCalled();
    expect(store.tabs[0]?.activeResultRunId).toBe(firstRunId);
    expect(store.tabs[0]?.resultRuns?.find((run) => run.id === secondRunId)?.sql).toBe("SELECT 7");
    expect(store.tabs[0]?.sql.endsWith("+ 9001")).toBe(true);

    const changedPlan = restoreOpenTabsPayload({ tabs: serializeOpenTabs(store.tabs), activeTabId: tabId });
    store.tabs.splice(0, 1, changedPlan.tabs[0]!);
    const changedTab = store.tabs[0]!;
    changedTab.resultRuns!.find((run) => run.id === firstRunId)!.resultReplayPlan = undefined;
    changedTab.resultSessionId = "untouched-result-session";
    const previousCacheKey = changedTab.resultCacheKey;
    const previousAutoCommit = changedTab.autoCommit;
    mocks.tabResultSnapshots.clear();
    mocks.executeMulti.mockClear();
    mocks.ensureConnected.mockClear();
    mocks.closeQuerySession.mockClear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.closeQuerySession).not.toHaveBeenCalled();
    expect(changedTab.resultSessionId).toBe("untouched-result-session");
    expect(changedTab.resultCacheKey).toBe(previousCacheKey);
    expect(changedTab.autoCommit).toBe(previousAutoCommit);
    expect(changedTab.activeResultRunId).toBe(firstRunId);
    expect(store.tabs[0]?.resultSqlUnavailable).toBe(true);
    expect(store.tabs[0]?.resultCacheState).toBe("missing");
    mocks.prepareQueryPaginationExecutionPlan.mockReset();
  });

  it("blocks a legacy short statement whose original connection is unproven", async () => {
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    const { store, tabId } = await createStore();
    const restored = restoreOpenTabsPayload({
      activeTabId: tabId,
      tabs: [{ id: tabId, title: "Query", connectionId: "mysql-1", database: "app", sql: "SELECT 99", lastExecutedSql: "SELECT 1", resultEvicted: true }],
    });
    store.tabs.splice(0, 1, restored.tabs[0]!);

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(store.tabs[0]?.resultSqlUnavailable).toBe(true);
    expect(store.tabs[0]?.sql).toBe("SELECT 99");
  });

  it("reruns an ordinary short query after a password rotation at the same endpoint", async () => {
    const { store, tabId } = await createStore();
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    await store.executeTabSql(tabId, "SELECT 11");
    store.tabs[0]!.sql = "SELECT 99";
    const [saved] = serializeOpenTabs(store.tabs);
    expect(saved.resultReplayPlan?.targetProof).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(JSON.stringify(saved)).not.toContain("example-only");
    expect(JSON.stringify(saved)).not.toContain("test.local");
    store.tabs.splice(0, 1, restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId }).tabs[0]!);
    mocks.getConnectionConfig.mockReturnValue({ ...directConfig, password: "rotated-password" });
    mocks.executeMulti.mockClear();
    mocks.tabResultSnapshots.clear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("SELECT 11");
    expect(store.tabs[0]?.sql).toBe("SELECT 99");
  });

  it.each([{ host: "production.local" }, { port: 4406 }, { username: "operator" }])("blocks replay if the saved connection id changes %j", async (changedConfig) => {
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "SELECT 11");
    const saved = restoreOpenTabsPayload({ tabs: serializeOpenTabs(store.tabs), activeTabId: tabId });
    store.tabs.splice(0, 1, saved.tabs[0]!);
    const restored = store.tabs[0]!;
    restored.resultSessionId = "unchanged-session";
    mocks.getConnectionConfig.mockReturnValue({ ...directConfig, ...changedConfig });
    mocks.tabResultSnapshots.clear();
    mocks.ensureConnected.mockClear();
    mocks.closeQuerySession.mockClear();
    mocks.executeMulti.mockClear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.closeQuerySession).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(restored.resultSessionId).toBe("unchanged-session");
    expect(restored.resultSqlUnavailable).toBe(true);
  });

  it.each([{ connection_string: "opaque-dsn-with-secret" }, { url_params: "opaque-params-with-secret" }])("does not persist or use a replay proof for opaque routing %j", async (routing) => {
    const { store, tabId } = await createStore();
    mocks.getConnectionConfig.mockReturnValue({ ...directConfig, ...routing });
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    await store.executeTabSql(tabId, "SELECT 11");
    const [saved] = serializeOpenTabs(store.tabs);
    expect(saved.resultReplayPlan?.targetProof).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("with-secret");
    store.tabs.splice(0, 1, restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId }).tabs[0]!);
    mocks.ensureConnected.mockClear();
    mocks.executeMulti.mockClear();
    mocks.tabResultSnapshots.clear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(store.tabs[0]?.resultSqlUnavailable).toBe(true);
  });

  it("blocks a previously recorded 500-row page when the current cap is 10", async () => {
    mocks.editorSettings.queryResultMaxRowsEnabled = true;
    mocks.editorSettings.queryResultMaxRows = 500;
    mocks.prepareQueryPaginationExecutionPlan.mockResolvedValueOnce({
      sqlToExecute: "SELECT 11 LIMIT 500",
      pageSql: "SELECT 11 LIMIT 500",
      pageProbeSql: "SELECT 11 LIMIT 501",
      pageLimit: 500,
      pageOffset: 0,
      useAgentResultSession: false,
    });
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "SELECT 11", { pagination: { limit: 500, offset: 0 } });
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("SELECT 11 LIMIT 501");
    const saved = restoreOpenTabsPayload({ tabs: serializeOpenTabs(store.tabs), activeTabId: tabId });
    store.tabs.splice(0, 1, saved.tabs[0]!);
    const restored = store.tabs[0]!;
    restored.resultSessionId = "unchanged-session";
    mocks.editorSettings.queryResultMaxRows = 10;
    mocks.tabResultSnapshots.clear();
    mocks.ensureConnected.mockClear();
    mocks.closeQuerySession.mockClear();
    mocks.executeMulti.mockClear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.closeQuerySession).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(restored.resultSessionId).toBe("unchanged-session");
    expect(restored.resultSqlUnavailable).toBe(true);
  });

  it("applies a new cap if it changes during manual BEGIN without changing the replay SQL", async () => {
    mocks.editorSettings.queryResultMaxRowsEnabled = true;
    mocks.editorSettings.queryResultMaxRows = 500;
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "SELECT 11");
    const [saved] = serializeOpenTabs(store.tabs);
    saved.autoCommit = false;
    store.tabs.splice(0, 1, restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId }).tabs[0]!);
    mocks.tabResultSnapshots.clear();
    mocks.beginManualTransaction.mockClear();
    mocks.executeInManualTransaction.mockClear();
    mocks.executeInManualTransaction.mockResolvedValue([resultOf([[11]])]);
    const pending = deferred<string>();
    mocks.beginManualTransaction.mockReturnValueOnce(pending.promise);

    const replay = store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });
    await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledOnce());
    mocks.editorSettings.queryResultMaxRows = 10;
    pending.resolve("replay-manual-session");
    await replay;

    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.executeInManualTransaction.mock.calls[0]?.slice(0, 5)).toEqual(["replay-manual-session", "SELECT 11", "app", undefined, 10]);
  });

  it("reruns an already capped 10-row page despite a 500-row page preference", async () => {
    mocks.editorSettings.queryResultMaxRowsEnabled = true;
    mocks.editorSettings.queryResultMaxRows = 10;
    mocks.prepareQueryPaginationExecutionPlan.mockResolvedValueOnce({
      sqlToExecute: "SELECT 11 LIMIT 10",
      pageSql: "SELECT 11 LIMIT 10",
      pageProbeSql: "SELECT 11 LIMIT 11",
      pageLimit: 10,
      pageOffset: 0,
      useAgentResultSession: false,
    });
    mocks.executeMulti.mockResolvedValue([resultOf([[11]])]);
    const { store, tabId } = await createStore();
    await store.executeTabSql(tabId, "SELECT 11", { pagination: { limit: 500, offset: 0 } });
    const [saved] = serializeOpenTabs(store.tabs);
    expect(saved.resultReplayPlan).toMatchObject({ requestedPageLimit: 500, pageLimit: 10, pageProbeLimit: 11 });
    store.tabs.splice(0, 1, restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId }).tabs[0]!);
    mocks.tabResultSnapshots.clear();
    mocks.executeMulti.mockClear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("SELECT 11 LIMIT 11");
    expect(mocks.executeMulti.mock.calls[0]?.[5]).toMatchObject({ maxRows: 11, fetchSize: 11 });
    expect(store.tabs[0]?.resultSqlUnavailable).toBeUndefined();
  });

  it.each(["connection", "manual BEGIN"])("does not execute or mark another result unavailable if selected while awaiting %s", async (phase) => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[11]])]).mockResolvedValueOnce([resultOf([[22]])]);
    const { store, tabId } = await createStore();
    expect(store.toggleResultAutoSave(tabId)).toBe(true);
    await store.executeTabSql(tabId, "SELECT 11");
    const firstRunId = store.tabs[0]?.activeResultRunId;
    await store.executeTabSql(tabId, "SELECT 22");
    const secondRunId = store.tabs[0]?.activeResultRunId;
    const liveSecondRun = store.tabs[0]!.resultRuns!.find((run) => run.id === secondRunId)!;
    const [saved] = serializeOpenTabs(store.tabs);
    saved.activeResultRunId = firstRunId;
    const firstRun = saved.resultRuns!.find((run) => run.id === firstRunId)!;
    const secondRun = saved.resultRuns!.find((run) => run.id === secondRunId)!;
    firstRun.resultCacheKey = "missing-first-run";
    secondRun.resultCacheKey = "present-second-run";
    saved.resultCacheKey = firstRun.resultCacheKey;
    if (phase === "manual BEGIN") saved.autoCommit = false;
    mocks.tabResultSnapshots.set(secondRun.resultCacheKey, { resultRuns: [liveSecondRun] });
    store.tabs.splice(0, 1, restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId }).tabs[0]!);
    const waitingFor = phase === "connection" ? mocks.ensureConnected : mocks.beginManualTransaction;
    const pending = deferred<undefined | string>();
    mocks.ensureConnected.mockClear();
    mocks.beginManualTransaction.mockClear();
    mocks.executeInManualTransaction.mockClear();
    mocks.rollbackManualTransaction.mockResolvedValue(undefined);
    waitingFor.mockReturnValueOnce(pending.promise);
    mocks.executeMulti.mockClear();
    const replay = store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });
    await vi.waitFor(() => expect(waitingFor).toHaveBeenCalledOnce());
    expect(await store.setActiveResultRun(tabId, secondRunId!, { allowMissing: true })).toBe(true);
    expect(store.tabs[0]?.result?.rows).toEqual([[22]]);
    pending.resolve(phase === "manual BEGIN" ? "unused-manual-session" : undefined);
    await replay;

    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    if (phase === "manual BEGIN") expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("unused-manual-session");
    expect(store.tabs[0]?.txnSessionId).toBeUndefined();
    expect(store.tabs[0]?.activeResultRunId).toBe(secondRunId);
    expect(store.tabs[0]?.result?.rows).toEqual([[22]]);
    expect(store.tabs[0]?.resultSqlUnavailable).toBeUndefined();
  });

  it("never reruns an earlier success when the selected result came from a failed statement", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]])]).mockRejectedValueOnce(new Error("B failed"));
    const { store, tabId } = await createStore();
    expect(store.toggleResultAutoSave(tabId)).toBe(true);
    await store.executeTabSql(tabId, "SELECT 11");
    const firstRunId = store.tabs[0]?.activeResultRunId;
    await store.executeTabSql(tabId, "SELECT 22");
    const failedRunId = store.tabs[0]?.activeResultRunId;
    expect(firstRunId).toBeTruthy();
    expect(failedRunId).toBeTruthy();
    expect(failedRunId).not.toBe(firstRunId);
    expect(store.tabs[0]?.resultRuns).toHaveLength(2);
    const saved = restoreOpenTabsPayload({ tabs: serializeOpenTabs(store.tabs), activeTabId: tabId });
    store.tabs.splice(0, 1, saved.tabs[0]!);
    mocks.tabResultSnapshots.clear();
    mocks.executeMulti.mockClear();
    mocks.ensureConnected.mockClear();

    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(store.tabs[0]?.activeResultRunId).toBe(failedRunId);
    expect(store.tabs[0]?.resultSqlUnavailable).toBe(true);

    expect(await store.setActiveResultRun(tabId, firstRunId!, { allowMissing: true })).toBe(true);
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[11]])]);
    await store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });

    expect(mocks.executeMulti).toHaveBeenCalledTimes(1);
    expect(mocks.executeMulti.mock.calls[0]?.[2]).toBe("SELECT 11");
    expect(store.tabs[0]?.activeResultRunId).toBe(firstRunId);
  });

  it("does not touch the result or connection if the selected run changes during cache lookup", async () => {
    mocks.executeMulti.mockResolvedValue([resultOf([[1]])]);
    const { store, tabId } = await createStore();
    expect(store.toggleResultAutoSave(tabId)).toBe(true);
    await store.executeTabSql(tabId, "SELECT 11");
    const firstRunId = store.tabs[0]?.activeResultRunId;
    await store.executeTabSql(tabId, "SELECT 22");
    const secondRunId = store.tabs[0]?.activeResultRunId;
    const [saved] = serializeOpenTabs(store.tabs);
    saved.activeResultRunId = firstRunId;
    store.tabs.splice(0, 1, restoreOpenTabsPayload({ tabs: [saved], activeTabId: tabId }).tabs[0]!);
    mocks.tabResultSnapshots.clear();
    mocks.readTabResultSnapshot.mockClear();
    mocks.executeMulti.mockClear();
    mocks.ensureConnected.mockClear();
    mocks.closeQuerySession.mockClear();
    const pendingRead = deferred<undefined>();
    mocks.readTabResultSnapshot.mockImplementationOnce(() => pendingRead.promise);

    const replay = store.reloadEvictedTab(tabId, { reexecuteOnMissing: true });
    expect(mocks.readTabResultSnapshot).toHaveBeenCalledOnce();
    expect(await store.setActiveResultRun(tabId, secondRunId!, { allowMissing: true })).toBe(true);
    pendingRead.resolve(undefined);
    await replay;

    expect(mocks.ensureConnected).not.toHaveBeenCalled();
    expect(mocks.closeQuerySession).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(store.tabs[0]?.activeResultRunId).toBe(secondRunId);
    expect(store.tabs[0]?.resultSqlUnavailable).toBeUndefined();
  });

  it("still captures a new run for explicit executions without the refresh flag", async () => {
    mocks.executeMulti
      .mockResolvedValueOnce([resultOf([[1]])])
      .mockResolvedValueOnce([resultOf([[2]])])
      .mockResolvedValueOnce([resultOf([[3]])]);
    const { store, tabId } = await createStore();
    store.toggleResultAutoSave(tabId);

    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "SELECT value FROM t");

    expect(store.tabs.find((item) => item.id === tabId)!.resultRuns).toHaveLength(3);
  });

  it("keeps the single displayed result on refresh when auto-keep is off", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]])]).mockResolvedValueOnce([resultOf([[2]])]);
    const { store, tabId } = await createStore();

    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "SELECT value FROM t", {
      resultBaseSql: "SELECT value FROM t",
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
    });

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toBeUndefined();
    expect(tab.activeResultRunId).toBeUndefined();
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it("refreshes a pinned active run in place without losing its pin", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]])]).mockResolvedValueOnce([resultOf([[2]])]);
    const { store, tabId } = await createStore();
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "SELECT value FROM t");
    let tab = store.tabs.find((item) => item.id === tabId)!;
    const runId = tab.activeResultRunId!;
    expect(store.toggleResultRunPinned(tabId, runId)).toBe(true);

    await store.executeTabSql(tabId, "SELECT value FROM t", {
      resultBaseSql: "SELECT value FROM t",
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
    });

    tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.resultRuns).toHaveLength(1);
    expect(tab.activeResultRunId).toBe(runId);
    expect(tab.resultRuns?.[0]?.pinned).toBe(true);
    expect(tab.result?.rows).toEqual([[2]]);
  });

  it("shows the in-place refresh on the active run instead of clearing the grid", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]])]).mockResolvedValueOnce([resultOf([[2]])]);
    const { store, tabId } = await createStore();
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "SELECT value FROM t");
    const activeRunId = store.tabs.find((item) => item.id === tabId)!.activeResultRunId!;

    const pending = deferred<ReturnType<typeof resultOf>[]>();
    mocks.executeMulti.mockImplementationOnce(() => pending.promise);
    const refresh = store.executeTabSql(tabId, "SELECT value FROM t", {
      resultBaseSql: "SELECT value FROM t",
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
    });

    await vi.waitFor(() => {
      const tab = store.tabs.find((item) => item.id === tabId)!;
      expect(tab.isExecuting).toBe(true);
      expect(tab.executingResultRunId).toBe(activeRunId);
      expect(tab.result?.rows).toEqual([[2]]);
    });

    pending.resolve([resultOf([[3]])]);
    await refresh;

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.isExecuting).toBe(false);
    expect(tab.activeResultRunId).toBe(activeRunId);
    expect(tab.result?.rows).toEqual([[3]]);
    expect(tab.resultRuns).toHaveLength(2);
  });

  it("does not overwrite a run the user switched to while a refresh executes", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]])]).mockResolvedValueOnce([resultOf([[2]])]);
    const { store, tabId } = await createStore();
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "SELECT value FROM t");
    await store.executeTabSql(tabId, "SELECT value FROM t");
    const tab0 = store.tabs.find((item) => item.id === tabId)!;
    const firstRunId = tab0.resultRuns![0]!.id;
    const secondRunId = tab0.activeResultRunId!;

    const pending = deferred<ReturnType<typeof resultOf>[]>();
    mocks.executeMulti.mockImplementationOnce(() => pending.promise);
    const refresh = store.executeTabSql(tabId, "SELECT value FROM t", {
      resultBaseSql: "SELECT value FROM t",
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
    });
    await vi.waitFor(() => {
      expect(store.tabs.find((item) => item.id === tabId)!.executingResultRunId).toBe(secondRunId);
    });

    // The user switches to the first run while the refresh of the second run is
    // still in flight.
    await store.setActiveResultRun(tabId, firstRunId);
    pending.resolve([resultOf([[3]])]);
    await refresh;

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.isExecuting).toBe(false);
    // Neither retained run may receive the refresh output of the other run.
    expect(tab.resultRuns?.find((run) => run.id === firstRunId)?.result?.rows).toEqual([[1]]);
    // The refreshed run kept its payload (possibly evicted to disk by the
    // switch); restoring it must show its own data, not the refresh output.
    await store.setActiveResultRun(tabId, secondRunId);
    expect(store.tabs.find((item) => item.id === tabId)!.result?.rows).toEqual([[2]]);
  });

  it("keeps the retained run dataset when an in-place refresh fails", async () => {
    mocks.executeMulti.mockResolvedValueOnce([resultOf([[1]])]);
    const { store, tabId } = await createStore();
    store.toggleResultAutoSave(tabId);
    await store.executeTabSql(tabId, "SELECT value FROM t");
    const runId = store.tabs.find((item) => item.id === tabId)!.activeResultRunId!;

    const pending = deferred<ReturnType<typeof resultOf>[]>();
    mocks.executeMulti.mockImplementationOnce(() => pending.promise);
    const refresh = store.executeTabSql(tabId, "SELECT value FROM t", {
      resultBaseSql: "SELECT value FROM t",
      preserveResultDuringExecution: true,
      refreshActiveResultRun: true,
    });
    await vi.waitFor(() => {
      expect(store.tabs.find((item) => item.id === tabId)!.isExecuting).toBe(true);
    });
    pending.reject(new Error("connection lost"));
    await refresh;

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.isExecuting).toBe(false);
    expect(tab.activeResultRunId).toBe(runId);
    // The error stays on the displayed surface; the retained run keeps its data.
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.resultRuns?.find((run) => run.id === runId)?.result?.rows).toEqual([[1]]);
    expect(tab.resultRuns?.find((run) => run.id === runId)?.result?.execution_error).toBeFalsy();
  });
});
