import { safeLocalStorageGet, safeLocalStorageKeys, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";

const DB_NAME = "dbx-app-state";
const DB_VERSION = 1;
const STORE_NAME = "state";
const LOCAL_STORAGE_PREFIX = "dbx-app-state:";
const VERSIONED_LOCAL_STORAGE_PREFIX = "dbx-app-state-versioned:";

function indexedDb(): IDBFactory | undefined {
  return typeof globalThis.indexedDB === "undefined" ? undefined : globalThis.indexedDB;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionToPromise(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

let dbPromise: Promise<IDBDatabase | null> | undefined;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const idb = indexedDb();
  if (!idb) return Promise.resolve(null);

  const opening = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = idb.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (dbPromise !== opening) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          if (dbPromise === opening) dbPromise = undefined;
        };
        db.onclose = () => {
          if (dbPromise === opening) dbPromise = undefined;
        };
        resolve(db);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  dbPromise = opening;
  void opening.then((db) => {
    if (!db && dbPromise === opening) dbPromise = undefined;
  });
  return opening;
}

function fallbackKey(key: string) {
  return `${LOCAL_STORAGE_PREFIX}${key}`;
}

function revision(value: unknown): number {
  const stamp = value && typeof value === "object" && "updatedAt" in value ? value.updatedAt : undefined;
  return typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp >= 0 ? stamp : 0;
}

function isBookmarkClear(value: unknown): boolean {
  return !!value && typeof value === "object" && "bookmarks" in value && Array.isArray(value.bookmarks) && value.bookmarks.length === 0;
}

function compareSnapshots(candidate: unknown, previous: unknown): number {
  // Same-millisecond edits have no reliable order across windows/backends.
  // An explicit clear wins a revision tie; adding marks again advances it.
  return revision(candidate) - revision(previous) || Number(isBookmarkClear(candidate)) - Number(isBookmarkClear(previous));
}

function versionedFallbackPrefix(key: string): string {
  return `${VERSIONED_LOCAL_STORAGE_PREFIX}${encodeURIComponent(key)}:`;
}

function versionedFallbackKeys(key: string): { key: string; updatedAt: number }[] {
  const prefix = versionedFallbackPrefix(key);
  return safeLocalStorageKeys().flatMap((storageKey) => {
    if (!storageKey.startsWith(prefix)) return [];
    // Also read the original revision-only keys written before clear/value
    // slots were separated.
    const suffix = storageKey.slice(prefix.length).replace(/:(?:clear|value)$/, "");
    const updatedAt = Number(suffix);
    return Number.isSafeInteger(updatedAt) && updatedAt >= 0 && String(updatedAt) === suffix ? [{ key: storageKey, updatedAt }] : [];
  });
}

function readLocalState(storageKey: string): unknown | null {
  const raw = safeLocalStorageGet(storageKey);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const transaction = db.transaction(STORE_NAME, mode);
    const request = requestToPromise(run(transaction.objectStore(STORE_NAME)));
    if (mode === "readwrite") {
      const [result] = await Promise.all([request, transactionToPromise(transaction)]);
      return result;
    }
    return await request;
  } catch (error) {
    // Never fully silent: a persistent failure here degrades every save to the
    // localStorage fallback while loads keep preferring the stale IndexedDB
    // snapshot — exactly the workspace-freeze regression this module guards
    // against elsewhere.
    console.warn("[DBX][browserAppStateStorage] IndexedDB operation failed; falling back to localStorage", error);
    return null;
  }
}

export async function loadBrowserAppState(key: string): Promise<unknown | null> {
  const value = await withStore("readonly", (store) => store.get(key));
  const fallback = readLocalState(fallbackKey(key));
  const versions = versionedFallbackKeys(key);
  // A recovered IndexedDB connection or legacy fallback must not hide a newer
  // version written while IndexedDB was unavailable.
  let newest = value ?? fallback;
  if (compareSnapshots(fallback, newest) > 0) newest = fallback;
  for (const entry of versions) {
    const candidate = readLocalState(entry.key);
    if (candidate !== null && revision(candidate) === entry.updatedAt && (newest == null || compareSnapshots(candidate, newest) >= 0)) newest = candidate;
  }
  return newest;
}

/**
 * Values handed to this module frequently come straight out of reactive stores
 * (open tabs carry reactive editor selection/viewport objects, editor settings
 * are store objects). IndexedDB's structured clone rejects Vue reactive
 * proxies with a DataCloneError, which used to silently degrade every save to
 * the localStorage fallback while loadBrowserAppState kept preferring the
 * stale IndexedDB snapshot — freezing workspace persistence in web mode after
 * the first cursor move. JSON round-tripping yields the exact plain
 * representation the fallback already stores (proxies unwrapped, undefined
 * fields dropped), keeping both copies equivalent.
 */
