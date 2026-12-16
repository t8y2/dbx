import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings } from "@/stores/settingsStore";

import { TYPOGRAPHY_VERSION, typographyDefaults, DEFAULT_UI_FONT_FAMILY } from "@/lib/app/appFonts";

describe("normalizeEditorSettings", () => {
  it("defaults and sanitizes AI conversation typography independently", () => {
    expect(normalizeEditorSettings({})).toMatchObject({ aiFontFamily: DEFAULT_UI_FONT_FAMILY, aiFontSize: 12 });
    expect(
      normalizeEditorSettings({
        fontFamily: "SQL editor font",
        uiFontFamily: "Interface font",
        aiFontFamily: "  'Atkinson Hyperlegible', sans-serif\n",
        aiFontSize: 17.6,
      }),
    ).toMatchObject({
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
      aiFontFamily: "'Atkinson Hyperlegible', sans-serif",
      aiFontSize: 18,
    });
    expect(normalizeEditorSettings({ aiFontFamily: null, aiFontSize: 999 } as any)).toMatchObject({ aiFontFamily: DEFAULT_UI_FONT_FAMILY, aiFontSize: 24 });
    expect(normalizeEditorSettings({ aiFontSize: "18" } as any).aiFontSize).toBe(12);
  });
});

describe("settingsStore persisted settings initialization", () => {
  beforeEach(() => {
    vi.resetModules();
    setActivePinia(createPinia());
  });

  it("initializes the four typography defaults once and preserves independent changes after reload", async () => {
    const chosenFonts = {
      uiFontFamily: `'Arial', "Microsoft YaHei", sans-serif`,
      aiFontFamily: "Georgia, serif",
      fontFamily: "'Cascadia Code', Consolas, monospace",
      tableFontFamily: "'Arial', 'Noto Sans CJK SC', sans-serif",
    };
    let saved: Record<string, unknown> = { ...chosenFonts, sidebarFontSize: 20, aiFontSize: 18, fontSize: 22, tableFontSize: 15, uiScale: 1.25 };
    const loadEditorSettings = vi.fn(async () => ({ ...saved }));
    const saveEditorSettings = vi.fn(async (settings: Record<string, unknown>) => {
      saved = JSON.parse(JSON.stringify(settings));
    });
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings).toMatchObject({ ...typographyDefaults(), ...chosenFonts, typographyVersion: TYPOGRAPHY_VERSION, uiScale: 1.25 });
    await store.updateEditorSettingsAndPersist({ sidebarFontSize: 19, aiFontSize: 17, fontSize: 16.5, tableFontSize: 41 });
    const saves = saveEditorSettings.mock.calls.length;
    setActivePinia(createPinia());
    const restarted = useSettingsStore();
    await restarted.initEditorSettings();
    expect(restarted.editorSettings).toMatchObject({ ...chosenFonts, sidebarFontSize: 19, aiFontSize: 17, fontSize: 16.5, tableFontSize: 41 });
    expect(saveEditorSettings).toHaveBeenCalledTimes(saves);
  });

  it("preserves the migration marker and selected sizes from a newer typography version", async () => {
    const settings = { typographyVersion: TYPOGRAPHY_VERSION + 1, sidebarFontSize: 19, aiFontSize: 21, fontSize: 14.75, tableFontSize: 45 };
    const loadEditorSettings = vi.fn().mockResolvedValue(settings);
    const saveEditorSettings = vi.fn();
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings).toMatchObject(settings);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining(settings));
  });

  it("keeps sizes when an Appearance-only snapshot is the first settings record on disk", async () => {
    const restored = { typographyVersion: TYPOGRAPHY_VERSION, sidebarFontSize: 19, aiFontSize: 21, fontSize: 18.5, tableFontSize: 32 };
    const loadEditorSettings = vi.fn().mockResolvedValue(restored);
    const saveEditorSettings = vi.fn();
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings).toMatchObject(restored);
    expect(saveEditorSettings).toHaveBeenCalledWith(expect.objectContaining(restored));
  });

  it("persists and resets AI typography without changing editor or interface fonts", async () => {
    const loadEditorSettings = vi.fn().mockResolvedValue({
      typographyVersion: TYPOGRAPHY_VERSION,
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
    });
    const saveEditorSettings = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/backend/api", () => ({ loadEditorSettings, saveEditorSettings }));

    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    await store.initEditorSettings();
    saveEditorSettings.mockClear();

    await store.updateEditorSettingsAndPersist({ aiFontFamily: "  Georgia, serif  ", aiFontSize: 18 });

    expect(store.editorSettings).toMatchObject({
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
      aiFontFamily: "Georgia, serif",
      aiFontSize: 18,
    });
    expect(saveEditorSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        fontFamily: "SQL editor font",
        uiFontFamily: "Interface font",
        aiFontFamily: "Georgia, serif",
        aiFontSize: 18,
      }),
    );

    await store.updateEditorSettingsAndPersist({
      aiFontFamily: DEFAULT_EDITOR_SETTINGS.aiFontFamily,
      aiFontSize: DEFAULT_EDITOR_SETTINGS.aiFontSize,
    });

    expect(store.editorSettings).toMatchObject({
      fontFamily: "SQL editor font",
      uiFontFamily: "Interface font",
      aiFontFamily: DEFAULT_EDITOR_SETTINGS.aiFontFamily,
      aiFontSize: 12,
    });
  });
});
