import { createPinia, disposePinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed } from "vue";
import { finishAppCloseWithRequiredPersist } from "@/lib/app/appClosePersistence";
import { useManualTransactionControls } from "@/lib/editor/useManualTransactionControls";
import { deferred, ended, inspection, target } from "./routineExecutionFixtures";

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const mocks = vi.hoisted(() => ({
  analyzeEditableQueryEditability: vi.fn(),
  beginManualTransaction: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  closeQuerySession: vi.fn(),
  completeWindowClose: vi.fn(),
  commitManualTransaction: vi.fn(),
  executeInManualTransaction: vi.fn(),
  executeMulti: vi.fn(),
  getConnectionConfig: vi.fn(),
  plRoutineExecute: vi.fn(),
  plRoutineInspect: vi.fn(),
  plRoutineCancel: vi.fn(),
  plRoutineStatus: vi.fn(),
  plRoutineReleaseResults: vi.fn(),
  prepareQueryPaginationExecutionPlan: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  saveOpenTabsState: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({
  analyzeEditableQueryEditability: mocks.analyzeEditableQueryEditability,
  beginManualTransaction: mocks.beginManualTransaction,
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  closeQuerySession: mocks.closeQuerySession,
  completeWindowClose: mocks.completeWindowClose,
  commitManualTransaction: mocks.commitManualTransaction,
  executeInManualTransaction: mocks.executeInManualTransaction,
  executeMulti: mocks.executeMulti,
  plRoutineExecute: mocks.plRoutineExecute,
  plRoutineInspect: mocks.plRoutineInspect,
  plRoutineCancel: mocks.plRoutineCancel,
  plRoutineStatus: mocks.plRoutineStatus,
  plRoutineReleaseResults: mocks.plRoutineReleaseResults,
  prepareQueryPaginationExecutionPlan: mocks.prepareQueryPaginationExecutionPlan,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    getConfig: mocks.getConnectionConfig,
    recordConnectionLostError: vi.fn(),
  }),
}));

// The in-memory editor settings are mutated per test so a fresh tab reflects the
// configured default transaction mode. Missing key falls back to auto-commit.
const editorSettings: Record<string, unknown> = {
  autoCalculateTotalRows: false,
  continueOnErrorOnBatch: false,
  pageSize: 100,
  queryResultMaxRowsEnabled: false,
  queryResultMaxRows: 1000,
  openTabsRestoreMode: "all",
  confirmUnsavedSqlClose: false,
};

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings }),
}));

