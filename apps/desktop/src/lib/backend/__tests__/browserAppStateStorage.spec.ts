import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBDatabase, IDBFactory } from "fake-indexeddb";

function installIndexedDb(transactionOutcome: "complete" | "abort", capturedPuts?: unknown[]) {
  const transaction: Record<string, any> = {
    error: null,
    oncomplete: null,
    onabort: null,
    onerror: null,
  };
  const store = {
    put(value: unknown, key: IDBValidKey) {
      capturedPuts?.push(value);
      const request: Record<string, any> = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        request.result = key;
        request.onsuccess?.();
        queueMicrotask(() => {
          if (transactionOutcome === "complete") {
            transaction.oncomplete?.();
          } else {
            transaction.error = new Error("transaction aborted");
            transaction.onabort?.();
          }
        });
      });
      return request as IDBRequest<IDBValidKey>;
    },
  };
  transaction.objectStore = () => store;
  const database = {
    transaction: () => transaction as IDBTransaction,
  };
  const indexedDB = {
    open() {
      const request: Record<string, any> = { result: database, error: null, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null };
      queueMicrotask(() => request.onsuccess?.());
      return request as IDBOpenDBRequest;
    },
  };
  vi.stubGlobal("indexedDB", indexedDB);
}

function installLocalStorage(setItem: (key: string, value: string) => void) {
  vi.stubGlobal("localStorage", {
    getItem: vi.fn(() => null),
    setItem: vi.fn(setItem),
    removeItem: vi.fn(),
  });
}

