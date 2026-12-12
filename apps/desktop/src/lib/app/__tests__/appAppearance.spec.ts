// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => {}) }));

async function loadAppearance() {
  vi.resetModules();
  return import("@/lib/app/appAppearance");
}

beforeEach(() => {
  invoke.mockReset();
  window.localStorage.clear();
});

describe("Tauri appearance persistence", () => {
  it("gives durable backend values precedence over stale WebView storage", async () => {
    window.localStorage.setItem("dbx-locale", "en");
    window.localStorage.setItem("dbx-theme", "light");
    window.localStorage.setItem("dbx-theme-palette", "pearl");
    window.localStorage.setItem("dbx-ui-animations", "true");
    invoke.mockResolvedValueOnce({ locale: "zh-CN", themeMode: "dark", themePalette: "cobalt", cornerStyle: "small", uiAnimationsEnabled: false });

    const { hydrateAppAppearance } = await loadAppearance();
    await hydrateAppAppearance();

    expect(window.localStorage.getItem("dbx-locale")).toBe("zh-CN");
    expect(window.localStorage.getItem("dbx-theme")).toBe("dark");
    expect(window.localStorage.getItem("dbx-theme-palette")).toBe("cobalt");
    expect(window.localStorage.getItem("dbx-corner-style")).toBe("small");
    expect(window.localStorage.getItem("dbx-ui-animations")).toBe("false");
    expect(invoke).toHaveBeenCalledWith("load_app_appearance_settings", undefined);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("migrates legacy WebView values when the durable record is empty", async () => {
    window.localStorage.setItem("dbx-locale", "ja");
    window.localStorage.setItem("dbx-theme", "system");
    window.localStorage.setItem("dbx-theme-palette", "sage");
    invoke.mockResolvedValueOnce({});
    invoke.mockResolvedValueOnce(undefined);

    const { hydrateAppAppearance } = await loadAppearance();
    await hydrateAppAppearance();

    expect(invoke).toHaveBeenNthCalledWith(1, "load_app_appearance_settings", undefined);
    expect(invoke).toHaveBeenNthCalledWith(2, "update_app_appearance_settings", {
      patch: { locale: "ja", themeMode: "system", themePalette: "sage" },
    });
    expect(window.localStorage.getItem("dbx-theme-palette")).toBe("sage");
  });

  it("keeps custom data directories from sharing the animation choice through a WebView profile", async () => {
    window.localStorage.setItem("dbx-ui-animations", "true");
    window.localStorage.setItem("dbx-ui-animations:first-profile", "true");
    vi.stubGlobal("__DBX_APPEARANCE_SCOPE__", "second-profile");
    invoke.mockResolvedValueOnce({});

    try {
      const { hydrateAppAppearance, persistAppAppearancePatch, UI_ANIMATIONS_STORAGE_KEY } = await loadAppearance();
      await hydrateAppAppearance();
      expect(UI_ANIMATIONS_STORAGE_KEY).toBe("dbx-ui-animations:second-profile");
      expect(window.localStorage.getItem(UI_ANIMATIONS_STORAGE_KEY)).toBeNull();
      expect(invoke).toHaveBeenCalledOnce();

      persistAppAppearancePatch({ uiAnimationsEnabled: false });
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("update_app_appearance_settings", { patch: { uiAnimationsEnabled: false } }));
      expect(window.localStorage.getItem(UI_ANIMATIONS_STORAGE_KEY)).toBe("false");
      expect(window.localStorage.getItem("dbx-ui-animations:first-profile")).toBe("true");
      expect(window.localStorage.getItem("dbx-ui-animations")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a choice from another window while reading desktop appearance", async () => {
    let finishLoad!: (result: { uiAnimationsEnabled: boolean }) => void;
    const response = new Promise<{ uiAnimationsEnabled: boolean }>((resolve) => {
      finishLoad = resolve;
    });
    invoke.mockReturnValueOnce(response);
    window.localStorage.setItem("dbx-ui-animations", "false");

    const { hydrateAppAppearance } = await loadAppearance();
    const hydration = hydrateAppAppearance();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    window.localStorage.setItem("dbx-ui-animations", "true");
    finishLoad({ uiAnimationsEnabled: false });
    await hydration;

    expect(window.localStorage.getItem("dbx-ui-animations")).toBe("true");
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("keeps the shared animation choice while another window's save is queued", async () => {
    let finishFirstSave!: () => void;
    const firstSave = new Promise<void>((resolve) => {
      finishFirstSave = resolve;
    });
    invoke.mockReturnValueOnce(firstSave).mockResolvedValueOnce({ themeMode: "dark", uiAnimationsEnabled: false }).mockResolvedValueOnce(undefined);
    const { hydrateAppAppearance, persistAppAppearancePatch } = await loadAppearance();
    persistAppAppearancePatch({ themeMode: "dark" });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());

    persistAppAppearancePatch({ uiAnimationsEnabled: true });
    await hydrateAppAppearance();
    expect(window.localStorage.getItem("dbx-ui-animations")).toBe("true");

    finishFirstSave();
    await vi.waitFor(() => expect(invoke).toHaveBeenNthCalledWith(3, "update_app_appearance_settings", { patch: { uiAnimationsEnabled: true } }));
    expect(window.localStorage.getItem("dbx-ui-animations")).toBe("true");
  });

  it("skips an outdated queued motion value without dropping other appearance changes", async () => {
    let finishFirstSave!: () => void;
    invoke
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishFirstSave = resolve;
        }),
      )
      .mockResolvedValue(undefined);
    const { persistAppAppearancePatch } = await loadAppearance();
    persistAppAppearancePatch({ themeMode: "dark" });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    persistAppAppearancePatch({ uiAnimationsEnabled: true, cornerStyle: "small" });
    persistAppAppearancePatch({ uiAnimationsEnabled: false });
    finishFirstSave();

    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke).toHaveBeenNthCalledWith(2, "update_app_appearance_settings", { patch: { cornerStyle: "small" } });
    expect(invoke).toHaveBeenNthCalledWith(3, "update_app_appearance_settings", { patch: { uiAnimationsEnabled: false } });
  });

  it("recovers an interrupted animation save on startup", async () => {
    window.localStorage.setItem("dbx-ui-animations", "true");
    window.localStorage.setItem("dbx-ui-animations-write", "pending:interrupted");
    invoke.mockResolvedValueOnce({ uiAnimationsEnabled: false }).mockResolvedValueOnce(undefined);
    const { hydrateAppAppearance } = await loadAppearance();
    await hydrateAppAppearance();

    expect(window.localStorage.getItem("dbx-ui-animations")).toBe("true");
    await vi.waitFor(() => expect(invoke).toHaveBeenNthCalledWith(2, "update_app_appearance_settings", { patch: { uiAnimationsEnabled: true } }));
  });

  it("repairs the durable value when two windows finish saving in reverse order", async () => {
    let finishFirstSave!: () => void;
    let durableValue = false;
    invoke.mockImplementation((_command, { patch }) => {
      if (patch.uiAnimationsEnabled) {
        return new Promise<void>((resolve) => {
          finishFirstSave = () => {
            durableValue = true;
            resolve();
          };
        });
      }
      durableValue = false;
      return Promise.resolve();
    });
    const firstWindow = await loadAppearance();
    const secondWindow = await loadAppearance();

    firstWindow.persistAppAppearancePatch({ uiAnimationsEnabled: true });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    secondWindow.persistAppAppearancePatch({ uiAnimationsEnabled: false });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    finishFirstSave();

    await vi.waitFor(() => expect(invoke).toHaveBeenNthCalledWith(3, "update_app_appearance_settings", { patch: { uiAnimationsEnabled: false } }));
    expect(durableValue).toBe(false);
    expect(firstWindow.readUiAnimationsPreference()).toBe(false);
  });

  it("persists explicit choices while leaving the caller synchronous", async () => {
    invoke.mockResolvedValue(undefined);
    const { persistAppAppearancePatch, persistAppLocale } = await loadAppearance();

    persistAppAppearancePatch({ themeMode: "dark", themePalette: "graphite", uiAnimationsEnabled: true });
    persistAppLocale("ko");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(window.localStorage.getItem("dbx-theme")).toBe("dark");
    expect(window.localStorage.getItem("dbx-theme-palette")).toBe("graphite");
    expect(window.localStorage.getItem("dbx-locale")).toBe("ko");
    expect(window.localStorage.getItem("dbx-ui-animations")).toBe("true");
    expect(invoke).toHaveBeenNthCalledWith(1, "update_app_appearance_settings", {
      patch: { themeMode: "dark", themePalette: "graphite", uiAnimationsEnabled: true },
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "set_app_locale", { locale: "ko" });
  });
});
