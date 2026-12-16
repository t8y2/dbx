// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke, listen, stop } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), stop: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const message = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ message }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ listen }) }));

const native = window.localStorage;
const nativeSession = window.sessionStorage;
const original = Object.getOwnPropertyDescriptor(window, "localStorage");
const snapshot = { revision: 0, entries: [["first", "old"]] };
const load = () => import("../desktopLocalStorage");

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  native.clear();
  invoke.mockReset();
  message.mockReset();
  listen.mockReset().mockResolvedValue(stop);
  stop.mockReset();
});

afterEach(() => {
  if (original) Object.defineProperty(window, "localStorage", original);
  else Reflect.deleteProperty(window, "localStorage");
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("desktop local storage", () => {
  it("leaves Web/Docker storage untouched", async () => {
    vi.unstubAllGlobals();
    await (await load()).installDesktopLocalStorage();
    expect(window.localStorage).toBe(native);
    expect(invoke).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("copies the entire legacy store once and never writes back", async () => {
    const entries = [
      ["", ""],
      ["dbx-旧数据", "🦀".repeat(4000)],
      ["unknown-key", "not json"],
    ];
    for (const [key, value] of entries) native.setItem(key, value);
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({ revision: 0, entries }).mockResolvedValueOnce(1);
    const { installDesktopLocalStorage, flushDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    expect(invoke).toHaveBeenNthCalledWith(2, "load_local_storage", { legacy: expect.arrayContaining(entries) });
    expect(window.sessionStorage).toBe(nativeSession);
    expect(window.localStorage.length).toBe(3);
    expect(window.localStorage.getItem("dbx-旧数据")).toBe(entries[1][1]);
    expect(window.localStorage.getItem("")).toBe("");
    expect(window.localStorage.key(3)).toBeNull();
    window.localStorage.clear();
    window.localStorage.setItem("fresh", "1");
    await flushDesktopLocalStorage();
    expect(invoke).toHaveBeenLastCalledWith("apply_local_storage", { batch: { clear: true, changes: [["fresh", "1"]] } });
    expect(native.length).toBe(3);
    expect(native.getItem("fresh")).toBeNull();
  });

  it("round trips named properties, lone UTF-16 surrogates and the escape prefix", async () => {
    invoke.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(1);
    const { installDesktopLocalStorage, flushDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    const storage = window.localStorage;
    delete storage.first;
    storage["\ud800"] = "\0x";
    storage.setItem("last", "\udfff");
    expect(Object.keys(storage)).toEqual(["\ud800", "last"]);
    expect(storage.getItem("\ud800")).toBe("\0x");
    await flushDesktopLocalStorage();
    const { changes } = invoke.mock.calls[1][1].batch;
    expect(changes[1]).toEqual(['\0"\\ud800"', '\0"\\u0000x"']);
    vi.resetModules();
    invoke.mockResolvedValueOnce({ revision: 1, entries: changes.slice(1) });
    await (await load()).installDesktopLocalStorage();
    expect(window.localStorage["\ud800"]).toBe("\0x");
    expect(window.localStorage.last).toBe("\udfff");
  });

  it("retains native data and stops startup when the import transaction fails", async () => {
    native.setItem("draft", "unsaved text");
    invoke.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("disk full"));
    const { installDesktopLocalStorage } = await load();
    await expect(installDesktopLocalStorage()).rejects.toThrow("disk full");
    expect(window.localStorage).toBe(native);
    expect(native.getItem("draft")).toBe("unsaved text");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("leaves migration pending when native storage access is denied and allows a retry", async () => {
    native.setItem("draft", "preserved");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Access denied", "SecurityError");
      },
    });
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(snapshot);
    const { installDesktopLocalStorage } = await load();
    await expect(installDesktopLocalStorage()).rejects.toMatchObject({ name: "SecurityError" });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledOnce();
    Object.defineProperty(window, "localStorage", { configurable: true, value: native });
    await installDesktopLocalStorage();
    expect(invoke).toHaveBeenLastCalledWith("load_local_storage", { legacy: [["draft", "preserved"]] });
  });

  it("does not import a partial read and retries from the original on next startup", async () => {
    native.setItem("a", "1");
    native.setItem("b", "2");
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(snapshot);
    vi.spyOn(native, "getItem").mockReturnValueOnce("1").mockReturnValueOnce(null);
    const { installDesktopLocalStorage } = await load();
    await expect(installDesktopLocalStorage()).rejects.toThrow(/legacy/);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(window.localStorage).toBe(native);
    await installDesktopLocalStorage();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("skips the WebView even for an empty migrated store, and batches synchronous changes", async () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("WebView unavailable");
      },
    });
    invoke.mockResolvedValueOnce({ revision: 0, entries: [] }).mockResolvedValueOnce(1);
    const { installDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    const storage = window.localStorage;
    storage.setItem("x", "1");
    storage.setItem("x", "2");
    storage.setItem("y", "");
    storage.removeItem("x");
    expect(storage.key(0)).toBe("y");
    expect(storage.getItem("x")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenLastCalledWith("apply_local_storage", {
      batch: {
        clear: false,
        changes: [
          ["x", null],
          ["y", ""],
        ],
      },
    });
  });

  it("serializes writes and includes changes made during a close flush", async () => {
    const first = Promise.withResolvers<number>();
    invoke.mockResolvedValueOnce(snapshot).mockReturnValueOnce(first.promise).mockResolvedValueOnce(2);
    const { installDesktopLocalStorage, flushDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    window.localStorage.setItem("first", "a");
    const flush = flushDesktopLocalStorage();
    window.localStorage.setItem("first", "b");
    expect(invoke).toHaveBeenCalledTimes(2);
    first.resolve(1);
    await flush;
    expect(invoke).toHaveBeenLastCalledWith("apply_local_storage", { batch: { clear: false, changes: [["first", "b"]] } });
  });

  it("retries failed writes without replacing newer values with stale data", async () => {
    const first = Promise.withResolvers<number>();
    invoke.mockResolvedValueOnce(snapshot).mockReturnValueOnce(first.promise).mockResolvedValueOnce(1);
    const { installDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    window.localStorage.setItem("first", "a");
    window.localStorage.setItem("second", "2");
    await vi.advanceTimersByTimeAsync(0);
    window.localStorage.setItem("first", "b");
    first.reject(new Error("disk full"));
    await vi.advanceTimersByTimeAsync(501);
    expect(invoke).toHaveBeenLastCalledWith("apply_local_storage", {
      batch: {
        clear: false,
        changes: [
          ["first", "b"],
          ["second", "2"],
        ],
      },
    });
    expect(window.localStorage.getItem("first")).toBe("b");
  });

  it.each(["Retry", "Cancel", "Close without saving"])("respects the close decision on failure: %s", async (choice) => {
    invoke
      .mockResolvedValueOnce({ revision: 0, entries: [["dbx-locale", "en"]] })
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce(1);
    message.mockResolvedValueOnce(choice);
    const { installDesktopLocalStorage, flushDesktopStorageForClose } = await load();
    await installDesktopLocalStorage();
    window.localStorage.setItem("theme", "dark");
    if (choice === "Cancel") await expect(flushDesktopStorageForClose()).rejects.toThrow(/cancelled/);
    else await flushDesktopStorageForClose();
    expect(message).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(choice === "Retry" ? 3 : 2);
    if (choice === "Cancel") {
      await vi.advanceTimersByTimeAsync(501);
      expect(invoke).toHaveBeenCalledTimes(3);
    }
  });

  it.each(["close", "pagehide"])("includes buffered logs on %s before their timer fires", async (action) => {
    invoke.mockResolvedValueOnce({ revision: 0, entries: [["dbx-debug-logging-enabled", "1"]] }).mockResolvedValueOnce(1);
    const { installDesktopLocalStorage, flushDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    const { appendDebugLog } = await import("../debugLog");
    appendDebugLog("info", "last log");
    expect(window.localStorage.getItem("dbx-debug-log-entries")).toBeNull();
    if (action === "close") await flushDesktopLocalStorage();
    else window.dispatchEvent(new Event("pagehide"));
    expect(invoke).toHaveBeenLastCalledWith("apply_local_storage", { batch: { clear: false, changes: [["dbx-debug-log-entries", expect.stringContaining("last log")]] } });
  });

  it("allows hiding while storage is blocked, but prevents updating or relaunching", async () => {
    const { completeAppClose, installDownloadedUpdate, relaunchApp } = await import("../tauri");
    const { installDesktopLocalStorage } = await load();
    const first = Promise.withResolvers<number>();
    invoke.mockResolvedValueOnce(snapshot).mockReturnValueOnce(first.promise);
    await installDesktopLocalStorage();
    window.localStorage.setItem("theme", "dark");
    await completeAppClose("hide");
    expect(invoke).toHaveBeenLastCalledWith("complete_app_close", { action: "hide" });
    const update = installDownloadedUpdate("cache", "v1");
    const restart = relaunchApp();
    first.reject(new Error("disk full"));
    await expect(update).rejects.toThrow("disk full");
    await expect(restart).rejects.toThrow("disk full");
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(message).not.toHaveBeenCalled();
  });

  it("recovers only the changed keys without a synthetic clear", async () => {
    invoke
      .mockResolvedValueOnce({
        revision: 0,
        entries: [
          ["same", ""],
          ["updated", "old"],
          ["gone", "x"],
        ],
      })
      .mockResolvedValueOnce({
        revision: 3,
        entries: [
          ["same", ""],
          ["updated", "new"],
          ["added", "y"],
        ],
      });
    const { installDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    const onStorage = vi.fn();
    window.addEventListener("storage", onStorage);
    try {
      listen.mock.calls[0][1]({ payload: { revision: 3, batch: { clear: false, changes: [["added", "y"]] } } });
      await vi.advanceTimersByTimeAsync(1001);
      expect(onStorage.mock.calls.map(([event]) => [event.key, event.oldValue, event.newValue])).toEqual([
        ["updated", "old", "new"],
        ["added", null, "y"],
        ["gone", "x", null],
      ]);
    } finally {
      window.removeEventListener("storage", onStorage);
    }
  });

  it("refreshes from Rust if a peer event was dropped", async () => {
    invoke.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ revision: 2, entries: [["first", "refreshed"]] });
    const { installDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    const peer = (revision: number, value: string) => listen.mock.calls[0][1]({ payload: { revision, batch: { clear: false, changes: [["first", value]] } } });
    peer(2, "refreshed");
    await vi.advanceTimersByTimeAsync(1001);
    expect(window.localStorage.getItem("first")).toBe("refreshed");
    peer(3, "next");
    expect(window.localStorage.getItem("first")).toBe("next");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("orders peers racing startup and local commits, dispatching storage events only for peers", async () => {
    const peer = (revision: number, value: string) => listen.mock.calls[0][1]({ payload: { revision, batch: { clear: false, changes: [["first", value]] } } });
    invoke
      .mockImplementationOnce(async () => {
        peer(1, "before");
        peer(2, "after");
        return { ...snapshot, revision: 1 };
      })
      .mockImplementationOnce(async () => {
        peer(3, "earlier");
        peer(5, "later");
        return 4;
      });
    const { installDesktopLocalStorage, flushDesktopLocalStorage } = await load();
    await installDesktopLocalStorage();
    expect(window.localStorage.getItem("first")).toBe("after");
    const onStorage = vi.fn();
    window.addEventListener("storage", onStorage);
    try {
      window.localStorage.setItem("first", "mine");
      await flushDesktopLocalStorage();
      expect(window.localStorage.getItem("first")).toBe("later");
      expect(onStorage).toHaveBeenCalledOnce();
      expect(onStorage.mock.calls[0][0]).toMatchObject({ key: "first", oldValue: "mine", newValue: "later", storageArea: window.localStorage });
    } finally {
      window.removeEventListener("storage", onStorage);
    }
  });
});