function installSharedLocalStorage() {
  const entries = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  return entries;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("saveBrowserAppState", () => {
  it.each(["legacy", "revision-only", "revisioned"])("keeps an IndexedDB clear over an equal-revision %s fallback after reopening", async (format) => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    const entries = installSharedLocalStorage();
    const fallbackWindow = await import("@/lib/backend/browserAppStateStorage");
    const older = { updatedAt: 20, bookmarks: [2] };
    if (format === "legacy") await fallbackWindow.saveBrowserAppState("document", older);
    else if (format === "revision-only") entries.set("dbx-app-state-versioned:document:20", JSON.stringify(older));
    else await fallbackWindow.saveBrowserAppStateIfNewer("document", older);
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.resetModules();
    const indexedWindow = await import("@/lib/backend/browserAppStateStorage");
    const clear = { updatedAt: 20, bookmarks: [] };
    await indexedWindow.saveBrowserAppStateIfNewer("document", clear);
    vi.resetModules();
    const reopened = await import("@/lib/backend/browserAppStateStorage");
    expect(await reopened.loadBrowserAppState("document")).toEqual(clear);
    await reopened.saveBrowserAppStateIfNewer("document", older);
    expect(await reopened.loadBrowserAppState("document")).toEqual(clear);
    const added = { updatedAt: 21, bookmarks: [3] };
    await reopened.saveBrowserAppStateIfNewer("document", added);
    expect(await reopened.loadBrowserAppState("document")).toEqual(added);
  });

  it.each(["legacy", "revision-only", "revisioned"])("keeps an equal-revision %s fallback clear after IndexedDB recovery", async (format) => {
    const indexedDB = new IDBFactory();
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("navigator", {});
    const entries = installSharedLocalStorage();
    const indexedWindow = await import("@/lib/backend/browserAppStateStorage");
    const older = { updatedAt: 20, bookmarks: [2] };
    await indexedWindow.saveBrowserAppStateIfNewer("document", older);
    vi.stubGlobal("indexedDB", undefined);
    vi.resetModules();
    const fallbackWindow = await import("@/lib/backend/browserAppStateStorage");
    const clear = { updatedAt: 20, bookmarks: [] };
    if (format === "legacy") await fallbackWindow.saveBrowserAppState("document", clear);
    else if (format === "revision-only") entries.set("dbx-app-state-versioned:document:20", JSON.stringify(clear));
    else await fallbackWindow.saveBrowserAppStateIfNewer("document", clear);
    vi.stubGlobal("indexedDB", indexedDB);
    vi.resetModules();
    const reopened = await import("@/lib/backend/browserAppStateStorage");
    expect(await reopened.loadBrowserAppState("document")).toEqual(clear);
    await reopened.saveBrowserAppStateIfNewer("document", older);
    expect(await reopened.loadBrowserAppState("document")).toEqual(clear);
    const added = { updatedAt: 21, bookmarks: [3] };
    await reopened.saveBrowserAppStateIfNewer("document", added);
    expect(await reopened.loadBrowserAppState("document")).toEqual(added);
  });

  it.each([
    ["IndexedDB", "clear-first"],
    ["IndexedDB", "clear-last"],
    ["localStorage", "clear-first"],
    ["localStorage", "clear-last"],
  ])("retains equal-revision clears across competing %s windows (%s)", async (backend, order) => {
    vi.stubGlobal("indexedDB", backend === "IndexedDB" ? new IDBFactory() : undefined);
    vi.stubGlobal("navigator", {});
    const entries = installSharedLocalStorage();
    const firstWindow = await import("@/lib/backend/browserAppStateStorage");
    vi.resetModules();
    const secondWindow = await import("@/lib/backend/browserAppStateStorage");
    const clear = { updatedAt: 20, bookmarks: [] };
    const older = { updatedAt: 20, bookmarks: [2] };
    await Promise.all([firstWindow.saveBrowserAppStateIfNewer("document", order === "clear-first" ? clear : older), secondWindow.saveBrowserAppStateIfNewer("document", order === "clear-first" ? older : clear)]);
    vi.resetModules();
    const reopened = await import("@/lib/backend/browserAppStateStorage");
    expect(await reopened.loadBrowserAppState("document")).toEqual(clear);
    const added = { updatedAt: 21, bookmarks: [3] };
    await reopened.saveBrowserAppStateIfNewer("document", added);
    expect(await reopened.loadBrowserAppState("document")).toEqual(added);
    if (backend === "localStorage") expect(entries.size).toBe(1);
  });

  it.each(["dbx-app-state:document", "dbx-app-state-versioned:document:20"])("preserves an equal-revision clear from the older key format %s", async (key) => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    const entries = installSharedLocalStorage();
    const clear = { updatedAt: 20, bookmarks: [] };
    entries.set(key, JSON.stringify(clear));
    const api = await import("@/lib/backend/browserAppStateStorage");
    await api.saveBrowserAppStateIfNewer("document", { updatedAt: 20, bookmarks: [2] });
    vi.resetModules();
    const reopened = await import("@/lib/backend/browserAppStateStorage");
    expect(await reopened.loadBrowserAppState("document")).toEqual(clear);
  });

  it.each(["newer-first", "older-first"])("retains an explicit clear across concurrent fallback windows (%s)", async (order) => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    installSharedLocalStorage();
    const firstWindow = await import("@/lib/backend/browserAppStateStorage");
    await firstWindow.saveBrowserAppState("document", { updatedAt: 1, bookmarks: [1] });
    vi.resetModules();
    const secondWindow = await import("@/lib/backend/browserAppStateStorage");
    const latest = { updatedAt: 20, bookmarks: [] };
    const older = { updatedAt: 10, bookmarks: [2] };
    await Promise.all([firstWindow.saveBrowserAppStateIfNewer("document", order === "newer-first" ? latest : older), secondWindow.saveBrowserAppStateIfNewer("document", order === "newer-first" ? older : latest)]);
    vi.resetModules();
    const reopened = await import("@/lib/backend/browserAppStateStorage");
    expect(await reopened.loadBrowserAppState("document")).toEqual(latest);
  });

  it("preserves newer legacy records and keeps fallback document keys separate", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    installSharedLocalStorage();
    const api = await import("@/lib/backend/browserAppStateStorage");
    const legacy = { updatedAt: 30, bookmarks: [] };
    await api.saveBrowserAppState("document", legacy);
    await api.saveBrowserAppStateIfNewer("document", { updatedAt: 20, bookmarks: [1] });
    await api.saveBrowserAppStateIfNewer("document:40", { updatedAt: 50, bookmarks: [2] });
    await api.saveBrowserAppStateIfNewer("document%3A40", { updatedAt: 60, bookmarks: [3] });
    expect(await api.loadBrowserAppState("document")).toEqual(legacy);
    expect(await api.loadBrowserAppState("document:40")).toEqual({ updatedAt: 50, bookmarks: [2] });
    expect(await api.loadBrowserAppState("document%3A40")).toEqual({ updatedAt: 60, bookmarks: [3] });
  });

  it("prunes older fallback revisions only after publishing a new one", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    const entries = installSharedLocalStorage();
    const api = await import("@/lib/backend/browserAppStateStorage");
    for (let updatedAt = 1; updatedAt <= 20; updatedAt++) {
      await api.saveBrowserAppStateIfNewer("document", { updatedAt });
    }
    expect(entries.size).toBe(1);
    // A delayed older window may publish after cleanup; it cannot replace 20.
    vi.resetModules();
    const otherWindow = await import("@/lib/backend/browserAppStateStorage");
    await otherWindow.saveBrowserAppStateIfNewer("document", { updatedAt: 10 });
    expect(await api.loadBrowserAppState("document")).toEqual({ updatedAt: 20 });
    await api.saveBrowserAppStateIfNewer("document", { updatedAt: 21 });
    expect(entries.size).toBe(1);
    expect(await otherWindow.loadBrowserAppState("document")).toEqual({ updatedAt: 21 });
  });

  it("preserves the previous fallback record when a newer write exceeds quota", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    const entries = installSharedLocalStorage();
    const api = await import("@/lib/backend/browserAppStateStorage");
    const previous = { updatedAt: 10, bookmarks: [2] };
    await api.saveBrowserAppStateIfNewer("document", previous);
    const snapshot = new Map(entries);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    await expect(api.saveBrowserAppStateIfNewer("document", { updatedAt: 20, bookmarks: [] })).rejects.toThrow("Failed to persist browser app state: document");
    expect(entries).toEqual(snapshot);
    expect(await api.loadBrowserAppState("document")).toEqual(previous);
  });

  it.each(["legacy", "revisioned"])("retains a %s fallback clear when IndexedDB becomes available again", async (format) => {
    const indexedDB = new IDBFactory();
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("navigator", {});
    installSharedLocalStorage();
    const originalWindow = await import("@/lib/backend/browserAppStateStorage");
    await originalWindow.saveBrowserAppStateIfNewer("document", { updatedAt: 5, bookmarks: [1] });
    vi.stubGlobal("indexedDB", undefined);
    vi.resetModules();
    const fallbackWindow = await import("@/lib/backend/browserAppStateStorage");
    const clear = { updatedAt: 20, bookmarks: [] };
    if (format === "legacy") await fallbackWindow.saveBrowserAppState("document", clear);
    else await fallbackWindow.saveBrowserAppStateIfNewer("document", clear);
    vi.stubGlobal("indexedDB", indexedDB);
    vi.resetModules();
    const recoveredWindow = await import("@/lib/backend/browserAppStateStorage");
    expect(await recoveredWindow.loadBrowserAppState("document")).toEqual(clear);
    await recoveredWindow.saveBrowserAppStateIfNewer("document", { updatedAt: 10, bookmarks: [2] });
    expect(await recoveredWindow.loadBrowserAppState("document")).toEqual(clear);
    await recoveredWindow.saveBrowserAppStateIfNewer("document", { updatedAt: 30, bookmarks: [3] });
    expect(await recoveredWindow.loadBrowserAppState("document")).toEqual({ updatedAt: 30, bookmarks: [3] });
  });

  it("retains explicit fallback clears at legacy revision zero", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    installSharedLocalStorage();
    const api = await import("@/lib/backend/browserAppStateStorage");
    await api.saveBrowserAppStateIfNewer("document", { bookmarks: [2] } as { updatedAt?: number });
    await api.saveBrowserAppStateIfNewer("document", { bookmarks: [] } as { updatedAt?: number });
    await api.saveBrowserAppStateIfNewer("document", { bookmarks: [2] } as { updatedAt?: number });
    expect(await api.loadBrowserAppState("document")).toEqual({ bookmarks: [] });
  });

  it("atomically retains newer document records across competing window writes", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    installLocalStorage(() => undefined);
    const { loadBrowserAppState, saveBrowserAppStateIfNewer } = await import("@/lib/backend/browserAppStateStorage");
    const latest = { updatedAt: 20, bookmarks: [] };
    await Promise.all([saveBrowserAppStateIfNewer("document", latest), saveBrowserAppStateIfNewer("document", { updatedAt: 10 })]);
    expect(await loadBrowserAppState("document")).toEqual(latest);
  });

  it("retains a newer localStorage document when IndexedDB is unavailable", async () => {
    vi.stubGlobal("indexedDB", undefined);
    installSharedLocalStorage();
    const { loadBrowserAppState, saveBrowserAppStateIfNewer } = await import("@/lib/backend/browserAppStateStorage");
    await saveBrowserAppStateIfNewer("document", { updatedAt: 20 });
    await saveBrowserAppStateIfNewer("document", { updatedAt: 10 });
    expect(await loadBrowserAppState("document")).toEqual({ updatedAt: 20 });
  });
  it("waits for transaction commit and falls back after an IndexedDB abort", async () => {
    installIndexedDb("abort");
    installLocalStorage(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { saveBrowserAppState } = await import("@/lib/backend/browserAppStateStorage");

    await expect(saveBrowserAppState("transfer_task_library", { version: 1 })).resolves.toBeUndefined();

    expect(globalThis.localStorage.setItem).toHaveBeenCalledWith("dbx-app-state:transfer_task_library", JSON.stringify({ version: 1 }));
  });

  it("normalizes reactive proxies so IndexedDB structured clone cannot reject the put", async () => {
    const captured: unknown[] = [];
    installIndexedDb("complete", captured);
    installLocalStorage(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { saveBrowserAppState } = await import("@/lib/backend/browserAppStateStorage");

    // Vue reactive objects are proxies; structured clone (IndexedDB's put
    // serialization) rejects them wholesale with a DataCloneError.
    const reactiveSelection = new Proxy({ anchor: 3, head: 7 }, {});
    expect(() => structuredClone(reactiveSelection)).toThrow();

    await expect(
      saveBrowserAppState("open_tabs", {
        tabs: [{ id: "t1", sql: "SELECT 1", editorSelection: reactiveSelection, untouched: undefined }],
      }),
    ).resolves.toBeUndefined();

    expect(captured).toHaveLength(1);
    // The stored value must itself be structured-cloneable.
    expect(() => structuredClone(captured[0])).not.toThrow();
    const storedTabs = (captured[0] as { tabs: Array<Record<string, unknown>> }).tabs;
    expect(storedTabs[0].editorSelection).toEqual({ anchor: 3, head: 7 });
    // Undefined fields drop out, matching the localStorage fallback's JSON
    // representation exactly.
    expect("untouched" in storedTabs[0]).toBe(false);
    // A successful IndexedDB write clears any stale fallback copy instead of
    // leaving an older localStorage value that a future load could resurrect.
    expect(globalThis.localStorage.removeItem).toHaveBeenCalledWith("dbx-app-state:open_tabs");
    expect(globalThis.localStorage.setItem).not.toHaveBeenCalled();
  });

  it("throws when localStorage quota prevents the fallback write", async () => {
    vi.stubGlobal("indexedDB", undefined);
    installLocalStorage(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { saveBrowserAppState } = await import("@/lib/backend/browserAppStateStorage");

    await expect(saveBrowserAppState("transfer_task_library", { version: 1 })).rejects.toThrow("Failed to persist browser app state: transfer_task_library");
  });

  it("throws when both IndexedDB and localStorage fail", async () => {
    installIndexedDb("abort");
    installLocalStorage(() => {
      throw new Error("storage disabled");
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { saveBrowserAppState } = await import("@/lib/backend/browserAppStateStorage");

    await expect(saveBrowserAppState("transfer_task_library", { version: 1 })).rejects.toThrow("Failed to persist browser app state: transfer_task_library");
  });
});

it("keeps concurrent updates to different saved SQL files from separate browser tabs", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  installLocalStorage(() => undefined);
  const { createSavedSqlEditorFoldSnapshot, createSavedSqlEditorPosition } = await import("@/lib/app/savedSqlEditorPosition");
  const windowA = await import("@/lib/backend/http");
  vi.resetModules();
  const windowB = await import("@/lib/backend/http");
  const sql = "SELECT\n  1;";
  const folds = createSavedSqlEditorFoldSnapshot(sql, [{ from: 6, to: 10 }]);
  const a = createSavedSqlEditorPosition({ savedSqlId: "file-a", sql, folds, now: 1 });
  const b = createSavedSqlEditorPosition({ savedSqlId: "file-b", sql, selection: { anchor: 4, head: 4 }, now: 2 });
  expect(await windowA.loadSavedSqlEditorPositions()).toBeNull();
  expect(await windowB.loadSavedSqlEditorPositions()).toBeNull();

  await Promise.all([windowA.saveSavedSqlEditorPositions({ type: "save", position: a }), windowB.saveSavedSqlEditorPositions({ type: "save", position: b })]);
  expect(await windowB.loadSavedSqlEditorPositions()).toEqual([b, a]);
  await windowB.saveSavedSqlEditorPositions({ type: "initialize", positions: [] });
  expect(await windowA.loadSavedSqlEditorPositions()).toEqual([b, a]);
  await windowB.saveSavedSqlEditorPositions({ type: "remove", savedSqlId: b.savedSqlId });
  expect(await windowA.loadSavedSqlEditorPositions()).toEqual([a]);
});

it("restores fallback positions after a failed IndexedDB write and carries them forward on recovery", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const localValues = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => localValues.delete(key),
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const windowA = await import("@/lib/backend/http");
  const { createSavedSqlEditorFoldSnapshot, createSavedSqlEditorPosition } = await import("@/lib/app/savedSqlEditorPosition");
  const sql = "SELECT\n  1;";
  const old = createSavedSqlEditorPosition({ savedSqlId: "file-a", sql, now: 1 });
  const folded = createSavedSqlEditorPosition({ savedSqlId: "file-b", sql, folds: createSavedSqlEditorFoldSnapshot(sql, [{ from: 6, to: 10 }]), now: 2 });
  const recovered = createSavedSqlEditorPosition({ savedSqlId: "file-c", sql, now: 3 });
  await windowA.saveSavedSqlEditorPositions({ type: "save", position: old });

  const transaction = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
    const opened = transaction.apply(this, args);
    if (args[1] === "readwrite") queueMicrotask(() => opened.abort());
    return opened;
  });
  await windowA.saveSavedSqlEditorPositions({ type: "save", position: folded });
  vi.resetModules();
  const windowB = await import("@/lib/backend/http");
  expect(await windowB.loadSavedSqlEditorPositions()).toEqual([folded, old]);

  vi.mocked(IDBDatabase.prototype.transaction).mockRestore();
  await windowB.saveSavedSqlEditorPositions({ type: "save", position: recovered });
  expect(localValues.has("dbx-app-state:saved_sql_editor_positions")).toBe(false);
  expect(await windowA.loadSavedSqlEditorPositions()).toEqual([recovered, folded, old]);
});

