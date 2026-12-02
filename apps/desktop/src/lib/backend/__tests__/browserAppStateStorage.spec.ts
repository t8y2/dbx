import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";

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

  it("keeps last-write behavior for equal fallback revisions, including legacy revision zero", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("navigator", {});
    installSharedLocalStorage();
    const api = await import("@/lib/backend/browserAppStateStorage");
    await api.saveBrowserAppStateIfNewer("document", { bookmarks: [2] } as { updatedAt?: number });
    await api.saveBrowserAppStateIfNewer("document", { bookmarks: [] } as { updatedAt?: number });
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
