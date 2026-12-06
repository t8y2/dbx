import { createPinia, setActivePinia } from "pinia";
import { statementExecutionMarkers } from "@/lib/tabs/tabPresentation";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTransactionChoiceStore } from "@/stores/transactionChoiceStore";

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  beginManualTransaction: vi.fn(),
  commitManualTransaction: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  cancelQuery: vi.fn(),
  cancelQueryAndWait: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  executeInManualTransaction: vi.fn(),
  executeMulti: vi.fn(),
  getConnectionConfig: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  saveOpenTabsState: vi.fn(),
  reportTransaction: vi.fn(),
}));

vi.mock("@/lib/tabs/tabWindowOwnership", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabWindowOwnership")>()),
  reportTabWindowTransactionState: mocks.reportTransaction,
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  beginManualTransaction: mocks.beginManualTransaction,
  commitManualTransaction: mocks.commitManualTransaction,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  cancelQuery: mocks.cancelQuery,
  cancelQueryAndWait: mocks.cancelQueryAndWait,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  executeInManualTransaction: mocks.executeInManualTransaction,
  executeMulti: mocks.executeMulti,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: vi.fn(),
  }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({
    editorSettings: {
      autoCalculateTotalRows: false,
      continueOnErrorOnBatch: false,
      pageSize: 100,
      queryResultMaxRowsEnabled: false,
      queryResultMaxRows: 1000,
      openTabsRestoreMode: "all",
      confirmUnsavedSqlClose: false,
    },
  }),
}));

function installLocalStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: vi.fn((key: string) => data.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
}

function expiredTransactionError() {
  return {
    version: 1 as const,
    code: "DBX-TXN-1001",
    messageKey: "backendErrors.transaction.sessionExpired",
    messageParams: {},
    source: "legacyBackend" as const,
    operationOutcome: "not_started" as const,
    origin: { subsystem: "database", adapter: "native" },
    diagnostics: { category: "transaction", stage: "execute" },
  };
}

function successfulUpdate() {
  return [{ columns: [], rows: [], affected_rows: 1, execution_time_ms: 1 }];
}

