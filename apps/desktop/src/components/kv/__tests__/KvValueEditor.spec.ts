// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import type { AppCustomUiColors, AppThemeAppearance, AppThemePalette } from "@/lib/app/appTheme";
import type { CustomThemeColors, EditorTheme } from "@/stores/settingsStore";

const darkThemeExtension = EditorView.theme({ "&": { backgroundColor: "#282c34", color: "#abb2bf" } }, { dark: true });
const lightThemeExtension = EditorView.theme({ "&": { backgroundColor: "#ffffff", color: "#24292e" } }, { dark: false });

const state = vi.hoisted(() => ({
  loadEditorTheme: vi.fn<(theme: EditorTheme, appAppearance?: AppThemeAppearance, customColors?: CustomThemeColors, appPalette?: AppThemePalette) => Promise<Extension>>(),
}));

const isDark = ref(true);
const themePalette = ref<AppThemePalette>("pearl");
const activeCustomUiColors = ref<AppCustomUiColors>({
  background: "#121418",
  foreground: "#e5e7eb",
  surface: "#1a1d24",
  accent: "#3b82f6",
  border: "#2a2f3a",
});

const editorSettings = reactive<{
  theme: EditorTheme;
  wordWrap: boolean;
  activeCustomThemeId: string;
  customThemeColors: CustomThemeColors;
  customThemes: Array<{ id: string; name: string; colors: CustomThemeColors }>;
}>({
  theme: "app",
  wordWrap: false,
  activeCustomThemeId: "custom-1",
  customThemeColors: { background: "#111111" },
  customThemes: [{ id: "custom-1", name: "Night", colors: { background: "#1e1e2e" } }],
});

vi.mock("@/composables/useTheme", () => ({
  useTheme: () => ({ isDark, themePalette, activeCustomUiColors }),
}));

vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ editorSettings }),
}));

vi.mock("@/lib/editor/editorThemes", async () => {
  const actual = await vi.importActual<typeof import("@/lib/editor/editorThemes")>("@/lib/editor/editorThemes");
  return {
    ...actual,
    loadEditorTheme: (...args: Parameters<typeof actual.loadEditorTheme>) => state.loadEditorTheme(...args),
  };
});

import KvValueEditor from "../KvValueEditor.vue";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mounted: Array<{ app: App; host: HTMLElement }> = [];

