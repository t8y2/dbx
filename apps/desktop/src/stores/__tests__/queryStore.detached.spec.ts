import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 10_000 });

const reportWindowTransaction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tabs/tabWindowOwnership", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabWindowOwnership")>()),
  reportTabWindowTransactionState: reportWindowTransaction,
}));

// The detach chain must never touch the persistence transport: adopting a
// handoff is an in-memory store transition; the file only moves via
// saveDetachedTabHandoff in App-level code, which these tests do not drive.
vi.mock("@/lib/backend/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/api")>();
  return {
    ...actual,
    loadOpenTabsState: vi.fn(() => Promise.resolve(null)),
    connectionIsOpen: vi.fn(),
    saveOpenTabsState: vi.fn(() => Promise.resolve()),
    saveDetachedTabHandoff: vi.fn(() => Promise.resolve()),
    deleteDetachedTabHandoff: vi.fn(() => Promise.resolve()),
    commitManualTransaction: vi.fn(() => Promise.resolve()),
    beginManualTransaction: vi.fn(() => Promise.resolve("new-transaction")),
    closeClientConnectionSession: vi.fn(() => Promise.resolve(true)),
  };
});

describe("queryStore detached-tab handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reportWindowTransaction.mockResolvedValue("idle");
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      setTimeout: vi.fn((_fn: () => void) => 0),
      clearTimeout: vi.fn(),
    });
    setActivePinia(createPinia());
  });

  async function makeHandoff() {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("pg-1", "app", "Query 1", "query");
    // A result-less query tab keeps prepareDetachedTab off the backend cache.
    const handoff = await store.prepareDetachedTab(tabId);
    return { store, tabId, handoff };
  }

  it("adopting a handoff lands the tab in the main pane so the split workspace can render it", async () => {
    const { handoff } = await makeHandoff();

    // Fresh store = the detached window's store before adoption.
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const freshStore = useQueryStore();
    expect(freshStore.tabs).toHaveLength(0);

    await freshStore.adoptDetachedTab(handoff);

    expect(freshStore.tabs.map((tab) => tab.id)).toEqual([handoff.tabId]);
    // Without group membership the workspace renders the empty-group
    // placeholder regardless of tabs/activeTabId — membership is the fix.
    expect(freshStore.groups[0]?.tabIds).toEqual([handoff.tabId]);
    expect(freshStore.groups[0]?.activeTabId).toBe(handoff.tabId);
    expect(freshStore.activeTabId).toBe(handoff.tabId);
    expect(freshStore.focusedGroupId).toBe(freshStore.groups[0]?.id);
  });

  it("keeps read-only source intent across detached-window handoff", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const id = store.createTab("pg-1", "app", "Source - seq_users", "query", "public", "CREATE SEQUENCE seq_users", undefined, { sourceView: true });
    const handoff = await store.prepareDetachedTab(id);
    expect(handoff.tab.sourceView).toBe(true);
    setActivePinia(createPinia());
    const detachedStore = useQueryStore();
    await detachedStore.adoptDetachedTab(handoff);
    expect(detachedStore.tabs[0]?.sourceView).toBe(true);
    expect(detachedStore.tabs[0]?.objectSource).toBeUndefined();
  });

  it("preserves the explicit transaction when handing off the same MySQL client session", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const tabId = store.createTab("mysql", "app", "Query", "query");
    const tab = store.tabs.find(({ id }) => id === tabId)!;
    tab.autoCommit = true;
    tab.autoCommitOpenTransaction = true;
    const handoff = await store.prepareDetachedTab(tabId);

    setActivePinia(createPinia());
    const target = useQueryStore();
    await target.adoptDetachedTab(handoff);

    expect(target.tabs[0]?.id).toBe(tabId);
    expect(target.tabs[0]?.autoCommit).toBe(true);
    expect(target.tabs[0]?.autoCommitOpenTransaction).toBe(true);
    expect(target.hasUnsettledConnectionTransactions("mysql")).toBe(true);
  });

  it.each(["return", "group"] as const)("keeps the adopted transaction inert and removes it when %s persistence fails", async (entryPoint) => {
    const { store: source, tabId, handoff } = await makeHandoff();
    const sourceTab = source.tabs.find(({ id }) => id === tabId)!;
    sourceTab.autoCommit = false;
    sourceTab.txnSessionId = "source-transaction";
    handoff.tab.autoCommit = false;
    handoff.runtime.txnSessionId = sourceTab.txnSessionId;

    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const target = useQueryStore();
    const existingId = target.createTab("pg-1", "app", "Existing", "query");
    const existingTab = target.tabs[0];
    let rejectSave!: (error: Error) => void;
    const pendingSave = new Promise<void>((_resolve, reject) => {
      rejectSave = reject;
    });
    const persist = vi.fn(() => pendingSave);
    const accepting = target.receiveTabWindowTransfer(
      [tabId],
      async () => {
        if (entryPoint === "group") return target.importTransferredTabs([{ tab: handoff.tab, liveTab: { ...sourceTab } }], tabId);
        await target.adoptDetachedTab(handoff);
        return true;
      },
      persist,
      async () => true,
    );
    const failed = expect(accepting).rejects.toThrow("target write failed");
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    expect(target.tabs.find(({ id }) => id === tabId)?.txnSessionId).toBe("source-transaction");
    await expect(target.ensureManualTransactionSession(tabId, "app")).rejects.toThrow();
    expect(await target.updateDatabase(tabId, "other")).toBe(false);

    rejectSave(new Error("target write failed"));
    await failed;
    expect(target.tabs).toEqual([existingTab]);
    expect(target.tabs[0]).toBe(existingTab);
    expect(target.activeTabId).toBe(existingId);
    expect(source.tabs.find(({ id }) => id === tabId)?.txnSessionId).toBe("source-transaction");
  });

  it.each([false, true])("rejects a handoff if the source cancelled it (delivery starts after cancellation: %s)", async (lateDelivery) => {
    const { store: source, tabId, handoff } = await makeHandoff();
    const sourceTab = source.tabs.find(({ id }) => id === tabId)!;
    sourceTab.autoCommit = false;
    sourceTab.txnSessionId = "source-transaction";
    handoff.tab.autoCommit = false;
    handoff.runtime.txnSessionId = sourceTab.txnSessionId;
    const release = source.reserveTabWindowTransfer([sourceTab])!;
    const { commitManualTransaction, closeClientConnectionSession } = await import("@/lib/backend/api");

    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const target = useQueryStore();
    let allowSave!: () => void;
    const persist = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          allowSave = resolve;
        }),
    );
    let sourceCancelled = false;
    const cancel = () => {
      sourceCancelled = true;
      release();
    };
    if (lateDelivery) cancel();
    const accepting = target.receiveTabWindowTransfer(
      [tabId],
      async () => {
        await target.adoptDetachedTab(handoff);
        return true;
      },
      persist,
      async () => !sourceCancelled,
    );
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    expect(target.tabs[0]?.txnSessionId).toBe(sourceTab.txnSessionId);
    await target.commitTransaction(tabId);
    expect(commitManualTransaction).not.toHaveBeenCalled();
    if (!lateDelivery) cancel();
    allowSave();
    expect(await accepting).toBe(false);
    expect(target.tabs).toHaveLength(0);
    await source.commitTransaction(tabId);
    await target.commitTransaction(tabId);
    expect(commitManualTransaction).toHaveBeenCalledExactlyOnceWith("source-transaction");
    expect(closeClientConnectionSession).not.toHaveBeenCalled();
    expect(reportWindowTransaction).toHaveBeenCalledExactlyOnceWith(tabId, "idle");
  });

  it("guards the moved tab while a manual transaction is opening", async () => {
    const { handoff, tabId } = await makeHandoff();
    handoff.tab.autoCommit = false;
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const { beginManualTransaction } = await import("@/lib/backend/api");
    const target = useQueryStore();
    expect(
      await target.receiveTabWindowTransfer(
        [tabId],
        async () => {
          await target.adoptDetachedTab(handoff);
          return true;
        },
        async () => {},
        async () => true,
      ),
    ).toBe(true);
    let arm!: () => void;
    reportWindowTransaction.mockImplementationOnce(
      () =>
        new Promise<"idle">((resolve) => {
          arm = () => resolve("idle");
        }),
    );

    const starting = target.ensureManualTransactionSession(tabId, "app");
    await vi.waitFor(() => expect(reportWindowTransaction).toHaveBeenCalledExactlyOnceWith(tabId, "inFlight"));
    expect(beginManualTransaction).not.toHaveBeenCalled();
    arm();
    expect(await starting).toBe("new-transaction");
    expect(beginManualTransaction).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(reportWindowTransaction.mock.calls).toEqual([
        [tabId, "inFlight"],
        [tabId, "open"],
      ]),
    );
  });

  it("clears the destination's restart guard when the transferred session settles", async () => {
    const { handoff, tabId } = await makeHandoff();
    handoff.runtime.txnSessionId = "moved-transaction";
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const { commitManualTransaction } = await import("@/lib/backend/api");
    const target = useQueryStore();
    expect(
      await target.receiveTabWindowTransfer(
        [tabId],
        async () => {
          await target.adoptDetachedTab(handoff);
          return true;
        },
        async () => {},
        async () => true,
      ),
    ).toBe(true);
    await target.commitTransaction(tabId);
    expect(commitManualTransaction).toHaveBeenCalledExactlyOnceWith("moved-transaction");
    expect(reportWindowTransaction).toHaveBeenCalledExactlyOnceWith(tabId, "idle");
  });

  it("rejects a transfer if the target already contains a tab with the same ID", async () => {
    const { handoff, tabId } = await makeHandoff();
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const target = useQueryStore();
    await target.adoptDetachedTab(handoff);
    const existing = target.tabs[0];
    const importTabs = vi.fn(async () => true);
    const persist = vi.fn(async () => {});
    const claim = vi.fn(async () => true);
    expect(await target.receiveTabWindowTransfer([tabId], importTabs, persist, claim)).toBe(false);
    expect(importTabs).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(target.tabs[0]).toBe(existing);
  });

  it("keeps staged transactions frozen if the ownership claim reply is unavailable", async () => {
    const { handoff, tabId } = await makeHandoff();
    handoff.runtime.txnSessionId = "source-transaction";
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const { commitManualTransaction } = await import("@/lib/backend/api");
    const target = useQueryStore();
    await expect(
      target.receiveTabWindowTransfer(
        [tabId],
        async () => {
          await target.adoptDetachedTab(handoff);
          return true;
        },
        async () => {},
        async () => {
          throw new Error("IPC interrupted");
        },
      ),
    ).rejects.toThrow("IPC interrupted");
    expect(target.tabs[0]?.txnSessionId).toBe("source-transaction");
    await target.commitTransaction(tabId);
    expect(commitManualTransaction).not.toHaveBeenCalled();
  });

  it.each([true, false])("checks the backend pool before assuming a recovered transaction is usable (open=%s)", async (poolIsOpen) => {
    const { handoff } = await makeHandoff();
    handoff.runtime.autoCommitOpenTransaction = true;
    const { connectionIsOpen } = await import("@/lib/backend/api");
    vi.mocked(connectionIsOpen).mockResolvedValueOnce(poolIsOpen);

    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const target = useQueryStore();
    await target.adoptDetachedTab(handoff, { recovering: true });

    expect(target.tabs[0]?.txnStatus).toBe(poolIsOpen ? "unknown" : undefined);
    expect(target.tabs[0]?.autoCommitOpenTransaction).toBe(poolIsOpen ? true : undefined);
  });

  it("removeTabAfterDetachedReady clears the owning pane and prunes it when emptied", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    const mainTabId = store.createTab("pg-1", "app", "Query 1", "query");
    const detachedTabId = store.createTab("pg-1", "app", "Query 2", "query");
    store.splitTabRight(detachedTabId);
    expect(store.groups).toHaveLength(2);
    store.activateTab(detachedTabId);

    expect(store.removeTabAfterDetachedReady(detachedTabId)).toBe(true);

    // No dangling group entry: the emptied pane is pruned, the main pane and
    // its tab survive, and the global active tab re-syncs to a live tab.
    expect(store.tabs.map((tab) => tab.id)).toEqual([mainTabId]);
    expect(store.groups).toHaveLength(1);
    expect(store.groups[0]?.tabIds).toEqual([mainTabId]);
    expect(store.activeTabId).toBe(mainTabId);
  });

  it("returning a detached tab re-homes it into the workspace after its pane was pruned", async () => {
    const { store, tabId, handoff } = await makeHandoff();
    store.activateTab(tabId);
    store.removeTabAfterDetachedReady(tabId);
    expect(store.tabs).toHaveLength(0);

    await store.adoptDetachedTab(handoff);

    expect(store.tabs.map((tab) => tab.id)).toEqual([tabId]);
    expect(store.groups[0]?.tabIds).toEqual([tabId]);
    expect(store.activeTabId).toBe(tabId);
  });

  it("re-adopting the same handoff does not duplicate the tab or its group entry", async () => {
    const { handoff } = await makeHandoff();

    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const freshStore = useQueryStore();
    await freshStore.adoptDetachedTab(handoff);
    await freshStore.adoptDetachedTab(handoff);

    expect(freshStore.tabs).toHaveLength(1);
    expect(freshStore.groups[0]?.tabIds).toEqual([handoff.tabId]);
    expect(freshStore.activeTabId).toBe(handoff.tabId);
  });
});
