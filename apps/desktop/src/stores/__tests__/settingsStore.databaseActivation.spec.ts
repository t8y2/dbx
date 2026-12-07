// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings, useSettingsStore } from "../settingsStore";

const backend = vi.hoisted(() => ({ loadEditorSettings: vi.fn(), saveEditorSettings: vi.fn() }));
vi.mock("@/lib/backend/api", () => backend);

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  setActivePinia(createPinia());
  backend.loadEditorSettings.mockResolvedValue(DEFAULT_EDITOR_SETTINGS);
  backend.saveEditorSettings.mockResolvedValue(undefined);
});

it("defaults database activation auto-expansion to on for new and existing settings", () => {
  expect(DEFAULT_EDITOR_SETTINGS.sidebarAutoExpandOnDatabaseActivation).toBe(true);
  expect(normalizeEditorSettings({ sidebarBrowseObjectsOnDatabaseActivation: true }).sidebarAutoExpandOnDatabaseActivation).toBe(true);
  for (const invalid of ["true", 1, null]) {
    expect(normalizeEditorSettings({ sidebarAutoExpandOnDatabaseActivation: invalid as never }).sidebarAutoExpandOnDatabaseActivation).toBe(true);
  }
});

it.each([
  [true, "new-tab"],
  [false, "default"],
  [true, "structure"],
  [false, "new-tab"],
] as const)("persists auto-expansion %s and table double-click action %s independently", async (enabled, doubleClickAction) => {
  const store = useSettingsStore();
  await store.initEditorSettings();
  await store.updateEditorSettingsAndPersist({ sidebarAutoExpandOnDatabaseActivation: !enabled, sidebarTableDoubleClickAction: doubleClickAction });
  await store.updateEditorSettingsAndPersist({ sidebarAutoExpandOnDatabaseActivation: enabled, sidebarBrowseObjectsOnDatabaseActivation: false });
  const saved = backend.saveEditorSettings.mock.calls.at(-1)![0];
  expect(saved.sidebarAutoExpandOnDatabaseActivation).toBe(enabled);
  expect(saved.sidebarTableDoubleClickAction).toBe(doubleClickAction);
  backend.loadEditorSettings.mockResolvedValue(saved);
  setActivePinia(createPinia());
  const restored = useSettingsStore();
  await restored.initEditorSettings();
  expect(restored.editorSettings.sidebarAutoExpandOnDatabaseActivation).toBe(enabled);
  expect(restored.editorSettings.sidebarTableDoubleClickAction).toBe(doubleClickAction);
  expect(restored.editorSettings.sidebarBrowseObjectsOnDatabaseActivation).toBe(false);
});

it("migrates the legacy boolean table click navigation setting", () => {
  expect(normalizeEditorSettings({ sidebarTableClickNavigation: true } as never).sidebarTableDoubleClickAction).toBe("new-tab");
  expect(normalizeEditorSettings({ sidebarTableClickNavigation: false } as never).sidebarTableDoubleClickAction).toBe("default");
  expect(normalizeEditorSettings({}).sidebarTableDoubleClickAction).toBe("default");
  // The enum wins over a stale legacy boolean.
  expect(normalizeEditorSettings({ sidebarTableDoubleClickAction: "structure", sidebarTableClickNavigation: true } as never).sidebarTableDoubleClickAction).toBe("structure");
  for (const invalid of ["open", "", 1, null]) {
    expect(normalizeEditorSettings({ sidebarTableDoubleClickAction: invalid as never }).sidebarTableDoubleClickAction).toBe("default");
  }
});
