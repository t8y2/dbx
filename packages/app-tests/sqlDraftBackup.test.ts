import assert from "node:assert/strict";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, test, vi } from "vitest";
import type { ConnectionConfig, SavedSqlFile, SavedSqlFolder, SavedSqlLibrary } from "../../apps/desktop/src/types/database.ts";
import { useSavedSqlStore } from "../../apps/desktop/src/stores/savedSqlStore.ts";
import { useQueryStore } from "../../apps/desktop/src/stores/queryStore.ts";
import { useSettingsStore } from "../../apps/desktop/src/stores/settingsStore.ts";
import { useConnectionStore } from "../../apps/desktop/src/stores/connectionStore.ts";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: toastMock }) }));
const apiMock = vi.hoisted(() => ({
  loadSavedSqlLibrary: vi.fn(async (): Promise<SavedSqlLibrary> => ({ folders: [], files: [] })),
  loadSavedSqlFile: vi.fn<(id: string) => Promise<SavedSqlFile | null>>(),
  saveSavedSqlFolder: vi.fn(async (folder: SavedSqlFolder) => folder),
  saveSavedSqlFile: vi.fn(async (file: SavedSqlFile) => file),
}));
vi.mock("@/lib/backend/api", () => apiMock);

beforeEach(() => {
  setActivePinia(createPinia());
  useConnectionStore().connections.push({ id: "demo", db_type: "mysql" } as ConnectionConfig);
  vi.clearAllMocks();
});

test("periodic backups keep one separate SQL library copy without clearing the draft or overwriting a user edit", async () => {
  const settings = useSettingsStore();
  const store = useQueryStore();
  const library = useSavedSqlStore();
  const id = store.createTab("demo", "sample", "orders");
  store.updateSql(id, "SELECT 1;");
  const draft = store.tabs[0];
  vi.useFakeTimers();
  try {
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
    settings.updateEditorSettings({ sqlDraftBackupMinutes: 2, sqlDraftBackupFolder: "工作草稿" });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(119999);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    const first = apiMock.saveSavedSqlFile.mock.calls[0]?.[0];
    assert.ok(first);
    assert.equal(library.listFolders("demo")[0].name, "工作草稿");
    assert.equal(first.folderId, library.listFolders("demo")[0].id);
    assert.equal(first.sql, "SELECT 1;");
    assert.equal(first.database, "sample");
    assert.equal(draft.savedSqlId, undefined);
    assert.equal(store.isTabDirty(draft), true);
    await vi.advanceTimersByTimeAsync(120000);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
    store.updateSql(id, "SELECT 2;");
    await vi.advanceTimersByTimeAsync(120000);
    assert.equal(library.getFile(first.id)?.sql, "SELECT 2;");
    await library.saveFile({ ...first, sql: "SELECT 99;" });
    store.updateSql(id, "SELECT 3;");
    await vi.advanceTimersByTimeAsync(120000);
    assert.equal(library.getFile(first.id)?.sql, "SELECT 99;");
    assert.equal(library.allFiles.length, 2);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].sql, "SELECT 3;");
    settings.updateEditorSettings({ sqlDraftBackupMinutes: 0 });
    store.updateSql(id, "SELECT 4;");
    await vi.advanceTimersByTimeAsync(240000);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].sql, "SELECT 3;");
  } finally {
    store.$dispose();
    vi.useRealTimers();
  }
});

test("backs up only eligible drafts and rechecks the destination after an asynchronous folder creation", async () => {
  vi.useFakeTimers();
  useSettingsStore().updateEditorSettings({ sqlDraftBackupMinutes: 1, sqlDraftBackupFolder: "reports" });
  const store = useQueryStore();
  try {
    for (const [i, extra] of [{ externalSqlPath: "demo.sql" }, { savedSqlId: "saved" }, { sourceView: true }, { mode: "data" }, { connectionId: "" }, { connectionId: "missing" }].entries()) {
      const id = store.createTab("demo", "sample", String(i));
      store.updateSql(id, "SELECT 1;");
      Object.assign(store.tabs[i], extra);
    }
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(apiMock.saveSavedSqlFolder.mock.calls.length, 0);
    let finish!: () => void;
    apiMock.saveSavedSqlFolder.mockImplementationOnce(
      (folder) =>
        new Promise((resolve) => {
          finish = () => resolve(folder);
        }),
    );
    const id = store.createTab("demo", "sample", "orders");
    store.updateSql(id, "SELECT 2;");
    await vi.advanceTimersByTimeAsync(120000);
    assert.equal(apiMock.saveSavedSqlFolder.mock.calls.length, 1);
    store.tabs.at(-1)!.database = "other";
    finish();
    await vi.advanceTimersByTimeAsync(10);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 0);
    apiMock.saveSavedSqlFile.mockRejectedValueOnce(new Error("disk full"));
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(toastMock.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].database, "other");
    assert.equal(useSavedSqlStore().allFiles.length, 1);
  } finally {
    store.$dispose();
    vi.useRealTimers();
  }
});