function successfulSelect() {
  return [{ columns: ["VALUE"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 }];
}

function successfulReadOnlySelect() {
  return [{ columns: ["VALUE"], rows: [[1]], affected_rows: 0, execution_time_ms: 1, manual_transaction_proven_read_only: true }];
}

describe("queryStore manual transaction expiry recovery", () => {
  it.each(["oracle", "mysql", "postgres", "dameng", "sqlserver"] as const)(
    "keeps execution markers for a selected %s manual transaction batch without statement indexes",
    async (databaseType) => {
      mocks.getConnectionConfig.mockReturnValue({ id: "manual-selection", db_type: databaseType, database: "app" });
      mocks.beginManualTransaction.mockResolvedValue("manual-selection-session");
      mocks.executeInManualTransaction.mockResolvedValue([
        { columns: ["VALUE"], rows: [[1]], affected_rows: 0, execution_time_ms: 1 },
        { columns: ["VALUE"], rows: [[2]], affected_rows: 0, execution_time_ms: 1 },
      ]);
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const tabId = store.createTab("manual-selection", "app", "Manual selection");
      const tab = store.tabs.find((item) => item.id === tabId)!;
      tab.sql = "SELECT 0;\n\nSELECT 1;\nSELECT 2;\n\nSELECT 3;";
      store.setAutoCommit(tabId, false);
      const sourceOffset = tab.sql.indexOf("SELECT 1");
      const selectedSql = tab.sql.slice(sourceOffset, tab.sql.indexOf("\n\nSELECT 3"));

      await store.executeCurrentSql(selectedSql, { tabId, sourceOffset });

      expect(mocks.executeInManualTransaction).toHaveBeenCalled();
      expect(statementExecutionMarkers(tab.sql, tab.results, databaseType, tab.resultBaseSql, tab.resultEditorFingerprint, tab.batchSqlExecution)).toEqual([
        { from: sourceOffset, status: "success", successCount: 1, errorCount: 0 },
        { from: tab.sql.indexOf("SELECT 2"), status: "success", successCount: 1, errorCount: 0 },
      ]);
    },
    30_000,
  );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    installLocalStorage();
    setActivePinia(createPinia());
    mocks.reportTransaction.mockResolvedValue("idle");
    mocks.getConnectionConfig.mockReturnValue({
      id: "oracle-1",
      name: "Oracle",
      db_type: "oracle",
      database: "ORCL",
      query_timeout_secs: 30,
    });
    mocks.prepareQueryPaginationExecutionPlan.mockImplementation(async (options) => ({
      sqlToExecute: options.sql,
      pageSql: undefined,
      pageLimit: undefined,
      pageOffset: undefined,
      countSql: undefined,
      useAgentResultSession: false,
    }));
    mocks.analyzeEditableQueryEditability.mockResolvedValue({ editable: false, reason: "not-select" });
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
  });

  describe("pending execution and frozen result ownership", () => {
    afterEach(() => {
      mocks.beginManualTransaction.mockReset();
      mocks.cancelQuery.mockReset();
      mocks.executeInManualTransaction.mockReset();
      mocks.executeMulti.mockReset();
    });

    it.each(["postgres", "sqlserver", "oracle"] as const)("does not dispatch a %s statement after Stop during BEGIN", async (dbType) => {
      const begin = Promise.withResolvers<string>();
      mocks.getConnectionConfig.mockReturnValue({ id: "a", db_type: dbType, database: "app" });
      mocks.beginManualTransaction.mockReturnValueOnce(begin.promise);
      mocks.cancelQuery.mockResolvedValueOnce(false);
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulUpdate());
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query");
      store.setAutoCommit(id, false);

      const running = store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 1");
      await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledOnce());
      await store.cancelTabExecution(id);
      begin.resolve("txn-old");
      await running;

      expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
      expect(mocks.executeMulti).not.toHaveBeenCalled();
    });

    it.each(["postgres", "oracle"] as const)("does not replay a %s statement after Stop during the replacement BEGIN", async (dbType) => {
      const replacement = Promise.withResolvers<string>();
      mocks.getConnectionConfig.mockReturnValue({ id: "a", db_type: dbType, database: "app" });
      mocks.beginManualTransaction.mockResolvedValueOnce("expired").mockReturnValueOnce(replacement.promise);
      mocks.cancelQuery.mockResolvedValueOnce(false);
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulReadOnlySelect()).mockRejectedValueOnce(expiredTransactionError()).mockResolvedValueOnce(successfulUpdate());
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query");
      store.setAutoCommit(id, false);
      await store.executeTabSql(id, "SELECT 1");

      const running = store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 1");
      await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledTimes(2));
      await store.cancelTabExecution(id);
      replacement.resolve("replacement");
      await running;

      expect(mocks.executeInManualTransaction.mock.calls.map(([sessionId]) => sessionId)).toEqual(["expired", "expired"]);
      expect(mocks.executeMulti).not.toHaveBeenCalled();
    });

    it.each([
      { connectionId: "b", database: "app", existing: false },
      { connectionId: "b", database: "app", existing: true },
      { connectionId: "sqlite", database: "app", existing: true },
      { connectionId: "a", database: "other", existing: true },
      { connectionId: "a", database: "app", existing: true, schema: "payroll" },
      { connectionId: "a", database: "app", existing: true, catalog: "tenant" },
    ])("keeps a frozen $connectionId/$database result outside the tab's manual session (existing=$existing, schema=$schema, catalog=$catalog)", async ({ connectionId, database, existing, schema, catalog }) => {
      mocks.getConnectionConfig.mockImplementation((id) => ({ id, db_type: id === "sqlite" ? "sqlite" : "postgres", database: "app" }));
      mocks.beginManualTransaction.mockResolvedValueOnce("transaction-from-a");
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulSelect());
      mocks.executeMulti.mockResolvedValueOnce(successfulSelect());
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query");
      const tab = store.tabs.find((item) => item.id === id)!;
      tab.schema = schema;
      tab.catalog = catalog;
      store.setAutoCommit(id, false);
      if (existing) await store.ensureManualTransactionSession(id, "app", schema, catalog);
      tab.resultRuns = [{ id: "frozen", multiDbExecution: { kind: "multi-db", target: { connectionId, database } } } as NonNullable<typeof tab.resultRuns>[number]];
      tab.activeResultRunId = "frozen";
      const executionTarget = store.activeResultExecutionTarget(id);
      expect(executionTarget).toEqual({ connectionId, database });

      expect(await store.executeTabSql(id, "SELECT 1", { executionTarget, refreshActiveResultRun: true })).toBe(false);
      await expect(store.ensureActiveResultManualTransactionSession(id)).rejects.toThrow();

      expect(mocks.beginManualTransaction).toHaveBeenCalledTimes(existing ? 1 : 0);
      expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
      expect(mocks.executeMulti).not.toHaveBeenCalled();
      expect(tab.autoCommit).toBe(false);
      expect(tab.txnSessionId).toBe(existing ? "transaction-from-a" : undefined);
      expect(tab.activeResultRunId).toBe("frozen");
    });

    it.each(["refresh", "grid save"] as const)("does not supply the tab schema for database-scoped %s", async (action) => {
      mocks.getConnectionConfig.mockReturnValue({ id: "a", db_type: "postgres", database: "app" });
      mocks.beginManualTransaction.mockResolvedValueOnce("txn-payroll");
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulSelect());
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query", "query", "payroll");
      const tab = store.tabs.find((item) => item.id === id)!;
      store.setAutoCommit(id, false);
      await store.ensureManualTransactionSession(id, "app", "payroll");
      const target = { connectionId: "a", database: "app" };
      tab.resultRuns = [{ id: "frozen", multiDbExecution: { kind: "multi-db", target } } as NonNullable<typeof tab.resultRuns>[number]];
      tab.activeResultRunId = "frozen";

      if (action === "refresh") {
        await expect(store.executeTabSql(id, "SELECT 1", { executionTarget: target, targetContext: { scope: "database", database: "app" }, refreshActiveResultRun: true })).resolves.toBe(false);
      } else {
        await expect(store.ensureActiveResultManualTransactionSession(id)).rejects.toThrow();
      }
      expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
      expect(tab.txnSessionId).toBe("txn-payroll");
    });

    it("refreshes a frozen result from the original manual transaction target", async () => {
      mocks.getConnectionConfig.mockReturnValue({ id: "a", db_type: "postgres", database: "app" });
      mocks.beginManualTransaction.mockResolvedValueOnce("transaction-from-a");
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulSelect());
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query");
      const tab = store.tabs.find((item) => item.id === id)!;
      store.setAutoCommit(id, false);
      tab.resultRuns = [{ id: "frozen", multiDbExecution: { kind: "multi-db", target: { connectionId: "a", database: "app" } } } as NonNullable<typeof tab.resultRuns>[number]];
      tab.activeResultRunId = "frozen";
      await expect(store.ensureActiveResultManualTransactionSession(id)).resolves.toBe("transaction-from-a");

      await store.executeTabSql(id, "SELECT 1", { executionTarget: { connectionId: "a", database: "app" }, refreshActiveResultRun: true });

      expect(mocks.executeInManualTransaction.mock.calls[0]?.slice(0, 3)).toEqual(["transaction-from-a", "SELECT 1", "app"]);
      expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
      expect(mocks.executeMulti).not.toHaveBeenCalled();
    });

    it.each([{ connectionId: "a" }, { connectionId: "b" }, { connectionId: "a", schema: "payroll" }])("scopes a frozen result count ($connectionId, schema=$schema) to the original transaction target", async ({ connectionId, schema }) => {
      mocks.getConnectionConfig.mockImplementation((id) => ({ id, db_type: "postgres", database: "app" }));
      mocks.beginManualTransaction.mockResolvedValueOnce("transaction-from-a");
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulSelect());
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query", "query", schema);
      const tab = store.tabs.find((item) => item.id === id)!;
      store.setAutoCommit(id, false);
      await store.ensureManualTransactionSession(id, "app", schema);
      tab.resultRuns = [{ id: "frozen", multiDbExecution: { kind: "multi-db", target: { connectionId, database: "app" } } } as NonNullable<typeof tab.resultRuns>[number]];
      tab.activeResultRunId = "frozen";
      tab.resultCountSql = "SELECT COUNT(*) FROM ITEMS";

      if (connectionId === "a" && !schema) {
        await expect(store.countTabResultRows(id)).resolves.toBe(1);
        expect(mocks.executeInManualTransaction).toHaveBeenCalledWith("transaction-from-a", tab.resultCountSql, "app", undefined, 1);
      } else {
        await expect(store.countTabResultRows(id)).rejects.toThrow();
        expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
      }
      expect(tab.txnSessionId).toBe("transaction-from-a");
    });

    it.each(["open receipt", "BEGIN error"] as const)("does not apply a late %s from the released connection to the new tab target", async (lateResult) => {
      const begin = Promise.withResolvers<string>();
      const openReceipt = Promise.withResolvers<"inFlight">();
      mocks.getConnectionConfig.mockImplementation((id) => ({ id, db_type: "oracle", database: "app" }));
      mocks.beginManualTransaction.mockReturnValueOnce(begin.promise);
      mocks.cancelQuery.mockResolvedValueOnce(false);
      mocks.executeInManualTransaction.mockResolvedValueOnce(successfulSelect());
      mocks.reportTransaction.mockImplementation((_, state) => (state === "open" ? openReceipt.promise : Promise.resolve("idle")));
      const { useQueryStore } = await import("@/stores/queryStore");
      const store = useQueryStore();
      const id = store.createTab("a", "app", "Query");
      const tab = store.tabs.find((item) => item.id === id)!;
      store.reserveTabWindowTransfer([tab])?.();
      store.setAutoCommit(id, false);

      const running = store.executeTabSql(id, "SELECT 1 FROM DUAL");
      await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledOnce());
      if (lateResult === "open receipt") {
        begin.resolve("original-a");
        await vi.waitFor(() => expect(mocks.reportTransaction).toHaveBeenCalledWith(id, "open"));
        expect(tab.txnSessionId).toBe("original-a");
      }
      store.releaseConnectionTabs("a");
      expect(tab.txnSessionId).toBeUndefined();
      expect(await store.updateConnection(id, "b", "app")).toBe(true);
      if (lateResult === "open receipt") openReceipt.resolve("inFlight");
      else begin.reject(new Error("server reply lost"));
      await running;

      expect(tab.connectionId).toBe("b");
      expect(tab.txnSessionId).toBeUndefined();
      expect(tab.txnStatus).toBeUndefined();
      expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    });
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("keeps the original %s transaction after a business error mentioning rollback", async (dbType) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "oracle-1", name: dbType, db_type: dbType, database: "ORCL" });
    mocks.beginManualTransaction.mockResolvedValueOnce("txn-original");
    mocks.executeInManualTransaction.mockResolvedValueOnce(successfulUpdate()).mockRejectedValueOnce(new Error("ORA-20001: item rolled back"));
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    store.setAutoCommit(id, false);
    await store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 1");
    await store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 2");
    expect(store.tabs.find((tab) => tab.id === id)).toMatchObject({ txnSessionId: "txn-original", result: { execution_error: true } });
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("reports a lost %s manual session without claiming rollback or replaying the statement", async (dbType) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "oracle-1", name: dbType, db_type: dbType, database: "ORCL" });
    mocks.beginManualTransaction.mockResolvedValueOnce("txn-original").mockResolvedValueOnce("txn-next");
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(successfulUpdate())
      .mockRejectedValueOnce({ ...transactionError("DBX-TXN-1005"), operationOutcome: "unknown", diagnostics: { sessionEnded: true } })
      .mockResolvedValueOnce(successfulUpdate());
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    const tab = store.tabs.find((tab) => tab.id === id)!;
    store.setAutoCommit(id, false);

    await store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 1");
    await store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 2");

    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.txnStatus).toBe("lost");
    expect(tab.txnAutoRolledBack).not.toBe(true);
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();

    await store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 3");
    expect(mocks.executeInManualTransaction.mock.calls[2]?.[0]).toBe("txn-next");
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("waits for the original %s statement after requesting cancellation", async (dbType) => {
    mocks.getConnectionConfig.mockReturnValue({ id: "oracle-1", name: dbType, db_type: dbType, database: "ORCL" });
    mocks.beginManualTransaction.mockResolvedValueOnce("txn-original");
    mocks.cancelQuery.mockResolvedValueOnce(true);
    let finishStatement!: (error: Error) => void;
    mocks.executeInManualTransaction
      .mockResolvedValueOnce(successfulUpdate())
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          finishStatement = reject;
        }),
      )
      .mockResolvedValueOnce(successfulReadOnlySelect());
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    const tab = store.tabs.find((tab) => tab.id === id)!;
    store.setAutoCommit(id, false);
    await store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 1");
    const pending = store.executeTabSql(id, "UPDATE USERS SET ACTIVE = 2");
    await vi.waitFor(() => expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2));
    const runningId = tab.executionId;
    expect(mocks.executeInManualTransaction.mock.calls[1]?.[9]).toBe(runningId);
    expect(await store.cancelTabExecution(id)).toBe(true);
    expect(mocks.cancelQuery).toHaveBeenCalledWith(runningId);
    expect(tab.isExecuting).toBe(true);
    expect(tab.isCancelling).toBe(true);

    finishStatement(new Error("ORA-01013: user requested cancel"));
    await pending;
    expect(tab.txnSessionId).toBe("txn-original");
    expect(tab.txnAutoRolledBack).not.toBe(true);
    expect(tab.isExecuting).toBe(false);
    await store.executeTabSql(id, "SELECT 1 FROM DUAL");
    expect(mocks.executeInManualTransaction.mock.calls[2]?.[0]).toBe("txn-original");
  });

  it("stops at an expired transaction that held uncommitted work instead of replaying the SQL", async () => {
    mocks.beginManualTransaction.mockResolvedValueOnce("txn-old").mockResolvedValueOnce("txn-new");
    mocks.executeInManualTransaction.mockResolvedValueOnce(successfulUpdate()).mockRejectedValueOnce(expiredTransactionError()).mockResolvedValueOnce(successfulUpdate());

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    // Tabs default to auto-commit; the expiry handling only applies to manual transactions.
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "UPDATE USERS SET ACTIVE = 1");
    await store.executeTabSql(tabId, "UPDATE USERS SET ACTIVE = 2");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    // The first UPDATE was rolled back with the old session; running the second one in a
    // fresh transaction would silently build on work that no longer exists.
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.txnAutoRolledBack).toBe(true);
    expect(tab.result?.execution_error).toBe(true);

    // The user re-runs explicitly and gets a brand new transaction.
    await store.executeTabSql(tabId, "UPDATE USERS SET ACTIVE = 2");

    expect(mocks.beginManualTransaction).toHaveBeenCalledTimes(2);
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(3);
    expect(mocks.executeInManualTransaction.mock.calls[2]?.[0]).toBe("txn-new");
    expect(tab.txnSessionId).toBe("txn-new");
    expect(tab.result?.execution_error).not.toBe(true);
    expect(tab.result?.affected_rows).toBe(1);
  });

  it("restarts an expired read-only transaction without the rollback notice", async () => {
    mocks.beginManualTransaction.mockResolvedValueOnce("txn-old").mockResolvedValueOnce("txn-new");
    mocks.executeInManualTransaction.mockResolvedValueOnce(successfulReadOnlySelect()).mockRejectedValueOnce(expiredTransactionError()).mockResolvedValueOnce(successfulReadOnlySelect());

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "SELECT VALUE FROM DUAL");
    await store.executeTabSql(tabId, "SELECT VALUE FROM DUAL");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.txnSessionId).toBe("txn-new");
    expect(tab.result?.rows).toEqual([[1]]);
    // 只读会话没有任何未提交改动，空闲回收后静默重建即可，不应提示「事务已自动回滚」(#9831)
    expect(tab.txnAutoRolledBack).not.toBe(true);
  });

  it("treats an expired transaction as dirty for a manual dialect without sticky read-only tracking", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "dameng-1",
      name: "DM",
      db_type: "dameng",
      database: "DMHR",
      query_timeout_secs: 30,
    });
    mocks.beginManualTransaction.mockResolvedValueOnce("txn-old");
    mocks.executeInManualTransaction.mockResolvedValueOnce(successfulSelect()).mockRejectedValueOnce(expiredTransactionError());

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("dameng-1", "DMHR", "Query", "query", "SYSDBA");
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "SELECT 1 FROM DUAL");
    await store.executeTabSql(tabId, "SELECT 1 FROM DUAL");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    // Without read-only tracking a clean session cannot be told from a dirty one, so
    // the statement is not replayed and the rollback is reported.
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.txnAutoRolledBack).toBe(true);
    expect(tab.result?.execution_error).toBe(true);
  });

  it("normalizes a stale manual tab for a non-transactional database before query dispatch", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "sqlite-1",
      name: "SQLite",
      db_type: "sqlite",
      database: "main",
      query_timeout_secs: 30,
    });
    mocks.beginManualTransaction.mockRejectedValue(new Error("BEGIN manual transaction failed: Agent RPC error (-1): Unknown method: begin_manual_transaction"));
    mocks.executeMulti.mockResolvedValue(successfulSelect());

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("sqlite-1", "main", "Query", "query", "main");
    // Simulate a manual-mode value restored from an older saved query tab.
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "SELECT 1 FROM DUAL");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(true);
    expect(mocks.beginManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).toHaveBeenCalledOnce();
    expect(tab.result?.rows).toEqual([[1]]);
    expect(tab.result?.execution_error).not.toBe(true);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("does not fall back to auto-commit when a supported %s manual transaction fails to begin", async (databaseType) => {
    mocks.beginManualTransaction.mockRejectedValue(new Error("manual transaction begin failed"));
    mocks.executeMulti.mockResolvedValue(successfulSelect());
    mocks.getConnectionConfig.mockReturnValue({
      id: `${databaseType}-1`,
      name: databaseType,
      db_type: databaseType,
      database: "ORCL",
      query_timeout_secs: 30,
    });

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab(`${databaseType}-1`, "ORCL", "Query", "query", "APP");
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "SELECT 1 FROM DUAL");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(false);
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.result?.execution_error).toBe(true);
  });

  it.each([
    { name: "legacy", error: new BackendErrorException("BEGIN manual transaction failed: Agent RPC error (-1): unknown method: begin_manual_transaction") },
    { name: "typed", error: { ...expiredTransactionError(), code: "DBX-TXN-1002", messageKey: "backendErrors.transaction.unsupported" } },
  ])("restores the moved tab guard before a safe read fallback after $name unsupported BEGIN", async ({ error }) => {
    mocks.beginManualTransaction.mockRejectedValue(error);

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    const tab = store.tabs.find((item) => item.id === tabId)!;
    store.reserveTabWindowTransfer([tab])?.();
    store.setAutoCommit(tabId, false);
    mocks.executeMulti.mockImplementationOnce(async () => {
      expect(mocks.reportTransaction.mock.calls).toEqual([
        [tabId, "inFlight"],
        [tabId, "idle"],
      ]);
      return successfulSelect();
    });

    await store.executeTabSql(tabId, "SELECT 1 FROM DUAL");

    expect(tab.autoCommit).toBe(true);
    expect(tab.txnSessionId).toBeUndefined();
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).toHaveBeenCalledOnce();
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it.each([
    { name: "an admission rejection", error: { ...expiredTransactionError(), code: "DBX-TXN-1008", messageKey: "backendErrors.transaction.controlConflict" }, state: "idle" },
    { name: "an ambiguous lost reply", error: new Error("Connection lost before receiving the response: Unknown method: begin_manual_transaction"), state: "inFlight" },
  ] as const)("updates the moved tab guard after $name", async ({ error, state }) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    store.setAutoCommit(id, false);
    mocks.beginManualTransaction.mockRejectedValueOnce(error);

    await store.executeTabSql(id, "SELECT 1 FROM DUAL");
    expect(tab.result?.execution_error).toBe(true);
    expect(tab.txnSessionId).toBeUndefined();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(mocks.reportTransaction.mock.calls).toEqual(
      state === "idle"
        ? [
            [id, "inFlight"],
            [id, "idle"],
          ]
        : [[id, "inFlight"]],
    );
    expect(tab.txnStatus).toBe(state === "idle" ? undefined : "unknown");
    expect(store.hasPendingWorkspaceTransaction()).toBe(state === "inFlight");
  });

  it("publishes the expired session's idle guard before attempting a replacement", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    const tab = store.tabs.find((entry) => entry.id === id)!;
    store.reserveTabWindowTransfer([tab])?.();
    store.setAutoCommit(id, false);
    let nativeState = "idle";
    mocks.reportTransaction.mockImplementation(async (_id, state) => {
      const previous = nativeState;
      nativeState = state;
      return previous;
    });
    mocks.beginManualTransaction.mockResolvedValueOnce("original-session").mockRejectedValueOnce({ ...expiredTransactionError(), code: "DBX-TXN-1008", messageKey: "backendErrors.transaction.controlConflict" });
    mocks.executeInManualTransaction.mockResolvedValueOnce(successfulReadOnlySelect()).mockRejectedValueOnce(expiredTransactionError());

    await store.executeTabSql(id, "SELECT 1 FROM DUAL");
    await store.executeTabSql(id, "SELECT 2 FROM DUAL");

    expect(mocks.beginManualTransaction).toHaveBeenCalledTimes(2);
    expect(tab.txnSessionId).toBeUndefined();
    expect(mocks.reportTransaction.mock.calls.map(([, state]) => state)).toEqual(["inFlight", "open", "idle", "inFlight", "idle"]);
    expect(nativeState).toBe("idle");
    expect(store.hasPendingWorkspaceTransaction()).toBe(false);
  });

  it("does not replay a write when an old Oracle Agent lacks manual transactions", async () => {
    mocks.beginManualTransaction.mockRejectedValue(new Error("BEGIN manual transaction failed: Agent RPC error (-1): Method not found: begin_manual_transaction"));
    mocks.executeMulti.mockResolvedValue(successfulUpdate());

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "UPDATE USERS SET ACTIVE = 1");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(false);
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.result?.execution_error).toBe(true);
  });

  it("keeps raw JDBC connections in manual mode when their effective dialect is unsupported", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "jdbc-1",
      name: "Databend JDBC",
      db_type: "jdbc",
      database: "default",
      connection_string: "jdbc:databend://localhost:8000/default",
      query_timeout_secs: 30,
    });
    mocks.beginManualTransaction.mockResolvedValue("txn-jdbc");
    mocks.executeInManualTransaction.mockResolvedValue(successfulSelect());

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("jdbc-1", "default", "Query", "query", "analytics");
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "SELECT 1");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(false);
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.result?.rows).toEqual([[1]]);
  });

  it("surfaces ordinary query failures after normalizing a stale non-transactional tab", async () => {
    mocks.getConnectionConfig.mockReturnValue({
      id: "sqlite-1",
      name: "SQLite",
      db_type: "sqlite",
      database: "main",
      query_timeout_secs: 30,
    });
    mocks.beginManualTransaction.mockRejectedValue(new Error("BEGIN manual transaction failed: Agent RPC error (-1): Unknown method: begin_manual_transaction"));
    mocks.executeMulti.mockRejectedValue(new Error("SQLite query failed"));

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("sqlite-1", "main", "Query", "query", "main");
    store.setAutoCommit(tabId, false);

    await store.executeTabSql(tabId, "SELECT missing_column FROM DUAL");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(true);
    expect(mocks.beginManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).toHaveBeenCalledOnce();
    expect(tab.result?.execution_error).toBe(true);
  });

  async function sqlServerTab() {
    mocks.getConnectionConfig.mockReturnValue({ id: "sqlserver-1", name: "SQL Server", db_type: "sqlserver", database: "db", query_timeout_secs: 30 });
    mocks.rollbackManualTransaction.mockResolvedValue({ columns: [], rows: [] });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("sqlserver-1", "db", "SQL", "query", "dbo");
    store.setAutoCommit(id, false);
    return { store, id, tab: store.tabs.find((tab) => tab.id === id)! };
  }

  function transactionError(code: string, outcome: "unknown" | "rolled_back" | "committed" = "unknown") {
    return { ...expiredTransactionError(), code, messageKey: code === "DBX-TXN-1007" ? "backendErrors.transaction.commitUnknown" : "backendErrors.transaction.connectionLost", transactionOutcome: outcome };
  }

  it("SQL Server retains one session across executions and does not bound writes with the read timeout", async () => {
    const { store, id, tab } = await sqlServerTab();
    mocks.beginManualTransaction.mockResolvedValue("sqlserver-txn-fixed");
    mocks.executeInManualTransaction.mockResolvedValue(successfulUpdate());
    await store.executeTabSql(id, "UPDATE users SET active = 1");
    await store.executeTabSql(id, "UPDATE users SET active = 2");
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    for (const call of mocks.executeInManualTransaction.mock.calls) {
      expect(call[0]).toBe("sqlserver-txn-fixed");
      expect(call[9]).toEqual(expect.any(String));
      // A write is not bounded by the read timeout on the client side: cancelling
      // one would leave the caller unable to tell whether the rows landed. The
      // server keeps its own decision (see StatementTimeout in dbx-core).
      expect(call[10]).toBe(0);
    }
    expect(tab.txnStatus).toBe("active");
    expect(tab.autoCommit).toBe(false);
  });

  it("passes SQL Server's saved read deadline to the backend in manual mode", async () => {
    const { store, id } = await sqlServerTab();
    mocks.beginManualTransaction.mockResolvedValue("sqlserver-txn-read-limit");
    mocks.executeInManualTransaction.mockResolvedValue(successfulReadOnlySelect());
    await store.executeTabSql(id, "SELECT 1");
    expect(mocks.executeInManualTransaction.mock.calls[0]?.[10]).toBe(30);
  });

  it("keeps waiting for a SQL Server statement past the auto-commit write deadline", async () => {
    const { store, id, tab } = await sqlServerTab();
    mocks.getConnectionConfig.mockReturnValue({ ...mocks.getConnectionConfig(), write_timeout_secs: 1 });
    mocks.beginManualTransaction.mockResolvedValue("sqlserver-txn-slow");
    let finishWrite!: (results: ReturnType<typeof successfulUpdate>) => void;
    mocks.executeInManualTransaction.mockReturnValueOnce(
      new Promise((resolve) => {
        finishWrite = resolve;
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const execution = store.executeTabSql(id, "UPDATE users SET active = 1");
      await vi.waitFor(() => expect(mocks.executeInManualTransaction).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(1100);
      expect(mocks.executeInManualTransaction.mock.calls[0]?.[10]).toBe(0);
      expect(mocks.cancelQuery).not.toHaveBeenCalled();
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
      expect(tab.txnSessionId).toBe("sqlserver-txn-slow");
      expect(tab.txnStatus).toBe("executing");
      expect(tab.isExecuting).toBe(true);
      finishWrite(successfulUpdate());
      await execution;
      expect(tab.txnStatus).toBe("active");
      expect(tab.txnSessionId).toBe("sqlserver-txn-slow");
    } finally {
      finishWrite(successfulUpdate());
      vi.useRealTimers();
    }
  });

  it.each([expiredTransactionError(), transactionError("DBX-TXN-1005"), transactionError("DBX-TXN-1009", "rolled_back")])("SQL Server never silently replays a failed execution (%s)", async (error) => {
    const { store, id, tab } = await sqlServerTab();
    mocks.beginManualTransaction.mockResolvedValueOnce("sqlserver-txn-old").mockResolvedValueOnce("sqlserver-txn-new");
    mocks.executeInManualTransaction.mockRejectedValueOnce(error).mockResolvedValueOnce(successfulUpdate());
    await store.executeTabSql(id, "UPDATE users SET active = 1");
    expect(mocks.executeInManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.autoCommit).toBe(false);
    expect(tab.txnAutoRolledBack).toBe(false);
    expect(tab.result?.execution_error).toBe(true);
    await store.executeTabSql(id, "UPDATE users SET active = 2");
    expect(mocks.beginManualTransaction).toHaveBeenCalledTimes(2);
    expect(mocks.executeInManualTransaction).toHaveBeenCalledTimes(2);
    expect(tab.txnSessionId).toBe("sqlserver-txn-new");
  });

  it("SQL Server refuses unsupported BEGIN even for a read without automatic execution", async () => {
    const { store, id, tab } = await sqlServerTab();
    mocks.beginManualTransaction.mockRejectedValueOnce(new Error("Unknown method: begin_manual_transaction"));
    await store.executeTabSql(id, "SELECT 1");
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.autoCommit).toBe(false);
    expect(tab.result?.execution_error).toBe(true);
  });

  it("blocks a second SQL Server BEGIN after the first reply is lost", async () => {
    const { store, id, tab } = await sqlServerTab();
    store.reserveTabWindowTransfer([tab])?.();
    mocks.beginManualTransaction.mockRejectedValueOnce({ ...transactionError("DBX-TXN-1005"), operationOutcome: "unknown", detail: "Connection changed while the transaction was opening" });

    await store.executeTabSql(id, "SELECT 1");
    await store.executeTabSql(id, "SELECT 2");

    expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.reportTransaction.mock.calls).toEqual([[id, "inFlight"]]);
    expect(tab.txnStatus).toBe("unknown");
    expect(tab.txnSessionId).toBeUndefined();
    expect(store.hasPendingWorkspaceTransaction()).toBe(true);
  });

  it("SQL Server retains the session and prohibits further actions when commit is unconfirmed", async () => {
    const { store, id, tab } = await sqlServerTab();
    tab.txnSessionId = "sqlserver-txn-commit";
    mocks.commitManualTransaction.mockRejectedValueOnce({ ...transactionError("DBX-TXN-1007"), operationOutcome: "unknown" });
    await store.commitTransaction(id);
    await store.commitTransaction(id);
    await store.rollbackTransaction(id);
    expect(mocks.commitManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(tab.txnStatus).toBe("unknown");
    expect(tab.txnSessionId).toBe("sqlserver-txn-commit");
    expect(tab.autoCommit).toBe(false);
  });

  it("SQL Server refuses switching to auto commit when rollback is unconfirmed", async () => {
    const { store, id, tab } = await sqlServerTab();
    tab.txnSessionId = "sqlserver-txn-rollback";
    mocks.rollbackManualTransaction.mockRejectedValueOnce({ ...transactionError("DBX-TXN-1006"), operationOutcome: "unknown" });
    store.setAutoCommit(id, true);
    useTransactionChoiceStore().choose("rollback");
    await vi.waitFor(() => expect(tab.txnStatus).toBe("unknown"));
    expect(tab.autoCommit).toBe(false);
    expect(tab.txnSessionId).toBe("sqlserver-txn-rollback");
    expect(tab.txnAutoRolledBack).not.toBe(true);
    await store.commitTransaction(id);
    await store.rollbackTransaction(id);
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("sqlserver-txn-rollback");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
  });

  it("SQL Server preserves the transaction handle on a busy rollback rejection", async () => {
    const { store, id, tab } = await sqlServerTab();
    tab.txnSessionId = "sqlserver-txn-busy";
    mocks.rollbackManualTransaction.mockRejectedValueOnce(transactionError("DBX-TXN-1003"));
    await store.rollbackTransaction(id);
    expect(tab.txnSessionId).toBe("sqlserver-txn-busy");
    expect(tab.txnStatus).toBe("active");
  });

  it("SQL Server keeps manual mode while a statement is still executing", async () => {
    const { store, id, tab } = await sqlServerTab();
    tab.txnSessionId = "sqlserver-txn-running";
    tab.isExecuting = true;
    tab.executionId = "running-id";
    mocks.cancelQueryAndWait.mockResolvedValueOnce({ requested: true, terminal: false });
    store.setAutoCommit(id, true);
    await Promise.resolve();
    expect(mocks.cancelQueryAndWait).not.toHaveBeenCalled();
    expect(tab.autoCommit).toBe(false);
    expect(tab.txnSessionId).toBe("sqlserver-txn-running");
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  it("reports confirmed rollback and leaves the original action suspended when commit was requested", async () => {
    const { store, id, tab } = await sqlServerTab();
    tab.txnSessionId = "sqlserver-txn-expired";
    mocks.commitManualTransaction.mockRejectedValueOnce(transactionError("DBX-TXN-1001", "rolled_back"));

    store.closeTab(id);
    useTransactionChoiceStore().choose("commit");
    await vi.waitFor(() => expect(tab.txnSessionId).toBeUndefined());
    expect(tab.txnStatus).toBeUndefined();
    expect(tab.txnNotice).toMatch(/rollback|rolled back/i);
    expect(store.tabs).toContain(tab);
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  it("keeps a dirty Oracle tab open until the selected commit is confirmed", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("oracle-1", "ORCL", "Manual query");
    const tab = store.tabs.find((item) => item.id === id)!;
    tab.autoCommit = false;
    tab.txnSessionId = "oracle-pending-commit";
    tab.txnPossiblyDirty = true;
    let confirmCommit!: () => void;
    mocks.commitManualTransaction.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        confirmCommit = resolve;
      }),
    );

    store.closeTab(id);
    expect(useTransactionChoiceStore().pending).toMatchObject({ transactionId: "oracle-pending-commit" });
    useTransactionChoiceStore().choose("commit");
    await vi.waitFor(() => expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("oracle-pending-commit"));
    expect(store.tabs).toContain(tab);
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();

    confirmCommit();
    await vi.waitFor(() => expect(store.tabs).not.toContain(tab));
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  it("SQL Server treats a lost desktop commit response as unknown even without a backend envelope", async () => {
    const { store, id, tab } = await sqlServerTab();
    tab.txnSessionId = "sqlserver-txn-transport";
    mocks.commitManualTransaction.mockRejectedValueOnce(new Error("IPC response lost"));
    await store.commitTransaction(id);
    expect(tab.txnStatus).toBe("unknown");
    expect(tab.txnSessionId).toBe("sqlserver-txn-transport");
    expect(tab.txnNotice).toContain("COMMIT");
    expect(mocks.commitManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  it("SQL Server cleans a late BEGIN after a forced close without dispatching SQL", async () => {
    const { store, id, tab } = await sqlServerTab();
    let finishBegin!: (session: string) => void;
    mocks.beginManualTransaction.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finishBegin = resolve;
      }),
    );
    const execution = store.executeTabSql(id, "UPDATE users SET active = 1");
    await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledOnce());
    store.closeTab(id, { force: true });
    finishBegin("sqlserver-txn-late");
    await execution;
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledWith("sqlserver-txn-late");
    expect(mocks.executeInManualTransaction).not.toHaveBeenCalled();
    expect(mocks.executeMulti).not.toHaveBeenCalled();
    expect(tab.txnSessionId).toBeUndefined();
  });
  it("SQL Server keeps the pending BEGIN on the original database until the statement finishes", async () => {
    const { store, id, tab } = await sqlServerTab();
    const originalDatabase = tab.database;
    let finishBegin!: (session: string) => void;
    mocks.beginManualTransaction.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finishBegin = resolve;
      }),
    );
    mocks.executeInManualTransaction.mockResolvedValueOnce(successfulUpdate());
    const execution = store.executeTabSql(id, "UPDATE users SET active = 1");
    await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledOnce());

    expect(await store.updateDatabase(id, "other_database")).toBe(false);
    expect(tab.database).toBe(originalDatabase);
    finishBegin("sqlserver-txn-late");
    await execution;
    expect(mocks.executeInManualTransaction).toHaveBeenCalledOnce();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(tab.txnSessionId).toBe("sqlserver-txn-late");
  });
});
