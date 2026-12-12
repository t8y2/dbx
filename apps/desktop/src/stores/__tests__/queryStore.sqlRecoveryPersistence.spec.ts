import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PERSISTED_TAB_SQL_CHARS, type OpenTabsStatePayload, type SavedOpenTab } from "@/lib/app/openTabsPersistence";
import type { DetachedTabHandoff, DetachedTabRuntimeState } from "@/lib/app/detachedTabHandoff";

const drafts = vi.hoisted(() => ({
  files: new Map<string, string>(),
  symlinks: new Set<string>(),
  workspace: null as OpenTabsStatePayload | null,
  compatibility: null as OpenTabsStatePayload | null,
  otherWindows: [] as { windowLabel: string; payload: OpenTabsStatePayload }[],
  liveLabels: ["main"],
  handoffs: [] as DetachedTabHandoff[],
  restoreOwnership: vi.fn(),
  connectionOpen: vi.fn(),
  toast: vi.fn(),
  read: vi.fn(async (path: string) => {
    const sql = drafts.files.get(path);
    if (sql === undefined) throw new Error("File not found");
    return new TextEncoder().encode(sql);
  }),
  write: vi.fn(async (path: string, sql: string) => void drafts.files.set(path, sql)),
  remove: vi.fn(async (path: string) => void drafts.files.delete(path)),
  saveWorkspace: vi.fn(async (payload: OpenTabsStatePayload) => void (drafts.workspace = JSON.parse(JSON.stringify(payload)))),
  saveCompatibility: vi.fn(async (payload: OpenTabsStatePayload) => void (drafts.compatibility = JSON.parse(JSON.stringify(payload)))),
  saveHandoff: vi.fn(async (id: string, handoff: DetachedTabHandoff) => {
    drafts.handoffs = [...drafts.handoffs.filter((record) => record.tabId !== id), JSON.parse(JSON.stringify(handoff))];
  }),
  removeHandoff: vi.fn(async (id: string) => {
    drafts.handoffs = drafts.handoffs.filter((handoff) => handoff.tabId !== id);
    return true;
  }),
  clearHandoffTransaction: vi.fn(async (expected: DetachedTabHandoff) => {
    const record = drafts.handoffs.find((handoff) => handoff.tabId === expected.tabId);
    if (!record || JSON.stringify(record) !== JSON.stringify(expected)) return false;
    const cleared = structuredClone(record);
    for (const key of ["txnSessionId", "txnAutoRolledBack", "txnPossiblyDirty", "oracleTxnPossiblyDirty", "autoCommitOpenTransaction"] as const) {
      delete cleared.runtime[key];
    }
    drafts.handoffs = drafts.handoffs.map((handoff) => (handoff === record ? cleared : handoff));
    return true;
  }),
}));

vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: async () => "C:\\dbx",
  join: async (...parts: string[]) => parts.join("\\"),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: async (path: string) => path === "C:\\dbx\\open-tab-recovery" || drafts.files.has(path),
  lstat: async (path: string) => ({
    isFile: drafts.files.has(path),
    isDirectory: path === "C:\\dbx\\open-tab-recovery",
    isSymlink: drafts.symlinks.has(path),
    size: new TextEncoder().encode(drafts.files.get(path) ?? "").byteLength,
  }),
  mkdir: async () => {},
  readFile: drafts.read,
  writeTextFile: drafts.write,
  remove: drafts.remove,
}));
vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getAllWindows: async () => drafts.liveLabels.map((label) => ({ label })),
}));
vi.mock("@tauri-apps/api/webviewWindow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/webviewWindow")>()),
  getCurrentWebviewWindow: () => ({ label: "detached-tab-active" }),
}));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/app/workspaceWindows", () => ({
  loadWorkspaceWindow: async () => structuredClone(drafts.workspace),
  saveWorkspaceWindow: drafts.saveWorkspace,
  listWorkspaceWindows: async () => drafts.otherWindows,
}));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  loadOpenTabsState: async () => structuredClone(drafts.compatibility),
  saveOpenTabsState: drafts.saveCompatibility,
  connectionIsOpen: drafts.connectionOpen,
  listDetachedTabHandoffs: async () => structuredClone([...drafts.handoffs, ...drafts.otherWindows.map((window) => ({ ...window, kind: "workspace-window" }))]),
  loadDetachedTabHandoff: async (id: string) => structuredClone(drafts.handoffs.find((handoff) => handoff.tabId === id) ?? null),
  saveDetachedTabHandoff: drafts.saveHandoff,
  deleteDetachedTabHandoff: drafts.removeHandoff,
  clearDetachedHandoffTransaction: drafts.clearHandoffTransaction,
}));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: drafts.toast }) }));
vi.mock("@/lib/tabs/tabWindowOwnership", () => ({
  restoreTabWindowOwnership: drafts.restoreOwnership,
  reportTabWindowTransactionState: async () => "idle",
}));
vi.mock("@/lib/tabs/tabResultCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabs/tabResultCache")>()),
  pruneTabResultSnapshots: async () => {},
}));

const preview = "x".repeat(MAX_PERSISTED_TAB_SQL_CHARS);
const fullSql = `${preview}--末尾🧪`;
const recoveryFile = (name: string) => `C:\\dbx\\open-tab-recovery\\${name}.sql`;

function legacyDraft(id: string): SavedOpenTab {
  return {
    id,
    title: id,
    createdAt: 123,
    connectionId: "c",
    database: "main",
    sql: preview,
    originalSql: "",
    sqlTruncated: true,
    sqlTruncatedChars: fullSql.length,
    editorSelection: { anchor: fullSql.length - 2, head: fullSql.length },
  };
}

async function restoreWorkspace() {
  setActivePinia(createPinia());
  const { useQueryStore } = await import("@/stores/queryStore");
  const store = useQueryStore();
  await store.initOpenTabs();
  return store;
}

function savedActive(payload = drafts.workspace): SavedOpenTab {
  return payload!.tabs.find((value) => (value as SavedOpenTab).id === payload!.activeTabId) as SavedOpenTab;
}

