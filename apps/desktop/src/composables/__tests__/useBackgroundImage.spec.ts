// @vitest-environment happy-dom
import { effectScope, nextTick, reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_IMAGE_ACTIVE_CLASS, useBackgroundImage } from "@/composables/useBackgroundImage";
import { useTheme } from "@/composables/useTheme";
import { BACKGROUND_IMAGE_SURFACE_VARS, defaultBackgroundImageSettings } from "@/lib/app/appBackgroundImage";
import { DEFAULT_APP_CUSTOM_UI_COLORS, DEFAULT_APP_CUSTOM_UI_COLORS_DARK } from "@/lib/app/appTheme";
import { defaultTranslucentSurfacesSettings, TRANSLUCENT_SURFACE_VARS, TRANSLUCENT_SURFACES_ACTIVE_CLASS } from "@/lib/app/translucentSurfaces";
import type { EditorSettings } from "@/stores/settingsStore";

const readBackgroundImageMock = vi.fn<(filePath: string) => Promise<string>>();

vi.mock("@/lib/backend/api", () => ({
  readBackgroundImage: (filePath: string) => readBackgroundImageMock(filePath),
}));

const LIGHT_BASE_COLORS: Record<string, string> = {
  "--background": "rgb(255 255 255)",
  "--sidebar": "rgb(245 247 250)",
  "--muted": "rgb(240 242 245)",
  "--secondary": "rgb(235 238 242)",
  "--accent": "rgb(230 234 240)",
  "--dbx-chrome": "rgb(242 244 248)",
  "--dbx-chrome-muted": "rgb(236 239 244)",
  "--dbx-content": "rgb(252 253 255)",
  "--dbx-editor-toolbar": "rgb(248 249 251)",
  "--dbx-gutter": "rgb(246 247 249)",
  "--dbx-sidebar-header": "rgb(233 238 244)",
  "--card": "rgb(255 255 255)",
  "--popover": "rgb(255 255 255)",
};

const DARK_BASE_COLORS: Record<string, string> = {
  "--background": "rgb(20 22 26)",
  "--sidebar": "rgb(28 31 36)",
  "--muted": "rgb(36 40 46)",
  "--secondary": "rgb(40 44 52)",
  "--accent": "rgb(48 52 60)",
  "--dbx-chrome": "rgb(24 27 32)",
  "--dbx-chrome-muted": "rgb(30 34 40)",
  "--dbx-content": "rgb(18 20 24)",
  "--dbx-editor-toolbar": "rgb(26 29 34)",
  "--dbx-gutter": "rgb(22 25 30)",
  "--dbx-sidebar-header": "rgb(38 42 48)",
  "--card": "rgb(26 28 32)",
  "--popover": "rgb(26 28 32)",
};

const WALLPAPER_ONLY_VARS = BACKGROUND_IMAGE_SURFACE_VARS.filter((varName) => !(TRANSLUCENT_SURFACE_VARS as readonly string[]).includes(varName));

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function createSettingsStore(overrides?: Partial<Pick<EditorSettings, "backgroundImage" | "translucentSurfaces">>) {
  return reactive({
    editorSettings: {
      backgroundImage: { ...defaultBackgroundImageSettings(), ...overrides?.backgroundImage },
      translucentSurfaces: { ...defaultTranslucentSurfacesSettings(), ...overrides?.translucentSurfaces },
    } as EditorSettings,
  });
}

function setNativeWindowTransparency(active: boolean | undefined) {
  const win = window as { __DBX_LINUX_FLOATING__?: unknown };
  if (active === undefined) {
    delete win.__DBX_LINUX_FLOATING__;
  } else {
    win.__DBX_LINUX_FLOATING__ = active;
  }
}

async function flushEffects() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

