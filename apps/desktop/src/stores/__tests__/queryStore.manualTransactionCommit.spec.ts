import { createPinia, getActivePinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTransactionChoiceStore } from "@/stores/transactionChoiceStore";
import type { DatabaseType } from "@/types/database";

const mocks = vi.hoisted(() => ({
  beginManualTransaction: vi.fn(),
  closeClientConnectionSession: vi.fn(),
  commitManualTransaction: vi.fn(),
  disconnectDb: vi.fn(),
  loadSchemaCache: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  saveOpenTabsState: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => mocks);
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function setupManualTab(dbType: DatabaseType, dirty = true, sessionId = "txn-old") {
  const { useConnectionStore } = await import("@/stores/connectionStore");
  const { useSettingsStore } = await import("@/stores/settingsStore");
  const { useQueryStore } = await import("@/stores/queryStore");
  const connections = useConnectionStore();
  connections.connections.push(...["conn", "other-conn"].map((id) => ({ id, name: id, db_type: dbType, database: "ORCL", host: "localhost", port: 1521, username: "", password: "" })));
  useSettingsStore().editorSettings.confirmUnsavedSqlClose = false;
  const store = useQueryStore();
  const id = store.createTab("conn", "ORCL", "Query", "query", "APP");
  store.setAutoCommit(id, false);
  mocks.beginManualTransaction.mockResolvedValueOnce(sessionId);
  await store.ensureManualTransactionSession(id, "ORCL", "APP");
  if (dirty) store.markManualTransactionDirty(id);
  const tab = store.tabs.find((candidate) => candidate.id === id)!;
  return { connections, store, id, tab };
}

async function finishCommit(commit: ReturnType<typeof deferred<void>>, committing: Promise<void>, outcome: "success" | "failure") {
  const error = new Error("Commit response lost");
  const settled = outcome === "success" ? expect(committing).resolves.toBeUndefined() : expect(committing).rejects.toBe(error);
  if (outcome === "success") commit.resolve();
  else commit.reject(error);
  await settled;
}

describe.each(["oracle", "oceanbase-oracle"] as const)("queryStore %s commit lifecycle", (dbType) => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    setActivePinia(createPinia());
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
    mocks.closeClientConnectionSession.mockResolvedValue(undefined);
    mocks.rollbackManualTransaction.mockResolvedValue(undefined);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("quietly releases the original read-only session before disconnecting", async () => {
    const { store, tab } = await setupManualTab(dbType, false);
    const receipt = deferred<void>();
    mocks.rollbackManualTransaction.mockReturnValueOnce(receipt.promise);
    const disconnecting = store.settleConnectionTransactions("conn", () => true);
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old"));
    expect(useTransactionChoiceStore().pending).toBeUndefined();
    expect(tab.txnSessionId).toBe("txn-old");
    receipt.resolve();
    expect(await disconnecting).toBe(true);
    expect(tab.txnSessionId).toBeUndefined();
  });

  it("checks the other window after the local window has committed", async () => {
    mocks.loadSchemaCache.mockResolvedValue(null);
    const firstWindow = getActivePinia();
    const first = await setupManualTab(dbType);
    const secondWindow = createPinia();
    setActivePinia(secondWindow);
    const second = await setupManualTab(dbType, true, "txn-second");
    const secondChoice = useTransactionChoiceStore();
    const backendTransactions = new Set(["txn-old", "txn-second"]);
    const localCommit = deferred<void>();
    mocks.commitManualTransaction.mockImplementation(async (sessionId: string) => {
      if (sessionId === "txn-old") await localCommit.promise;
      backendTransactions.delete(sessionId);
    });
    mocks.disconnectDb.mockImplementation(async (_id, _attempt, options) => {
      expect(options.protectTransactions).toBe(true);
      if (backendTransactions.size) throw new Error("Active transactions prevent this disconnect");
    });

    setActivePinia(firstWindow);
    first.connections.connectedIds.add("conn");
    const closing = first.connections.disconnect("conn");
    const refused = expect(closing).rejects.toThrow("Active transactions prevent this disconnect");
    await vi.waitFor(() => expect(useTransactionChoiceStore().pending?.transactionId).toBe("txn-old"));
    useTransactionChoiceStore().choose("commit");
    await vi.waitFor(() => expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old"));
    expect(mocks.disconnectDb).not.toHaveBeenCalled();
    localCommit.resolve();
    await refused;
    expect(first.connections.connectedIds.has("conn")).toBe(true);
    expect(first.tab.txnSessionId).toBeUndefined();
    expect(second.tab.txnSessionId).toBe("txn-second");
    expect(secondChoice.pending).toBeUndefined();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();

    setActivePinia(secondWindow);
    await second.store.commitTransaction(second.id);
    setActivePinia(firstWindow);
    await first.connections.disconnect("conn");
    expect(first.connections.connectedIds.has("conn")).toBe(false);
  });

  it("keeps the tab in its original window until the commit receipt arrives", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    const commit = deferred<void>();
    mocks.commitManualTransaction.mockReturnValueOnce(commit.promise);
    const committing = store.commitTransaction(id);

    await vi.waitFor(() => expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old"));
    await expect(store.prepareDetachedTab(id)).rejects.toThrow();
    expect(store.tabs).toContain(tab);
    expect(tab.txnSessionId).toBe("txn-old");

    await finishCommit(commit, committing, "success");
    const handoff = await store.prepareDetachedTab(id);
    expect(handoff.tabId).toBe(id);
    expect(handoff.runtime.txnSessionId).toBeUndefined();
  });

  it("blocks the source transaction and target changes while another window is accepting the tab", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    const release = store.reserveTabWindowTransfer([tab])!;
    expect(release).toBeTypeOf("function");
    await expect(store.prepareDetachedTab(id)).rejects.toThrow();
    expect((await store.prepareDetachedTab(id, {}, release)).runtime.txnSessionId).toBe("txn-old");

    await store.commitTransaction(id);
    await store.rollbackTransaction(id);
    await expect(store.ensureManualTransactionSession(id, "ORCL")).rejects.toThrow();
    expect(await store.updateDatabase(id, "OTHER")).toBe(false);
    expect(await store.settleWorkspaceTransactions()).toBe(false);
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(tab.txnSessionId).toBe("txn-old");
    expect(tab.database).toBe("ORCL");

    release();
    mocks.commitManualTransaction.mockResolvedValueOnce(undefined);
    await store.commitTransaction(id);
    expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old");
    expect(tab.txnSessionId).toBeUndefined();
  });

  it.each(["schema", "database", "catalog", "connection"] as const)("settles the original transaction before switching %s", async (target) => {
    const { store, id, tab } = await setupManualTab(dbType);
    const choice = useTransactionChoiceStore();
    const rollback = deferred<void>();
    mocks.rollbackManualTransaction.mockReturnValueOnce(rollback.promise);
    const change = () => {
      switch (target) {
        case "schema":
          return store.updateSchema(id, "OTHER");
        case "database":
          return store.updateDatabase(id, "OTHER");
        case "catalog":
          return store.updateCatalog(id, "other-catalog", "OTHER");
        case "connection":
          return store.updateConnection(id, "other-conn", "OTHER");
      }
    };
    const original = { connectionId: "conn", database: "ORCL", schema: "APP", txnSessionId: "txn-old" };

    const cancelled = change();
    expect(choice.pending?.transactionId).toBe("txn-old");
    choice.choose("cancel");
    expect(await cancelled).toBe(false);
    expect(tab).toMatchObject(original);
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();

    const switching = change();
    choice.choose("rollback");
    await vi.waitFor(() => expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old"));
    expect(tab).toMatchObject(original);
    expect(await change()).toBe(false);
    rollback.resolve();
    expect(await switching).toBe(true);
    expect(tab.txnSessionId).toBeUndefined();
    if (target === "schema") expect(tab.schema).toBe("OTHER");
    else expect(tab.database).toBe("OTHER");
    if (target === "catalog") expect(tab.catalog).toBe("other-catalog");
    if (target === "connection") expect(tab.connectionId).toBe("other-conn");
  });

  it("retains the previous target when transaction settlement loses its response", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    mocks.commitManualTransaction.mockRejectedValueOnce(new Error("Commit response lost"));
    const switching = store.updateSchema(id, "OTHER");
    useTransactionChoiceStore().choose("commit");

    expect(await switching).toBe(false);
    expect(tab).toMatchObject({ schema: "APP", txnSessionId: "txn-old", txnStatus: "unknown" });
    expect(await store.updateSchema(id, "THIRD")).toBe(false);
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
  });

  it("blocks new SQL until the native workspace close finishes and releases the guard on failure", async () => {
    const { store, id } = await setupManualTab(dbType);
    await store.rollbackTransaction(id);
    const nativeClose = deferred<void>();
    const closing = store.finishWorkspaceClose(() => nativeClose.promise);
    await expect(store.ensureManualTransactionSession(id, "ORCL", "APP")).rejects.toThrow();
    expect(await store.executeTabSql(id, "INSERT INTO T VALUES (1)")).toBe(false);
    nativeClose.reject(new Error("window unavailable"));
    await expect(closing).rejects.toThrow("window unavailable");
    mocks.beginManualTransaction.mockResolvedValueOnce("next");
    expect(await store.ensureManualTransactionSession(id, "ORCL", "APP")).toBe("next");
  });

  it("ignores a workspace close decision after the quit request was cancelled", async () => {
    const { store, tab } = await setupManualTab(dbType);
    let closing = true;
    const preparing = store.settleWorkspaceTransactions(() => closing);
    closing = false;
    useTransactionChoiceStore().choose("commit");
    expect(await preparing).toBe(false);
    expect(tab.txnSessionId).toBe("txn-old");
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
  });

  it.each(["commit", "rollback"] as const)("applies a late %s receipt only once after a workspace close timed out", async (action) => {
    const { store, tab } = await setupManualTab(dbType);
    const receipt = deferred<void>();
    const request = action === "commit" ? mocks.commitManualTransaction : mocks.rollbackManualTransaction;
    request.mockReturnValueOnce(receipt.promise);
    vi.useFakeTimers();
    try {
      const closing = store.settleWorkspaceTransactions();
      useTransactionChoiceStore().choose(action);
      await vi.advanceTimersByTimeAsync(2999);
      expect(tab.txnStatus).toBe("ending");
      await vi.advanceTimersByTimeAsync(1);
      expect(await closing).toBe(false);
      expect(tab).toMatchObject({ txnSessionId: "txn-old", txnStatus: "unknown" });
      expect(await store.settleWorkspaceTransactions()).toBe(false);
      receipt.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.txnSessionId).toBeUndefined();
      expect(await store.settleWorkspaceTransactions()).toBe(true);
      expect(request).toHaveBeenCalledExactlyOnceWith("txn-old");
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows rollback when the Agent rejects commit before it starts", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    mocks.commitManualTransaction.mockRejectedValueOnce({
      version: 1,
      code: "DBX-TXN-1008",
      messageKey: "backendErrors.transaction.controlConflict",
      messageParams: {},
      source: "legacyBackend",
      operationOutcome: "not_started",
      transactionOutcome: "unknown",
      detail: "Oracle statement rollback was not confirmed; roll back the manual transaction",
    });
    const switching = store.updateSchema(id, "OTHER");
    useTransactionChoiceStore().choose("commit");
    expect(await switching).toBe(false);
    expect(tab).toMatchObject({ schema: "APP", txnSessionId: "txn-old" });
    expect(tab.txnStatus).not.toBe("unknown");

    await store.rollbackTransaction(id);
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old");
    expect(tab.txnSessionId).toBeUndefined();
  });

  it("preserves a synchronous backend error and permits a new request on the original transaction", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    const error = new Error("Synchronous commit boundary failure");
    mocks.commitManualTransaction.mockImplementationOnce(() => {
      throw error;
    });

    await expect(store.commitTransaction(id)).rejects.toBe(error);
    expect(tab.txnSessionId).toBe("txn-old");
    expect(tab.txnPossiblyDirty).toBe(true);

    mocks.commitManualTransaction.mockResolvedValueOnce(undefined);
    await expect(store.commitTransaction(id)).resolves.toBeUndefined();
    expect(mocks.commitManualTransaction.mock.calls.map(([sessionId]) => sessionId)).toEqual(["txn-old", "txn-old"]);
    expect(tab.txnSessionId).toBeUndefined();
  });

  it("protects the original tab during a direct commit and restores SQL after its late receipt", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    const receipt = deferred<void>();
    mocks.commitManualTransaction.mockReturnValueOnce(receipt.promise);
    vi.useFakeTimers();
    try {
      const committing = store.commitTransaction(id);
      expect(tab.txnStatus).toBe("ending");
      expect(await store.executeTabSql(id, "INSERT INTO T VALUES (1)")).toBe(false);
      await vi.advanceTimersByTimeAsync(3000);
      await committing;
      expect(tab).toMatchObject({ txnSessionId: "txn-old", txnStatus: "unknown" });
      await store.commitTransaction(id);
      await store.rollbackTransaction(id);
      expect(mocks.commitManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old");
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();

      const otherId = store.createTab("other-conn", "ORCL", "Other query", "query", "APP");
      store.activateTab(otherId);
      store.setAutoCommit(otherId, false);
      mocks.beginManualTransaction.mockResolvedValueOnce("txn-other");
      expect(await store.ensureManualTransactionSession(otherId, "ORCL", "APP")).toBe("txn-other");

      receipt.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(tab.txnNotice).toBeUndefined();
      expect(store.tabs.find((candidate) => candidate.id === otherId)?.txnSessionId).toBe("txn-other");
      mocks.beginManualTransaction.mockResolvedValueOnce("txn-next");
      expect(await store.ensureManualTransactionSession(id, "ORCL", "APP")).toBe("txn-next");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the target and releases settlement controls when the driver confirms the session ended", async () => {
    const { store, id, tab } = await setupManualTab(dbType);
    mocks.commitManualTransaction.mockRejectedValueOnce({
      version: 1,
      code: "DBX-TXN-1004",
      messageKey: "backendErrors.transaction.commitUnknown",
      messageParams: {},
      source: "legacyBackend",
      operationOutcome: "unknown",
      transactionOutcome: "unknown",
      detail: "commit response lost",
      diagnostics: { sessionEnded: true },
    });
    const switching = store.updateSchema(id, "OTHER");
    useTransactionChoiceStore().choose("commit");
    expect(await switching).toBe(false);
    expect(tab.schema).toBe("APP");
    expect(tab.txnSessionId).toBeUndefined();
    expect(tab.txnNotice).toBeTruthy();
    expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    expect(await store.updateSchema(id, "THIRD")).toBe(true);
  });

  it.each(["success", "failure"] as const)("shares an in-flight commit until its %s result arrives", async (outcome) => {
    const { store, id, tab } = await setupManualTab(dbType);
    const commit = deferred<void>();
    mocks.commitManualTransaction.mockReturnValueOnce(commit.promise).mockRejectedValue(new Error("Transaction session not found"));
    const first = store.commitTransaction(id);
    const second = store.commitTransaction(id);
    const secondResult = second.then(
      () => undefined,
      (error) => error,
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.commitManualTransaction).toHaveBeenCalledTimes(1);
    expect(tab.txnSessionId).toBe("txn-old");
    expect(tab.txnPossiblyDirty).toBe(true);

    await finishCommit(commit, first, outcome);
    expect(await secondResult).toEqual(outcome === "success" ? undefined : new Error("Commit response lost"));
    if (outcome === "success") expect(tab.txnSessionId).toBeUndefined();
    else expect(tab).toMatchObject({ txnSessionId: "txn-old", txnStatus: "unknown" });
  });

  it.each(["success", "failure"] as const)("keeps the tab and connection protected during toolbar rollback until its %s response", async (outcome) => {
    const { store, id, tab } = await setupManualTab(dbType);
    const rollback = deferred<void>();
    mocks.rollbackManualTransaction.mockReturnValueOnce(rollback.promise);
    const rollingBack = store.rollbackTransaction(id);
    expect(tab.txnSessionId).toBe("txn-old");
    store.closeTab(id);
    expect(store.tabs).toContain(tab);
    await expect(Promise.resolve(store.settleConnectionTransactions("conn", () => true))).resolves.toBe(false);
    await store.commitTransaction(id);
    await store.rollbackTransaction(id);
    expect(mocks.commitManualTransaction).not.toHaveBeenCalled();
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old");

    if (outcome === "success") rollback.resolve();
    else rollback.reject(new Error("Rollback response lost"));
    await rollingBack;
    store.closeTab(id);
    expect(store.tabs.includes(tab)).toBe(outcome === "failure");
    expect(tab.txnStatus).toBe(outcome === "failure" ? "unknown" : undefined);
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-old");
  });

  describe.each(["success", "failure"] as const)("old commit %s", (outcome) => {
    it("holds the original tab while commit is pending and leaves another tab independent", async () => {
      const { store, id, tab } = await setupManualTab(dbType);
      const oldCommit = deferred<void>();
      const newCommit = deferred<void>();
      mocks.commitManualTransaction.mockReturnValueOnce(oldCommit.promise).mockReturnValueOnce(newCommit.promise);
      const oldCommitting = store.commitTransaction(id);
      store.closeTab(id);
      expect(store.tabs).toContain(tab);
      expect(store.reopenClosedTab()).toBeNull();
      const otherId = store.createTab("other-conn", "ORCL", "Other query", "query", "APP");
      const other = store.tabs.find((candidate) => candidate.id === otherId)!;
      store.setAutoCommit(otherId, false);
      mocks.beginManualTransaction.mockResolvedValueOnce("txn-other");
      await store.ensureManualTransactionSession(otherId, "ORCL", "APP");
      store.markManualTransactionDirty(otherId);
      const newCommitting = store.commitTransaction(otherId);

      await finishCommit(oldCommit, oldCommitting, outcome);
      store.closeTab(id);
      expect(store.tabs.includes(tab)).toBe(outcome === "failure");
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
      expect(other.txnSessionId).toBe("txn-other");
      expect(other.txnPossiblyDirty).toBe(true);
      const duplicate = store.commitTransaction(otherId);
      expect(mocks.commitManualTransaction.mock.calls.map(([sessionId]) => sessionId)).toEqual(["txn-old", "txn-other"]);

      newCommit.resolve();
      await Promise.all([newCommitting, duplicate]);
      expect(other.txnSessionId).toBeUndefined();
      expect(other.txnPossiblyDirty).toBe(false);
    });

    it.each(["schema", "database", "catalog", "connection"] as const)("holds the original transaction during a pending commit and %s change", async (target) => {
      const { store, id, tab } = await setupManualTab(dbType);
      const commit = deferred<void>();
      mocks.commitManualTransaction.mockReturnValueOnce(commit.promise);
      const committing = store.commitTransaction(id);
      const change = () => {
        switch (target) {
          case "schema":
            return store.updateSchema(id, "OTHER");
          case "database":
            return store.updateDatabase(id, "OTHER");
          case "catalog":
            return store.updateCatalog(id, "other-catalog", "OTHER");
          case "connection":
            return store.updateConnection(id, "other-conn", "OTHER");
        }
      };

      expect(await change()).toBe(false);
      expect(tab).toMatchObject({ connectionId: "conn", database: "ORCL", schema: "APP", txnSessionId: "txn-old" });
      expect(useTransactionChoiceStore().pending).toBeUndefined();
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();

      await finishCommit(commit, committing, outcome);
      expect(await change()).toBe(outcome === "success");
      if (outcome === "success") {
        store.setAutoCommit(id, false);
        mocks.beginManualTransaction.mockResolvedValueOnce("txn-new");
        await expect(store.ensureManualTransactionSession(id, tab.database, tab.schema)).resolves.toBe("txn-new");
        await store.rollbackTransaction(id);
        expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("txn-new");
      } else {
        expect(tab).toMatchObject({ connectionId: "conn", database: "ORCL", schema: "APP", txnSessionId: "txn-old", txnStatus: "unknown" });
        expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
      }
    });

    it("clears the original session only on confirmed completion when there is no replacement", async () => {
      const { store, id, tab } = await setupManualTab(dbType);
      const commit = deferred<void>();
      mocks.commitManualTransaction.mockReturnValueOnce(commit.promise);
      const committing = store.commitTransaction(id);

      await finishCommit(commit, committing, outcome);

      expect(tab.txnSessionId).toBe(outcome === "success" ? undefined : "txn-old");
      expect(tab.txnStatus).toBe(outcome === "success" ? undefined : "unknown");
      expect(tab.txnPossiblyDirty).toBe(outcome === "failure");
      expect(tab.txnAutoRolledBack).not.toBe(true);
      expect(tab.autoCommit).toBe(false);
    });

    it("keeps manual mode until commit is confirmed and the user tries the switch again", async () => {
      const { store, id, tab } = await setupManualTab(dbType);
      const commit = deferred<void>();
      mocks.commitManualTransaction.mockReturnValueOnce(commit.promise);
      const committing = store.commitTransaction(id);
      store.setAutoCommit(id, true);
      expect(tab.autoCommit).toBe(false);

      await finishCommit(commit, committing, outcome);
      store.setAutoCommit(id, true);

      expect(tab.autoCommit).toBe(outcome === "success");
      expect(tab.txnSessionId).toBe(outcome === "success" ? undefined : "txn-old");
      expect(mocks.rollbackManualTransaction).not.toHaveBeenCalled();
    });
  });
});