function mountEditor(initialProps: { modelValue?: string; format?: "yaml" | "json" | "text"; readOnly?: boolean } = {}) {
  const props = reactive({
    modelValue: initialProps.modelValue ?? 'log:\n  level: info\n  file: ""\n',
    format: initialProps.format ?? ("yaml" as const),
    readOnly: initialProps.readOnly ?? false,
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({
    render: () =>
      h(KvValueEditor, {
        modelValue: props.modelValue,
        format: props.format,
        readOnly: props.readOnly,
        "onUpdate:modelValue": (value: string) => {
          props.modelValue = value;
        },
      }),
  });
  app.mount(host);
  mounted.push({ app, host });
  return { app, host, props };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function findEditorView(host: HTMLElement): EditorView | null {
  const element = host.querySelector<HTMLElement>(".cm-editor");
  return element ? EditorView.findFromDOM(element) : null;
}

beforeEach(() => {
  isDark.value = true;
  themePalette.value = "pearl";
  activeCustomUiColors.value = {
    background: "#121418",
    foreground: "#e5e7eb",
    surface: "#1a1d24",
    accent: "#3b82f6",
    border: "#2a2f3a",
  };
  editorSettings.theme = "app";
  editorSettings.wordWrap = false;
  editorSettings.activeCustomThemeId = "custom-1";
  editorSettings.customThemeColors = { background: "#111111" };
  editorSettings.customThemes = [{ id: "custom-1", name: "Night", colors: { background: "#1e1e2e" } }];
  state.loadEditorTheme.mockReset().mockImplementation(async (_theme, appAppearance) => (appAppearance === "dark" ? darkThemeExtension : lightThemeExtension));
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
});

describe("KvValueEditor theme integration", () => {
  it("loads and applies the resolved dark editor theme for YAML in dark mode", async () => {
    const { host } = mountEditor();
    await flushMicrotasks();

    const view = findEditorView(host);
    expect(view).not.toBeNull();
    expect(state.loadEditorTheme).toHaveBeenCalledWith("app", "dark", editorSettings.customThemeColors, "pearl");
    expect(view!.state.facet(EditorView.darkTheme)).toBe(true);
    expect(view!.state.doc.toString()).toContain("level: info");
  });

  it("reconfigures the theme in place when appearance or editor theme changes", async () => {
    const { host } = mountEditor();
    await flushMicrotasks();

    const view = findEditorView(host)!;
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);

    isDark.value = false;
    await flushMicrotasks();

    expect(findEditorView(host)).toBe(view);
    expect(state.loadEditorTheme).toHaveBeenLastCalledWith("app", "light", editorSettings.customThemeColors, "pearl");
    expect(view.state.facet(EditorView.darkTheme)).toBe(false);

    editorSettings.theme = "custom";
    await flushMicrotasks();

    expect(state.loadEditorTheme).toHaveBeenLastCalledWith("custom", "light", editorSettings.customThemes[0].colors, "pearl");
    expect(findEditorView(host)).toBe(view);
  });

  it("does not mount a leaked EditorView if unmounted before the initial theme resolves", async () => {
    const pending = deferred<Extension>();
    state.loadEditorTheme.mockReturnValueOnce(pending.promise);

    const { app, host } = mountEditor();
    await nextTick();
    expect(findEditorView(host)).toBeNull();

    app.unmount();
    pending.resolve(darkThemeExtension);
    await flushMicrotasks();

    expect(findEditorView(host)).toBeNull();
  });

  it("reapplies the latest theme when theme settings change during initial mount", async () => {
    const initialLoad = deferred<Extension>();
    state.loadEditorTheme.mockReturnValueOnce(initialLoad.promise).mockResolvedValueOnce(lightThemeExtension);

    const { host } = mountEditor();
    await nextTick();

    isDark.value = false;
    await nextTick();

    initialLoad.resolve(darkThemeExtension);
    await flushMicrotasks();

    const view = findEditorView(host)!;
    expect(view).not.toBeNull();
    expect(state.loadEditorTheme).toHaveBeenCalledTimes(2);
    expect(state.loadEditorTheme).toHaveBeenLastCalledWith("app", "light", editorSettings.customThemeColors, "pearl");
    expect(view.state.facet(EditorView.darkTheme)).toBe(false);
  });

  it("falls back gracefully and still mounts when loadEditorTheme rejects", async () => {
    state.loadEditorTheme.mockRejectedValueOnce(new Error("theme chunk unavailable"));

    const { host } = mountEditor();
    await flushMicrotasks();

    const view = findEditorView(host);
    expect(view).not.toBeNull();
    expect(view!.state.doc.toString()).toContain("log:");
  });

  it("preserves the active theme when a subsequent theme reload rejects", async () => {
    const { host } = mountEditor();
    await flushMicrotasks();

    const view = findEditorView(host)!;
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);

    state.loadEditorTheme.mockRejectedValueOnce(new Error("theme chunk unavailable"));
    editorSettings.theme = "nord";
    await flushMicrotasks();

    expect(findEditorView(host)).toBe(view);
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);
  });

  it("derives follow-app appearance from custom UI background luminance when themePalette is custom", async () => {
    themePalette.value = "custom";
    activeCustomUiColors.value = {
      ...activeCustomUiColors.value,
      background: "#f8fafc",
    };

    const { host } = mountEditor();
    await flushMicrotasks();

    const view = findEditorView(host)!;
    expect(state.loadEditorTheme).toHaveBeenCalledWith("app", "light", editorSettings.customThemeColors, "custom");
    expect(view.state.facet(EditorView.darkTheme)).toBe(false);

    activeCustomUiColors.value = {
      ...activeCustomUiColors.value,
      background: "#121418",
    };
    await flushMicrotasks();

    expect(state.loadEditorTheme).toHaveBeenLastCalledWith("app", "dark", editorSettings.customThemeColors, "custom");
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);
  });

  it("applies the real dark theme extension for YAML via loadEditorTheme", async () => {
    const actual = await vi.importActual<typeof import("@/lib/editor/editorThemes")>("@/lib/editor/editorThemes");
    let themeLoad: Promise<Extension> | undefined;
    state.loadEditorTheme.mockImplementationOnce((...args) => {
      themeLoad = actual.loadEditorTheme(...args);
      return themeLoad;
    });

    const { host } = mountEditor();
    await nextTick();
    expect(themeLoad).toBeDefined();
    await themeLoad;
    await flushMicrotasks();

    const view = findEditorView(host)!;
    expect(view).not.toBeNull();
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);
    expect(view.dom.classList.contains("cm-editor")).toBe(true);
  });
});