function toStorableValue(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

export async function saveBrowserAppState(key: string, value: unknown): Promise<void> {
  const stored = toStorableValue(value);
  const result = await withStore("readwrite", (store) => store.put(stored, key));
  if (result !== null) {
    // Drop any fallback copy left behind by an earlier failed save: it is now
    // older than the IndexedDB value and must never be resurrected by a future
    // load that cannot reach IndexedDB.
    safeLocalStorageRemove(fallbackKey(key));
    return;
  }
  if (safeLocalStorageSet(fallbackKey(key), JSON.stringify(stored))) return;
  throw new Error(`Failed to persist browser app state: ${key}`);
}

type ReconcileBrowserState = (stored: unknown, legacyFallback: unknown, pending: unknown[]) => unknown;

function pendingUpdatesKey(key: string): string {
  return `dbx-app-state-updates:${key}`;
}

function readPendingUpdates(key: string): Map<string, unknown> {
  const value = readLocalState(pendingUpdatesKey(key));
  if (!Array.isArray(value)) return new Map();
  return new Map(value.filter((entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string"));
}

async function withBrowserStateLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request(fallbackKey(key), operation);
  return operation();
}

export async function loadUpdatedBrowserAppState(key: string, reconcile: ReconcileBrowserState): Promise<unknown | null> {
  return withBrowserStateLock(key, async () => {
    const stored = await withStore("readonly", (store) => store.get(key));
    return reconcile(stored, readLocalState(fallbackKey(key)), [...readPendingUpdates(key).values()]);
  });
}

export async function updateBrowserAppState(key: string, updateKey: string, update: unknown, reconcile: ReconcileBrowserState): Promise<void> {
  await withBrowserStateLock(key, async () => {
    const legacy = readLocalState(fallbackKey(key));
    const pending = readPendingUpdates(key);
    pending.delete(updateKey);
    pending.set(updateKey, update);
    const updates = [...pending.values()];
    let updateFailure: { error: unknown } | undefined;
    try {
      const db = await openDb();
      if (db) {
        const transaction = db.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(key);
        const complete = transactionToPromise(transaction);
        request.onsuccess = () => {
          let value: unknown;
          try {
            value = toStorableValue(reconcile(request.result ?? null, legacy, updates));
          } catch (error) {
            updateFailure = { error };
            transaction.abort();
            return;
          }
          try {
            store.put(value, key);
          } catch {
            transaction.abort();
          }
        };
        await complete;
        safeLocalStorageRemove(fallbackKey(key));
        safeLocalStorageRemove(pendingUpdatesKey(key));
        return;
      }
    } catch (error) {
      if (updateFailure) throw updateFailure.error;
      console.warn("[DBX][browserAppStateStorage] IndexedDB operation failed; falling back to localStorage", error);
    }

    // Without IndexedDB we may only see this file. Keep its operation, not a
    // partial snapshot that would replace all documents after recovery.
    if (!safeLocalStorageSet(pendingUpdatesKey(key), JSON.stringify([...pending]))) {
      throw new Error(`Failed to persist browser app state: ${key}`);
    }
  });
}

/** Retain the newest document snapshot across competing browser windows. */
export async function saveBrowserAppStateIfNewer(key: string, value: { updatedAt?: number }): Promise<void> {
  const stored = toStorableValue(value) as { updatedAt?: number };
  const db = await openDb();
  if (db) {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const done = transactionToPromise(transaction);
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(key);
    request.onsuccess = () => {
      if (compareSnapshots(stored, request.result) >= 0) store.put(stored, key);
    };
    // Fail explicitly rather than hiding a newer value behind stale IndexedDB.
    await done;
    // Retain fallback records: a different window may still be using that
    // backend, and its revision can be newer than this transaction's snapshot.
    return;
  }
  // localStorage has no cross-window compare-and-swap. Separate revision keys
  // keep a delayed older writer from overwriting a newer snapshot or clear,
  // even without Web Locks. Separate clear/value slots also keep a same-revision
  // non-empty write from erasing a clear before readers can compare them. Both
  // use new keys so writes cannot overwrite a clear in a legacy revision key.
  const updatedAt = revision(stored);
  const slot = isBookmarkClear(stored) ? "clear" : "value";
  if (!safeLocalStorageSet(`${versionedFallbackPrefix(key)}${updatedAt}:${slot}`, JSON.stringify(stored))) throw new Error(`Failed to persist browser app state: ${key}`);
  // Publish before pruning. Only remove strictly older revisions of this key;
  // concurrent writers can leave extra old entries but cannot delete a newer one.
  for (const entry of versionedFallbackKeys(key)) {
    if (entry.updatedAt < updatedAt) safeLocalStorageRemove(entry.key);
  }
}
