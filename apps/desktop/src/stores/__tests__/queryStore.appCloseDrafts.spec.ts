import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { finishAppCloseWithRequiredPersist } from "@/lib/app/appClosePersistence";

const mocks = vi.hoisted(() => ({
  closeClientConnectionSession: vi.fn(),
  rollbackManualTransaction: vi.fn(),
  saveOpenTabsState: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));

vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  closeClientConnectionSession: mocks.closeClientConnectionSession,
  rollbackManualTransaction: mocks.rollbackManualTransaction,
  saveOpenTabsState: mocks.saveOpenTabsState,
}));

describe("queryStore app close unsaved drafts", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    mocks.saveOpenTabsState.mockReset();
    mocks.saveOpenTabsState.mockResolvedValue(undefined);
    mocks.closeClientConnectionSession.mockReset().mockResolvedValue(undefined);
    mocks.rollbackManualTransaction.mockReset().mockResolvedValue(undefined);
    mocks.toast.mockClear();
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    setActivePinia(createPinia());
  });

  async function createStoreWithDirtyQueryTab() {
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    const tabId = queryStore.createTab("conn-1", "db");
    queryStore.updateSql(tabId, "select 1;");
    return { queryStore, tabId };
  }

  async function createDirtyStructureTab(queryStore: Awaited<ReturnType<typeof createStoreWithDirtyQueryTab>>["queryStore"]) {
    const tabId = queryStore.openTableStructure("conn-1", "db", undefined, "users");
    const tab = queryStore.tabs.find((item) => item.id === tabId)!;
    tab.structureDraft = { dirty: true } as typeof tab.structureDraft;
    return tabId;
  }

  it("keeps the app-close draft policy separate from forced window-close confirmation", async () => {
    const { queryStore } = await createStoreWithDirtyQueryTab();

    const confirmed = queryStore.requestWindowCloseConfirmation();

    expect(confirmed).toBe(true);
    expect(queryStore.showCloseConfirm).toBe(true);
    expect(queryStore.tabs[0].sql).toBe("select 1;");
    expect(queryStore.isTabDirty(queryStore.tabs[0])).toBe(true);
    expect(queryStore.requiresAppCloseDraftPersist).toBe(true);
  });

  it("prompts for unsaved SQL when quitting in prompt mode", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "prompt" });

    const { queryStore } = await createStoreWithDirtyQueryTab();

    const confirmed = queryStore.requestAppCloseConfirmation();

    expect(confirmed).toBe(true);
    expect(queryStore.showCloseConfirm).toBe(true);
    expect(queryStore.closeConfirmContext).toBe("app");
  });

  it("does not require draft persistence when unsaved SQL confirmation is disabled", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({
      confirmUnsavedSqlClose: false,
      appCloseUnsavedTabsMode: "keep-drafts",
    });
    const { queryStore } = await createStoreWithDirtyQueryTab();

    expect(queryStore.requestAppCloseConfirmation()).toBe(false);
    expect(queryStore.requiresAppCloseDraftPersist).toBe(false);
  });

  it("does not require draft persistence without dirty SQL", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "keep-drafts" });
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    queryStore.createTab("conn-1", "db");

    expect(queryStore.requiresAppCloseDraftPersist).toBe(false);
  });

  it("still confirms individual dirty tab closes in keep-drafts mode", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "keep-drafts" });

    const { queryStore, tabId } = await createStoreWithDirtyQueryTab();

    queryStore.closeTab(tabId);

    expect(queryStore.showCloseConfirm).toBe(true);
    expect(queryStore.closeConfirmContext).toBe("tab");
    expect(queryStore.tabs[0].sql).toBe("select 1;");
  });

  it("always confirms dirty SQL before closing an individual workspace window", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({
      confirmUnsavedSqlClose: false,
      appCloseUnsavedTabsMode: "keep-drafts",
    });
    const { queryStore, tabId } = await createStoreWithDirtyQueryTab();

    expect(queryStore.requestWindowCloseConfirmation()).toBe(true);
    expect(queryStore.showCloseConfirm).toBe(true);
    expect(queryStore.closeConfirmDirtyTabIds).toEqual([tabId]);
  });

  it("confirms a scratch query that has SQL but no saved backing", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    const tabId = queryStore.createTab("conn-1", "db", undefined, "query", undefined, "select 1;");

    expect(queryStore.isTabDirty(queryStore.tabs[0])).toBe(false);
    expect(queryStore.isTabUnsavedForWindowClose(queryStore.tabs[0])).toBe(true);
    expect(queryStore.hasUnsavedWindowTabs).toBe(true);
    expect(queryStore.requestWindowCloseConfirmation()).toBe(true);
    expect(queryStore.closeConfirmDirtyTabIds).toEqual([tabId]);
  });

  it("does not re-confirm a scratch query after discarding it for a workspace-window close", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    queryStore.createTab("conn-1", "db", undefined, "query", undefined, "select 1;");

    expect(queryStore.requestWindowCloseConfirmation()).toBe(true);
    queryStore.forceClosePendingTab();

    expect(queryStore.tabs[0].sql).toBe("");
    expect(queryStore.isTabUnsavedForWindowClose(queryStore.tabs[0])).toBe(false);
    expect(queryStore.hasUnsavedWindowTabs).toBe(false);
    expect(queryStore.requestWindowCloseConfirmation()).toBe(false);
  });

  it.each(["quit", "window"] as const)("preserves the draft if transaction settlement cancels closing the %s context", async (action) => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const { useTransactionChoiceStore } = await import("@/stores/transactionChoiceStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "prompt" });
    const { queryStore } = await createStoreWithDirtyQueryTab();
    const tab = queryStore.tabs[0];
    tab.autoCommit = false;
    tab.txnSessionId = "draft-owner";
    tab.txnPossiblyDirty = true;
    const confirmed = action === "quit" ? queryStore.requestAppCloseConfirmation() : queryStore.requestWindowCloseConfirmation();
    expect(confirmed).toBe(true);

    const discard = queryStore.stageWorkspaceDraftDiscard(false);
    expect(discard?.apply).toBeTypeOf("function");
    const settled = queryStore.settleWorkspaceTransactions();
    expect(queryStore.showCloseConfirm).toBe(false);
    expect(useTransactionChoiceStore().pending?.transactionId).toBe("draft-owner");
    useTransactionChoiceStore().choose("cancel");

    expect(await settled).toBe(false);
    expect(tab.sql).toBe("select 1;");
    expect(queryStore.isTabDirty(tab)).toBe(true);
    expect(tab.txnSessionId).toBe("draft-owner");
  });

  it("preserves a staged draft when workspace session cleanup fails", async () => {
    const { queryStore } = await createStoreWithDirtyQueryTab();
    expect(queryStore.requestWindowCloseConfirmation()).toBe(true);
    const discard = queryStore.stageWorkspaceDraftDiscard(false)!;
    const failure = new Error("Client session release failed");
    mocks.closeClientConnectionSession.mockRejectedValueOnce(failure);
    const close = vi.fn(async () => {
      discard.apply();
    });

    await expect(queryStore.finishWorkspaceClose(close, { releaseSessions: true })).rejects.toBe(failure);
    expect(close).not.toHaveBeenCalled();
    expect(queryStore.tabs[0].sql).toBe("select 1;");
  });

  it("restores a discarded draft if the final close fails", async () => {
    const { queryStore } = await createStoreWithDirtyQueryTab();
    expect(queryStore.requestWindowCloseConfirmation()).toBe(true);
    const discard = queryStore.stageWorkspaceDraftDiscard(false)!;
    const tab = queryStore.tabs[0];

    const restore = discard.apply();
    expect(tab.sql).toBe("");
    restore();
    expect(tab.sql).toBe("select 1;");
    expect(queryStore.isTabDirty(tab)).toBe(true);
  });

  it("asks about the remaining drafts after staging only the current tab for discard", async () => {
    const { queryStore, tabId } = await createStoreWithDirtyQueryTab();
    const nextTabId = queryStore.createTab("conn-1", "db");
    queryStore.updateSql(nextTabId, "select 2;");
    expect(queryStore.requestWindowCloseConfirmation()).toBe(true);
    expect(queryStore.closeConfirmDirtyTabIds).toEqual([tabId, nextTabId]);
    const discard = queryStore.stageWorkspaceDraftDiscard(false)!;

    expect(discard.tabIds).toEqual([tabId]);
    expect(queryStore.requestWindowCloseConfirmation(new Set(discard.tabIds))).toBe(true);
    expect(queryStore.closeConfirmDirtyTabIds).toEqual([nextTabId]);
    expect(queryStore.tabs.map((tab) => tab.sql)).toEqual(["select 1;", "select 2;"]);
  });

  it("releases only the closing workspace's sessions after its read-only transaction is rolled back", async () => {
    const { useConnectionStore } = await import("@/stores/connectionStore");
    const { queryStore, tabId } = await createStoreWithDirtyQueryTab();
    useConnectionStore().connections.push({ id: "conn-1", name: "Test", db_type: "mysql", database: "db", host: "localhost", port: 3306, username: "", password: "" });
    const tab = queryStore.tabs[0];
    tab.autoCommit = false;
    tab.txnSessionId = "this-workspace";
    tab.txnPossiblyDirty = false;
    let confirmRollback!: () => void;
    mocks.rollbackManualTransaction.mockReturnValueOnce(new Promise<void>((resolve) => (confirmRollback = resolve)));
    const close = vi.fn().mockResolvedValue(undefined);

    const closing = queryStore.finishWorkspaceClose(close, { releaseSessions: true });
    expect(mocks.rollbackManualTransaction).toHaveBeenCalledExactlyOnceWith("this-workspace");
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    confirmRollback();

    expect(await closing).toBe(true);
    expect(mocks.closeClientConnectionSession).toHaveBeenCalledWith("conn-1", "db", tabId);
    expect(mocks.closeClientConnectionSession.mock.calls.every(([connectionId, , clientId]) => connectionId === "conn-1" && clientId.startsWith(tabId))).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it("blocks the workspace close while a data-grid edit is pending", async () => {
    const { queryStore } = await createStoreWithDirtyQueryTab();
    queryStore.tabs[0].hasPendingDataEditorDraft = true;
    const close = vi.fn();

    expect(await queryStore.finishWorkspaceClose(close, { releaseSessions: true })).toBe(false);
    expect(mocks.toast).toHaveBeenCalledOnce();
    expect(mocks.closeClientConnectionSession).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("still protects a dirty structure tab during app close in keep-drafts mode", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "keep-drafts" });
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    const structureTabId = await createDirtyStructureTab(queryStore);

    expect(queryStore.requestAppCloseConfirmation()).toBe(true);
    expect(queryStore.closeConfirmContext).toBe("app");
    expect(queryStore.closeConfirmDirtyTabIds).toEqual([structureTabId]);
  });

  it("keeps dirty SQL drafts while protecting structure edits during app close", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "keep-drafts" });
    const { queryStore, tabId: queryTabId } = await createStoreWithDirtyQueryTab();
    const structureTabId = await createDirtyStructureTab(queryStore);

    expect(queryStore.requestAppCloseConfirmation()).toBe(true);
    expect(queryStore.closeConfirmDirtyTabIds).toEqual([structureTabId]);

    queryStore.forceCloseAllPendingTabs();

    const queryTab = queryStore.tabs.find((tab) => tab.id === queryTabId)!;
    expect(queryTab.sql).toBe("select 1;");
    expect(queryStore.isTabDirty(queryTab)).toBe(true);
    expect(queryStore.requestAppCloseConfirmation()).toBe(false);
  });

  it("blocks app close when saving keep-drafts state fails", async () => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().updateEditorSettings({ appCloseUnsavedTabsMode: "keep-drafts" });
    const { queryStore } = await createStoreWithDirtyQueryTab();
    const beforeClose = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const onPersistError = vi.fn();
    mocks.saveOpenTabsState.mockRejectedValueOnce(new Error("disk full"));

    const closed = await finishAppCloseWithRequiredPersist({
      persist: () => queryStore.flushPendingPersist(),
      beforeClose,
      close,
      onPersistError,
    });

    expect(closed).toBe(false);
    expect(mocks.saveOpenTabsState).toHaveBeenCalledOnce();
    expect(beforeClose).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(onPersistError).toHaveBeenCalledWith(expect.objectContaining({ message: "disk full" }));
  });

  it("disposes runtime only after draft state is persisted", async () => {
    const calls: string[] = [];

    const closed = await finishAppCloseWithRequiredPersist({
      persist: async () => {
        calls.push("persist");
      },
      beforeClose: async () => {
        calls.push("dispose");
      },
      close: async () => {
        calls.push("close");
      },
      onPersistError: vi.fn(),
    });

    expect(closed).toBe(true);
    expect(calls).toEqual(["persist", "dispose", "close"]);
  });
});
