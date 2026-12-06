// @vitest-environment happy-dom
import { createApp, defineComponent, h, nextTick, reactive } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryTab } from "@/types/database";
import type { TabWindowDragPreviewPayload, TabWindowTransferPayload } from "@/lib/tabs/tabWindowTransfer";
import { blockTabDragTextSelection, TAB_DRAG_SELECTION_CLASS } from "@/lib/tabs/tabDragSelection";

const mocks = vi.hoisted(() => ({
  createWindow: vi.fn(async (_payload: TabWindowTransferPayload) => true),
  register: vi.fn(async (_transferId: string, _tabs: readonly QueryTab[], _target?: string) => true),
  waitForClaim: vi.fn(async () => {}),
  resolveOwnership: vi.fn(async () => true),
  send: vi.fn(async (_target: string, _payload: TabWindowTransferPayload) => true),
  detach: vi.fn(),
  transactionHandoffBlocked: vi.fn(() => false),
  releaseSource: vi.fn(),
  importTabs: vi.fn(() => true),
  claim: vi.fn(async (_transferId: string, _tabIds: string[]) => true),
  waitForTransactionReports: vi.fn(async (_tabIds: string[]) => {}),
  clear: vi.fn(),
  requestClose: vi.fn(async () => {}),
  tabs: [] as QueryTab[],
  windowLabel: "dbx-tab-source",
  canCloseEmptyWindow: true,
  receive: undefined as ((payload: TabWindowTransferPayload) => void) | undefined,
  windowChange: undefined as (() => void) | undefined,
  listWindows: vi.fn(async (): Promise<{ label: string; title: string }[]> => []),
  announce: vi.fn(async (_label: string) => {}),
  moveToGroup: vi.fn(),
  activate: vi.fn(),
  persist: vi.fn(async () => {}),
  preview: undefined as ((payload: TabWindowDragPreviewPayload) => Promise<void>) | undefined,
  show: vi.fn(async () => {}),
}));
const workspace = reactive({ loaded: true, canClose: true });

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/tabs/tabPresentation", () => ({ tabDisplayTitle: (tab: QueryTab) => tab.title }));
vi.mock("@/lib/backend/api", () => ({ requestAppClose: mocks.requestClose }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: () => void) => {
    if (event === "dbx:workspace-windows-changed") mocks.windowChange = handler;
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => ({
    label: mocks.windowLabel,
    innerPosition: async () => ({ x: 0, y: 0 }),
    scaleFactor: async () => 1,
    onMoved: async () => () => {},
    onResized: async () => () => {},
    show: mocks.show,
    unminimize: async () => {},
    setFocus: async () => {},
  }),
}));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { crossWindowTabDragPreviewEnabled: true } }) }));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    activeTabId: "tab-2",
    focusedGroupId: "main",
    get isOpenTabsLoaded() {
      return workspace.loaded;
    },
    get tabs() {
      return mocks.tabs;
    },
    detachTabPreservingNewerDraft: mocks.detach,
    reserveTabWindowTransfer: (sourceTabs: readonly QueryTab[]) => (sourceTabs.some(mocks.transactionHandoffBlocked) ? undefined : mocks.releaseSource),
    importTransferredTabs: mocks.importTabs,
    waitForTabWindowTransactionReports: mocks.waitForTransactionReports,
    receiveTabWindowTransfer: async (_ids: readonly string[], importTabs: () => boolean, _persist: undefined, claimOwnership: () => Promise<boolean>) => {
      if (!importTabs()) return false;
      await mocks.persist();
      return claimOwnership();
    },
    flushPendingPersist: mocks.persist,
    moveTabToGroup: mocks.moveToGroup,
    activateTab: mocks.activate,
  }),
}));
vi.mock("@/lib/tabs/tabWindowTransfer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabWindowTransfer")>()),
  createDetachedTabWindow: mocks.createWindow,
  sendTabWindowTransfer: mocks.send,
  clearTabWindowTransfer: mocks.clear,
  currentTabWindowLabel: async () => mocks.windowLabel,
  listOtherTabWindows: mocks.listWindows,
  notifyTabWindowsChanged: mocks.announce,
  requestTabWindowInfo: async () => false,
  listenForTabWindowTransfer: async (handler: (payload: TabWindowTransferPayload) => void) => {
    mocks.receive = handler;
    return () => {};
  },
  listenForTabWindowInfoRequest: async () => () => {},
  listenForTabWindowInfoResponse: async () => () => {},
  listenForTabWindowConsolidation: async () => () => {},
  listenForTabWindowTransferAccepted: async () => () => {},
  listenForTabWindowDragPreview: async (handler: (payload: TabWindowDragPreviewPayload) => Promise<void>) => {
    mocks.preview = handler;
    return () => {};
  },
  listenForNativeTabDragPreviewRelease: async () => () => {},
  hideTabDragPreviewWebview: async () => {},
  storeDetachedTabTransfer: vi.fn(),
}));
vi.mock("@/lib/tabs/tabWindowOwnership", () => ({
  beginTabWindowOwnershipTransfer: mocks.register,
  claimTabWindowOwnership: mocks.claim,
  waitForTabWindowOwnershipClaim: mocks.waitForClaim,
  resolveTabWindowOwnershipTransfer: mocks.resolveOwnership,
  finishTabWindowOwnershipTransfer: vi.fn(async () => {}),
}));

