// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_THEME_PALETTE_STORAGE_KEY } from "@/lib/app/appTheme";
import { APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY, APP_NAVICAT_PREV_PALETTE_STORAGE_KEY, APP_UI_SHELL_STORAGE_KEY, normalizeAppUiShell, parseNavicatMenuBarCollapsed, resolveInitialUiShell } from "../uiShell";

vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

describe("UI shell storage values", () => {
  it.each([
    [null, null, "dbx"],
    [null, "vscode", "dbx"],
    [null, "pearl", "dbx"],
    [null, "navicat", "navicat"],
    [null, " \t", "dbx"],
    ["navicat", "pearl", "navicat"],
    ["dbx", "navicat", "dbx"],
    ["dbx", null, "dbx"],
    ["unexpected", "navicat", "dbx"],
    ["", null, "dbx"],
    ["DBX", null, "dbx"],
  ] as const)("resolves stored shell %j and palette %j to %j", (shell, palette, expected) => {
    expect(resolveInitialUiShell(shell, palette)).toBe(expected);
  });

  it.each([null, undefined, {}, false, 1, "native"])("normalizes an invalid shell %j to DBX", (value) => {
    expect(normalizeAppUiShell(value)).toBe("dbx");
  });

  it.each([
    ["true", true],
    ["1", true],
    [null, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["TRUE", false],
    [" true ", false],
    ["yes", false],
  ] as const)("parses a stored menu bar preference of %j as %j", (value, expected) => {
    expect(parseNavicatMenuBarCollapsed(value)).toBe(expected);
  });
});

async function loadShell() {
  const { useUiShell } = await import("@/composables/useUiShell");
  const { useTheme } = await import("@/composables/useTheme");
  return { shell: useUiShell(), theme: useTheme() };
}

describe("useUiShell", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.documentElement.removeAttribute("class");
    document.documentElement.removeAttribute("style");
    delete document.documentElement.dataset.uiShell;
    delete document.documentElement.dataset.cornerStyle;
  });

  it("keeps native DBX shell and palette on fresh or untouched startups without eagerly writing storage", async () => {
    const { shell, theme } = await loadShell();
    expect(shell.uiShell.value).toBe("dbx");
    expect(shell.isNavicatShell.value).toBe(false);
    expect(shell.menuBarCollapsed.value).toBe(false);
    expect(document.documentElement.dataset.uiShell).toBe("dbx");
    expect(localStorage.getItem(APP_UI_SHELL_STORAGE_KEY)).toBeNull();

    theme.applyTheme();
    expect(theme.themePalette.value).toBe("pearl");
    expect(document.documentElement.classList.contains("theme-navicat")).toBe(false);
  });

  it("restores Navicat shell when backend-hydrated palette is navicat and localStorage shell key is missing", async () => {
    localStorage.setItem(APP_THEME_PALETTE_STORAGE_KEY, "navicat");
    const { shell, theme } = await loadShell();
    expect(shell.uiShell.value).toBe("navicat");
    expect(shell.isNavicatShell.value).toBe(true);
    expect(document.documentElement.dataset.uiShell).toBe("navicat");

    theme.applyTheme();
    expect(theme.themePalette.value).toBe("navicat");
    expect(document.documentElement.classList.contains("theme-navicat")).toBe(true);
  });

  it("round-trips the saved legacy palette, including across a restart in Navicat", async () => {
    localStorage.setItem(APP_THEME_PALETTE_STORAGE_KEY, "vscode");
    const { shell, theme } = await loadShell();
    expect(shell.uiShell.value).toBe("dbx");
    expect(document.documentElement.dataset.uiShell).toBe("dbx");

    shell.setUiShell("navicat");
    shell.setUiShell("navicat");
    expect(shell.uiShell.value).toBe("navicat");
    expect(shell.isNavicatShell.value).toBe(true);
    expect(document.documentElement.dataset.uiShell).toBe("navicat");
    expect(localStorage.getItem(APP_UI_SHELL_STORAGE_KEY)).toBe("navicat");
    expect(localStorage.getItem(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY)).toBe("vscode");
    expect(localStorage.getItem(APP_THEME_PALETTE_STORAGE_KEY)).toBe("navicat");
    expect(theme.themePalette.value).toBe("navicat");

    vi.resetModules();
    const restarted = await loadShell();
    restarted.shell.setUiShell("dbx");
    expect(restarted.shell.uiShell.value).toBe("dbx");
    expect(restarted.shell.isNavicatShell.value).toBe(false);
    expect(document.documentElement.dataset.uiShell).toBe("dbx");
    expect(document.documentElement.classList.contains("theme-navicat")).toBe(false);
    expect(document.documentElement.classList.contains("theme-vscode")).toBe(true);
    expect(localStorage.getItem(APP_UI_SHELL_STORAGE_KEY)).toBe("dbx");
    expect(localStorage.getItem(APP_THEME_PALETTE_STORAGE_KEY)).toBe("vscode");
    expect(restarted.theme.themePalette.value).toBe("vscode");
  });

  it.each([null, "navicat", "invalid", ""])("restores Pearl when the previous palette is %j", async (previous) => {
    localStorage.setItem(APP_UI_SHELL_STORAGE_KEY, "navicat");
    if (previous !== null) localStorage.setItem(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY, previous);
    const { shell, theme } = await loadShell();

    shell.setUiShell("dbx");

    expect(theme.themePalette.value).toBe("pearl");
    expect(localStorage.getItem(APP_THEME_PALETTE_STORAGE_KEY)).toBe("pearl");
    expect(document.documentElement.dataset.uiShell).toBe("dbx");
  });

  it("supports changing either shell without syncing its palette", async () => {
    localStorage.setItem(APP_THEME_PALETTE_STORAGE_KEY, "vscode");
    localStorage.setItem(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY, "sage");
    const { shell, theme } = await loadShell();

    shell.setUiShell("navicat", { syncPalette: false });
    expect(document.documentElement.dataset.uiShell).toBe("navicat");
    expect(localStorage.getItem(APP_UI_SHELL_STORAGE_KEY)).toBe("navicat");
    expect(localStorage.getItem(APP_THEME_PALETTE_STORAGE_KEY)).toBe("vscode");
    expect(localStorage.getItem(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY)).toBe("sage");
    expect(theme.themePalette.value).toBe("vscode");

    theme.setThemePalette("navicat");
    shell.setUiShell("dbx", { syncPalette: false });
    expect(document.documentElement.dataset.uiShell).toBe("dbx");
    expect(localStorage.getItem(APP_UI_SHELL_STORAGE_KEY)).toBe("dbx");
    expect(localStorage.getItem(APP_THEME_PALETTE_STORAGE_KEY)).toBe("navicat");
    expect(theme.themePalette.value).toBe("navicat");
  });

  it("retains the saved palette when switching shells during a temporary preview", async () => {
    localStorage.setItem(APP_THEME_PALETTE_STORAGE_KEY, "vscode");
    const { shell, theme } = await loadShell();
    theme.previewThemePalette("sage");
    expect(theme.themePalette.value).toBe("sage");
    expect(localStorage.getItem(APP_THEME_PALETTE_STORAGE_KEY)).toBe("vscode");

    shell.setUiShell("navicat");
    shell.setUiShell("dbx");

    expect(localStorage.getItem(APP_NAVICAT_PREV_PALETTE_STORAGE_KEY)).toBe("vscode");
    expect(theme.themePalette.value).toBe("vscode");
  });

  it("persists menu bar toggles and reads them on the next startup", async () => {
    localStorage.setItem(APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY, "1");
    const { shell } = await loadShell();
    expect(shell.menuBarCollapsed.value).toBe(true);

    shell.toggleMenuBarCollapsed();
    expect(shell.menuBarCollapsed.value).toBe(false);
    expect(localStorage.getItem(APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY)).toBe("false");

    shell.toggleMenuBarCollapsed();
    expect(shell.menuBarCollapsed.value).toBe(true);
    expect(localStorage.getItem(APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY)).toBe("true");

    vi.resetModules();
    const restarted = await loadShell();
    expect(restarted.shell.menuBarCollapsed.value).toBe(true);
  });

  it("keeps the root shell in sync with the composable after a denied write and a theme repaint", async () => {
    localStorage.setItem(APP_UI_SHELL_STORAGE_KEY, "navicat");
    const { shell, theme } = await loadShell();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("localStorage", {
      getItem: localStorage.getItem.bind(localStorage),
      setItem: () => {
        throw new DOMException("Storage writes are blocked", "SecurityError");
      },
    });

    shell.setUiShell("dbx");
    expect(shell.uiShell.value).toBe("dbx");
    expect(document.documentElement.dataset.uiShell).toBe("dbx");

    theme.applyTheme();
    expect(document.documentElement.dataset.uiShell).toBe("dbx");
  });

  it("starts and updates in memory when storage reads and writes throw SecurityError", async () => {
    const blocked = () => {
      throw new DOMException("Storage is blocked", "SecurityError");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const getItem = vi.fn(blocked);
    const setItem = vi.fn(blocked);
    vi.stubGlobal("localStorage", { getItem, setItem });

    const { shell, theme } = await loadShell();
    expect(shell.uiShell.value).toBe("dbx");
    expect(shell.menuBarCollapsed.value).toBe(false);
    expect(document.documentElement.dataset.uiShell).toBe("dbx");

    shell.setUiShell("navicat");
    shell.toggleMenuBarCollapsed();
    expect(shell.uiShell.value).toBe("navicat");
    expect(shell.isNavicatShell.value).toBe(true);
    expect(shell.menuBarCollapsed.value).toBe(true);
    expect(theme.themePalette.value).toBe("navicat");
    expect(document.documentElement.dataset.uiShell).toBe("navicat");
    expect(getItem).toHaveBeenCalledWith(APP_UI_SHELL_STORAGE_KEY);
    expect(setItem).toHaveBeenCalledWith(APP_UI_SHELL_STORAGE_KEY, "navicat");
    expect(setItem).toHaveBeenCalledWith(APP_NAVICAT_MENUBAR_COLLAPSED_STORAGE_KEY, "true");
    expect(warn).toHaveBeenCalledWith("[DBX][storage:get] dbx-ui-shell", expect.objectContaining({ name: "SecurityError" }));
  });
});