it("merges file saves and deletes after IndexedDB is unavailable", async () => {
  const indexedDB = new IDBFactory();
  vi.stubGlobal("indexedDB", indexedDB);
  const fallback = installSharedLocalStorage();
  const firstWindow = await import("@/lib/backend/http");
  const { createSavedSqlEditorFoldSnapshot, createSavedSqlEditorPosition } = await import("@/lib/app/savedSqlEditorPosition");
  const sql = "SELECT\n  1;";
  const folds = createSavedSqlEditorFoldSnapshot(sql, [{ from: 6, to: 10 }]);
  const position = (savedSqlId: string, now: number) => createSavedSqlEditorPosition({ savedSqlId, sql, now, folds, selection: { anchor: now, head: now }, viewport: { scrollTop: now * 10, scrollLeft: now } });

  const a = position("file-a", 1);
  const b = position("file-b", 2);
  const c = position("file-c", 3);
  await firstWindow.saveSavedSqlEditorPositions({ type: "save", position: a });
  await firstWindow.saveSavedSqlEditorPositions({ type: "save", position: position("deleted", 1) });

  vi.stubGlobal("indexedDB", undefined);
  vi.resetModules();
  const recoveringWindow = await import("@/lib/backend/http");
  await recoveringWindow.saveSavedSqlEditorPositions({ type: "save", position: b });
  await recoveringWindow.saveSavedSqlEditorPositions({ type: "remove", savedSqlId: "deleted" });
  expect(await recoveringWindow.loadSavedSqlEditorPositions()).toEqual([b]);

  vi.stubGlobal("indexedDB", indexedDB);
  expect(await recoveringWindow.loadSavedSqlEditorPositions()).toEqual([b, a]);
  await recoveringWindow.saveSavedSqlEditorPositions({ type: "save", position: c });
  expect(await firstWindow.loadSavedSqlEditorPositions()).toEqual([c, b, a]);
  expect(fallback.has("dbx-app-state-updates:saved_sql_editor_positions")).toBe(false);
});

