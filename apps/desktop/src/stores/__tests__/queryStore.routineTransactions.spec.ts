import { createPinia, disposePinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed } from "vue";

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
});