import { useTabWindowTransfer } from "@/composables/useTabWindowTransfer";

const tabs = [1, 2].map((number) => ({ id: `tab-${number}`, title: `Query ${number}`, mode: "query", connectionId: "pg", database: "app", sql: `select ${number}`, createdAt: number }) as QueryTab);
let app: ReturnType<typeof createApp>;
let host: HTMLElement;
let transfer: ReturnType<typeof useTabWindowTransfer>;

async function mountCoordinator() {
  host = document.createElement("div");
  app = createApp(
    defineComponent({
      setup() {
        transfer = useTabWindowTransfer({ canCloseEmptyWindow: () => mocks.canCloseEmptyWindow && workspace.canClose });
        return () => h("div");
      },
    }),
  );
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} } }));
  app.mount(host);
  await vi.waitFor(() => expect(mocks.receive).toBeTypeOf("function"));
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.waitForClaim.mockResolvedValue(undefined);
  mocks.resolveOwnership.mockResolvedValue(true);
  mocks.importTabs.mockReturnValue(true);
  mocks.receive = undefined;
  mocks.windowChange = undefined;
  mocks.listWindows.mockReset().mockResolvedValue([]);
  mocks.tabs = reactive([...tabs]);
  workspace.loaded = true;
  workspace.canClose = true;
  mocks.persist.mockReset().mockResolvedValue(undefined);
  mocks.windowLabel = "dbx-tab-source";
  mocks.canCloseEmptyWindow = true;
  mocks.detach.mockImplementation((id: string) => {
    const index = mocks.tabs.findIndex((tab) => tab.id === id);
    if (index >= 0) mocks.tabs.splice(index, 1);
  });
  await mountCoordinator();
});