describe("useBackgroundImage", () => {
  let themeBaseColors: Record<string, string>;
  let originalGetComputedStyle: typeof window.getComputedStyle;
  let createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let objectUrlSeq = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    themeBaseColors = { ...LIGHT_BASE_COLORS };
    objectUrlSeq = 0;
    document.documentElement.className = "";
    document.documentElement.removeAttribute("style");
    setNativeWindowTransparency(true);

    const theme = useTheme();
    theme.setThemeMode("light");
    theme.setThemePalette("default");
    theme.setCustomUiColors({ ...DEFAULT_APP_CUSTOM_UI_COLORS });

    originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element, pseudo?: string | null) => {
      const base = originalGetComputedStyle(el, pseudo);
      if (el !== document.documentElement) return base;
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "getPropertyValue") {
            return (name: string) => {
              const inline = document.documentElement.style.getPropertyValue(name);
              if (inline) return inline;
              return themeBaseColors[name] ?? target.getPropertyValue(name);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });

    createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      objectUrlSeq += 1;
      return `blob:http://localhost/bg-${objectUrlSeq}`;
    });
    revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    readBackgroundImageMock.mockResolvedValue(TINY_PNG_BASE64);
  });

  afterEach(() => {
    setNativeWindowTransparency(undefined);
    vi.restoreAllMocks();
    document.documentElement.className = "";
    document.documentElement.removeAttribute("style");
  });

  it("tints only translucent surface vars and publishes opaque solid companions on enable, then cleans up on disable", async () => {
    const store = createSettingsStore({
      translucentSurfaces: { enabled: true, opacity: 0.75 },
    });
    const scope = effectScope();
    scope.run(() => useBackgroundImage(store));
    await flushEffects();

    const doc = document.documentElement;
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(true);
    expect(doc.classList.contains(BACKGROUND_IMAGE_ACTIVE_CLASS)).toBe(false);

    for (const varName of TRANSLUCENT_SURFACE_VARS) {
      expect(doc.style.getPropertyValue(varName)).toBe(`${LIGHT_BASE_COLORS[varName].replace(")", " / 0.75)")}`);
    }
    expect(doc.style.getPropertyValue("--background-solid")).toBe(LIGHT_BASE_COLORS["--background"]);
    expect(doc.style.getPropertyValue("--sidebar-solid")).toBe(LIGHT_BASE_COLORS["--sidebar"]);

    for (const varName of [...WALLPAPER_ONLY_VARS, "--card", "--popover"]) {
      expect(doc.style.getPropertyValue(varName)).toBe("");
    }

    store.editorSettings.translucentSurfaces = { enabled: false, opacity: 0.75 };
    await flushEffects();

    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(false);
    for (const varName of [...TRANSLUCENT_SURFACE_VARS, "--background-solid", "--sidebar-solid"]) {
      expect(doc.style.getPropertyValue(varName)).toBe("");
    }

    // Re-enable, then raise opacity to 1.0: should also clean up
    store.editorSettings.translucentSurfaces = { enabled: true, opacity: 0.6 };
    await flushEffects();
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(true);
    expect(doc.style.getPropertyValue("--sidebar")).toBe("rgb(245 247 250 / 0.6)");

    store.editorSettings.translucentSurfaces = { enabled: true, opacity: 1 };
    await flushEffects();
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(false);
    for (const varName of [...TRANSLUCENT_SURFACE_VARS, "--background-solid", "--sidebar-solid"]) {
      expect(doc.style.getPropertyValue(varName)).toBe("");
    }

    scope.stop();
  });

  it("stays inactive when native window transparency is unavailable", async () => {
    setNativeWindowTransparency(false);
    const store = createSettingsStore({
      translucentSurfaces: { enabled: true, opacity: 0.7 },
    });
    const scope = effectScope();
    scope.run(() => useBackgroundImage(store));
    await flushEffects();

    const doc = document.documentElement;
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(false);
    for (const varName of [...TRANSLUCENT_SURFACE_VARS, "--background-solid", "--sidebar-solid"]) {
      expect(doc.style.getPropertyValue(varName)).toBe("");
    }

    scope.stop();
  });

  it("gives wallpaper precedence and cleanly restores translucent vars when wallpaper is cleared", async () => {
    const store = createSettingsStore({
      translucentSurfaces: { enabled: true, opacity: 0.7 },
    });
    const scope = effectScope();
    scope.run(() => useBackgroundImage(store));
    await flushEffects();

    const doc = document.documentElement;
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(true);
    expect(doc.classList.contains(BACKGROUND_IMAGE_ACTIVE_CLASS)).toBe(false);

    // Enable wallpaper -> switches to dbx-bg-active with wallpaper opacity & vars
    store.editorSettings.backgroundImage = {
      ...defaultBackgroundImageSettings(),
      filePath: "/tmp/wallpaper.png",
      fileName: "wallpaper.png",
      opacity: 0.5,
    };
    await flushEffects();

    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(doc.classList.contains(BACKGROUND_IMAGE_ACTIVE_CLASS)).toBe(true);
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(false);
    for (const varName of BACKGROUND_IMAGE_SURFACE_VARS) {
      expect(doc.style.getPropertyValue(varName)).toBe(`${LIGHT_BASE_COLORS[varName].replace(")", " / 0.5)")}`);
    }
    expect(doc.style.getPropertyValue("--background-solid")).toBe(LIGHT_BASE_COLORS["--background"]);
    expect(doc.style.getPropertyValue("--sidebar-solid")).toBe(LIGHT_BASE_COLORS["--sidebar"]);

    // Clear wallpaper -> drops wallpaper-only inline vars and returns to translucent mode
    store.editorSettings.backgroundImage = defaultBackgroundImageSettings();
    await flushEffects();

    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(doc.classList.contains(BACKGROUND_IMAGE_ACTIVE_CLASS)).toBe(false);
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(true);
    for (const varName of TRANSLUCENT_SURFACE_VARS) {
      expect(doc.style.getPropertyValue(varName)).toBe(`${LIGHT_BASE_COLORS[varName].replace(")", " / 0.7)")}`);
    }
    for (const varName of WALLPAPER_ONLY_VARS) {
      expect(doc.style.getPropertyValue(varName)).toBe("");
    }
    expect(doc.style.getPropertyValue("--background-solid")).toBe(LIGHT_BASE_COLORS["--background"]);
    expect(doc.style.getPropertyValue("--sidebar-solid")).toBe(LIGHT_BASE_COLORS["--sidebar"]);

    scope.stop();
  });

  it("recalculates tinted and solid vars when theme changes and cleans up on scope disposal", async () => {
    const store = createSettingsStore({
      translucentSurfaces: { enabled: true, opacity: 0.8 },
    });
    const scope = effectScope();
    scope.run(() => useBackgroundImage(store));
    await flushEffects();

    const doc = document.documentElement;
    expect(doc.style.getPropertyValue("--background")).toBe("rgb(255 255 255 / 0.8)");
    expect(doc.style.getPropertyValue("--sidebar-solid")).toBe("rgb(245 247 250)");

    // Switch to dark theme: base colors change and useTheme() updates reactive theme state
    themeBaseColors = { ...DARK_BASE_COLORS };
    useTheme().setThemeMode("dark");
    await flushEffects();

    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(true);
    for (const varName of TRANSLUCENT_SURFACE_VARS) {
      expect(doc.style.getPropertyValue(varName)).toBe(`${DARK_BASE_COLORS[varName].replace(")", " / 0.8)")}`);
    }
    expect(doc.style.getPropertyValue("--background-solid")).toBe(DARK_BASE_COLORS["--background"]);
    expect(doc.style.getPropertyValue("--sidebar-solid")).toBe(DARK_BASE_COLORS["--sidebar"]);

    // Switch to custom palette, then disable: restores custom base colors and drops solid companions
    const theme = useTheme();
    theme.setThemePalette("custom");
    theme.setCustomUiColors({ ...DEFAULT_APP_CUSTOM_UI_COLORS_DARK });
    await flushEffects();

    expect(doc.style.getPropertyValue("--background")).toContain("/ 0.8)");
    expect(doc.style.getPropertyValue("--sidebar")).toContain("/ 0.8)");
    expect(doc.style.getPropertyValue("--sidebar-solid")).not.toBe("");

    store.editorSettings.translucentSurfaces = { enabled: false, opacity: 0.8 };
    await flushEffects();

    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(false);
    expect(doc.style.getPropertyValue("--background-solid")).toBe("");
    expect(doc.style.getPropertyValue("--sidebar-solid")).toBe("");
    // Custom theme keeps its opaque base inline values instead of wiping them
    expect(doc.style.getPropertyValue("--background")).not.toContain("/");
    expect(doc.style.getPropertyValue("--sidebar")).not.toContain("/");

    // Re-enable on default palette and dispose scope -> cleans up class and inline vars
    theme.setThemePalette("default");
    store.editorSettings.translucentSurfaces = { enabled: true, opacity: 0.8 };
    await flushEffects();
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(true);

    scope.stop();
    expect(doc.classList.contains(TRANSLUCENT_SURFACES_ACTIVE_CLASS)).toBe(false);
    for (const varName of [...TRANSLUCENT_SURFACE_VARS, "--background-solid", "--sidebar-solid"]) {
      expect(doc.style.getPropertyValue(varName)).toBe("");
    }
  });
});
