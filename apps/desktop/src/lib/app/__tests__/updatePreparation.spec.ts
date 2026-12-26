import { emit, emitTo } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n, { loadLocaleMessages } from "@/i18n";
import { isUpdatePreparationActive, setupUpdatePreparation } from "../updatePreparation";

const getAllWebviewWindows = vi.hoisted(() => vi.fn(async () => [{ label: "main" }]));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: "main" }),
  getAllWebviewWindows,
}));
vi.mock("@tauri-apps/api/event", () => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  return {
    listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    },
    emit: async (name: string, payload: unknown) => listeners.get(name)?.({ payload }),
    emitTo: vi.fn(),
  };
});

describe("localized update preparation errors", () => {
  let preparation: Awaited<ReturnType<typeof setupUpdatePreparation>>;

  beforeEach(async () => {
    await loadLocaleMessages("zh-CN");
    preparation = await setupUpdatePreparation({
      assertSafe() {},
      persist: async () => {},
      translate: (key) => i18n.global.t(key, {}, { locale: "zh-CN" }),
    });
  });

  afterEach(() => {
    preparation.dispose();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it("explains the five-second timeout and allows a retry when a window stops responding", async () => {
    vi.useFakeTimers();
    getAllWebviewWindows.mockResolvedValueOnce([{ label: "main" }, { label: "unresponsive" }]);
    const failure = expect(preparation.prepare()).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/5 秒.*重试/) });
    await Promise.all([failure, vi.advanceTimersByTimeAsync(5000)]);
    expect(isUpdatePreparationActive()).toBe(false);
    const release = await preparation.prepare();
    release();
  });

  it("explains why a second preparation cannot start", async () => {
    const release = await preparation.prepare();
    await expect(preparation.prepare()).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("正在准备更新") });
    release();
  });

  it("asks the user to retry when a window opens during preparation", async () => {
    getAllWebviewWindows.mockResolvedValueOnce([{ label: "main" }]).mockResolvedValueOnce([{ label: "main" }, { label: "new" }]);
    await expect(preparation.prepare()).rejects.toMatchObject({ code: "windows_changed", message: expect.stringMatching(/窗口.*重试/) });
  });

  it("reports cancellation to the owner if the release arrives before the prepare event", async () => {
    await emit("dbx:update-release", { id: "late" });
    await emit("dbx:update-prepare", { id: "late", owner: "other" });
    expect(emitTo).toHaveBeenCalledWith("other", "dbx:update-prepared", expect.objectContaining({ code: "cancelled", error: expect.stringContaining("已取消") }));
  });
});