test("does not produce duplicate backups just because a copy was opened and keeps same-name drafts separate", async () => {
  vi.useFakeTimers();
  const settings = useSettingsStore();
  settings.updateEditorSettings({ sqlDraftBackupMinutes: 1 });
  const store = useQueryStore();
  try {
    const ids = [1, 2].map((value) => {
      const id = store.createTab("demo", "sample", "orders", "query", undefined, "", undefined, { forceNew: true });
      store.updateSql(id, "SELECT " + value);
      return id;
    });
    await vi.advanceTimersByTimeAsync(60000);
    const [first, second] = apiMock.saveSavedSqlFile.mock.calls.map(([file]) => file);
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.name, second.name);
    const opened = store.createTab("demo", "sample", first.name, "query", undefined, first.sql);
    store.linkSavedSql(opened, first.id);
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 2);
    store.updateSql(ids[0], "SELECT 3");
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 3);
    assert.notEqual(apiMock.saveSavedSqlFile.mock.calls.at(-1)?.[0].id, first.id);
    settings.updateEditorSettings({ sqlDraftBackupFolder: "archive" });
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(useSavedSqlStore().listFolders("demo").length, 2);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 5);
  } finally {
    store.$dispose();
    vi.useRealTimers();
  }
});

test.each(["unchanged", "edited", "switched"])("checks the saved SQL body after a library summary refresh (%s)", async (scenario) => {
  vi.useFakeTimers();
  useSettingsStore().updateEditorSettings({ sqlDraftBackupMinutes: 1 });
  const store = useQueryStore();
  const library = useSavedSqlStore();
  try {
    const id = store.createTab("demo", "shop", "orders");
    store.updateSql(id, "SELECT 1");
    await vi.advanceTimersByTimeAsync(60000);
    const first = apiMock.saveSavedSqlFile.mock.calls[0][0];
    apiMock.loadSavedSqlLibrary.mockResolvedValueOnce({ folders: library.listFolders("demo"), files: [{ ...first, sql: "", sqlLoaded: false }] });
    await library.refreshFromStorage();
    await vi.advanceTimersByTimeAsync(60000);
    assert.equal(apiMock.loadSavedSqlFile.mock.calls.length, 0);
    assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);

    apiMock.loadSavedSqlFile.mockImplementationOnce(async () => {
      if (scenario === "switched") store.tabs[0].database = "another";
      return { ...first, sql: scenario === "edited" ? "SELECT 99" : first.sql, sqlLoaded: true };
    });
    store.updateSql(id, "SELECT 2");
    await vi.advanceTimersByTimeAsync(60000);
    if (scenario === "switched") {
      assert.equal(apiMock.saveSavedSqlFile.mock.calls.length, 1);
    } else if (scenario === "edited") {
      assert.equal(library.getFile(first.id)?.sql, "SELECT 99");
      assert.equal(library.allFiles.length, 2);
      assert.notEqual(apiMock.saveSavedSqlFile.mock.calls[1][0].id, first.id);
    } else {
      assert.equal(library.allFiles.length, 1);
      assert.equal(apiMock.saveSavedSqlFile.mock.calls[1][0].id, first.id);
      assert.equal(library.getFile(first.id)?.sql, "SELECT 2");
    }
    assert.deepEqual(apiMock.loadSavedSqlFile.mock.calls, [[first.id]]);
  } finally {
    store.$dispose();
    vi.useRealTimers();
  }
});
