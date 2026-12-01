import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedSqlFile } from "@/types/database";

const records = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/backend/api", async (original) => ({
  ...(await original<typeof import("@/lib/backend/api")>()),
  loadSqlDocumentBookmarks: vi.fn(async (key: string) => records.get(key) ?? null),
  saveSqlDocumentBookmarks: vi.fn(async (key: string, value: unknown) => {
    records.set(key, structuredClone(value));
  }),
  closeClientConnectionSession: vi.fn().mockResolvedValue(undefined),
  loadOpenTabsState: vi.fn().mockResolvedValue(null),
  saveOpenTabsState: vi.fn().mockResolvedValue(undefined),
}));

const file: SavedSqlFile = { id: "file-1", name: "test.sql", connectionId: "", database: "", sql: "one\ntwo\nthree", createdAt: "2026-01-01", updatedAt: "2026-01-01" };

async function restart() {
  vi.resetModules();
  setActivePinia(createPinia());
  const { useQueryStore } = await import("@/stores/queryStore");
  return useQueryStore();
}
beforeEach(async () => {
  records.clear();
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("window", { dispatchEvent: vi.fn(), setTimeout: vi.fn(() => 0), clearTimeout: vi.fn() });
  await restart();
}, 30_000);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("bookmarks after closing a SQL document", () => {
  it.each(["", "-- inserted outside DBX\n"])("preserves full-document anchors through a truncated workspace restart and reopen (%j)", async (prefix) => {
    const store = await restart();
    const api = await import("@/lib/backend/api");
    const { MAX_PERSISTED_TAB_SQL_CHARS } = await import("@/lib/app/openTabsPersistence");
    const sql = "-".repeat(MAX_PERSISTED_TAB_SQL_CHARS) + "\nselect 2;\nselect 3;";
    const path = "C:/sql/large.sql";
    const key = "file:c:/sql/large.sql";
    const id = store.openExternalSqlFile("", "", path, sql);
    store.updateEditorBookmarks(id, [2, 3]);
    await store.flushPendingPersist();
    const originalRecord = structuredClone(records.get(key));
    const workspace = structuredClone(vi.mocked(api.saveOpenTabsState).mock.lastCall![0]);
    expect(workspace.tabs.find((tab) => tab.id === id)).toMatchObject({ sqlTruncated: true, editorBookmarks: [2, 3] });
    expect(workspace.tabs.find((tab) => tab.id === id)?.sql).toHaveLength(MAX_PERSISTED_TAB_SQL_CHARS);
    store.$dispose();

    const restored = await restart();
    const restoredApi = await import("@/lib/backend/api");
    vi.mocked(restoredApi.loadOpenTabsState).mockResolvedValueOnce(workspace);
    await restored.initOpenTabs();
    await restored.flushPendingPersist();
    expect(restored.tabs.find((tab) => tab.id === id)?.editorBookmarks).toEqual([2, 3]);
    expect(records.get(key)).toEqual(originalRecord);
    restored.closeTab(id, { force: true });
    await restored.flushPendingPersist();
    expect(records.get(key)).toEqual(originalRecord);
    restored.$dispose();

    const fresh = await restart();
    const reopened = fresh.openExternalSqlFile("", "", path, prefix + sql);
    await vi.waitFor(() => expect(fresh.tabs.find((tab) => tab.id === reopened)?.editorBookmarks).toEqual(prefix ? [3, 4] : [2, 3]));
    fresh.$dispose();
  });

  it("loads newer document marks before persisting a stale startup snapshot", async () => {
    const store = await restart();
    const api = await import("@/lib/backend/api");
    records.set("file:c:/sql/test.sql", { version: 1, updatedAt: 20, bookmarks: [{ line: 2, text: "two", before: "one", after: "three" }] });
    vi.mocked(api.loadOpenTabsState).mockResolvedValueOnce({ tabs: [{ id: "restored", mode: "query", title: "test.sql", connectionId: "", database: "", sql: file.sql, externalSqlPath: "C:/sql/test.sql" }], activeTabId: "restored" });
    await store.initOpenTabs();
    expect(store.tabs.find((tab) => tab.id === "restored")?.editorBookmarks).toEqual([2]);
    expect((records.get("file:c:/sql/test.sql") as { bookmarks: { line: number }[] }).bookmarks[0].line).toBe(2);
    store.$dispose();
  });

  it("ordinary typing during an async document read does not erase its bookmarks", async () => {
    const store = await restart();
    const api = await import("@/lib/backend/api");
    let finish!: (value: unknown) => void;
    vi.mocked(api.loadSqlDocumentBookmarks).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const id = store.openExternalSqlFile("", "", "C:/sql/test.sql", file.sql);
    store.updateSql(id, "new\n" + file.sql, "editor");
    store.updateEditorBookmarks(id, [], "editor");
    await store.flushPendingPersist();
    expect(records.has("file:c:/sql/test.sql")).toBe(false);
    finish({ version: 1, updatedAt: 20, bookmarks: [{ line: 2, text: "two", before: "one", after: "three" }] });
    await vi.waitFor(() => expect(store.tabs.find((tab) => tab.id === id)?.editorBookmarks).toEqual([3]));
    store.$dispose();
  });

  it("persists SQL drafts even when document bookmark persistence fails", async () => {
    const store = await restart();
    const api = await import("@/lib/backend/api");
    vi.mocked(api.saveOpenTabsState).mockClear();
    const id = store.openExternalSqlFile("", "", "C:/sql/test.sql", file.sql);
    store.updateEditorBookmarks(id, [2]);
    store.updateSql(id, file.sql + "\ndraft");
    vi.mocked(api.saveSqlDocumentBookmarks).mockRejectedValueOnce(new Error("bookmark write failed"));
    await expect(store.flushPendingPersist()).rejects.toThrow("bookmark write failed");
    expect(api.saveOpenTabsState).toHaveBeenCalled();
    const saved = vi.mocked(api.saveOpenTabsState).mock.lastCall?.[0];
    expect(saved?.tabs.find((tab) => tab.id === id)?.sql).toBe(file.sql + "\ndraft");
    store.$dispose();
  });
  it.each(["external", "saved"])("restores a closed %s file after a fresh store with no restored tabs", async (kind) => {
    const store = await restart();
    const open = (target: typeof store, sql = file.sql) => (kind === "saved" ? target.openSavedSql({ ...file, sql }) : target.openExternalSqlFile("", "", "C:/sql/test.sql", sql));
    const id = open(store);
    store.updateEditorBookmarks(id, [2, 3]);
    store.closeTab(id, { force: true });
    await store.flushPendingPersist();
    store.$dispose();
    const fresh = await restart();
    expect(fresh.tabs).toHaveLength(0);
    const reopened = open(fresh, "new\n" + file.sql);
    await vi.waitFor(() => expect(fresh.tabs.find((tab) => tab.id === reopened)?.editorBookmarks).toEqual([3, 4]));
    fresh.updateEditorBookmarks(reopened, []);
    fresh.closeTab(reopened, { force: true });
    await fresh.flushPendingPersist();
    fresh.$dispose();
    const cleared = await restart();
    const clearedId = open(cleared);
    await vi.waitFor(() => expect(cleared.tabs.find((tab) => tab.id === clearedId)?.editorBookmarks).toEqual([]));
    cleared.$dispose();
  });

  it("keeps separate same-named files through immediate close/reopen before debounce", async () => {
    const store = await restart();
    for (const [path, line] of [
      ["C:/a/test.sql", 2],
      ["C:/b/test.sql", 3],
    ] as const) {
      const id = store.openExternalSqlFile("", "", path, file.sql);
      store.updateEditorBookmarks(id, [line]);
      store.closeTab(id, { force: true });
    }
    const a = store.openExternalSqlFile("", "", "c:/A/test.sql", file.sql);
    const b = store.openExternalSqlFile("", "", "C:/b/test.sql", file.sql);
    await vi.waitFor(() => {
      expect(store.tabs.find((tab) => tab.id === a)?.editorBookmarks).toEqual([2]);
      expect(store.tabs.find((tab) => tab.id === b)?.editorBookmarks).toEqual([3]);
    });
    store.$dispose();
  });
});
