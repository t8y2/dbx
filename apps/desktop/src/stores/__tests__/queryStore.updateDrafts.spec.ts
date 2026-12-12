import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
const savedFile = { id: "saved", connectionId: "conn", database: "db", name: "saved.sql", sql: "SELECT 1;", createdAt: "2026-09-10T00:00:00Z", updatedAt: "2026-09-10T00:00:00Z" };
const mocks = vi.hoisted(() => ({ saved: null as any }));
vi.mock("@/lib/backend/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backend/api")>()),
  loadOpenTabsState: async () => mocks.saved,
  saveOpenTabsState: async (payload: unknown) => {
    mocks.saved = payload;
  },
  listDetachedTabHandoffs: async () => [],
}));
describe("update draft recovery", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.saved = null;
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
    setActivePinia(createPinia());
  });
  it.each(["", "SELECT 2;"])("preserves a saved SQL draft %j through recovery and file hydration", async (sql) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const { useSavedSqlStore } = await import("@/stores/savedSqlStore");
    const { UPDATE_RESTORE_KEY } = await import("@/lib/app/updatePreparation");
    const store = useQueryStore();
    const id = store.createTab("conn", "db");
    Object.assign(
      store.tabs.find((tab) => tab.id === id)!,
      { savedSqlId: "saved", sql, originalSql: "SELECT 1;" },
    );
    await store.flushPendingPersist();
    localStorage.setItem(UPDATE_RESTORE_KEY, "1");
    setActivePinia(createPinia());
    useSettingsStore().updateEditorSettings({ openTabsRestoreMode: "none", confirmUnsavedSqlClose: false });
    const ensureFileContent = vi.spyOn(useSavedSqlStore(), "ensureFileContent");
    const restored = useQueryStore();
    await restored.initOpenTabs({ validConnectionIds: ["conn"] });
    await restored.hydrateSavedSqlTabs();
    const tab = restored.tabs.find((tab) => tab.id === id)!;
    expect(tab.sql).toBe(sql);
    expect(tab.originalSql).toBe("SELECT 1;");
    expect(restored.isTabDirty(tab)).toBe(true);
    expect(ensureFileContent).not.toHaveBeenCalled();
    expect(localStorage.getItem(UPDATE_RESTORE_KEY)).toBeNull();
    expect(restored.openSavedSql(savedFile)).toBe(id);
    expect(tab.sql).toBe(sql);
    expect(tab.originalSql).toBe("SELECT 1;");
    expect(restored.isTabDirty(tab)).toBe(true);
    ensureFileContent.mockRestore();
  });

  it("loads file content when reopening a clean restored SQL library tab", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { UPDATE_RESTORE_KEY } = await import("@/lib/app/updatePreparation");
    const store = useQueryStore();
    const id = store.openSavedSql(savedFile);
    await store.flushPendingPersist();
    localStorage.setItem(UPDATE_RESTORE_KEY, "1");
    setActivePinia(createPinia());
    const restored = useQueryStore();
    await restored.initOpenTabs({ validConnectionIds: ["conn"] });
    const tab = restored.tabs.find((tab) => tab.id === id)!;
    expect(tab.sql).toBe("");
    expect(tab.originalSql).toBeUndefined();
    expect(restored.openSavedSql(savedFile)).toBe(id);
    expect(tab.sql).toBe(savedFile.sql);
    expect(tab.originalSql).toBe(savedFile.sql);
    expect(restored.isTabDirty(tab)).toBe(false);
  });

  it.each([
    { name: "an unchanged file", draft: "SELECT\n  1;", disk: "SELECT\n  1;", folds: [{ from: 6, to: 10 }] },
    { name: "a draft with unsaved edits", draft: "SELECT\n  2;", disk: "SELECT\n  1;", folds: [{ from: 6, to: 10 }] },
    { name: "an empty file", draft: "", disk: "", folds: [] },
  ])("restores matching fold ranges and content for $name", async ({ draft, disk, folds }) => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useSavedSqlStore } = await import("@/stores/savedSqlStore");
    const { UPDATE_RESTORE_KEY } = await import("@/lib/app/updatePreparation");
    const file = { ...savedFile, sql: disk };
    const store = useQueryStore();
    const id = store.openSavedSql(file);
    store.updateSql(id, draft);
    store.updateEditorFolds(id, [{ from: 0, to: 2 }], "a different document");
    expect(store.tabs.find((tab) => tab.id === id)?.editorFolds).toBeUndefined();
    store.updateEditorFolds(id, folds, draft);
    await store.flushPendingPersist();

    localStorage.setItem(UPDATE_RESTORE_KEY, "1");
    setActivePinia(createPinia());
    vi.spyOn(useSavedSqlStore(), "getFile").mockReturnValue(file);
    vi.spyOn(useSavedSqlStore(), "ensureFileContent").mockResolvedValue(file);
    const restored = useQueryStore();
    await restored.initOpenTabs({ validConnectionIds: ["conn"] });
    await restored.hydrateSavedSqlTabs();
    const tab = restored.tabs.find((tab) => tab.id === id)!;
    expect(tab.sql).toBe(draft);
    expect(tab.originalSql).toBe(disk);
    expect(tab.editorFolds?.ranges ?? []).toEqual(folds);
  });

  it("persists existing scratch-tab folds when linked to the SQL library and closed immediately", async () => {
    const api = await import("@/lib/backend/api");
    const { useQueryStore } = await import("@/stores/queryStore");
    const { __resetSavedSqlEditorPositionsForTests } = await import("@/lib/app/savedSqlEditorPosition");
    __resetSavedSqlEditorPositionsForTests();
    const savePositionSpy = vi.spyOn(api, "saveSavedSqlEditorPositions").mockResolvedValue(undefined);

    const sql = "SELECT\n  1;";
    const ranges = [{ from: 6, to: 10 }];
    const store = useQueryStore();
    const scratchId = store.createTab("conn", "db", "scratch", "query", undefined, sql);
    store.updateEditorFolds(scratchId, ranges, sql);
    expect(savePositionSpy).not.toHaveBeenCalled();

    const duplicatedId = store.duplicateTab(scratchId);
    expect(store.tabs.find((tab) => tab.id === duplicatedId)?.editorFolds).toBeUndefined();

    const file = { ...savedFile, id: "newly-linked", sql };
    store.linkSavedSql(scratchId, file.id, file.name);
    store.markTabClean(store.tabs.find((tab) => tab.id === scratchId));
    store.closeTab(scratchId, { force: true });

    const reopenedId = store.openSavedSql(file);
    const reopened = store.tabs.find((tab) => tab.id === reopenedId)!;
    expect(reopened.editorFolds?.ranges).toEqual(ranges);

    // Re-linking the same file on an untouched tab must not enqueue a redundant write.
    savePositionSpy.mockClear();
    store.linkSavedSql(reopenedId, file.id, file.name);
    store.closeTab(reopenedId, { force: true });
    expect(savePositionSpy).not.toHaveBeenCalled();
    savePositionSpy.mockRestore();
  });

  it("recovers SQL and structure drafts once even when normal restore and close protection are disabled", async () => {
    const { useQueryStore } = await import("@/stores/queryStore");
    const { useSettingsStore } = await import("@/stores/settingsStore");
    const { UPDATE_RESTORE_KEY } = await import("@/lib/app/updatePreparation");
    const settings = useSettingsStore();
    settings.updateEditorSettings({ openTabsRestoreMode: "none", confirmUnsavedSqlClose: false });
    const store = useQueryStore();
    const sqlId = store.createTab("conn", "db");
    store.updateSql(sqlId, "select unsaved;");
    const structureId = store.openTableStructure("conn", "db", undefined, "users");
    const draft = { dirty: true, initialized: true, ddlDraft: "alter table users add column name text" };
    store.tabs.find((tab) => tab.id === structureId)!.structureDraft = draft as any;
    await store.flushPendingPersist();
    localStorage.setItem(UPDATE_RESTORE_KEY, "1");
    setActivePinia(createPinia());
    useSettingsStore().updateEditorSettings({ openTabsRestoreMode: "none", confirmUnsavedSqlClose: false });
    const restored = useQueryStore();
    await restored.initOpenTabs({ validConnectionIds: ["conn"] });
    expect(restored.tabs.find((tab) => tab.id === sqlId)?.sql).toBe("select unsaved;");
    expect(restored.tabs.find((tab) => tab.id === structureId)?.structureDraft).toEqual(draft);
    expect(localStorage.getItem(UPDATE_RESTORE_KEY)).toBeNull();
    setActivePinia(createPinia());
    useSettingsStore().updateEditorSettings({ openTabsRestoreMode: "none" });
    const subsequent = useQueryStore();
    await subsequent.initOpenTabs({ validConnectionIds: ["conn"] });
    expect(subsequent.tabs).toEqual([]);
  });
});
