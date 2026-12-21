// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, useSettingsStore, type EditorSettings } from "../settingsStore";
import { emptyMenuCustomization } from "@/lib/sidebar/menuCustomization";

const backend = vi.hoisted(() => ({ loadEditorSettings: vi.fn(), saveEditorSettings: vi.fn() }));
vi.mock("@/lib/backend/api", () => backend);
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  setActivePinia(createPinia());
  backend.saveEditorSettings.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

function desktopSettingsStorage(saved: Record<string, unknown>) {
  vi.stubGlobal("__TAURI__", {});
  backend.loadEditorSettings.mockImplementation(async () => structuredClone(saved));
  backend.saveEditorSettings.mockImplementation(async (snapshot: EditorSettings, patch?: Partial<EditorSettings>) => {
    Object.assign(saved, patch ?? snapshot);
    return structuredClone(saved);
  });
  return saved;
}

describe("new menu preferences and discarded legacy settings", () => {
  it("migrates a full layout from upstream without overriding a new profile", async () => {
    backend.loadEditorSettings.mockResolvedValue({ sidebarMenuLayout: "full", sidebarMenuPinnedActions: { table: ["contextMenu.exportData"] } });
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings.navigationMenuCustomization.fullLayout).toBe(true);
    expect(store.editorSettings.navigationMenuCustomization.legacy?.table?.pinned).toEqual(["contextMenu.exportData"]);
    expect(store.editorSettings.sqlEditorMenuCustomization.fullLayout).toBe(true);
    await store.updateEditorSettingsAndPersist({ navigationMenuCustomization: { hidden: ["view"], order: {} } });
    expect(store.editorSettings.navigationMenuCustomization.fullLayout).toBeUndefined();
    expect(store.editorSettings.sqlEditorMenuCustomization.fullLayout).toBe(true);
  });

  it("initializes both fresh and legacy installations with the new defaults", async () => {
    for (const input of [null, { ...DEFAULT_EDITOR_SETTINGS, sidebarMenuLayout: "full", sidebarMenuPinnedActions: { table: ["contextMenu.dropTable"] } }]) {
      setActivePinia(createPinia());
      backend.loadEditorSettings.mockResolvedValue(input);
      const store = useSettingsStore();
      await store.initEditorSettings();
      expect(store.editorSettings.navigationMenuCustomization).toEqual(emptyMenuCustomization().navigation);
      expect(store.editorSettings.sqlEditorMenuCustomization).toEqual(emptyMenuCustomization().editor);
    }
  });
  it("keeps both grid sources and ignores the old fields once a new preference is saved", async () => {
    const navigation = { hidden: ["delete"], order: { view: ["refresh", "query"] } };
    const editor = { hidden: ["format"], order: {} };
    const saved = {
      menuCustomization: { version: 2, navigation, editor },
      resultGridMenuCustomization: { hidden: ["sortLocalAsc", "binaryDownload", "obsolete"], order: { view: ["refresh", "cellDetails", "copy"] } },
      cellMenuPreferences: { placements: { filter: "group", downloadValue: "group", paste: "hidden" }, order: ["copy", "databaseDescending", "cellDetails"] },
    };
    backend.loadEditorSettings.mockResolvedValue(saved);
    const store = useSettingsStore();
    await store.initEditorSettings();
    expect(store.editorSettings.cellMenuPreferences.placements).toEqual({ filter: "group", downloadValue: "hidden", downloadSnapshot: "group", localAscending: "hidden", paste: "hidden" });
    expect(store.editorSettings.cellMenuPreferences.order.slice(0, 4)).toEqual(["copy", "databaseDescending", "refresh", "cellDetails"]);
    await store.updateEditorSettingsAndPersist({ cellMenuPreferences: { placements: {}, order: [] } });
    // An older app's field may still be present after a desktop patch updates only the new value.
    backend.loadEditorSettings.mockResolvedValue({ ...saved, cellMenuPreferences: backend.saveEditorSettings.mock.calls.at(-1)![0].cellMenuPreferences });
    setActivePinia(createPinia());
    const restored = useSettingsStore();
    await restored.initEditorSettings();
    expect(restored.editorSettings.cellMenuPreferences).toEqual({ version: 2, placements: {}, order: [] });
    expect(restored.editorSettings.navigationMenuCustomization).toEqual(navigation);
    expect(restored.editorSettings.sqlEditorMenuCustomization).toEqual(editor);
  });
  it("persists one navigation profile and an independent editor profile through reload", async () => {
    backend.loadEditorSettings.mockResolvedValue(DEFAULT_EDITOR_SETTINGS);
    const store = useSettingsStore();
    await store.initEditorSettings();
    const customization = emptyMenuCustomization();
    customization.navigation.hidden = ["view"];
    customization.navigation.order.view = ["refresh", "query"];
    customization.editor.hidden = ["text"];
    customization.editor.order.clipboard = ["copyInfo", "cut"];
    await store.updateEditorSettingsAndPersist({ navigationMenuCustomization: customization.navigation, sqlEditorMenuCustomization: customization.editor });
    const snapshot = backend.saveEditorSettings.mock.calls.at(-1)![0];
    setActivePinia(createPinia());
    backend.loadEditorSettings.mockResolvedValue(snapshot);
    const restored = useSettingsStore();
    await restored.initEditorSettings();
    expect(restored.editorSettings.navigationMenuCustomization).toEqual(customization.navigation);
    expect(restored.editorSettings.sqlEditorMenuCustomization).toEqual(customization.editor);
  });
  it("rolls back the complete new profile if persistence fails", async () => {
    backend.loadEditorSettings.mockResolvedValue(DEFAULT_EDITOR_SETTINGS);
    const store = useSettingsStore();
    await store.initEditorSettings();
    const customization = emptyMenuCustomization();
    customization.navigation.hidden = ["delete"];
    backend.saveEditorSettings.mockRejectedValue(new Error("read-only storage"));
    await expect(store.updateEditorSettingsAndPersist({ navigationMenuCustomization: customization.navigation })).rejects.toThrow("read-only storage");
    expect(store.editorSettings.navigationMenuCustomization).toEqual(emptyMenuCustomization().navigation);
  });

  it.each(["upstream", "combined-v2"] as const)("saves an editor change and a navigation reset from two stale windows upgrading %s settings", async (format) => {
    const old: Record<string, unknown> = structuredClone(DEFAULT_EDITOR_SETTINGS) as unknown as Record<string, unknown>;
    delete old.navigationMenuCustomization;
    delete old.sqlEditorMenuCustomization;
    const legacy = {
      table: { pinned: ["contextMenu.exportData"], hidden: [], order: [] },
      "sql-editor": { pinned: [], hidden: ["editor.contextMenu.uppercaseSelection"], order: [] },
    };
    if (format === "upstream") {
      old.sidebarMenuPinnedActions = { table: legacy.table.pinned };
      old.sidebarMenuHiddenPrimaryActions = { "sql-editor": legacy["sql-editor"].hidden };
    } else {
      old.menuCustomization = { ...emptyMenuCustomization(), legacy };
    }
    const saved = desktopSettingsStorage(old);
    const navigationWindow = useSettingsStore(createPinia());
    const editorWindow = useSettingsStore(createPinia());
    await Promise.all([navigationWindow.initEditorSettings(), editorWindow.initEditorSettings()]);
    expect(navigationWindow.editorSettings.navigationMenuCustomization.legacy).toEqual({ table: legacy.table });
    const editorProfile = { ...editorWindow.editorSettings.sqlEditorMenuCustomization, hidden: ["text"] };
    expect(editorProfile.legacy).toEqual({ "sql-editor": legacy["sql-editor"] });
    backend.saveEditorSettings.mockClear();
    await Promise.all([navigationWindow.updateEditorSettingsAndPersist({ navigationMenuCustomization: emptyMenuCustomization().navigation }), editorWindow.updateEditorSettingsAndPersist({ sqlEditorMenuCustomization: editorProfile })]);
    expect(backend.saveEditorSettings.mock.calls.map(([, patch]) => Object.keys(patch))).toEqual(expect.arrayContaining([["navigationMenuCustomization"], ["sqlEditorMenuCustomization"]]));
    expect(saved.navigationMenuCustomization).toEqual(emptyMenuCustomization().navigation);
    expect(saved.sqlEditorMenuCustomization).toEqual(editorProfile);

    const restored = useSettingsStore(createPinia());
    await restored.initEditorSettings();
    expect(restored.editorSettings.navigationMenuCustomization).toEqual(emptyMenuCustomization().navigation);
    expect(restored.editorSettings.sqlEditorMenuCustomization).toEqual(editorProfile);
  });

  it("does not send the failed field again when the same window later saves an unrelated setting", async () => {
    const saved = desktopSettingsStorage(structuredClone(DEFAULT_EDITOR_SETTINGS) as unknown as Record<string, unknown>);
    const failingWindow = useSettingsStore(createPinia());
    const successfulWindow = useSettingsStore(createPinia());
    await Promise.all([failingWindow.initEditorSettings(), successfulWindow.initEditorSettings()]);
    backend.saveEditorSettings.mockRejectedValueOnce(new Error("read-only storage"));
    await expect(failingWindow.updateEditorSettingsAndPersist({ navigationMenuCustomization: { hidden: ["query"], order: {} } })).rejects.toThrow("read-only storage");
    const profile = { hidden: ["refresh"], order: {} };
    await successfulWindow.updateEditorSettingsAndPersist({ navigationMenuCustomization: profile });
    await failingWindow.updateEditorSettingsAndPersist({ fontSize: 18 });
    expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({ fontSize: 18 });
    expect(saved.navigationMenuCustomization).toEqual(profile);
  });

  it("restores an earlier pending edit when a newer save of that field fails", async () => {
    const saved = desktopSettingsStorage(structuredClone(DEFAULT_EDITOR_SETTINGS) as unknown as Record<string, unknown>);
    const store = useSettingsStore();
    await store.initEditorSettings();
    const pendingProfile = { hidden: ["refresh"], order: {} };
    backend.saveEditorSettings.mockRejectedValueOnce(new Error("disk unavailable"));
    store.updateEditorSettings({ navigationMenuCustomization: pendingProfile });
    await vi.waitFor(() => expect(backend.saveEditorSettings).toHaveBeenCalledTimes(1));

    backend.saveEditorSettings.mockRejectedValueOnce(new Error("still unavailable"));
    await expect(store.updateEditorSettingsAndPersist({ navigationMenuCustomization: { hidden: ["query"], order: {} } })).rejects.toThrow("still unavailable");
    expect(store.editorSettings.navigationMenuCustomization).toEqual(pendingProfile);
    await store.updateEditorSettingsAndPersist({ fontSize: 18 });
    expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({ fontSize: 18, navigationMenuCustomization: pendingProfile });
    expect(saved.navigationMenuCustomization).toEqual(pendingProfile);
  });
});
