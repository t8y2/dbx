import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it } from "vitest";

import { normalizeEditorSettings } from "@/stores/settingsStore";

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
});
