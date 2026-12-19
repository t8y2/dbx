import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it } from "vitest";

import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings } from "@/stores/settingsStore";

describe("normalizeEditorSettings", () => {
  it("disables an unmarked export row cap and retains a newly enabled cap across reload", async () => {
    const legacy = normalizeEditorSettings({ exportRowLimitEnabled: true, exportRowLimit: 42000 });
    expect(legacy).toMatchObject({ exportRowLimitEnabled: false, exportRowLimit: 42000 });
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const store = useSettingsStore();
    store.updateEditorSettings({ exportRowLimitEnabled: true, exportRowLimit: 42000 });
    expect(normalizeEditorSettings(JSON.parse(JSON.stringify(store.editorSettings)))).toMatchObject({ exportRowLimitEnabled: true, exportRowLimit: 42000 });
  });

  it("preserves result export view options across settings updates and reload normalization", async () => {
    const defaults = { dataGridExportInToolbar: true, dataGridLoadAllInToolbar: true, showSaveResult: true, warnIncompleteExport: true };
    expect(DEFAULT_EDITOR_SETTINGS).toMatchObject(defaults);
    expect(normalizeEditorSettings({})).toMatchObject(defaults);
    expect(normalizeEditorSettings({ dataGridExportInToolbar: false })).toMatchObject({ dataGridExportInToolbar: false, dataGridLoadAllInToolbar: true });
    expect(normalizeEditorSettings({ dataGridLoadAllInToolbar: false })).toMatchObject({ dataGridExportInToolbar: true, dataGridLoadAllInToolbar: false });
    setActivePinia(createPinia());
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const settings = useSettingsStore();
    const changes = { dataGridExportInToolbar: false, dataGridLoadAllInToolbar: false, showSaveResult: false, warnIncompleteExport: false };
    settings.updateEditorSettings(changes);
    expect(normalizeEditorSettings(JSON.parse(JSON.stringify(settings.editorSettings)))).toMatchObject(changes);
  });
});
