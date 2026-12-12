import { flushPendingDebugLogs } from "./debugLog";
import { isTauriRuntime } from "./tauriRuntime";

type Entry = [string, string];
type Change = [string, string | null];
interface Batch {
  clear: boolean;
  changes: Change[];
}
interface Snapshot {
  revision: number;
  entries: Entry[];
}
interface Commit {
  revision: number;
  batch: Batch;
}

// Web Storage accepts arbitrary UTF-16. Escape lone surrogates before JSON
// IPC (Rust strings are UTF-8), and escape the prefix itself for round trips.
function encode(value: string) {
  return value.startsWith("\0") || /[\uD800-\uDFFF]/u.test(value) ? "\0" + JSON.stringify(value) : value;
}

function decode(value: string): string {
  return value.startsWith("\0") ? JSON.parse(value.slice(1)) : value;
}

function mapBatch(batch: Batch, transform: (value: string) => string): Batch {
  return { clear: batch.clear, changes: batch.changes.map(([key, value]) => [transform(key), value === null ? null : transform(value)]) };
}

// Read every key or abort. A best-effort snapshot would permanently mark a
// partial migration complete. Keep the original WebView data for rollback.
function readLegacy(storage: Storage): Entry[] {
  const entries = new Map<string, string>();
  const size = storage.length;
  for (let index = 0; index < size; index++) {
    const key = storage.key(index);
    const value = key === null ? null : storage.getItem(key);
    if (key === null || value === null) throw new Error("Could not read all legacy local storage entries");
    entries.set(encode(key), encode(value));
  }
  if (entries.size !== size || storage.length !== size) throw new Error("Local storage changed during migration");
  return [...entries];
}

function apply(values: Map<string, string>, batch: Batch) {
  if (batch.clear) values.clear();
  for (const [key, value] of batch.changes) {
    if (value === null) values.delete(key);
    else values.set(key, value);
  }
}

function createStore(snapshot: Snapshot, write: (batch: Batch) => Promise<number>, reload: () => Promise<Snapshot>) {
  const values = new Map(snapshot.entries.map(([key, value]) => [decode(key), decode(value)]));
  let clear = false;
  let pending = new Map<string, string | null>();
  let writing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 500;
  let revision = snapshot.revision;
  // Rust publishes peer events in commit order. A writer's own IPC response
  // can arrive before or after those events, so merge both by revision.
  const commits = new Map<number, { batch: Batch; local: boolean }>();
  const unconfirmed = new Set<Batch>();

  // A lost WebView event must not leave subsequent batches queued forever.
  // Allow time for out-of-order IPC replies before fetching a new snapshot.
  let recovering = false;
  function checkGap() {
    if (recovering || !commits.size) return;
    recovering = true;
    setTimeout(async () => {
      try {
        if (!commits.size || writing) return;
        const latest = await reload();
        if (!commits.size || writing || latest.revision <= revision) return;
        for (const [id, commit] of commits) {
          if (id > latest.revision) continue;
          commits.delete(id);
          if (commit.local) unconfirmed.delete(commit.batch);
        }
        // A snapshot can't tell us whether clear() happened. Only report
        // observable changes, preserving any local writes awaiting commit.
        const restored = new Map(latest.entries);
        const changes: Change[] = latest.entries.filter(([key, value]) => values.get(decode(key)) !== decode(value));
        for (const key of values.keys()) {
          const encoded = encode(key);
          if (!restored.has(encoded)) changes.push([encoded, null]);
        }
        revision = latest.revision - 1;
        receive({ revision: latest.revision, batch: { clear: false, changes } });
      } catch {
        console.warn("[DBX] Could not refresh local storage.");
      } finally {
        recovering = false;
        checkGap();
      }
    }, 1000);
  }

  function receive(commit: Commit, local = false) {
    if (commit.revision <= revision) return;
    commits.set(commit.revision, { batch: local ? commit.batch : mapBatch(commit.batch, decode), local });
    while (commits.has(revision + 1)) {
      const next = commits.get(++revision)!;
      commits.delete(revision);
      if (next.local) {
        unconfirmed.delete(next.batch);
        continue;
      }
      const before = new Map(values);
      apply(values, next.batch);
      for (const batch of unconfirmed) apply(values, batch);
      apply(values, { clear, changes: [...pending] });
      const notify = (key: string | null, oldValue: string | null, newValue: string | null) => {
        const event = new StorageEvent("storage", { key, oldValue, newValue, url: window.location.href });
        Object.defineProperty(event, "storageArea", { value: storage });
        window.dispatchEvent(event);
      };
      if (next.batch.clear && before.size) notify(null, null, null);
      for (const [key] of next.batch.changes) {
        const oldValue = next.batch.clear ? null : (before.get(key) ?? null);
        const newValue = values.get(key) ?? null;
        if (oldValue !== newValue) notify(key, oldValue, newValue);
      }
    }
    checkGap();
  }

  function schedule(delay = 0) {
    if (timer !== undefined || writing) return;
    timer = setTimeout(() => void flush().catch(() => {}), delay);
  }

  async function drain() {
    while (clear || pending.size) {
      const batch: Batch = { clear, changes: [...pending] };
      unconfirmed.add(batch);
      clear = false;
      pending = new Map();
      let committed: number;
      try {
        committed = await write(mapBatch(batch, encode));
      } catch (error) {
        unconfirmed.delete(batch);
        if (!clear) {
          clear = batch.clear;
          pending = new Map([...batch.changes, ...pending]);
        }
        throw error;
      }
      retryDelay = 500;
      receive({ revision: committed, batch }, true);
    }
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (writing) return writing;
    if (!clear && !pending.size) return Promise.resolve();
    writing = drain().then(
      () => {
        writing = undefined;
        // A microtask may have queued another write as drain resolved.
        if (clear || pending.size) return flush();
      },
      (error) => {
        writing = undefined;
        schedule(retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
        console.warn("[DBX] Local storage write failed. Retrying.");
        throw error;
      },
    );
    return writing;
  }

  const methods: Storage = {
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index >>> 0] ?? null;
    },
    getItem(key) {
      return values.get(String(key)) ?? null;
    },
    setItem(key, value) {
      key = String(key);
      value = String(value);
      if (values.get(key) === value) return;
      values.set(key, value);
      pending.set(key, value);
      schedule();
    },
    removeItem(key) {
      key = String(key);
      if (!values.delete(key)) return;
      pending.set(key, null);
      schedule();
    },
    clear() {
      if (!values.size) return;
      values.clear();
      pending.clear();
      clear = true;
      schedule();
    },
  };
  // Also support named properties and Object.keys(localStorage).
  const storage = new Proxy(methods, {
    get(target, key) {
      return typeof key === "string" && !(key in target) ? values.get(key) : Reflect.get(target, key);
    },
    set(target, key, value) {
      if (typeof key !== "string") return Reflect.set(target, key, value);
      target.setItem(key, value);
      return true;
    },
    deleteProperty(target, key) {
      if (typeof key === "string") target.removeItem(key);
      return true;
    },
    has: (target, key) => key in target || (typeof key === "string" && values.has(key)),
    ownKeys: () => [...values.keys()],
    getOwnPropertyDescriptor(_, key) {
      if (typeof key === "string" && values.has(key)) return { configurable: true, enumerable: true, writable: true, value: values.get(key) };
    },
  });
  return { storage, receive, flush };
}

