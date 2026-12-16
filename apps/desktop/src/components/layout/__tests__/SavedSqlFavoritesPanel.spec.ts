// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import zhCN from "@/i18n/locales/zh-CN";
import { loadSavedSqlFavorites, SAVED_SQL_FAVORITES_STORAGE_KEY } from "@/lib/savedSql/savedSqlFavorites";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import type { SavedSqlFile, SavedSqlFolder } from "@/types/database";
import SavedSqlFavoritesPanel from "../SavedSqlFavoritesPanel.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
const timestamp = "2026-10-01T00:00:00Z";

function makeFolder(id: string, name: string): SavedSqlFolder {
  return { id, name, connectionId: "c1", createdAt: timestamp, updatedAt: timestamp };
}

function makeFile(id: string, name: string, sql: string, folderId?: string): SavedSqlFile {
  return {
    id,
    name,
    sql,
    sqlLoaded: true,
    connectionId: "c1",
    database: "app",
    folderId,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

async function mountFavorites() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSavedSqlStore();
  const queryStore = useQueryStore();
  store.loadState = "loaded";
  store.folders = [makeFolder("db-folder", "dgc_prod")];
  store.files = [makeFile("sql-1", "daily.sql", "SELECT 1;\nSELECT 2;", "db-folder"), makeFile("sql-2", "weekly.sql", "SELECT 3;")];

  vi.spyOn(store, "ensureFileContent").mockImplementation(async (id) => store.files.find((entry) => entry.id === id) ?? null);
  vi.spyOn(store, "recordFileUsage").mockResolvedValue(undefined);
  queryStore.tabs.splice(0, queryStore.tabs.length);
  const openSavedSql = vi.spyOn(queryStore, "openSavedSql").mockImplementation((file) => {
    const tab = { id: `tab-${file.id}`, title: file.name, connectionId: file.connectionId, database: file.database, sql: file.sql, savedSqlId: file.id } as any;
    queryStore.tabs.push(tab);
    return tab.id;
  });
  const executeCurrentSql = vi.spyOn(queryStore, "executeCurrentSql").mockResolvedValue(undefined as any);

  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(SavedSqlFavoritesPanel);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  await nextTick();
  return { host, store, openSavedSql, executeCurrentSql };
}

function fileRow(host: HTMLElement, fileId: string): HTMLElement {
  const row = host.querySelector<HTMLElement>(`[data-sql-library-file="${fileId}"]`);
  expect(row).not.toBeNull();
  return row!;
}

function visibleFileIds(host: HTMLElement) {
  return [...host.querySelectorAll<HTMLElement>("[data-sql-library-file]")].map((row) => row.dataset.sqlLibraryFile);
}

async function createFavoriteFolder(host: HTMLElement, name: string) {
  host.querySelector<HTMLElement>("[data-favorites-new-folder]")!.click();
  await nextTick();
  const input = host.querySelector<HTMLInputElement>("[data-favorites-rename-input]")!;
  expect(input).not.toBeNull();
  input.value = name;
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await nextTick();
  const folder = host.querySelector<HTMLElement>("[data-favorites-folder]");
  expect(folder).not.toBeNull();
  return folder!;
}

async function dragFileToTarget(host: HTMLElement, fileId: string, target: HTMLElement) {
  const row = fileRow(host, fileId);
  row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 100 }));
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 140 }));
  await nextTick();
  target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 145 }));
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 145 }));
  await nextTick();
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const { app, host } of mounted.splice(0)) {
    app.unmount();
    host.remove();
  }
  vi.restoreAllMocks();
});

describe("SavedSqlFavoritesPanel", () => {
  it("shows every saved_sql_files row flat without the saved_sql_folders tree", async () => {
    const { host } = await mountFavorites();

    expect(visibleFileIds(host)).toEqual(["sql-1", "sql-2"]);
    expect(host.querySelector('[data-favorites-folder="db-folder"]')).toBeNull();
    expect(host.querySelector("[data-favorites-title]")?.textContent).toBe(i18n.global.t("savedSql.explorerMenu"));
    expect(zhCN.savedSql.explorerMenu).toBe("收藏夹");
  });

  it("creates custom folders and groups files by drag and drop, then moves them back to ungrouped", async () => {
    const { host } = await mountFavorites();
    const folderRow = await createFavoriteFolder(host, "日报");
    const folderId = folderRow.dataset.favoritesFolder!;
    expect(folderRow.textContent).toContain("日报");

    await dragFileToTarget(host, "sql-1", folderRow);

    expect(fileRow(host, "sql-1").dataset.favoritesFolderId).toBe(folderId);
    expect(fileRow(host, "sql-2").dataset.favoritesFolderId).toBeUndefined();
    const stored = loadSavedSqlFavorites();
    expect(stored.folders).toEqual([expect.objectContaining({ id: folderId, name: "日报" })]);
    expect(stored.assignments).toEqual({ "sql-1": folderId });
    expect(JSON.parse(localStorage.getItem(SAVED_SQL_FAVORITES_STORAGE_KEY) || "{}").assignments).toEqual({ "sql-1": folderId });

    await dragFileToTarget(host, "sql-1", host.querySelector<HTMLElement>("[data-favorites-root]")!);

    expect(fileRow(host, "sql-1").dataset.favoritesFolderId).toBeUndefined();
    expect(loadSavedSqlFavorites().assignments).toEqual({});
    expect(visibleFileIds(host)).toEqual(["sql-1", "sql-2"]);
  });

  it("opens a saved SQL file and executes its full multi-statement script", async () => {
    const { host, openSavedSql, executeCurrentSql } = await mountFavorites();

    fileRow(host, "sql-1").click();
    await vi.waitFor(() => expect(openSavedSql).toHaveBeenCalledTimes(1));
    expect(openSavedSql.mock.calls[0]![0]).toEqual(expect.objectContaining({ id: "sql-1" }));
    expect(openSavedSql.mock.calls[0]![1]).toEqual({ targetMode: "saved" });

    fileRow(host, "sql-2").querySelector<HTMLElement>("[data-favorites-execute]")!.click();

    await vi.waitFor(() => expect(executeCurrentSql).toHaveBeenCalledWith("SELECT 3;", { tabId: "tab-sql-2" }));
  });

  it("executes all statements of a grouped file, not just the first one", async () => {
    const { host, executeCurrentSql } = await mountFavorites();

    fileRow(host, "sql-1").querySelector<HTMLElement>("[data-favorites-execute]")!.click();

    await vi.waitFor(() => expect(executeCurrentSql).toHaveBeenCalledWith("SELECT 1;\nSELECT 2;", { tabId: "tab-sql-1" }));
  });
});