afterEach(() => {
  if (host.hasChildNodes()) app.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("group window transfer acknowledgement", () => {
  function preview(sequence = 1, transferId = "drag"): TabWindowDragPreviewPayload {
    return { transferId, sequence, sourceWindowLabel: "other", targetWindowLabel: mocks.windowLabel, title: "Query", cursorPhysical: { x: 100, y: 100 }, visible: true };
  }

  it("protects a destination before asynchronous focus and restores selection after hiding", async () => {
    await vi.waitFor(() => expect(mocks.preview).toBeTypeOf("function"));
    let finishFocus!: () => void;
    mocks.show.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFocus = resolve)));
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
    const pending = mocks.preview!(preview());
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(true);
    finishFocus();
    await pending;
    expect(transfer.visibleTabWindowPreview.value).toBeDefined();
    await mocks.preview!({ ...preview(2), visible: false });
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(false);
  });

  it("expires a lost remote drag without letting delayed geometry re-enable selection blocking", async () => {
    await vi.waitFor(() => expect(mocks.preview).toBeTypeOf("function"));
    vi.useFakeTimers();
    let finishFocus!: () => void;
    mocks.show.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFocus = resolve)));
    const pending = mocks.preview!(preview());
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(true);
    await vi.advanceTimersByTimeAsync(501);
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(false);
    finishFocus();
    await pending;
    expect(transfer.visibleTabWindowPreview.value).toBeUndefined();
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(false);
  });

  it("preserves the current remote expiry when an older transfer hides", async () => {
    await vi.waitFor(() => expect(mocks.preview).toBeTypeOf("function"));
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
    vi.useFakeTimers();
    await mocks.preview!(preview(1, "current"));
    await mocks.preview!({ ...preview(2, "older"), visible: false });
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(true);
    await vi.advanceTimersByTimeAsync(501);
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(false);
  });

  it("releases a remote selection guard when its workspace unmounts", async () => {
    await vi.waitFor(() => expect(mocks.preview).toBeTypeOf("function"));
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
    await mocks.preview!(preview());
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(true);
    app.unmount();
    expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(false);
  });

  it("keeps the source protected after its local pointer cleanup until the native drag is cancelled", () => {
    const releaseLocal = blockTabDragTextSelection();
    try {
      expect(transfer.move(tabs[0].id, new PointerEvent("pointermove", { clientX: 300, clientY: 200, buttons: 1 }), () => {})).toBe(true);
      releaseLocal();
      expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(true);
      transfer.cancel();
      expect(document.documentElement.classList.contains(TAB_DRAG_SELECTION_CLASS)).toBe(false);
    } finally {
      releaseLocal();
      transfer.cancel();
    }
  });

  it("refreshes the window menu on creation and closure notifications without dragging", async () => {
    await vi.waitFor(() => expect(mocks.windowChange).toBeTypeOf("function"));
    await vi.waitFor(() => expect(mocks.announce).toHaveBeenCalledWith("dbx-tab-source"));
    mocks.listWindows.mockResolvedValue([{ label: "dbx-tab-new", title: "DBX" }]);
    mocks.windowChange!();
    await vi.waitFor(() => expect(transfer.otherTabWindows.value.map((window) => window.label)).toEqual(["dbx-tab-new"]));
    mocks.listWindows.mockResolvedValue([]);
    mocks.windowChange!();
    await vi.waitFor(() => expect(transfer.otherTabWindows.value).toEqual([]));
  });

  it("ignores an older window enumeration that completes after a newer notification", async () => {
    await vi.waitFor(() => expect(mocks.announce).toHaveBeenCalled());
    let resolveOlder!: (windows: { label: string; title: string }[]) => void;
    mocks.listWindows.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOlder = resolve;
        }),
    );
    mocks.windowChange!();
    mocks.listWindows.mockResolvedValue([{ label: "dbx-tab-new", title: "DBX" }]);
    mocks.windowChange!();
    await vi.waitFor(() => expect(transfer.otherTabWindows.value.map((window) => window.label)).toEqual(["dbx-tab-new"]));
    resolveOlder([]);
    await Promise.resolve();
    expect(transfer.otherTabWindows.value.map((window) => window.label)).toEqual(["dbx-tab-new"]);
  });
  it("creates one window for all tabs and removes the source only after acceptance", async () => {
    await transfer.openTabsInNewWindow(tabs);
    expect(mocks.createWindow).toHaveBeenCalledOnce();
    const payload = mocks.createWindow.mock.calls[0][0];
    expect(payload.tab.id).toBe("tab-1");
    expect(payload.additionalTabs?.map((entry) => entry.tab.id)).toEqual(["tab-2"]);
    expect(payload.activeTabId).toBe("tab-2");
    expect(mocks.detach.mock.calls.map(([id]) => id)).toEqual(["tab-1", "tab-2"]);
    expect(mocks.resolveOwnership.mock.invocationCallOrder[0]).toBeLessThan(mocks.detach.mock.invocationCallOrder[0]);
    expect(mocks.register).toHaveBeenCalledWith(payload.transferId, tabs, `dbx-tab-${payload.transferId}`);
    expect(mocks.requestClose).toHaveBeenCalledOnce();
    expect(mocks.detach.mock.invocationCallOrder[1]).toBeLessThan(mocks.requestClose.mock.invocationCallOrder[0]);
  });

  it("keeps every source tab when cancellation wins before a new window claims the group", async () => {
    mocks.resolveOwnership.mockResolvedValue(false);
    await transfer.openTabsInNewWindow(tabs);
    expect(mocks.detach).not.toHaveBeenCalled();
    expect(mocks.requestClose).not.toHaveBeenCalled();
  });

  it("removes the source when native ownership was granted even if delivery did not acknowledge it", async () => {
    mocks.send.mockResolvedValueOnce(false);
    await transfer.moveTabsToWindow(tabs, "dbx-tab-target");
    expect(mocks.waitForClaim).not.toHaveBeenCalled();
    expect(mocks.resolveOwnership).toHaveBeenCalledOnce();
    expect(mocks.detach).toHaveBeenCalledTimes(2);
  });

  it("passes the originally sent editor version to source completion after a later edit", async () => {
    const before = mocks.tabs[0];
    mocks.waitForClaim.mockImplementationOnce(async () => {
      mocks.tabs[0] = { ...before, sql: "select 'edited while waiting'" };
    });

    await transfer.moveTabToWindow(before, "dbx-tab-target");

    expect(mocks.detach).toHaveBeenCalledWith(before.id, { tab: expect.objectContaining({ sql: before.sql }), liveTab: expect.objectContaining({ sql: before.sql }) });
  });

  it("keeps the source reserved if it cannot confirm the native ownership decision", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.resolveOwnership.mockRejectedValueOnce(new Error("IPC interrupted"));
    await transfer.moveTabsToWindow(tabs, "dbx-tab-target");
    expect(mocks.detach).not.toHaveBeenCalled();
    expect(mocks.releaseSource).not.toHaveBeenCalled();
    mocks.resolveOwnership.mockResolvedValue(false);
    app.unmount();
    await vi.waitFor(() => expect(mocks.releaseSource).toHaveBeenCalledOnce());
  });

  it("keeps the source reserved until the destination confirms or times out", async () => {
    let finishWaiting!: () => void;
    mocks.resolveOwnership.mockResolvedValue(false);
    mocks.waitForClaim.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWaiting = resolve;
        }),
    );
    const moving = transfer.moveTabsToWindow(tabs, "dbx-tab-target");
    await vi.waitFor(() => expect(mocks.waitForClaim).toHaveBeenCalledOnce());
    expect(mocks.detach).not.toHaveBeenCalled();
    expect(mocks.releaseSource).not.toHaveBeenCalled();

    finishWaiting();
    await moving;
    expect(mocks.releaseSource).toHaveBeenCalledOnce();
    expect(mocks.detach).not.toHaveBeenCalled();
  });

  it("waits for transaction receipts to reach the desktop process before registering a move", async () => {
    let finishReport!: () => void;
    mocks.waitForTransactionReports.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishReport = resolve;
        }),
    );
    const moving = transfer.moveTabsToWindow(tabs, "dbx-tab-target");
    await vi.waitFor(() => expect(mocks.waitForTransactionReports).toHaveBeenCalledExactlyOnceWith([tabs[0].id, tabs[1].id]));
    expect(mocks.register).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    finishReport();
    await moving;
    expect(mocks.register).toHaveBeenCalledOnce();
  });

  it("keeps the entire source group when a transaction receipt is pending", async () => {
    mocks.transactionHandoffBlocked.mockReturnValueOnce(false).mockReturnValueOnce(true);
    await transfer.openTabsInNewWindow(tabs);
    expect(mocks.createWindow).not.toHaveBeenCalled();
    expect(mocks.detach).not.toHaveBeenCalled();

    mocks.transactionHandoffBlocked.mockReturnValueOnce(true);
    await transfer.moveTabsToWindow(tabs, "workspace-target");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.detach).not.toHaveBeenCalled();
  });

  it("sends the whole group to an existing window as one transfer", async () => {
    await transfer.moveTabsToWindow(tabs, "dbx-tab-target");
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][0]).toBe("dbx-tab-target");
    expect(mocks.send.mock.calls[0][1].additionalTabs).toHaveLength(1);
    expect(mocks.detach).toHaveBeenCalledTimes(2);
    expect(mocks.requestClose).toHaveBeenCalledOnce();
  });

  it("keeps the source window while other tabs or app pages are still open", async () => {
    await transfer.moveTabToWindow(tabs[0], "main");
    expect(mocks.tabs.map((tab) => tab.id)).toEqual([tabs[1].id]);
    expect(mocks.requestClose).not.toHaveBeenCalled();
    mocks.canCloseEmptyWindow = false;
    await transfer.moveTabToWindow(tabs[1], "main");
    expect(mocks.tabs).toEqual([]);
    expect(mocks.requestClose).not.toHaveBeenCalled();
  });

  it("retains the empty main workspace after its last tab is moved out", async () => {
    app.unmount();
    mocks.receive = undefined;
    mocks.windowLabel = "main";
    await mountCoordinator();
    await transfer.openTabsInNewWindow(tabs);
    expect(mocks.tabs).toEqual([]);
    expect(mocks.requestClose).not.toHaveBeenCalled();
  });

  it("claims the incoming group only after all tabs are imported and persisted", async () => {
    mocks.receive!({ transferId: "group", sourceWindowLabel: "dbx-tab-other", tab: tabs[0], additionalTabs: [{ tab: tabs[1] }], activeTabId: tabs[1].id });
    await vi.waitFor(() => expect(mocks.claim).toHaveBeenCalledWith("group", [tabs[0].id, tabs[1].id]));
    expect(mocks.persist.mock.invocationCallOrder[0]).toBeLessThan(mocks.claim.mock.invocationCallOrder[0]);
    expect(mocks.importTabs).toHaveBeenCalledWith([{ tab: tabs[0], liveTab: undefined }, { tab: tabs[1] }], tabs[1].id);
    mocks.claim.mockClear();
    mocks.importTabs.mockReturnValue(false);
    mocks.receive!({ transferId: "failed-group", sourceWindowLabel: "dbx-tab-other", tab: tabs[0] });
    await vi.waitFor(() => expect(mocks.importTabs).toHaveBeenCalledTimes(2));
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("accepts a pointer drop into an empty editor workspace without a tab bar", async () => {
    mocks.tabs.splice(0);
    workspace.canClose = false;
    const editor = document.createElement("div");
    editor.dataset.editorContent = "";
    document.body.appendChild(editor);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(editor);
    mocks.receive!({ transferId: "empty-drop", sourceWindowLabel: "main", tab: tabs[0], dropCursorPhysical: { x: 100, y: 100 } });
    await vi.waitFor(() => expect(mocks.claim).toHaveBeenCalledWith("empty-drop", [tabs[0].id]));
    expect(mocks.moveToGroup).toHaveBeenCalledWith(tabs[0].id, "main", undefined);
    expect(mocks.activate).toHaveBeenCalledWith(tabs[0].id);
  });

  it("does not accept a pointer drop over the sidebar of an empty workspace", async () => {
    mocks.tabs.splice(0);
    workspace.canClose = false;
    const sidebar = document.createElement("aside");
    vi.spyOn(document, "elementFromPoint").mockReturnValue(sidebar);
    mocks.receive!({ transferId: "sidebar-drop", sourceWindowLabel: "main", tab: tabs[0], dropCursorPhysical: { x: 100, y: 100 } });
    await nextTick();
    await nextTick();
    expect(mocks.importTabs).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("closes a loaded child workspace after the user closes its last tab", async () => {
    mocks.tabs.splice(0);
    await vi.waitFor(() => expect(mocks.requestClose).toHaveBeenCalledOnce());
    expect(mocks.persist.mock.invocationCallOrder[0]).toBeLessThan(mocks.requestClose.mock.invocationCallOrder[0]);
  });

  it("keeps a child window while its settings or driver page is still open", async () => {
    workspace.canClose = false;
    mocks.tabs.splice(0);
    await nextTick();
    expect(mocks.requestClose).not.toHaveBeenCalled();
    workspace.canClose = true;
    await vi.waitFor(() => expect(mocks.requestClose).toHaveBeenCalledOnce());
  });

  it("keeps an empty new window alive while it is waiting for its initial transfer", async () => {
    app.unmount();
    mocks.receive = undefined;
    mocks.tabs = reactive([]);
    workspace.loaded = false;
    await mountCoordinator();
    workspace.loaded = true;
    await nextTick();
    expect(mocks.requestClose).not.toHaveBeenCalled();
    mocks.tabs.push(tabs[0]);
    await nextTick();
    mocks.tabs.pop();
    await vi.waitFor(() => expect(mocks.requestClose).toHaveBeenCalledOnce());
  });

  it("rechecks for newly arrived tabs after persisting before closing", async () => {
    let saved!: () => void;
    mocks.persist.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          saved = resolve;
        }),
    );
    mocks.tabs.splice(0);
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce());
    mocks.tabs.push(tabs[0]);
    saved();
    await nextTick();
    expect(mocks.requestClose).not.toHaveBeenCalled();
  });

  it("does not close an empty workspace when persistence fails", async () => {
    mocks.persist.mockRejectedValueOnce(new Error("storage unavailable"));
    mocks.tabs.splice(0);
    await vi.waitFor(() => expect(mocks.persist).toHaveBeenCalledOnce());
    await nextTick();
    expect(mocks.requestClose).not.toHaveBeenCalled();
  });

  it("keeps the main window after the user closes its last tab", async () => {
    app.unmount();
    mocks.receive = undefined;
    mocks.windowLabel = "main";
    await mountCoordinator();
    mocks.tabs.splice(0);
    await nextTick();
    expect(mocks.requestClose).not.toHaveBeenCalled();
  });
});