function handoff(tab: SavedOpenTab, sourceWindowLabel = "main"): DetachedTabHandoff {
  return { schemaVersion: 1, tabId: tab.id, tab, revision: 3, updatedAt: 456, sourceWindowLabel, runtime: {} };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], owned: [], inFlight: [] });
  drafts.connectionOpen.mockResolvedValue(true);
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("window", { location: { search: "" }, dispatchEvent: vi.fn(), setTimeout: () => 0, clearTimeout: vi.fn() });
  drafts.workspace = null;
  drafts.compatibility = null;
  drafts.otherWindows = [];
  drafts.liveLabels = ["main"];
  drafts.handoffs = [];
  drafts.files.clear();
  drafts.symlinks.clear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("restoring large SQL drafts", () => {
  it("spills one verified body for several result SQL roles without replacing the editor", async () => {
    const source = await restoreWorkspace();
    const id = source.createTab("c", "main", "Query");
    const tab = source.tabs.find((item) => item.id === id)!;
    source.updateSql(id, "SELECT 99");
    tab.lastExecutedSql = fullSql;
    tab.resultInputSql = fullSql;
    tab.resultBaseSql = fullSql;
    tab.resultExecutedSql = fullSql;
    tab.resultExecutionTarget = { connectionId: "c", database: "main" };
    tab.resultEvicted = true;

    await source.flushPendingPersist();

    const saved = savedActive();
    expect(saved.resultSqlContents).toHaveLength(1);
    const body = saved.resultSqlContents![0];
    expect(body).toMatchObject({ length: fullSql.length, ownerTabId: id });
    if (typeof body === "string") throw new Error("Result SQL was not spilled");
    expect(drafts.files.get(body.sqlRecoveryPath) === fullSql).toBe(true);
    expect(saved.resultSqlBindings).toMatchObject({ lastExecutedSql: 0, resultInputSql: 0, resultBaseSql: 0, resultExecutedSql: 0 });
    expect(saved.lastExecutedSql).toBeUndefined();

    const restarted = await restoreWorkspace();
    const restoredTab = restarted.tabs.find((item) => item.id === id)!;
    expect(restoredTab.resultExecutedSql).toBeUndefined();
    expect(restoredTab.sql).toBe("SELECT 99");
    restarted.duplicateTab(id);
    const duplicate = restarted.tabs.find((item) => item.id !== id)!;
    expect(duplicate.resultSqlRecovery?.resultBaseSql).toMatchObject({ ownerTabId: id, sqlRecoveryFingerprint: body.sqlRecoveryFingerprint });
    expect(await restarted.ensureDisplayedResultSql(duplicate.id)).toBe(true);
    expect(duplicate.resultBaseSql === fullSql).toBe(true);
    expect(duplicate.sql).toBe("SELECT 99");
    expect(duplicate.resultEvicted).toBeUndefined();

    const { createTabWindowGroupTransfer, tabWindowTransferEntries } = await import("@/lib/tabs/tabWindowTransfer");
    const [moved] = tabWindowTransferEntries(createTabWindowGroupTransfer([restoredTab], "main")!);
    const movedBody = moved.tab.resultSqlContents?.[0];
    expect(movedBody).toMatchObject({ ownerTabId: id, sqlRecoveryFingerprint: body.sqlRecoveryFingerprint });
    drafts.workspace = { tabs: [moved.tab], activeTabId: id };
    const receiver = await restoreWorkspace();
    expect(await receiver.ensureDisplayedResultSql(id)).toBe(true);
    expect(receiver.tabs[0]?.resultExecutedSql === fullSql).toBe(true);
    expect(receiver.tabs[0]?.sql).toBe("SELECT 99");

    expect(await restarted.ensureDisplayedResultSql(id)).toBe(true);
    expect(restoredTab.resultExecutedSql === fullSql).toBe(true);
    expect(restoredTab.resultBaseSql === fullSql).toBe(true);
    expect(restoredTab.sql).toBe("SELECT 99");

    drafts.files.set(body.sqlRecoveryPath, fullSql.replace("末", "首"));
    drafts.workspace = { tabs: [saved], activeTabId: id };
    const corrupt = await restoreWorkspace();
    expect(await corrupt.ensureDisplayedResultSql(id)).toBe(false);
    expect(corrupt.tabs[0]?.resultExecutedSql).toBeUndefined();
    expect(corrupt.tabs[0]?.sql).toBe("SELECT 99");
  });

  it("keeps full result SQL once inline when a recovery file cannot be written", async () => {
    const source = await restoreWorkspace();
    const id = source.createTab("c", "main", "Query");
    const tab = source.tabs.find((item) => item.id === id)!;
    tab.lastExecutedSql = fullSql;
    tab.resultBaseSql = fullSql;
    tab.resultEvicted = true;
    drafts.write.mockRejectedValueOnce(new Error("Read-only directory"));

    await source.flushPendingPersist();

    expect(savedActive().resultSqlContents).toHaveLength(1);
    expect(savedActive().resultSqlContents?.[0] === fullSql).toBe(true);
    const restarted = await restoreWorkspace();
    expect(restarted.tabs[0]?.lastExecutedSql === fullSql).toBe(true);
    expect(restarted.tabs[0]?.resultBaseSql === fullSql).toBe(true);
  });

  it("rehydrates attached active and closed legacy SQL before clamping selections and saving again", async () => {
    const active = { ...legacyDraft("active"), sqlRecoveryPath: recoveryFile("active") };
    const closed = { ...legacyDraft("closed"), sqlRecoveryPath: recoveryFile("closed") };
    drafts.files.set(active.sqlRecoveryPath, fullSql);
    drafts.files.set(closed.sqlRecoveryPath, fullSql);
    drafts.workspace = { tabs: [active], activeTabId: active.id, closedQueryDrafts: [{ tab: closed }] };

    const store = await restoreWorkspace();

    expect(store.tabs[0].sql.endsWith("--末尾🧪")).toBe(true);
    expect(store.tabs[0].sql).toBe(fullSql);
    expect(store.tabs[0].editorSelection).toEqual(active.editorSelection);
    expect(store.tabs[0].sqlTruncated).toBeUndefined();
    expect(store.reopenClosedTab()).toBe(closed.id);
    expect(store.tabs.find((tab) => tab.id === closed.id)).toMatchObject({ sql: fullSql, editorSelection: closed.editorSelection });
    expect(drafts.toast).not.toHaveBeenCalled();
  });

  it("restores the exact draft from the main compatibility row when the window row has no recovery path", async () => {
    const active = legacyDraft("replica");
    const path = recoveryFile(active.id);
    drafts.files.set(path, fullSql);
    drafts.workspace = { tabs: [active], activeTabId: active.id };
    drafts.compatibility = { tabs: [{ ...active, sqlRecoveryPath: path }], activeTabId: active.id };

    const store = await restoreWorkspace();

    expect(store.tabs[0].sql.endsWith("--末尾🧪")).toBe(true);
    expect(store.tabs[0].editorSelection).toEqual(active.editorSelection);
  });

  it.each(["C:\\unrelated\\active.sql", "C:\\dbx\\open-tab-recovery\\..\\active.sql", recoveryFile("other-tab")])("keeps a preview without opening an unrelated stored path (%s)", async (path) => {
    const active = { ...legacyDraft("active"), sqlRecoveryPath: path };
    drafts.files.set(path, fullSql);
    drafts.workspace = { tabs: [active], activeTabId: active.id };

    const store = await restoreWorkspace();

    expect(store.tabs[0]).toMatchObject({ sql: preview, sqlTruncated: true, editorSelection: { anchor: preview.length, head: preview.length } });
    expect(savedActive()).toMatchObject({ sql: preview, editorSelection: active.editorSelection });
    expect(drafts.read).not.toHaveBeenCalled();
    expect(drafts.toast).toHaveBeenCalledOnce();
  });

  it("does not read a compatibility file for a different tab creation or edit position", async () => {
    const active = legacyDraft("active");
    const path = recoveryFile(active.id);
    drafts.files.set(path, fullSql);
    drafts.workspace = { tabs: [active], activeTabId: active.id };
    drafts.compatibility = { tabs: [{ ...active, createdAt: 789, sqlRecoveryPath: path }], activeTabId: active.id };

    const store = await restoreWorkspace();

    expect(store.tabs[0].sql).toBe(preview);
    expect(drafts.read).not.toHaveBeenCalled();
    expect(drafts.toast).toHaveBeenCalledOnce();
  });

  it.each(["directory", "file"])("keeps the preview if a recovery %s is a symbolic link", async (type) => {
    const active = { ...legacyDraft("active"), sqlRecoveryPath: recoveryFile("active") };
    drafts.files.set(active.sqlRecoveryPath, fullSql);
    drafts.workspace = { tabs: [active], activeTabId: active.id };
    drafts.symlinks.add(type === "file" ? active.sqlRecoveryPath : "C:\\dbx\\open-tab-recovery");

    expect((await restoreWorkspace()).tabs[0].sql).toBe(preview);
    expect(drafts.read).not.toHaveBeenCalled();
    expect(drafts.toast).toHaveBeenCalledOnce();
  });

  it("keeps both legacy references if two versions have the same prefix and length", async () => {
    const first = recoveryFile("active");
    const second = recoveryFile("active-12345678-aaaa-bbbb-cccc-1234567890ab");
    const active = { ...legacyDraft("active"), sqlRecoveryPath: first };
    drafts.files.set(first, fullSql);
    drafts.files.set(second, `${preview}--异稿🧪`);
    drafts.workspace = { tabs: [active], activeTabId: active.id };
    drafts.compatibility = { tabs: [{ ...active, sqlRecoveryPath: second }], activeTabId: active.id };

    const store = await restoreWorkspace();
    expect(store.tabs[0].sql).toBe(preview);
    expect(savedActive().sqlRecoveryPath).toBe(first);
    expect(savedActive(drafts.compatibility).sqlRecoveryPath).toBe(second);
    expect(drafts.toast).toHaveBeenCalledOnce();
    store.$dispose();

    expect((await restoreWorkspace()).tabs[0].sql).toBe(preview);
    expect(drafts.toast).toHaveBeenCalledTimes(2);
  });

  it("restores the full caret on a later restart after a previously missing file appears", async () => {
    const active = { ...legacyDraft("active"), sqlRecoveryPath: recoveryFile("active") };
    drafts.workspace = { tabs: [active], activeTabId: active.id };

    const store = await restoreWorkspace();
    expect(store.tabs[0].sql).toBe(preview);
    expect(drafts.toast).toHaveBeenCalledOnce();
    store.$dispose();
    drafts.files.set(active.sqlRecoveryPath, fullSql);

    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: fullSql, editorSelection: active.editorSelection });
    expect(drafts.toast).toHaveBeenCalledOnce();
  });

  it("writes the full version before either snapshot and reconstructs the exact body and caret", async () => {
    const store = await restoreWorkspace();
    const id = store.createTab("c", "main", "New draft");
    store.updateSql(id, fullSql);
    const caret = { anchor: fullSql.length, head: fullSql.length };
    store.updateEditorSelection(id, caret);
    await store.flushPendingPersist();

    const path = savedActive().sqlRecoveryPath!;
    expect(drafts.files.get(path)).toBe(fullSql);
    expect(savedActive()).toMatchObject({ sql: preview, sqlTruncated: true, sqlRecoveryFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), editorSelection: caret });
    expect(drafts.write.mock.invocationCallOrder.at(-1)).toBeLessThan(drafts.saveWorkspace.mock.invocationCallOrder.at(-1)!);
    expect(drafts.write.mock.invocationCallOrder.at(-1)).toBeLessThan(drafts.saveCompatibility.mock.invocationCallOrder.at(-1)!);
    store.$dispose();
    vi.resetModules();

    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: fullSql, editorSelection: caret });
    expect(drafts.write).toHaveBeenCalledOnce();
    expect(savedActive().sqlRecoveryPath).toBe(path);
  });

  it("rejects a corrupted version with the same prefix and length", async () => {
    const store = await restoreWorkspace();
    const id = store.createTab("c", "main", "New draft");
    store.updateSql(id, fullSql);
    await store.flushPendingPersist();
    const path = savedActive().sqlRecoveryPath!;
    drafts.files.set(path, `${preview}--异稿🧪`);
    store.$dispose();
    vi.resetModules();

    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: preview, sqlTruncated: true });
    expect(drafts.toast).toHaveBeenCalledOnce();
  });

  it("ends the preview before an emoji split by the length limit", async () => {
    const store = await restoreWorkspace();
    const id = store.createTab("c", "main", "New draft");
    const sql = `${preview.slice(1)}🧪--末尾`;
    store.updateSql(id, sql);
    await store.flushPendingPersist();

    expect(savedActive()).toMatchObject({ sql: preview.slice(1), sqlTruncated: true, sqlTruncatedChars: sql.length });
    store.$dispose();
    expect((await restoreWorkspace()).tabs[0].sql).toBe(sql);
  });

  it("keeps complete SQL inline if writing the file fails", async () => {
    const store = await restoreWorkspace();
    const id = store.createTab("c", "main", "New draft");
    store.updateSql(id, fullSql);
    const caret = { anchor: fullSql.length, head: fullSql.length };
    store.updateEditorSelection(id, caret);
    drafts.write.mockRejectedValueOnce(new Error("disk full"));

    await store.flushPendingPersist();

    expect(savedActive()).toMatchObject({ sql: fullSql, editorSelection: caret });
    expect(savedActive().sqlTruncated).toBeUndefined();
    expect(savedActive().sqlRecoveryPath).toBeUndefined();
    expect(drafts.compatibility).toEqual(drafts.workspace);
    store.$dispose();
    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: fullSql, editorSelection: caret });
  });

  it("keeps superseded SQL while any old snapshot references it", async () => {
    const store = await restoreWorkspace();
    const id = store.createTab("c", "main", "New draft");
    store.updateSql(id, fullSql);
    await store.flushPendingPersist();
    const old = savedActive().sqlRecoveryPath!;

    store.updateSql(id, `${preview}--新稿🧪`);
    drafts.saveCompatibility.mockRejectedValueOnce(new Error("snapshot failed"));
    await expect(store.flushPendingPersist()).rejects.toThrow("snapshot failed");
    expect(savedActive(drafts.compatibility).sqlRecoveryPath).toBe(old);
    expect(savedActive().sqlRecoveryPath).not.toBe(old);
    expect(drafts.files.get(old)).toBe(fullSql);
    expect(drafts.remove).not.toHaveBeenCalled();

    const copied = { ...savedActive(drafts.compatibility), sqlRecoveryPath: old.replaceAll("\\", "/") };
    drafts.otherWindows = [{ windowLabel: "dbx-tab-copy", payload: { tabs: [copied], activeTabId: copied.id } }];
    await store.flushPendingPersist();
    expect(drafts.remove).not.toHaveBeenCalled();

    drafts.otherWindows = [];
    await store.flushPendingPersist();
    expect(drafts.remove).toHaveBeenCalledWith(old);
    expect(drafts.files.get(savedActive().sqlRecoveryPath!)).toBe(`${preview}--新稿🧪`);
  });

  it("can use an explicitly matching fingerprint from a handoff without taking over its live window", async () => {
    const source = await restoreWorkspace();
    const id = source.createTab("c", "main", "Draft");
    source.updateSql(id, fullSql);
    await source.flushPendingPersist();
    const stored = { ...savedActive() };
    delete (drafts.workspace!.tabs[0] as SavedOpenTab).sqlRecoveryPath;
    drafts.compatibility = null;
    drafts.handoffs = [handoff(stored)];
    drafts.liveLabels.push(`detached-tab-${id}`);
    source.$dispose();
    vi.resetModules();

    expect((await restoreWorkspace()).tabs[0].sql).toBe(fullSql);
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
  });

  it.each(["original-detached", "other-source", "other-workspace"])("keeps the handoff with its workspace owner (%s)", async (owner) => {
    const tab = { ...legacyDraft("active"), sql: fullSql, sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const source = owner === "other-source" ? "dbx-tab-other" : "main";
    drafts.handoffs = [handoff(tab, source)];
    if (owner === "other-workspace") drafts.otherWindows = [{ windowLabel: "dbx-tab-other", payload: { tabs: [tab], activeTabId: tab.id } }];
    else drafts.liveLabels.push(owner === "original-detached" ? `detached-tab-${tab.id}` : source);

    expect((await restoreWorkspace()).tabs).toHaveLength(0);
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
  });

  it("retires a dead window's handoff only after saving the complete draft and caret", async () => {
    const tab = { ...legacyDraft("active"), sqlRecoveryPath: recoveryFile("active") };
    drafts.handoffs = [handoff(tab)];
    drafts.files.set(tab.sqlRecoveryPath, fullSql);
    drafts.saveCompatibility.mockRejectedValueOnce(new Error("unavailable replica"));

    const store = await restoreWorkspace();
    expect(store.tabs[0]).toMatchObject({ sql: fullSql, editorSelection: tab.editorSelection });
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
    store.$dispose();

    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: fullSql, editorSelection: tab.editorSelection });
    expect(drafts.removeHandoff).toHaveBeenCalledWith(tab.id, { revision: 3, updatedAt: 456, sourceWindowLabel: "main" }, true);
    expect(drafts.saveCompatibility.mock.invocationCallOrder.some((index) => index < drafts.removeHandoff.mock.invocationCallOrder[0])).toBe(true);
  });
});