it.each(["reopen", "save as"] as const)("persists secondary selections even when the first active caret stays at zero on %s", async (action) => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  installSharedLocalStorage();
  const api = await import("@/lib/backend/api");
  vi.spyOn(api, "closeClientConnectionSession").mockResolvedValue(true);
  const { createPinia, setActivePinia } = await import("pinia");
  const { useQueryStore } = await import("@/stores/queryStore");
  const positions = await import("@/lib/app/savedSqlEditorPosition");
  const { serializeOpenTabs, restoreOpenTabsPayload } = await import("@/lib/app/openTabsPersistence");
  setActivePinia(createPinia());
  const query = useQueryStore();
  const sql = "SELECT 1;\nSELECT 2;";
  const file = { id: "multi", sql, name: "multi.sql", connectionId: "sqlite", database: "main", createdAt: "", updatedAt: "" };
  await positions.initSavedSqlEditorPositions();
  const tabId = action === "reopen" ? query.openSavedSql(file) : query.createTab("sqlite", "main", "multi", "query", undefined, sql);
  const main = { anchor: 0, head: 0 };
  const selection = { ...main, ranges: [main, { anchor: 19, head: 10 }], mainIndex: 0 };
  query.updateEditorSelection(tabId, selection);
  if (action === "save as") query.linkSavedSql(tabId, file.id);
  // Closing the application can flush the workspace before the separate
  // saved-file position debounce has fired.
  await query.flushPendingPersist();
  expect(await api.loadSavedSqlEditorPositions()).toMatchObject([{ savedSqlId: file.id, selection }]);
  const saved = serializeOpenTabs(query.tabs);
  expect(saved.find((tab) => tab.id === tabId)?.sql).toBe("");
  query.closeTab(tabId, { force: true });

  positions.__resetSavedSqlEditorPositionsForTests();
  await positions.refreshSavedSqlEditorPositions();
  setActivePinia(createPinia());
  const reopened = useQueryStore();
  const restoredTab = restoreOpenTabsPayload({ tabs: saved }).tabs.find((tab) => tab.id === tabId)!;
  reopened.tabs.push(restoredTab);
  reopened.updateEditorSelection(tabId, main);
  expect(reopened.openSavedSql(file)).toBe(tabId);
  expect(reopened.tabs.find((tab) => tab.id === tabId)?.editorSelection).toEqual(selection);
  reopened.closeTab(tabId, { force: true });
  const newTabId = reopened.openSavedSql(file);
  expect(reopened.tabs.find((tab) => tab.id === newTabId)?.editorSelection).toEqual(selection);
});

