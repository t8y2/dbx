// @vitest-environment happy-dom

import { createPinia, setActivePinia } from "pinia";
import { expect, it, vi } from "vitest";
import { useSettingsStore } from "../settingsStore";

const backend = vi.hoisted(() => ({ loadEditorSettings: vi.fn(), saveEditorSettings: vi.fn() }));
vi.mock("@/lib/backend/api", () => backend);

it.each([{ names: ["created_at"] }, { names: [] }])("restores the enabled filter and its custom list $names", async ({ names }) => {
  localStorage.clear();
  backend.loadEditorSettings.mockResolvedValue({});
  backend.saveEditorSettings.mockResolvedValue(undefined);
  setActivePinia(createPinia());
  const store = useSettingsStore();
  await store.initEditorSettings();
  expect(store.editorSettings.hideCommonColumns).toBe(false);
  expect(store.editorSettings.hiddenCommonColumnNames).toBeNull();

  store.updateEditorSettings({ hideCommonColumns: true, hiddenCommonColumnNames: names });
  await store.persistEditorSettings();
  backend.loadEditorSettings.mockResolvedValue(backend.saveEditorSettings.mock.calls.at(-1)![0]);

  setActivePinia(createPinia());
  const restored = useSettingsStore();
  await restored.initEditorSettings();
  expect(restored.editorSettings.hideCommonColumns).toBe(true);
  expect(restored.editorSettings.hiddenCommonColumnNames).toEqual(names);
});