describe("moving a large draft to another workspace", () => {
  it("checks the full version before accepting a duplicate or making any changes to a conflicting group", async () => {
    const source = await restoreWorkspace();
    const id = source.createTab("c", "main", "Versioned draft");
    source.updateSql(id, fullSql);
    source.updateEditorSelection(id, { anchor: fullSql.length, head: fullSql.length });
    const { createTabWindowGroupTransfer, tabWindowTransferEntries } = await import("@/lib/tabs/tabWindowTransfer");
    const payload = createTabWindowGroupTransfer(source.tabs, "main")!;
    expect(payload.tab.sql).toBe(fullSql);
    source.$dispose();

    const target = await restoreWorkspace();
    expect(target.importTransferredTabs(tabWindowTransferEntries(payload))).toBe(true);
    expect(target.importTransferredTabs(tabWindowTransferEntries(payload))).toBe(true);
    expect(target.tabs).toHaveLength(1);
    expect(target.tabs[0].editorSelection?.head).toBe(fullSql.length);
    target.updateSql(id, `${preview}--新稿🧪`);
    const second = { ...legacyDraft("second"), sql: "select 1", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    expect(target.importTransferredTabs([{ tab: second }, ...tabWindowTransferEntries(payload)])).toBe(false);
    expect(target.tabs).toHaveLength(1);
    expect(target.tabs[0].sql.endsWith("--新稿🧪")).toBe(true);
  });

  it("protects a later edit after a delayed acknowledgement, including when native ownership already moved", async () => {
    const source = await restoreWorkspace();
    const id = source.createTab("c", "main", "Versioned draft");
    source.updateSql(id, fullSql);
    const { createTabWindowGroupTransfer, tabWindowTransferEntries } = await import("@/lib/tabs/tabWindowTransfer");
    const [expected] = tabWindowTransferEntries(createTabWindowGroupTransfer(source.tabs, "main")!);
    const newSql = `${preview}--新稿🧪`;
    source.updateSql(id, newSql);
    source.updateEditorSelection(id, { anchor: newSql.length, head: newSql.length });

    expect(source.detachTabForTransfer(id, expected)).toBeNull();
    expect(source.tabs[0].sql).toBe(newSql);
    expect(source.detachTabPreservingNewerDraft(id, expected)?.id).toBe(id);
    expect(source.tabs[0].id).not.toBe(id);
    expect(source.tabs[0]).toMatchObject({ sql: newSql, editorSelection: { anchor: newSql.length, head: newSql.length } });
    expect(source.tabs[0].txnSessionId).toBeUndefined();
    await source.flushPendingPersist();
    source.$dispose();

    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: newSql, editorSelection: { anchor: newSql.length, head: newSql.length } });
  });

  it("does not take unsaved grid edits out of the source window", async () => {
    const source = await restoreWorkspace();
    const id = source.createTab("c", "main", "Table data", "data");
    source.tabs[0].pendingDataChangeCount = 1;
    const { createTabWindowGroupTransfer } = await import("@/lib/tabs/tabWindowTransfer");
    expect(createTabWindowGroupTransfer(source.tabs, "main")).toBeNull();
    await expect(source.prepareDetachedTab(id)).rejects.toThrow("pending edits");
    expect(source.tabs[0].id).toBe(id);
  });

  it("accepts an identical existing draft only after persisting it and refuses an edited duplicate", async () => {
    const target = await restoreWorkspace();
    const tab = { ...legacyDraft("pending"), sql: fullSql, sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const entries = [{ tab }];
    const claim = vi.fn(async () => true);
    expect(target.importTransferredTabs(entries)).toBe(true);

    expect(await target.receiveTabWindowTransfer([tab.id], () => target.importTransferredTabs(entries), undefined, claim, entries)).toBe(true);
    expect(claim).toHaveBeenCalledOnce();
    expect(drafts.saveWorkspace.mock.invocationCallOrder.at(-1)).toBeLessThan(claim.mock.invocationCallOrder[0]);
    expect(target.tabs).toHaveLength(1);
    target.updateSql(tab.id, `${preview}--异稿🧪`);

    expect(await target.receiveTabWindowTransfer([tab.id], () => target.importTransferredTabs(entries), undefined, claim, entries)).toBe(false);
    expect(claim).toHaveBeenCalledOnce();
    expect(target.tabs[0].sql.endsWith("--异稿🧪")).toBe(true);
  });

  it("does not claim a staged version that changes during a write", async () => {
    const target = await restoreWorkspace();
    const tab = { ...legacyDraft("incoming"), sql: fullSql, sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const other = { ...legacyDraft("sibling"), sql: "select 2", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const entries = [{ tab }, { tab: other }];
    const claim = vi.fn(async () => true);
    const persist = async () => {
      expect(target.isTabWindowTransferPending(tab.id)).toBe(true);
      await target.flushPendingPersist();
      target.updateSql(tab.id, `${preview}--新稿🧪`);
    };

    expect(await target.receiveTabWindowTransfer([tab.id, other.id], () => target.importTransferredTabs(entries), persist, claim, entries)).toBe(false);
    expect(claim).not.toHaveBeenCalled();
    expect(target.tabs).toHaveLength(1);
    expect(target.tabs[0].id).not.toBe(tab.id);
    expect(target.tabs[0].sql.endsWith("--新稿🧪")).toBe(true);
    target.$dispose();
    expect((await restoreWorkspace()).tabs[0].sql.endsWith("--新稿🧪")).toBe(true);
  });
});

describe("saving edits after dedicated detached-window startup", () => {
  async function startDetached(claim?: () => Promise<boolean>) {
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const { loadDetachedTabHandoff } = await import("@/lib/backend/api");
    const store = useQueryStore();
    const accepted = await store.receiveDetachedTabHandoff((await loadDetachedTabHandoff("active"))!, claim);
    return { store, accepted };
  }

  beforeEach(() => {
    vi.stubGlobal("window", { location: { search: "?dbxDetachedTab=active" }, dispatchEvent: vi.fn(), setTimeout, clearTimeout });
    const active = { ...legacyDraft("active"), sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const other = { ...active, id: "other", sql: "select 2;" };
    drafts.handoffs = [handoff(active), handoff(other, "detached-tab-other")];
    drafts.workspace = { tabs: [other], activeTabId: other.id };
    drafts.compatibility = structuredClone(drafts.workspace);
  });

  it("debounces body and caret changes into its own handoff and restores the edited draft after a restart", async () => {
    const { store, accepted } = await startDetached(async () => true);
    expect(accepted).toBe(true);
    const caret = { anchor: fullSql.length - 2, head: fullSql.length };
    store.updateSql("active", fullSql);
    store.updateEditorSelection("active", caret);
    await vi.advanceTimersByTimeAsync(1200);

    const saved = drafts.handoffs.find((record) => record.tabId === "active")!;
    expect(saved.tab.sql.endsWith("--末尾🧪")).toBe(true);
    expect(saved.tab.sql).toBe(fullSql);
    expect(saved.tab.editorSelection).toEqual(caret);
    expect(saved.sourceWindowLabel).toBe("detached-tab-active");
    expect(drafts.handoffs.find((record) => record.tabId === "other")?.tab.sql).toBe("select 2;");
    expect(drafts.saveWorkspace).not.toHaveBeenCalled();
    expect(drafts.saveCompatibility).not.toHaveBeenCalled();

    store.$dispose();
    const reopened = await startDetached();
    expect(reopened.store.tabs[0]).toMatchObject({ sql: fullSql, editorSelection: caret });
  });

  it("stores SQL edits while the database transaction outcome is unknown", async () => {
    const { store } = await startDetached(async () => true);
    store.tabs[0].txnStatus = "unknown";
    store.updateSql("active", "select 1; -- retained while guarded");
    await vi.advanceTimersByTimeAsync(1200);

    expect(drafts.handoffs.find((record) => record.tabId === "active")?.tab.sql).toBe("select 1; -- retained while guarded");
    expect(store.tabs[0].txnStatus).toBe("unknown");
  });

  it("does not overwrite the source handoff when the destination cannot claim the tab", async () => {
    const { store, accepted } = await startDetached(async () => false);
    await vi.advanceTimersByTimeAsync(1200);

    expect(accepted).toBe(false);
    expect(store.tabs).toHaveLength(0);
    expect(drafts.saveHandoff).not.toHaveBeenCalled();
    expect(drafts.handoffs.find((record) => record.tabId === "active")?.tab.sql).toBe("select 1;");
    expect(drafts.saveCompatibility).not.toHaveBeenCalled();
  });

  it("finishes an in-progress autosave before taking the outgoing handoff snapshot", async () => {
    const { store } = await startDetached(async () => true);
    let releaseSave!: () => void;
    drafts.saveHandoff.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseSave = resolve)));
    store.updateSql("active", "select 1; -- autosave");
    await vi.advanceTimersByTimeAsync(300);
    expect(drafts.saveHandoff).toHaveBeenCalledOnce();

    const reservation = store.reserveTabWindowTransfer([store.tabs[0]])!;
    let prepared = false;
    const outgoing = store.prepareDetachedTab("active", {}, reservation).then((record) => {
      prepared = true;
      return record;
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(prepared).toBe(false);
    releaseSave();
    expect((await outgoing).tab.sql).toBe("select 1; -- autosave");
    reservation();
  });

  it("saves the newer source draft when returning is cancelled after its autosave timer fired", async () => {
    const { store } = await startDetached(async () => true);
    const release = store.reserveTabWindowTransfer([store.tabs[0]])!;
    const sql = "select 1; -- edited while awaiting return";
    store.updateSql("active", sql);
    await vi.advanceTimersByTimeAsync(1200);
    expect(drafts.saveHandoff).not.toHaveBeenCalled();

    release();
    await vi.advanceTimersByTimeAsync(1200);

    expect(drafts.handoffs.find((record) => record.tabId === "active")?.tab.sql).toBe(sql);
  });
});

describe("reconciling recovery evidence before persisting", () => {
  it("writes correct SQL again if the already referenced file has been corrupted in the current window", async () => {
    const store = await restoreWorkspace();
    const id = store.createTab("c", "main", "Draft");
    store.updateSql(id, fullSql);
    await store.flushPendingPersist();
    const originalPath = savedActive().sqlRecoveryPath!;
    drafts.files.set(originalPath, `${preview}--错误🧪`);

    await store.flushPendingPersist();

    expect(savedActive().sqlRecoveryPath).not.toBe(originalPath);
    expect(drafts.files.get(savedActive().sqlRecoveryPath!)).toBe(fullSql);
    store.$dispose();
    expect((await restoreWorkspace()).tabs[0].sql).toBe(fullSql);
  });

  it("retains the guard and handoff when main already holds the same draft and the legacy transaction may still be live", async () => {
    const tab = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.workspace = { tabs: [tab], activeTabId: tab.id };
    drafts.handoffs = [{ ...handoff(tab, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];

    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});
    expect(store.tabs).toHaveLength(1);
    expect(store.tabs[0]).toMatchObject({ sql: tab.sql, txnStatus: "unknown" });
    expect(await store.finishWorkspaceClose(close)).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
    const editedSql = "select 1; -- newer main draft";
    store.updateSql(tab.id, editedSql);
    await store.flushPendingPersist();
    store.$dispose();

    for (const restart of [1, 2]) {
      const reopened = await restoreWorkspace();
      expect(reopened.tabs[0], `restart ${restart}`).toMatchObject({ sql: editedSql, txnStatus: "unknown" });
      expect(await reopened.finishWorkspaceClose(close)).toBe(false);
      expect(drafts.handoffs.find((record) => record.tabId === tab.id)?.tab.sql).toBe(tab.sql);
      reopened.$dispose();
    }
  });

  it("recovers a later orphan caret and viewport without reopening the matching workspace draft", async () => {
    const tab = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined, editorSelection: { anchor: 0, head: 0 }, editorViewport: { scrollTop: 0, scrollLeft: 0 } };
    const editorSelection = { anchor: 6, head: 8 };
    const editorViewport = { scrollTop: 36, scrollLeft: 4 };
    drafts.workspace = { tabs: [tab], activeTabId: tab.id };
    drafts.handoffs = [{ ...handoff(tab, "detached-tab-active"), runtime: { editorSelection, editorViewport } }];

    const store = await restoreWorkspace();

    expect(store.tabs).toHaveLength(1);
    expect(store.tabs[0]).toMatchObject({ sql: tab.sql, editorSelection, editorViewport });
    expect(savedActive()).toMatchObject({ sql: tab.sql, editorSelection, editorViewport });
    expect(drafts.removeHandoff).toHaveBeenCalledOnce();
  });

  it("keeps a known newer main-window caret while recovering the same SQL", async () => {
    const tab = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.workspace = { tabs: [tab], activeTabId: tab.id };
    const main = await restoreWorkspace();
    const editorSelection = { anchor: 7, head: 8 };
    const editorViewport = { scrollTop: 40, scrollLeft: 1 };
    main.updateEditorSelection(tab.id, editorSelection);
    main.updateEditorViewport(tab.id, editorViewport);
    await main.flushPendingPersist();
    main.$dispose();
    drafts.handoffs = [{ ...handoff(tab, "detached-tab-active"), runtime: { editorSelection: { anchor: 2, head: 2 }, editorViewport: { scrollTop: 15, scrollLeft: 0 } } }];

    expect((await restoreWorkspace()).tabs[0]).toMatchObject({ sql: tab.sql, editorSelection, editorViewport });
    expect(drafts.removeHandoff).toHaveBeenCalledOnce();
  });

  it("does not attach a stale transaction to a different tab creation that uses the same id", async () => {
    const tab = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.workspace = { tabs: [{ ...tab, createdAt: tab.createdAt! + 1, connectionId: "different-connection" }], activeTabId: tab.id };
    drafts.handoffs = [{ ...handoff(tab, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const store = await restoreWorkspace();
      expect(store.tabs[0]).toMatchObject({ connectionId: "different-connection", sql: tab.sql });
      expect(store.tabs[0].txnStatus).toBeUndefined();
      expect(drafts.restoreOwnership).not.toHaveBeenCalledWith([tab.id], "detached-tab-active");
      expect(drafts.removeHandoff).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it("leaves a newer closed draft closed and retains both bodies", async () => {
    const tab = { ...legacyDraft("closed"), mode: "query" as const, sql: "select 1; -- earlier orphan", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const closed = { ...tab, sql: "select 2; -- newer closed draft" };
    drafts.workspace = { tabs: [], activeTabId: null, closedQueryDrafts: [{ tab: closed }] };
    drafts.handoffs = [handoff(tab, "detached-tab-closed")];

    const store = await restoreWorkspace();

    expect(store.tabs).toHaveLength(0);
    expect(drafts.workspace?.closedQueryDrafts).toMatchObject([{ tab: { id: tab.id, sql: closed.sql } }]);
    expect(drafts.handoffs.find((record) => record.tabId === tab.id)?.tab.sql).toBe(tab.sql);
    expect(store.reopenClosedTab()).toBe(tab.id);
    expect(store.tabs[0].sql).toBe(closed.sql);
  });

  it("keeps the newer workspace draft when native ownership is recovered from a destroyed detached window", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1; -- orphan", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, sql: "select 2; -- newer main", editorSelection: { anchor: 20, head: 23 }, editorSelectionUpdatedAt: 700 };
    const detachedLabel = "detached-tab-active";
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.compatibility = structuredClone(drafts.workspace);
    drafts.handoffs = [handoff(orphan, detachedLabel)];
    drafts.restoreOwnership.mockImplementation(async (ids: string[], recoverFrom?: string) => ({
      blocked: ids.includes(main.id) && recoverFrom !== detachedLabel ? [main.id] : [],
      guarded: [],
      inFlight: [],
      owned: ids.includes(main.id) && recoverFrom === detachedLabel ? [main.id] : [],
    }));

    const store = await restoreWorkspace();

    expect(drafts.restoreOwnership).toHaveBeenNthCalledWith(1, [main.id]);
    expect(drafts.restoreOwnership).toHaveBeenNthCalledWith(2, [main.id], detachedLabel);
    expect(store.tabs).toMatchObject([{ id: main.id, sql: main.sql, editorSelection: main.editorSelection }]);
    expect(savedActive()).toMatchObject({ sql: main.sql, editorSelection: main.editorSelection });
    expect(savedActive(drafts.compatibility)).toMatchObject({ sql: main.sql, editorSelection: main.editorSelection });
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it("keeps both drafts when the same tab moved to a new connection before blocked-then-owned recovery", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1; -- original connection", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, connectionId: "new-connection", sql: "select 2; -- current connection", editorSelection: { anchor: 29, head: 31 }, editorSelectionUpdatedAt: 700 };
    const detachedLabel = "detached-tab-active";
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.compatibility = structuredClone(drafts.workspace);
    drafts.handoffs = [handoff(orphan, detachedLabel)];
    drafts.restoreOwnership.mockImplementation(async (ids: string[], recoverFrom?: string) => ({
      blocked: recoverFrom === detachedLabel ? [] : ids,
      guarded: [],
      inFlight: [],
      owned: recoverFrom === detachedLabel ? ids : [],
    }));

    const store = await restoreWorkspace();

    expect(drafts.restoreOwnership).toHaveBeenNthCalledWith(1, [main.id]);
    expect(drafts.restoreOwnership).toHaveBeenNthCalledWith(2, [main.id], detachedLabel);
    expect.soft(store.tabs).toMatchObject([{ id: main.id, sql: main.sql, connectionId: main.connectionId, editorSelection: main.editorSelection }]);
    expect.soft(savedActive()).toMatchObject({ sql: main.sql, connectionId: main.connectionId, editorSelection: main.editorSelection });
    expect.soft(savedActive(drafts.compatibility)).toMatchObject({ sql: main.sql, connectionId: main.connectionId, editorSelection: main.editorSelection });
    expect(drafts.handoffs[0]?.tab).toMatchObject({ sql: orphan.sql, connectionId: orphan.connectionId });
  });

  it("guards the original connection after the same tab switches to another connection", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, database: "original", sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, connectionId: "new-connection", sql: "select 2;" };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.handoffs = [{ ...handoff(orphan, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];

    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});

    expect.soft(store.tabs[0]).toMatchObject({ sql: main.sql, connectionId: main.connectionId });
    expect.soft(store.tabs[0].txnStatus).toBeUndefined();
    expect.soft(store.hasUnsettledConnectionTransactions(main.connectionId)).toBe(false);
    expect.soft(store.hasUnsettledConnectionTransactions(orphan.connectionId)).toBe(true);
    expect.soft(await store.settleConnectionTransactions(orphan.connectionId, () => true)).toBe(false);
    expect.soft(await store.settleWorkspaceTransactions()).toBe(false);
    expect.soft(await store.finishWorkspaceClose(close)).toBe(false);
    expect.soft(close).not.toHaveBeenCalled();
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it("does not use the newer database for an id-only native transaction guard on main reload", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, database: "original", sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, database: "new-db", sql: "select 2;" };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.handoffs = [{ ...handoff(orphan, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];
    drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [orphan.id], inFlight: [], owned: [orphan.id] });

    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});

    expect.soft(store.tabs[0].txnStatus).toBeUndefined();
    expect.soft(store.hasUnsettledConnectionTransactions(orphan.connectionId, orphan.database)).toBe(true);
    expect.soft(store.hasUnsettledConnectionTransactions(main.connectionId, main.database)).toBe(false);
    expect.soft(await store.finishWorkspaceClose(close)).toBe(false);
    drafts.connectionOpen.mockResolvedValue(false);
    expect.soft(await store.settleWorkspaceTransactions()).toBe(true);
    expect.soft(await store.finishWorkspaceClose(close)).toBe(true);
    expect.soft(close).toHaveBeenCalledOnce();
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it.each<{ runtime: DetachedTabRuntimeState; closedBeforeRestore: boolean; initiallyBlocked: boolean }>([
    { runtime: { autoCommitOpenTransaction: true }, closedBeforeRestore: false, initiallyBlocked: false },
    { runtime: { autoCommitOpenTransaction: true }, closedBeforeRestore: false, initiallyBlocked: true },
    { runtime: { txnSessionId: "original-session", oracleTxnPossiblyDirty: true }, closedBeforeRestore: true, initiallyBlocked: false },
  ])("remembers that the original legacy connection closed (closed before restore: $closedBeforeRestore, initially blocked: $initiallyBlocked)", async ({ runtime, closedBeforeRestore, initiallyBlocked }) => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, connectionId: "new-connection", sql: "select 2;", editorSelection: { anchor: 4, head: 7 } };
    const record = { ...handoff(orphan, "detached-tab-active"), runtime: { ...runtime, editorViewport: { scrollTop: 15, scrollLeft: 0 } } };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.handoffs = [record];
    drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], inFlight: [], owned: [orphan.id] });
    if (initiallyBlocked) drafts.restoreOwnership.mockResolvedValueOnce({ blocked: [orphan.id], guarded: [], inFlight: [], owned: [] });
    const originalConnectionClosed = async (id: string) => id !== orphan.connectionId;
    if (closedBeforeRestore) drafts.connectionOpen.mockImplementation(originalConnectionClosed);
    else drafts.connectionOpen.mockImplementation(async (id: string) => id === orphan.connectionId);

    const store = await restoreWorkspace();

    expect(store.tabs[0]).toMatchObject({ sql: main.sql, connectionId: main.connectionId, editorSelection: main.editorSelection });
    if (!closedBeforeRestore) {
      expect.soft(store.hasUnsettledConnectionTransactions(orphan.connectionId)).toBe(true);
      expect.soft(await store.finishWorkspaceClose(async () => {})).toBe(false);
      expect.soft(drafts.clearHandoffTransaction).not.toHaveBeenCalled();
      expect.soft(drafts.handoffs).toEqual([record]);
      drafts.connectionOpen.mockImplementation(originalConnectionClosed);
    }
    expect(await store.settleConnectionTransactions(orphan.connectionId, () => true)).toBe(true);
    expect.soft(drafts.handoffs).toEqual([{ ...record, runtime: { editorViewport: record.runtime.editorViewport } }]);

    store.$dispose();
    vi.resetModules();
    drafts.connectionOpen.mockResolvedValue(true);
    const restored = await restoreWorkspace();

    expect(restored.tabs[0]).toMatchObject({ sql: main.sql, connectionId: main.connectionId, editorSelection: main.editorSelection });
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
    expect.soft(restored.hasUnsettledConnectionTransactions(orphan.connectionId)).toBe(false);
    expect.soft(await restored.settleConnectionTransactions(orphan.connectionId, () => true)).toBe(true);
    expect.soft(await restored.finishWorkspaceClose(async () => {})).toBe(true);
  });

  it("unblocks close when the only copy of a legacy draft becomes safe to release", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.handoffs = [{ ...handoff(orphan, "detached-tab-active"), runtime: { txnSessionId: "original-session", txnPossiblyDirty: true } }];
    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});

    expect(store.tabs[0]).toMatchObject({ sql: orphan.sql, txnStatus: "unknown" });
    expect(store.tabs[0].txnSessionId).toBeUndefined();
    expect(await store.finishWorkspaceClose(close)).toBe(false);
    drafts.connectionOpen.mockResolvedValue(false);

    expect.soft(await store.finishWorkspaceClose(close)).toBe(true);
    expect.soft(close).toHaveBeenCalledOnce();
    expect.soft(store.tabs[0].txnSessionId).toBeUndefined();
    expect(savedActive().sql).toBe(orphan.sql);
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it("keeps release blocked when the legacy handoff changes during connection readback", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, connectionId: "new-connection", sql: "select 2;" };
    const record = { ...handoff(orphan, "detached-tab-active"), runtime: { txnSessionId: "original-session" } };
    const replacement = { ...record, tab: { ...orphan, database: "different-db", sql: "select 3;" }, runtime: { txnSessionId: "new-session" } };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.handoffs = [record];
    drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], inFlight: [], owned: [orphan.id] });

    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});
    drafts.connectionOpen.mockImplementation(async () => {
      drafts.handoffs = [replacement];
      return false;
    });

    expect(await store.settleConnectionTransactions(orphan.connectionId, () => true)).toBe(false);
    expect(await store.finishWorkspaceClose(close)).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(drafts.clearHandoffTransaction).toHaveBeenCalledWith(record);
    expect(drafts.handoffs).toEqual([replacement]);
    expect(savedActive()).toMatchObject({ sql: main.sql, connectionId: main.connectionId });
  });

  it.each([false, true])("keeps an ambiguous native guard if a second possible connection is still open (initially blocked: %s)", async (initiallyBlocked) => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, connectionId: "new-connection", sql: "select 2;", editorSelection: { anchor: 4, head: 7 } };
    const record = { ...handoff(orphan, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true, editorViewport: { scrollTop: 15, scrollLeft: 0 } } };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.handoffs = [record];
    drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [orphan.id], inFlight: [], owned: [orphan.id] });
    if (initiallyBlocked) drafts.restoreOwnership.mockResolvedValueOnce({ blocked: [orphan.id], guarded: [], inFlight: [], owned: [] });
    drafts.connectionOpen.mockImplementation(async (id: string) => id === main.connectionId);

    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});

    expect(savedActive()).toMatchObject({ sql: main.sql, connectionId: main.connectionId, editorSelection: main.editorSelection });
    expect(store.tabs[0].txnStatus).toBeUndefined();
    expect(store.hasUnsettledConnectionTransactions(orphan.connectionId)).toBe(false);
    expect(store.hasUnsettledConnectionTransactions(main.connectionId)).toBe(false);
    expect(drafts.handoffs).toEqual([{ ...record, runtime: { editorViewport: record.runtime.editorViewport } }]);
    expect.soft(store.hasUnsettledConnectionTransactions(main.connectionId, undefined, { includeUnbound: true })).toBe(true);
    expect.soft(await store.settleConnectionTransactions(main.connectionId, () => true)).toBe(false);
    expect.soft(await store.finishWorkspaceClose(close)).toBe(false);
    expect.soft(close).not.toHaveBeenCalled();

    if (initiallyBlocked) drafts.connectionOpen.mockResolvedValue(false);
    else drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], inFlight: [], owned: [orphan.id] });
    expect(await store.settleWorkspaceTransactions()).toBe(true);
    expect(await store.finishWorkspaceClose(close)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it("keeps a foreign-owned closed draft unavailable until native ownership moves to main", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1; -- orphan", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, sql: "select 2; -- newer closed" };
    const detachedLabel = "detached-tab-active";
    drafts.workspace = { tabs: [], activeTabId: null, closedQueryDrafts: [{ tab: main }] };
    drafts.handoffs = [handoff(orphan, detachedLabel)];
    drafts.liveLabels = ["main", detachedLabel];
    drafts.restoreOwnership.mockResolvedValue({ blocked: [main.id], guarded: [], owned: [], inFlight: [] });

    const store = await restoreWorkspace();
    expect(store.tabs).toHaveLength(0);
    expect(store.reopenClosedTab()).toBeNull();
    expect(drafts.workspace?.ownershipBlockedDrafts).toMatchObject([{ tab: { id: main.id, sql: main.sql }, closed: {} }]);
    expect(drafts.restoreOwnership).not.toHaveBeenCalledWith([main.id], detachedLabel);

    drafts.liveLabels = ["main"];
    // Ownership can be denied even after the frontend's window list has changed.
    drafts.restoreOwnership.mockResolvedValueOnce({ blocked: [], guarded: [], owned: [], inFlight: [] });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await store.recoverLostDetachedTab(main.id);
    } finally {
      warning.mockRestore();
    }
    expect(store.reopenClosedTab()).toBeNull();
    expect(drafts.compatibility?.ownershipBlockedDrafts).toMatchObject([{ tab: { sql: main.sql }, closed: {} }]);

    drafts.restoreOwnership.mockResolvedValueOnce({ blocked: [], guarded: [], owned: [main.id], inFlight: [] });
    await store.recoverLostDetachedTab(main.id);
    expect(store.tabs).toHaveLength(0);
    expect(drafts.workspace?.closedQueryDrafts).toMatchObject([{ tab: { id: main.id, sql: main.sql } }]);
    expect(drafts.workspace?.ownershipBlockedDrafts).toBeUndefined();
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
    expect(store.reopenClosedTab()).toBe(main.id);
  });

  it("keeps a suspended main draft inactive after a native restart while another workspace has the same id", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1; -- orphan", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, sql: "select 2; -- suspended main" };
    drafts.workspace = { tabs: [], activeTabId: null, ownershipBlockedDrafts: [{ tab: main }] };
    drafts.handoffs = [handoff(orphan, "detached-tab-active")];
    drafts.otherWindows = [{ windowLabel: "dbx-tab-other", payload: { tabs: [orphan], activeTabId: orphan.id } }];

    const store = await restoreWorkspace();
    expect(store.tabs).toHaveLength(0);
    expect(drafts.workspace?.ownershipBlockedDrafts).toMatchObject([{ tab: { sql: main.sql } }]);
    drafts.otherWindows = [];
    await store.recoverLostDetachedTab(main.id);
    expect(store.tabs).toMatchObject([{ id: main.id, sql: main.sql }]);
    expect(savedActive().sql).toBe(main.sql);
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it("clears the ordinary staged workspace copy when native ownership was never granted", async () => {
    const staged = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1; -- staged only", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.workspace = { tabs: [staged], activeTabId: staged.id };
    drafts.restoreOwnership.mockResolvedValue({ blocked: [staged.id], guarded: [], owned: [], inFlight: [] });

    const store = await restoreWorkspace();
    expect(store.tabs).toHaveLength(0);
    expect(drafts.workspace?.tabs).toEqual([]);
    expect(drafts.workspace?.ownershipBlockedDrafts).toBeUndefined();
    expect(drafts.compatibility?.tabs).toEqual([]);
  });

  it("keeps an unresolved orphan guard on the original database instead of the newer editor target", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, database: "original", sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, database: "other", sql: "select 2;" };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.handoffs = [{ ...handoff(orphan, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];

    const store = await restoreWorkspace();

    expect(store.tabs[0]).toMatchObject({ database: main.database, sql: main.sql });
    expect(store.tabs[0].txnStatus).toBeUndefined();
    expect(store.hasUnsettledConnectionTransactions(orphan.connectionId, orphan.database)).toBe(true);
    expect(store.hasUnsettledConnectionTransactions(orphan.connectionId, main.database)).toBe(false);
    expect(await store.settleConnectionTransactions(orphan.connectionId, () => true, orphan.database)).toBe(false);
    expect(await store.settleConnectionTransactions(main.connectionId, () => true, main.database)).toBe(true);
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
  });

  it("keeps an unresolved orphan guard after normal closed history eviction", async () => {
    const orphan = { ...legacyDraft("closed"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.workspace = { tabs: [], activeTabId: null, closedQueryDrafts: [{ tab: orphan }] };
    drafts.handoffs = [{ ...handoff(orphan, "detached-tab-closed"), runtime: { autoCommitOpenTransaction: true } }];
    const store = await restoreWorkspace();
    expect(store.hasUnsettledConnectionTransactions(orphan.connectionId, orphan.database)).toBe(true);

    for (let i = 0; i < 30; i++) {
      const id = store.createTab(orphan.connectionId, `db-${i}`, `Draft ${i}`, "query", undefined, `select ${i};`);
      store.closeTab(id, { force: true });
    }
    expect(store.closedTabsHistory.some(({ tab }) => tab.id === orphan.id)).toBe(false);
    expect(store.hasUnsettledConnectionTransactions(orphan.connectionId, orphan.database)).toBe(true);
    const closeWindow = vi.fn(async () => {});
    expect(await store.finishWorkspaceClose(closeWindow)).toBe(false);
    expect(closeWindow).not.toHaveBeenCalled();
    expect(drafts.removeHandoff).not.toHaveBeenCalled();

    drafts.connectionOpen.mockResolvedValue(false);
    expect(await store.finishWorkspaceClose(closeWindow)).toBe(true);
    expect(drafts.connectionOpen).toHaveBeenCalledWith(orphan.connectionId);
    expect(closeWindow).toHaveBeenCalledOnce();
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
  });

  it("only retires an orphan if both writes actually contain its body", async () => {
    const orphan = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...orphan, sql: "select 2;" };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    const store = await restoreWorkspace();
    drafts.handoffs = [handoff(orphan, "detached-tab-active")];
    drafts.saveWorkspace.mockImplementationOnce(async (payload: OpenTabsStatePayload) => {
      drafts.workspace = JSON.parse(JSON.stringify(payload));
      store.updateSql(main.id, orphan.sql);
    });

    await store.recoverLostDetachedTab(main.id);

    expect(store.tabs[0].sql).toBe(orphan.sql);
    expect(savedActive().sql).toBe(main.sql);
    expect(savedActive(drafts.compatibility).sql).toBe(main.sql);
    expect(drafts.handoffs[0]?.tab.sql).toBe(orphan.sql);
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
  });

  it("queues a window-lost event until the main workspace has restored its other tabs", async () => {
    const tab = { ...legacyDraft("orphan"), mode: "query" as const, sql: "select 1; -- orphan", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const main = { ...tab, id: "existing", sql: "select 2; -- preexisting workspace" };
    drafts.workspace = { tabs: [main], activeTabId: main.id };
    drafts.compatibility = structuredClone(drafts.workspace);
    drafts.handoffs = [handoff(tab, "detached-tab-orphan")];
    setActivePinia(createPinia());
    const { useQueryStore } = await import("@/stores/queryStore");
    const store = useQueryStore();

    await store.recoverLostDetachedTab(tab.id);

    expect(drafts.saveWorkspace).not.toHaveBeenCalled();
    expect(drafts.saveCompatibility).not.toHaveBeenCalled();
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
    await store.initOpenTabs();
    expect(store.tabs.map((current) => current.sql)).toEqual([main.sql, tab.sql]);
    expect(drafts.workspace?.tabs).toEqual(expect.arrayContaining([expect.objectContaining({ sql: main.sql }), expect.objectContaining({ sql: tab.sql })]));
    expect(drafts.removeHandoff).toHaveBeenCalledOnce();
  });

  it("keeps a window-lost handoff through a failed workspace write and retires it after a retry", async () => {
    const store = await restoreWorkspace();
    const tab = { ...legacyDraft("orphan"), mode: "query" as const, sql: "select 1; -- still available", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.handoffs = [handoff(tab, "detached-tab-orphan")];
    drafts.saveCompatibility.mockRejectedValueOnce(new Error("write failed"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await store.recoverLostDetachedTab(tab.id);
      expect(drafts.removeHandoff).not.toHaveBeenCalled();
      expect(drafts.handoffs[0]?.tab.sql).toBe(tab.sql);
      await store.recoverLostDetachedTab(tab.id);
      expect(savedActive(drafts.compatibility).sql).toBe(tab.sql);
      expect(drafts.removeHandoff).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
    }
  });

  it("honors native confirmation that the transaction ended even when the matching legacy handoff says it was open", async () => {
    const tab = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    drafts.workspace = { tabs: [tab], activeTabId: tab.id };
    drafts.handoffs = [{ ...handoff(tab, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];
    drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], owned: [tab.id], inFlight: [] });

    const store = await restoreWorkspace();
    const close = vi.fn(async () => {});
    expect(store.tabs[0].txnStatus).toBeUndefined();
    expect(await store.finishWorkspaceClose(close)).toBe(true);
    expect(drafts.removeHandoff).toHaveBeenCalledOnce();
  });

  it("clears the inherited guard when native settlement is confirmed and still retains the divergent text", async () => {
    const tab = { ...legacyDraft("active"), mode: "query" as const, sql: "select 1;", sqlTruncated: undefined, sqlTruncatedChars: undefined };
    const newerSql = "select 2; -- newer main draft";
    drafts.workspace = { tabs: [{ ...tab, sql: newerSql }], activeTabId: tab.id };
    drafts.handoffs = [{ ...handoff(tab, "detached-tab-active"), runtime: { autoCommitOpenTransaction: true } }];
    const store = await restoreWorkspace();
    expect(store.tabs[0].txnStatus).toBe("unknown");

    drafts.restoreOwnership.mockResolvedValue({ blocked: [], guarded: [], owned: [tab.id], inFlight: [] });
    await store.recoverLostDetachedTab(tab.id);

    expect(store.tabs[0].txnStatus).toBeUndefined();
    expect(store.tabs[0].sql).toBe(newerSql);
    expect(drafts.handoffs[0]?.tab.sql).toBe(tab.sql);
    expect(drafts.removeHandoff).not.toHaveBeenCalled();
  });
});