it("reopens a saved SQL file with folds saved by another window after startup", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  installSharedLocalStorage();
  const firstWindow = await import("@/lib/backend/http");
  vi.resetModules();
  const secondWindow = await import("@/lib/app/savedSqlEditorPosition");
  const { createPinia, setActivePinia } = await import("pinia");
  setActivePinia(createPinia());
  const { useQueryStore } = await import("@/stores/queryStore");
  const query = useQueryStore();
  const sql = "SELECT\n  1;";
  const file = { id: "shared", sql, name: "shared.sql", connectionId: "sqlite", database: "main", createdAt: "", updatedAt: "" };

  await secondWindow.initSavedSqlEditorPositions();
  const staleTabId = query.openSavedSql(file);
  expect(query.tabs.find((tab) => tab.id === staleTabId)?.editorFolds).toBeUndefined();

  const folds = secondWindow.createSavedSqlEditorFoldSnapshot(sql, [{ from: 6, to: 10 }]);
  const position = secondWindow.createSavedSqlEditorPosition({ savedSqlId: file.id, sql, folds });
  await firstWindow.saveSavedSqlEditorPositions({ type: "save", position });

  query.updateEditorSelection(staleTabId, { anchor: 0, head: 0 });
  query.updateEditorViewport(staleTabId, { scrollTop: 0, scrollLeft: 0 });
  query.closeTab(staleTabId, { force: true });
  await secondWindow.refreshSavedSqlEditorPositions();
  const reopenedId = query.openSavedSql(file);
  const reopened = query.tabs.find((tab) => tab.id === reopenedId);
  expect(reopened?.editorFolds).toEqual(folds);
  expect(await firstWindow.loadSavedSqlEditorPositions()).toEqual([position]);
});
