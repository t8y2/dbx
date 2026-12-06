import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(async () => {}),
  legacySave: vi.fn(async () => {}),
  restoreOwnership: vi.fn(),
  connectionIsOpen: vi.fn(),
  listDetached: vi.fn(),
  deleteDetached: vi.fn(),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getAllWindows: async () => [{ label: "main" }],
}));
vi.mock("@/lib/tabs/tabWindowOwnership", () => ({ restoreTabWindowOwnership: mocks.restoreOwnership }));
vi.mock("@/lib/app/workspaceWindows", () => ({
  loadWorkspaceWindow: mocks.load,
  saveWorkspaceWindow: mocks.save,
  listWorkspaceWindows: async () => [{ windowLabel: "dbx-tab-restored" }],
}));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  saveOpenTabsState: mocks.legacySave,
  listDetachedTabHandoffs: mocks.listDetached,
  deleteDetachedTabHandoff: mocks.deleteDetached,
  connectionIsOpen: mocks.connectionIsOpen,
}));

beforeEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], inFlight: [], owned: [] });
  mocks.connectionIsOpen.mockResolvedValue(true);
  mocks.listDetached.mockResolvedValue([]);
  mocks.deleteDetached.mockResolvedValue(undefined);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("window", {
    location: { search: "?dbxWorkspaceWindow=dbx-tab-restored" },
    dispatchEvent: vi.fn(),
    setTimeout: () => 0,
    clearTimeout: vi.fn(),
  });
  setActivePinia(createPinia());
  mocks.load.mockResolvedValue({
    tabs: [
      { id: "first", title: "First", sql: "SELECT 1;", originalSql: "SELECT 1;", connectionId: "conn", database: "db" },
      { id: "second", title: "Second", sql: "SELECT 2;", originalSql: "", connectionId: "conn", database: "db" },
    ],
    activeTabId: "second",
    groups: [
      { id: "left", tabIds: ["first"], activeTabId: "first" },
      { id: "right", tabIds: ["second"], activeTabId: "second" },
    ],
    focusedGroupId: "right",
    orientation: "horizontal",
    sizes: [40, 60],
  });
});

describe("queryStore workspace session restoration", () => {
  it.each(["none", "pinned"] as const)("restores the full child workspace when ordinary tab restoration is %s", async (mode) => {
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().editorSettings.openTabsRestoreMode = mode;
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(store.tabs.map((tab) => tab.sql)).toEqual(["SELECT 1;", "SELECT 2;"]);
    expect(store.activeTabId).toBe("second");
    expect(store.groups.map((group) => group.tabIds)).toEqual([["first"], ["second"]]);
    expect(store.orientation).toBe("horizontal");
    expect(store.sizes).toEqual([40, 60]);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ focusedGroupId: "right", sizes: [40, 60] }));
    expect(mocks.legacySave).not.toHaveBeenCalled();
  });

  it("continues honoring disabled ordinary tab restoration in the main window", async () => {
    vi.stubGlobal("window", { location: { search: "" }, dispatchEvent: vi.fn(), setTimeout: () => 0, clearTimeout: vi.fn() });
    const { useSettingsStore } = await import("@/stores/settingsStore");
    useSettingsStore().editorSettings.openTabsRestoreMode = "none";
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(store.tabs).toHaveLength(0);
    expect(mocks.legacySave).toHaveBeenCalledWith(expect.objectContaining({ tabs: [] }));
  });

  it("drops a staged transaction owned by another window when restoring the current workspace", async () => {
    mocks.restoreOwnership.mockResolvedValue({ blocked: ["second"], guarded: [], inFlight: [], owned: [] });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(mocks.restoreOwnership).toHaveBeenCalledExactlyOnceWith(["first", "second"]);
    expect(store.tabs.map((tab) => tab.id)).toEqual(["first"]);
    expect(store.activeTabId).toBe("first");
    expect(store.groups.flatMap((group) => group.tabIds)).toEqual(["first"]);
  });

  it.each(["main", "child"])("does not recover a legacy copy of a tab owned by another window from the %s workspace", async (workspace) => {
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    if (workspace === "main") vi.stubGlobal("window", { location: { search: "" }, dispatchEvent: vi.fn(), setTimeout: () => 0, clearTimeout: vi.fn() });
    mocks.restoreOwnership.mockResolvedValue({ blocked: ["second"], guarded: [], inFlight: [], owned: [] });
    mocks.listDetached.mockResolvedValue([
      {
        schemaVersion: 1,
        tabId: "second",
        tab: { id: "second", title: "Legacy copy", mode: "query", sql: "SELECT 2;", connectionId: "conn", database: "db" },
        runtime: {},
      },
    ]);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(store.tabs.map((tab) => tab.id)).toEqual(["first"]);
    if (workspace === "main") expect(mocks.restoreOwnership).toHaveBeenLastCalledWith(["second"], "detached-tab-second");
    else expect(mocks.restoreOwnership).toHaveBeenCalledExactlyOnceWith(["first", "second"]);
    expect(mocks.deleteDetached).not.toHaveBeenCalled();
  });

  it("blocks SQL in a restored move whose owning window no longer has the transaction receipt", async () => {
    mocks.restoreOwnership.mockResolvedValue({ blocked: [], guarded: ["second"], inFlight: [], owned: ["second"] });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(store.tabs.find((tab) => tab.id === "second")?.txnStatus).toBe("unknown");
    expect(await store.executeTabSql("second", "DELETE FROM users")).toBe(false);
    expect(mocks.connectionIsOpen).toHaveBeenCalledExactlyOnceWith("conn");
  });

  it("blocks a restored tab with dispatch pending even before the backend has an open pool", async () => {
    mocks.restoreOwnership.mockResolvedValue({ blocked: [], guarded: ["second"], inFlight: ["second"], owned: ["second"] });
    mocks.connectionIsOpen.mockResolvedValue(false);
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(store.tabs.find((tab) => tab.id === "second")?.txnStatus).toBe("unknown");
    expect(await store.executeTabSql("second", "DELETE FROM users")).toBe(false);
    expect(mocks.connectionIsOpen).not.toHaveBeenCalled();
  });

  it("restores the owning workspace without a transaction warning after confirmed settlement", async () => {
    mocks.restoreOwnership.mockResolvedValue({ blocked: ["first"], guarded: [], inFlight: [], owned: ["second"] });
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();
    await store.initOpenTabs();
    expect(store.tabs.map((tab) => tab.id)).toEqual(["second"]);
    expect(store.tabs[0]?.txnStatus).toBeUndefined();
    expect(mocks.connectionIsOpen).not.toHaveBeenCalled();
  });
});