let desktopStore: ReturnType<typeof createStore> | undefined;

export async function installDesktopLocalStorage() {
  if (!isTauriRuntime() || desktopStore) return;
  const [{ invoke }, { getCurrentWebviewWindow }] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/webviewWindow")]);
  // Subscribe first so writes racing the initial snapshot are never lost.
  const early: Commit[] = [];
  const stop = await getCurrentWebviewWindow().listen<Commit>("dbx:local-storage", ({ payload }) => {
    if (desktopStore) desktopStore.receive(payload);
    else early.push(payload);
  });
  try {
    let snapshot = await invoke<Snapshot | null>("load_local_storage");
    if (!snapshot) snapshot = await invoke<Snapshot | null>("load_local_storage", { legacy: readLegacy(window.localStorage) });
    if (!snapshot) throw new Error("Local storage migration did not complete");
    const store = createStore(
      snapshot,
      (batch) => invoke<number>("apply_local_storage", { batch }),
      () => invoke<Snapshot>("load_local_storage"),
    );
    Object.defineProperty(window, "localStorage", { configurable: true, enumerable: true, value: store.storage });
    desktopStore = store;
    for (const commit of early) store.receive(commit);
    window.addEventListener("pagehide", () => void flushDesktopLocalStorage().catch(() => {}));
    window.dispatchEvent(new Event("dbx:storage-ready"));
  } catch (error) {
    stop();
    throw error;
  }
}

export async function flushDesktopLocalStorage() {
  if (!desktopStore) return;
  flushPendingDebugLogs();
  await desktopStore.flush();
}

// Only an interactive close may skip a failed write. Updates and restarts
// must still wait for a successful flush.
export async function flushDesktopStorageForClose() {
  for (;;) {
    try {
      await flushDesktopLocalStorage();
      return;
    } catch (error) {
      const { message } = await import("@tauri-apps/plugin-dialog");
      const zh = (window.localStorage.getItem("dbx-locale") || navigator.language).startsWith("zh");
      const buttons = zh ? { yes: "重试", no: "放弃更改并关闭", cancel: "取消" } : { yes: "Retry", no: "Close without saving", cancel: "Cancel" };
      const warning = zh ? "本地设置和缓存写入失败。直接关闭会丢失尚未保存的更改。" : "Could not save local settings and caches. Closing now will lose pending changes.";
      const result = await message(`${warning}\n\n${String(error)}`, { title: "DBX", kind: "warning", buttons });
      if (result === buttons.no) return;
      if (result !== buttons.yes) throw new Error(zh ? "已取消关闭，DBX 会继续重试保存。" : "Close cancelled. DBX will keep trying to save.");
    }
  }
}