describe("queryStore default transaction mode", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setActivePinia(createPinia());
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
    mocks.plRoutineReleaseResults.mockResolvedValue(undefined);
    delete editorSettings.defaultTransactionMode;
  });

  it("does not settle new work in an originally idle routine during an in-flight window close", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const release = deferred<void>();
      const nativeClose = vi.fn();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId));
      mocks.beginManualTransaction.mockResolvedValueOnce("first-txn").mockResolvedValueOnce("newer-txn");
      mocks.rollbackManualTransaction.mockResolvedValue(undefined);
      mocks.plRoutineReleaseResults.mockReturnValueOnce(release.promise);
      const first = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const second = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL", objectName: "Second" });
      for (const id of [first, second]) {
        query.setAutoCommit(id, false);
        await routine.inspect(id);
      }
      await routine.start(first);
      const firstExecution = routine.workspaces[first]?.executionId;
      const plan = query.captureRoutineWorkspaceClose();
      const close = finishAppCloseWithRequiredPersist({
        persist: async () => {},
        beforeClose: () => query.settleRoutineWorkspaceClose(() => true, plan),
        close: nativeClose,
        onPersistError: vi.fn(),
      });
      await vi.waitFor(() => expect(mocks.plRoutineReleaseResults).toHaveBeenCalledExactlyOnceWith("oracle-1", firstExecution));

      await routine.start(second);
      const newerExecution = routine.workspaces[second]?.executionId;
      expect(newerExecution).toBeTruthy();
      release.resolve();
      await expect(close).resolves.toBe(false);
      expect(nativeClose).not.toHaveBeenCalled();
      expect(query.tabs.map((tab) => tab.id)).toEqual([second]);
      expect(query.tabs[0]?.txnSessionId).toBe("newer-txn");
      expect(routine.workspaces[second]?.executionId).toBe(newerExecution);
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("first-txn");
      expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
    } finally {
      disposePinia(pinia);
    }
  });

  it.each(["cancel", "status", "rollback", "release", "begin"] as const)("keeps the routine open when quit is cancelled while awaiting %s", async (step) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const reply = deferred<void>();
      const begin = deferred<string>();
      const running = step === "cancel" || step === "status";
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId, running ? { state: "running", executionOutcome: "unknown" } : {}));
      if (step === "begin") mocks.beginManualTransaction.mockReturnValueOnce(begin.promise);
      else mocks.beginManualTransaction.mockResolvedValue("original-quit-txn");
      mocks.plRoutineCancel.mockImplementation(async () => {
        if (step === "cancel") await reply.promise;
        return true;
      });
      mocks.plRoutineStatus.mockImplementation(async (_connection, executionId) => {
        if (step === "status") await reply.promise;
        return ended(executionId);
      });
      if (step === "rollback") mocks.rollbackManualTransaction.mockReturnValueOnce(reply.promise);
      if (step === "release") mocks.plRoutineReleaseResults.mockReturnValueOnce(reply.promise);
      const pendingCall = { cancel: mocks.plRoutineCancel, status: mocks.plRoutineStatus, rollback: mocks.rollbackManualTransaction, release: mocks.plRoutineReleaseResults, begin: mocks.beginManualTransaction }[step];

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((entry) => entry.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      const start = routine.start(tabId);
      if (step === "begin") await vi.waitFor(() => expect(pendingCall).toHaveBeenCalledOnce());
      else await start;
      const workspace = routine.workspaces[tabId]!;
      let current = true;
      const close = query.settleRoutineWorkspaceClose(() => current, query.captureRoutineWorkspaceClose());
      await vi.waitFor(() => expect(pendingCall).toHaveBeenCalledOnce());

      current = false;
      reply.resolve();
      begin.resolve("original-quit-txn");
      await start;
      await expect(close).resolves.toBe(false);
      expect(query.tabs).toContain(tab);
      expect(routine.workspaces[tabId]).toBe(workspace);
      expect(mocks.plRoutineStatus).toHaveBeenCalledTimes(step === "status" ? 1 : 0);
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledTimes(step === "rollback" || step === "release" ? 1 : 0);
      expect(mocks.plRoutineReleaseResults).toHaveBeenCalledTimes(step === "release" ? 1 : 0);
      expect(tab.txnSessionId).toBe(running || step === "begin" ? "original-quit-txn" : undefined);
      expect(workspace.snapshot?.state).toBe(step === "cancel" ? "running" : step === "begin" ? undefined : "ended");
      expect(workspace.phase).toBe(step === "cancel" ? "stopping" : "ready");
    } finally {
      disposePinia(pinia);
    }
  });

  it("keeps a replacement transaction untouched when a quit status reply arrives", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const status = deferred<ReturnType<typeof ended>>();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId, { state: "running", executionOutcome: "unknown" }));
      mocks.beginManualTransaction.mockResolvedValue("original-quit-txn");
      mocks.plRoutineCancel.mockResolvedValue(true);
      mocks.plRoutineStatus.mockReturnValueOnce(status.promise);
      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((entry) => entry.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      const execution = routine.workspaces[tabId]!.executionId!;
      const close = query.settleRoutineWorkspaceClose(() => true, query.captureRoutineWorkspaceClose());
      await vi.waitFor(() => expect(mocks.plRoutineStatus).toHaveBeenCalledOnce());

      tab.txnSessionId = "replacement-txn";
      tab.txnPossiblyDirty = false;
      status.resolve(ended(execution));
      await expect(close).resolves.toBe(false);
      expect(query.tabs).toContain(tab);
      expect(tab.txnSessionId).toBe("replacement-txn");
      expect(tab.txnPossiblyDirty).toBe(false);
      expect(routine.workspaces[tabId]?.snapshot?.state).toBe("ended");
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
      expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
    } finally {
      disposePinia(pinia);
    }
  });

  it.each(["force", "keep-clear"])("releases only successful routine tabs across the public %s connection policy", async (policy) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId));
      mocks.beginManualTransaction.mockResolvedValueOnce("released-txn").mockResolvedValueOnce("failed-txn");
      mocks.rollbackManualTransaction.mockImplementation(async (sessionId) => {
        if (sessionId === "failed-txn") throw new Error("Second transaction rollback failed");
      });

      const first = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const second = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL", objectName: "Second" });
      const sqlTab = query.createTab("oracle-1", "ORCL", "Preserve query", "query", "APP");
      query.updateSql(sqlTab, "SELECT 1");
      const sql = query.tabs.find((tab) => tab.id === sqlTab)!;
      const previousResult = { columns: ["N"], rows: [[1]], affected_rows: 0, execution_time_ms: 0 };
      sql.result = previousResult;
      for (const id of [first, second]) {
        query.setAutoCommit(id, false);
        await routine.inspect(id);
        await routine.start(id);
      }
      const firstExecution = routine.workspaces[first]?.executionId;
      const secondExecution = routine.workspaces[second]?.executionId;
      if (policy === "force") query.closeConnectionTabs("oracle-1", { force: true });
      else query.releaseConnectionTabs("oracle-1");

      await vi.waitFor(() => expect(query.tabs.find((tab) => tab.id === second)?.txnNotice).toContain("Second transaction rollback failed"));
      expect(query.tabs.map((tab) => tab.id)).toEqual([second, sqlTab]);
      expect(query.tabs.find((tab) => tab.id === sqlTab)?.sql).toBe("SELECT 1");
      expect(sql.result).toEqual(policy === "keep-clear" ? undefined : previousResult);
      expect(routine.workspaces[first]).toBeUndefined();
      expect(routine.workspaces[second]?.executionId).toBe(secondExecution);
      expect(routine.workspaces[second]?.snapshot?.executionOutcome).toBe("succeeded");
      expect(mocks.plRoutineReleaseResults).toHaveBeenCalledExactlyOnceWith("oracle-1", firstExecution);
      expect(mocks.rollbackManualTransaction.mock.calls).toEqual([["released-txn"], ["failed-txn"]]);
    } finally {
      disposePinia(pinia);
    }
  });

  it("clears the invalidated refresh on a failed close and fences the late response from a new refresh", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId));
      mocks.beginManualTransaction.mockResolvedValue("manual-refresh-txn");
      mocks.rollbackManualTransaction.mockRejectedValueOnce({
        version: 1,
        code: "DBX-TXN-1003",
        messageKey: "backendErrors.transaction.busy",
        messageParams: {},
        source: "legacy_backend",
        operationOutcome: "not_started",
        detail: "Transaction is busy",
      });
      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      const workspace = routine.workspaces[tabId]!;
      const stale = deferred<ReturnType<typeof inspection>>();
      mocks.plRoutineInspect.mockReturnValueOnce(stale.promise);
      const staleRefresh = routine.inspect(tabId);
      expect(workspace.loading).toBe(true);
      expect(await routine.close(tabId)).toBe(false);
      expect(workspace.loading).toBe(false);
      expect(workspace.phase).toBe("ready");

      const fresh = deferred<ReturnType<typeof inspection>>();
      mocks.plRoutineInspect.mockReturnValueOnce(fresh.promise);
      const freshRefresh = routine.inspect(tabId);
      const obsolete = inspection();
      obsolete.targetPreview!.candidates[0]!.signature.objectName = "Obsolete";
      stale.resolve(obsolete);
      await staleRefresh;
      expect(workspace.loading).toBe(true);
      expect(workspace.candidates[0]?.signature.objectName).toBe("Call");
      fresh.resolve(inspection());
      await freshRefresh;
      expect(workspace.loading).toBe(false);
      expect(workspace.candidates[0]?.signature.objectName).toBe("Call");
      expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
    } finally {
      disposePinia(pinia);
    }
  });

  it.each(["declined", "rejected"])("keeps one close owner while rollback and release wait after cancellation was %s", async (cancel) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const rollback = deferred<void>();
      const release = deferred<void>();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.beginManualTransaction.mockResolvedValue("native-before-close");
      mocks.plRoutineExecute.mockImplementationOnce(async ({ executionId }) => ended(executionId, { state: "running", executionOutcome: "unknown" })).mockImplementation(async ({ executionId }) => ended(executionId));
      mocks.plRoutineStatus.mockImplementation(async (_connection, executionId) => ended(executionId, { output: "original terminal receipt" }));
      mocks.rollbackManualTransaction.mockReturnValueOnce(rollback.promise);
      mocks.plRoutineReleaseResults.mockReturnValueOnce(release.promise);
      if (cancel === "declined") mocks.plRoutineCancel.mockResolvedValueOnce(false);
      else mocks.plRoutineCancel.mockRejectedValueOnce(new Error("Cancellation receipt lost"));

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((entry) => entry.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      const workspace = routine.workspaces[tabId]!;
      const executionId = workspace.executionId;
      const controls = useManualTransactionControls(
        computed(() => query.tabs.find((entry) => entry.id === tabId)),
        {
          blocked: () => workspace.phase === "closing",
          owner: () => workspace,
        },
      );

      query.closeTab(tabId);
      await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("native-before-close"));
      expect(workspace.snapshot).toMatchObject({ executionId, state: "ended", output: "original terminal receipt" });
      await routine.start(tabId);
      expect(mocks.plRoutineExecute).toHaveBeenCalledOnce();
      expect(workspace.phase).toBe("closing");
      expect(workspace.executionId).toBe(executionId);
      await expect(controls.setAutoCommit(true)).resolves.toBe(false);
      await expect(controls.finish(true)).resolves.toBe(false);
      expect(tab.autoCommit).toBe(false);
      expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
      expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();

      rollback.resolve();
      await vi.waitFor(() => expect(mocks.plRoutineReleaseResults).toHaveBeenCalledExactlyOnceWith("oracle-1", executionId));
      query.closeTab(tabId);
      await routine.start(tabId);
      await expect(controls.setAutoCommit(true)).resolves.toBe(false);
      expect(mocks.plRoutineExecute).toHaveBeenCalledOnce();
      expect(workspace.snapshot?.output).toBe("original terminal receipt");
      release.resolve();
      await vi.waitFor(() => expect(query.tabs).not.toContainEqual(tab));
      expect(routine.workspaces[tabId]).toBeUndefined();
      expect(mocks.plRoutineReleaseResults).toHaveBeenCalledExactlyOnceWith("oracle-1", executionId);
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledOnce();
      expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
    } finally {
      disposePinia(pinia);
    }
  });

  it("removes a successfully released routine before a second routine blocks the batch", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.beginManualTransaction.mockResolvedValueOnce("first-batch-txn").mockResolvedValueOnce("second-batch-txn");
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId));
      mocks.rollbackManualTransaction.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Second rollback receipt lost"));
      const tabs = [query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" }), query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL", objectName: "Second" })] as const;
      for (const tabId of tabs) {
        query.setAutoCommit(tabId, false);
        await routine.inspect(tabId);
        await routine.start(tabId);
      }
      const [firstId, secondId] = tabs;
      const firstExecution = routine.workspaces[firstId]!.executionId;
      const secondExecution = routine.workspaces[secondId]!.executionId;
      query.closeTabsByIds(tabs);
      await vi.waitFor(() => expect(query.tabs.find((entry) => entry.id === secondId)?.txnNotice).toContain("Second rollback receipt lost"));
      expect(query.tabs.map((tab) => tab.id)).toEqual([secondId]);
      expect(routine.workspaces[firstId]).toBeUndefined();
      expect(routine.workspaces[secondId]?.executionId).toBe(secondExecution);
      expect(mocks.plRoutineReleaseResults).toHaveBeenCalledExactlyOnceWith("oracle-1", firstExecution);
      expect(mocks.rollbackManualTransaction.mock.calls).toEqual([["first-batch-txn"], ["second-batch-txn"]]);
    } finally {
      disposePinia(pinia);
    }
  });

  it.each([true, false])("calls the native window close only after its routine transaction is settled (%s)", async (succeeds) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const runtime = await import("@/lib/backend/tauriRuntime");
    const desktop = vi.spyOn(runtime, "isTauriRuntime").mockReturnValue(true);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const { useCloseActionPrompt } = await import("@/composables/useCloseActionPrompt");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const pending = deferred<boolean>();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.beginManualTransaction.mockResolvedValue("window-close-txn");
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId));
      mocks.rollbackManualTransaction.mockImplementationOnce(async () => {
        if (!(await pending.promise)) throw new Error("Window rollback receipt lost");
      });
      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((entry) => entry.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      const { performCloseAction } = useCloseActionPrompt({ requestClose: vi.fn() });
      const dispose = vi.fn();
      const finish = finishAppCloseWithRequiredPersist({
        persist: async () => {},
        beforeClose: async () => {
          if (!(await query.settleRoutineWorkspaceClose(() => true))) return false;
          dispose();
          return true;
        },
        close: () => performCloseAction("window"),
        onPersistError: vi.fn(),
      });
      await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("window-close-txn"));
      expect(query.tabs).toContainEqual(tab);
      expect(dispose).not.toHaveBeenCalled();
      expect(mocks.completeWindowClose).not.toHaveBeenCalled();
      pending.resolve(succeeds);
      await expect(finish).resolves.toBe(succeeds);
      if (succeeds) {
        expect(dispose).toHaveBeenCalledOnce();
        expect(mocks.completeWindowClose).toHaveBeenCalledOnce();
        expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
        expect(query.tabs).not.toContainEqual(tab);
      } else {
        expect(dispose).not.toHaveBeenCalled();
        expect(mocks.completeWindowClose).not.toHaveBeenCalled();
        expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
        expect(query.tabs).toContainEqual(tab);
        expect(tab.txnNotice).toContain("Window rollback receipt lost");
      }
    } finally {
      desktop.mockRestore();
      disposePinia(pinia);
    }
  });

  it.each([
    { batch: false, rollsBack: true },
    { batch: true, rollsBack: true },
    { batch: false, rollsBack: false },
    { batch: true, rollsBack: false },
  ])("keeps a routine workspace through its first BEGIN and rollback (batch=$batch, rollback=$rollsBack)", async ({ batch, rollsBack }) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const beginning = deferred<string>();
      const rollingBack = deferred<boolean>();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.beginManualTransaction.mockReturnValueOnce(beginning.promise);
      mocks.rollbackManualTransaction.mockImplementationOnce(async () => {
        if (!(await rollingBack.promise)) throw new Error("The first transaction rollback was unconfirmed");
      });
      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const original = query.tabs.find((item) => item.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      const starting = routine.start(tabId);
      await vi.waitFor(() => expect(mocks.beginManualTransaction).toHaveBeenCalledOnce());
      if (batch) query.closeTabsByIds([tabId]);
      else query.closeTab(tabId);
      await new Promise((done) => setTimeout(done, 0));
      expect(query.tabs).toContainEqual(original);
      expect(routine.workspaces[tabId]?.phase).toBe("closing");
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
      expect(mocks.plRoutineExecute).not.toHaveBeenCalled();
      beginning.resolve("original-pending-begin");
      await starting;
      await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("original-pending-begin"));
      expect(routine.workspaces[tabId]?.phase).toBe("closing");
      expect(original.txnSessionId).toBe("original-pending-begin");
      rollingBack.resolve(rollsBack);
      if (rollsBack) {
        await vi.waitFor(() => expect(query.tabs).not.toContainEqual(original));
        expect(routine.workspaces[tabId]).toBeUndefined();
      } else {
        await vi.waitFor(() => expect(original.txnNotice).toContain("The first transaction rollback was unconfirmed"));
        expect(original.txnStatus).toBe("unknown");
        expect(original.txnSessionId).toBe("original-pending-begin");
        expect(query.tabs).toContainEqual(original);
        expect(routine.workspaces[tabId]?.phase).toBe("ready");
      }
      expect(mocks.plRoutineExecute).not.toHaveBeenCalled();
      expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledOnce();
    } finally {
      disposePinia(pinia);
    }
  });

  it.each(["acknowledged", "lost", "different session", "stale receipt"])("closes an unknown routine only after the exact original rollback is acknowledged (%s)", async (outcome) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      const receipt = deferred<boolean>();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.beginManualTransaction.mockResolvedValue("manual-for-unknown");
      mocks.plRoutineExecute.mockImplementation(async ({ executionId }) => ended(executionId, { state: "unknown", executionOutcome: "unknown" }));
      mocks.plRoutineStatus.mockImplementation(async (_connectionId, executionId) => ended(executionId, { state: "unknown", executionOutcome: "unknown" }));
      mocks.plRoutineCancel.mockResolvedValue(true);
      mocks.rollbackManualTransaction.mockImplementationOnce(async () => {
        if (!(await receipt.promise)) throw new Error("Rollback receipt lost");
      });
      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const original = query.tabs.find((item) => item.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      expect(routine.workspaces[tabId]?.snapshot?.executionOutcome).toBe("unknown");
      if (outcome === "different session") original.txnSessionId = "different-manual";
      const controls = useManualTransactionControls(
        computed(() => query.tabs.find((item) => item.id === tabId)),
        { owner: (tab) => routine.workspaces[tab.id] },
      );
      const finish = controls.setAutoCommit(true);
      await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith(outcome === "different session" ? "different-manual" : "manual-for-unknown"));
      if (outcome === "stale receipt") original.txnSessionId = "replacement-before-receipt";
      receipt.resolve(outcome !== "lost");
      await expect(finish).resolves.toBe(outcome === "acknowledged" || outcome === "different session");
      expect(routine.workspaces[tabId]?.snapshot?.executionOutcome).toBe("unknown");
      if (outcome === "acknowledged") {
        expect(original.txnSessionId).toBeUndefined();
        query.closeTab(tabId);
        await vi.waitFor(() => expect(query.tabs).not.toContainEqual(original));
        expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
      } else {
        expect(await routine.close(tabId)).toBe(false);
        expect(query.tabs).toContainEqual(original);
        expect(routine.workspaces[tabId]?.snapshot?.executionOutcome).toBe("unknown");
        expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
      }
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledOnce();
      expect(mocks.plRoutineExecute).toHaveBeenCalledOnce();
    } finally {
      disposePinia(pinia);
    }
  });

  it.each(["ended", "unknown", "running"] as const)("closes a running manual routine only when its final poll is safe (%s)", async (state) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async (request) => ({ executionId: request.executionId, state: "running", executionOutcome: "unknown" }));
      mocks.beginManualTransaction.mockResolvedValue("manual-before-close");
      mocks.plRoutineCancel.mockResolvedValue(true);
      mocks.plRoutineStatus.mockImplementation(async (_connectionId, executionId) => ended(executionId, { state, executionOutcome: state === "ended" ? "cancelled" : "unknown" }));
      mocks.rollbackManualTransaction.mockResolvedValue(undefined);

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      expect(routine.workspaces[tabId]?.phase).toBe("running");
      query.closeTab(tabId);
      query.closeTab(tabId);

      if (state === "ended") {
        await vi.waitFor(() => expect(query.tabs).not.toContainEqual(expect.objectContaining({ id: tabId })));
        expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("manual-before-close");
        expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
      } else {
        await vi.waitFor(() => expect(routine.workspaces[tabId]?.phase).toBe(state === "running" ? "stopping" : "unknown"));
        expect(query.tabs).toContainEqual(expect.objectContaining({ id: tabId, txnSessionId: "manual-before-close" }));
        expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
        expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
      }
      expect(mocks.plRoutineStatus).toHaveBeenCalledOnce();
      expect(mocks.plRoutineCancel).toHaveBeenCalledOnce();
    } finally {
      disposePinia(pinia);
    }
  });

  it.each(["execution", "inspection"])("recovers from an expired manual session discovered during %s only on a new explicit run", async (operation) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.beginManualTransaction.mockResolvedValueOnce("expired-transaction").mockResolvedValueOnce("new-transaction");
      mocks.plRoutineExecute.mockImplementationOnce(async (request) => ended(request.executionId, { executionOutcome: "not_started", executionError: "The original transaction session is busy" }));
      if (operation === "execution") {
        mocks.plRoutineExecute.mockImplementationOnce(async (request) =>
          ended(request.executionId, {
            executionOutcome: "not_started",
            transactionSessionEnded: true,
            transactionSessionEndReason: "expired_or_closed",
            executionError: "Transaction session not found or expired",
          }),
        );
      }
      mocks.plRoutineExecute.mockImplementationOnce(async (request) => ended(request.executionId));

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((item) => item.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      expect(tab.txnSessionId).toBe("expired-transaction");

      if (operation === "inspection") {
        mocks.plRoutineInspect.mockResolvedValueOnce({
          connectionRevision: "",
          capabilities: {},
          transactionSessionEndReason: "expired_or_closed",
          transactionSessionError: "Transaction session not found or expired",
        });
        await routine.inspect(tabId);
        expect(routine.workspaces[tabId]?.error).toBe("Transaction session not found or expired");
      } else {
        await routine.start(tabId);
      }
      expect(tab.txnSessionId).toBeUndefined();
      expect(tab.txnStatus).toBe("lost");
      expect(tab.autoCommit).toBe(false);
      expect(mocks.beginManualTransaction).toHaveBeenCalledOnce();
      expect(mocks.plRoutineExecute).toHaveBeenCalledTimes(operation === "inspection" ? 1 : 2);

      await routine.start(tabId);
      expect(tab.txnSessionId).toBe("new-transaction");
      expect(tab.txnStatus).toBe("active");
      expect(mocks.beginManualTransaction).toHaveBeenCalledTimes(2);
      expect(mocks.plRoutineExecute.mock.calls.map(([request]) => request.txnSessionId)).toEqual(operation === "inspection" ? ["expired-transaction", "new-transaction"] : ["expired-transaction", "expired-transaction", "new-transaction"]);
      expect(routine.workspaces[tabId]?.snapshot?.executionOutcome).toBe("succeeded");
    } finally {
      disposePinia(pinia);
    }
  });

  it.each([
    { action: "commit", outcome: "success", batch: false },
    { action: "commit", outcome: "unknown", batch: true },
    { action: "rollback", outcome: "unknown", batch: false },
    { action: "rollback", outcome: "busy", batch: true },
  ] as const)("keeps the routine tab during $action ($outcome, batch=$batch)", async ({ action, outcome, batch }) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async (request) => ended(request.executionId));
      mocks.beginManualTransaction.mockResolvedValue("transaction-being-finished");

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((item) => item.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      const controls = useManualTransactionControls(
        computed(() => query.tabs.find((item) => item.id === tabId)),
        { owner: (ownerTab) => routine.workspaces[ownerTab.id] },
      );
      const transactionOp = action === "commit" ? mocks.commitManualTransaction : mocks.rollbackManualTransaction;
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      transactionOp.mockReturnValueOnce(
        new Promise<void>((done, fail) => {
          resolve = done;
          reject = fail;
        }),
      );

      const finishing = controls.finish(action === "commit");
      expect(controls.pending.value).toBe(true);
      expect(transactionOp).toHaveBeenCalledExactlyOnceWith("transaction-being-finished");
      if (batch) query.closeTabsByIds([tabId]);
      else query.closeTab(tabId);
      await new Promise((done) => setTimeout(done, 0));
      expect(query.tabs).toContainEqual(tab);
      expect(routine.workspaces[tabId]?.phase).toBe("ready");
      expect(controls.pending.value).toBe(true);
      expect(tab.txnSessionId).toBe("transaction-being-finished");
      expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledTimes(action === "rollback" ? 1 : 0);
      expect(mocks.commitManualTransaction).toHaveBeenCalledTimes(action === "commit" ? 1 : 0);

      if (outcome === "success") {
        resolve();
        await expect(finishing).resolves.toBe(true);
        expect(controls.pending.value).toBe(false);
        expect(tab.txnSessionId).toBeUndefined();
        query.closeTab(tabId);
        await vi.waitFor(() => expect(query.tabs).not.toContainEqual(tab));
        expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
        expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
      } else {
        reject(
          outcome === "unknown"
            ? new Error("The database finish receipt was lost")
            : {
                version: 1,
                code: "DBX-TXN-1003",
                messageKey: "backendErrors.transaction.busy",
                messageParams: {},
                source: "legacy_backend",
                operationOutcome: "not_started",
                detail: "The transaction was still in use",
              },
        );
        await expect(finishing).resolves.toBe(false);
        expect(controls.pending.value).toBe(false);
        expect(query.tabs).toContainEqual(tab);
        expect(tab.txnNotice).toBeTruthy();
        if (outcome === "unknown") expect(tab.txnNotice).toContain("The database finish receipt was lost");
        expect(tab.txnSessionId).toBe("transaction-being-finished");
        expect(tab.txnStatus).toBe(outcome === "busy" ? "active" : "unknown");
        expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
      }
    } finally {
      disposePinia(pinia);
    }
  });

  it.each([
    { batch: false, rollsBack: true },
    { batch: true, rollsBack: true },
    { batch: false, rollsBack: false },
    { batch: true, rollsBack: false },
  ])("waits on the original rollback before releasing an idle routine tab (batch=$batch, rollback=$rollsBack)", async ({ batch, rollsBack }) => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async (request) => ended(request.executionId));
      mocks.beginManualTransaction.mockResolvedValue("original-close-transaction");

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((item) => item.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);
      const close = () => (batch ? query.closeTabsByIds([tabId]) : query.closeTab(tabId));
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      mocks.rollbackManualTransaction.mockReturnValueOnce(
        new Promise<void>((done, fail) => {
          resolve = done;
          reject = fail;
        }),
      );
      close();
      await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("original-close-transaction"));
      close();
      expect(query.tabs).toContainEqual(tab);
      expect(tab.txnSessionId).toBe("original-close-transaction");
      expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();

      if (rollsBack) {
        resolve();
        await vi.waitFor(() => expect(query.tabs).not.toContainEqual(tab));
        expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
      } else {
        reject(new Error("The original rollback receipt was lost"));
        await vi.waitFor(() => expect(tab.txnNotice).toContain("The original rollback receipt was lost"));
        expect(query.tabs).toContainEqual(tab);
        expect(tab.txnStatus).toBe("unknown");
        expect(tab.txnSessionId).toBe("original-close-transaction");
        close();
        await routine.start(tabId);
        expect(mocks.plRoutineExecute).toHaveBeenCalledOnce();
        expect(mocks.plRoutineReleaseResults).not.toHaveBeenCalled();
        expect(mocks.rollbackManualTransaction).toHaveBeenCalledOnce();

        // An explicit metadata refresh can prove that the original session is gone.
        mocks.plRoutineInspect.mockResolvedValueOnce({ connectionRevision: "", capabilities: {}, transactionSessionEndReason: "expired_or_closed" });
        await routine.inspect(tabId);
        expect(tab.txnSessionId).toBeUndefined();
        close();
        await vi.waitFor(() => expect(query.tabs).not.toContainEqual(tab));
        expect(mocks.plRoutineReleaseResults).toHaveBeenCalledOnce();
      }
      expect(mocks.rollbackManualTransaction).toHaveBeenCalledOnce();
    } finally {
      disposePinia(pinia);
    }
  });

  it("opens a manual transaction for the original routine workspace and commits the same session", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    try {
      const { useQueryStore } = await import("@/stores/queryStore");
      const { useRoutineExecutionStore } = await import("@/stores/routineExecutionStore");
      const query = useQueryStore();
      const routine = useRoutineExecutionStore();
      mocks.plRoutineInspect.mockResolvedValue(inspection());
      mocks.plRoutineExecute.mockImplementation(async (request) => ended(request.executionId));
      mocks.beginManualTransaction.mockResolvedValue("native-transaction-id");
      mocks.commitManualTransaction.mockResolvedValue(undefined);

      const tabId = query.openRoutineExecution({ ...target, connectionId: "oracle-1", database: "ORCL" });
      const tab = query.tabs.find((item) => item.id === tabId)!;
      query.setAutoCommit(tabId, false);
      await routine.inspect(tabId);
      await routine.start(tabId);

      expect(mocks.beginManualTransaction).toHaveBeenCalledExactlyOnceWith("oracle-1", "ORCL", "App", undefined, tabId);
      expect(mocks.plRoutineExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientSessionId: tabId, txnSessionId: "native-transaction-id" }));
      expect(tab.txnSessionId).toBe("native-transaction-id");
      expect(routine.workspaces[tabId]?.snapshot?.executionOutcome).toBe("succeeded");
      await routine.inspect(tabId);
      expect(mocks.plRoutineInspect).toHaveBeenLastCalledWith(expect.objectContaining({ clientSessionId: tabId, txnSessionId: "native-transaction-id" }));
      await query.commitTransaction(tabId);
      expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("native-transaction-id");
      expect(tab.txnSessionId).toBeUndefined();
    } finally {
      disposePinia(pinia);
    }
  });

  it("creates a query tab in manual transaction mode when configured", async () => {
    editorSettings.defaultTransactionMode = "manual";

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(false);
  });

  it("creates a Dameng query tab in manual transaction mode when configured", async () => {
    editorSettings.defaultTransactionMode = "manual";
    mocks.getConnectionConfig.mockReturnValue({
      id: "dameng-1",
      name: "Dameng",
      db_type: "dameng",
      database: "DM",
    });

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("dameng-1", "DM", "Query", "query", "PUBLIC");

    expect(store.tabs.find((item) => item.id === tabId)!.autoCommit).toBe(false);
  });

  it("creates a GaussDB query tab in manual transaction mode when configured", async () => {
    editorSettings.defaultTransactionMode = "manual";
    mocks.getConnectionConfig.mockReturnValue({
      id: "gaussdb-1",
      name: "GaussDB",
      db_type: "gaussdb",
      database: "postgres",
    });

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("gaussdb-1", "postgres", "Query", "query", "public");

    expect(store.tabs.find((item) => item.id === tabId)!.autoCommit).toBe(false);
  });

  it("creates a query tab in auto-commit mode by default", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(true);
  });

  it("creates a query tab in auto-commit mode when explicitly set to auto", async () => {
    editorSettings.defaultTransactionMode = "auto";

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");

    const tab = store.tabs.find((item) => item.id === tabId)!;
    expect(tab.autoCommit).toBe(true);
  });

  it("applies the manual default when an unbound file tab binds to a transactional connection", async () => {
    editorSettings.defaultTransactionMode = "manual";
    mocks.getConnectionConfig.mockImplementation((connectionId: string) => (connectionId === "mysql-1" ? { id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app" } : undefined));

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    // Externally opened SQL files and saved-SQL tabs start unbound
    // (connectionId ""), so their initial mode falls back to auto-commit.
    const tabId = store.createTab("", "", "Query", "query");
    expect(store.tabs.find((item) => item.id === tabId)!.autoCommit).toBe(true);

    store.updateConnection(tabId, "mysql-1", "app");

    expect(store.tabs.find((item) => item.id === tabId)!.autoCommit).toBe(false);
  });

  it("keeps the manual default when switching between transactional connections", async () => {
    editorSettings.defaultTransactionMode = "manual";
    mocks.getConnectionConfig.mockImplementation((connectionId: string) => (connectionId === "mysql-1" ? { id: "mysql-1", name: "MySQL", db_type: "mysql", database: "app" } : { id: "oracle-1", name: "Oracle", db_type: "oracle", database: "ORCL" }));

    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("oracle-1", "ORCL", "Query", "query", "APP");
    expect(store.tabs.find((item) => item.id === tabId)!.autoCommit).toBe(false);

    store.updateConnection(tabId, "mysql-1", "app");

    expect(store.tabs.find((item) => item.id === tabId)!.autoCommit).toBe(false);
  });
});
