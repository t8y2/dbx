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

  it("translates only the represented scope of an older Cloud Sync patch and honors an explicit canonical reset", async () => {
    const navigation = { hidden: ["view"], order: {} };
    const saved = desktopSettingsStorage({ ...DEFAULT_EDITOR_SETTINGS, navigationMenuCustomization: navigation });
    const store = useSettingsStore();
    await store.initEditorSettings();
    const imported = { sidebarMenuPinnedActions: { "sql-editor": ["editor.contextMenu.uppercaseSelection"] } };
    store.updateEditorSettings(imported as unknown as Partial<EditorSettings>);
    await vi.waitFor(() =>
      expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({
        sqlEditorMenuCustomization: { hidden: [], order: {}, legacy: { "sql-editor": { pinned: ["editor.contextMenu.uppercaseSelection"], hidden: [], order: [] } } },
      }),
    );
    expect(store.editorSettings.navigationMenuCustomization).toEqual(navigation);

    const reset = emptyMenuCustomization().editor;
    const incoming = { ...imported, menuCustomization: { version: 2, editor: { hidden: ["format"], order: {} } }, sqlEditorMenuCustomization: reset };
    store.updateEditorSettings(incoming);
    await vi.waitFor(() => expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({ sqlEditorMenuCustomization: reset }));
    expect(saved.navigationMenuCustomization).toEqual(navigation);
    expect(saved.sqlEditorMenuCustomization).toEqual(reset);
  });

  it("restores selected combined v2 preferences from a response that also contains local canonical settings", async () => {
    const saved = desktopSettingsStorage({
      ...DEFAULT_EDITOR_SETTINGS,
      navigationMenuCustomization: { hidden: ["query"], order: {} },
      sqlEditorMenuCustomization: { hidden: ["format"], order: {} },
      cellMenuPreferences: { version: 2, placements: { copy: "group" }, order: [] },
      resultGridMenuCustomization: { hidden: ["copy"] },
    });
    const store = useSettingsStore();
    await store.initEditorSettings();
    const navigation = { hidden: ["view"], order: { view: ["refresh", "query"] } };
    const editor = { hidden: ["text"], order: {} };
    Object.assign(saved, { menuCustomization: { version: 2, navigation, editor }, fontSize: 17 });
    await store.applyRestoredEditorSettings(structuredClone(saved), ["menuCustomization", "fontSize"]);
    expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({ navigationMenuCustomization: navigation, sqlEditorMenuCustomization: editor });
    expect(store.editorSettings.fontSize).toBe(17);
    const restarted = useSettingsStore(createPinia());
    await restarted.initEditorSettings();
    expect(restarted.editorSettings.navigationMenuCustomization).toEqual(navigation);
    expect(restarted.editorSettings.sqlEditorMenuCustomization).toEqual(editor);
    expect(restarted.editorSettings.cellMenuPreferences).toEqual({ version: 2, placements: { copy: "group" }, order: [] });
  });

  it("restores only the selected legacy sidebar field and scopes over the current stored preferences", async () => {
    const saved = desktopSettingsStorage({ ...DEFAULT_EDITOR_SETTINGS, navigationMenuCustomization: { hidden: ["query"], order: {} } });
    const store = useSettingsStore();
    await store.initEditorSettings();
    // Another window's current canonical settings appear in the complete restore response.
    const canonicalNav = {
      hidden: ["view"],
      order: { view: ["refresh"] },
      legacy: {
        connection: { pinned: ["contextMenu.exportData"], hidden: ["contextMenu.copyName"], order: ["contextMenu.newQuery"] },
        table: { pinned: ["contextMenu.exportData"], hidden: [], order: [] },
      },
    };
    const canonicalEditor = { hidden: ["text"], order: {}, legacy: { "sql-editor": { pinned: ["toolbar.explainPlan"], hidden: ["editor.contextMenu.uppercaseSelection"], order: [] } } };
    Object.assign(saved, {
      navigationMenuCustomization: canonicalNav,
      sqlEditorMenuCustomization: canonicalEditor,
      sidebarMenuPinnedActions: { connection: ["contextMenu.serverDashboard"], "sql-editor": [] },
      sidebarMenuHiddenPrimaryActions: { table: ["contextMenu.viewData"] },
      sidebarMenuOrder: { connection: ["contextMenu.serverDashboard"] },
    });
    await store.applyRestoredEditorSettings(structuredClone(saved), ["sidebarMenuPinnedActions"]);
    const expectedNavigation = {
      ...canonicalNav,
      legacy: { ...canonicalNav.legacy, connection: { ...canonicalNav.legacy.connection, pinned: ["contextMenu.serverDashboard"] } },
    };
    const expectedEditor = { ...canonicalEditor, legacy: { "sql-editor": { ...canonicalEditor.legacy["sql-editor"], pinned: [] } } };
    expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({ navigationMenuCustomization: expectedNavigation, sqlEditorMenuCustomization: expectedEditor });
    const restarted = useSettingsStore(createPinia());
    await restarted.initEditorSettings();
    expect(restarted.editorSettings.navigationMenuCustomization).toEqual(expectedNavigation);
    expect(restarted.editorSettings.sqlEditorMenuCustomization).toEqual(expectedEditor);
  });

  it("preserves the other old object scopes on the first restore before canonical settings exist", async () => {
    const old: Record<string, unknown> = {
      ...DEFAULT_EDITOR_SETTINGS,
      sidebarMenuPinnedActions: { table: ["contextMenu.exportData"] },
      sidebarMenuHiddenPrimaryActions: { connection: ["contextMenu.copyName"] },
    };
    delete old.navigationMenuCustomization;
    delete old.sqlEditorMenuCustomization;
    const saved = desktopSettingsStorage(old);
    const store = useSettingsStore();
    await store.initEditorSettings();
    saved.sidebarMenuPinnedActions = { connection: ["contextMenu.serverDashboard"] };
    await store.applyRestoredEditorSettings(structuredClone(saved), ["sidebarMenuPinnedActions"]);
    expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({
      navigationMenuCustomization: {
        hidden: [],
        order: {},
        legacy: {
          connection: { hidden: ["contextMenu.copyName"], order: [], pinned: ["contextMenu.serverDashboard"] },
          table: { hidden: [], order: [], pinned: ["contextMenu.exportData"] },
        },
      },
    });
  });

  it.each([
    ["resultGridMenuCustomization", { hidden: ["sortLocalAsc"], order: {} }, { localAscending: "hidden" }],
    ["cellMenuPreferences", { placements: { downloadValue: "group" }, order: [] }, { downloadValue: "group", downloadSnapshot: "group" }],
  ] as const)("migrates the selected grid backup field %s without importing its unselected counterpart", async (field, incoming, placements) => {
    const saved = desktopSettingsStorage({ ...DEFAULT_EDITOR_SETTINGS, resultGridMenuCustomization: { hidden: ["copy"] } });
    const store = useSettingsStore();
    await store.initEditorSettings();
    saved[field] = incoming;
    await store.applyRestoredEditorSettings(structuredClone(saved), [field]);
    const expected = { version: 2, placements, order: [] };
    expect(backend.saveEditorSettings.mock.calls.at(-1)?.[1]).toEqual({ cellMenuPreferences: expected });
    expect(saved.cellMenuPreferences).toEqual(expected);
  });

  it("does not queue any menu writes when the restore selects only other settings", async () => {
    const saved = desktopSettingsStorage({ ...DEFAULT_EDITOR_SETTINGS, sidebarMenuHiddenPrimaryActions: { connection: ["contextMenu.exportData"] } });
    const store = useSettingsStore();
    await store.initEditorSettings();
    saved.fontSize = 18;
    await store.applyRestoredEditorSettings(structuredClone(saved), ["fontSize"]);
    const patches = backend.saveEditorSettings.mock.calls.map(([, patch]) => patch as Record<string, unknown>);
    expect(patches.some((patch) => Object.values(patch).includes(18))).toBe(true);
    expect(patches.some((patch) => Object.keys(patch).some((key) => key.endsWith("MenuCustomization") || key === "cellMenuPreferences" || key === "sidebarMenuHiddenPrimaryActions"))).toBe(false);
    expect(store.editorSettings.navigationMenuCustomization).toEqual(emptyMenuCustomization().navigation);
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
