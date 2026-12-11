// @vitest-environment happy-dom

import { createApp, nextTick, type App } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import type { SavedSqlFile, SavedSqlFolder } from "@/types/database";
import SqlLibraryPanel from "../SqlLibraryPanel.vue";

const mounted: Array<{ app: App; host: HTMLElement }> = [];
const timestamp = "2026-10-01T00:00:00Z";

function makeFolder(id: string, name: string): SavedSqlFolder {
  return { id, name, connectionId: "c1", createdAt: timestamp, updatedAt: timestamp };
}

function makeFile(id: string, name: string, folderId?: string): SavedSqlFile {
  return {
    id,
    name,
    sql: `SELECT '${id}';`,
    sqlLoaded: true,
    connectionId: "c1",
    database: "app",
    folderId,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

async function mountLibrary() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useSavedSqlStore();
  const queryStore = useQueryStore();
  store.loadState = "loaded";
  store.folders = [makeFolder("f1", "Reports"), makeFolder("f2", "Archive")];
  store.files = [makeFile("sql-1", "daily.sql", "f1"), makeFile("sql-2", "weekly.sql", "f1")];

  vi.spyOn(store, "ensureAllFilesLoaded").mockResolvedValue(undefined);
  vi.spyOn(store, "ensureFileContent").mockImplementation(async (id) => store.files.find((entry) => entry.id === id) ?? null);
  vi.spyOn(store, "recordFileUsage").mockResolvedValue(undefined);
  const reorderFiles = vi.spyOn(store, "reorderFiles").mockResolvedValue(undefined);
  const moveFileToFolder = vi.spyOn(store, "moveFileToFolder").mockResolvedValue(undefined);
  const openSavedSql = vi.spyOn(queryStore, "openSavedSql").mockReturnValue("tab-1");

  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp(SqlLibraryPanel);
  app.use(pinia);
  app.use(i18n);
  app.mount(host);
  mounted.push({ app, host });
  await nextTick();

  // Expand f1 so both SQL files under the folder are visible.
  folderRow(host, "f1").click();
  await nextTick();

  return { host, store, reorderFiles, moveFileToFolder, openSavedSql };
}

function folderRow(host: HTMLElement, folderId: string): HTMLElement {
  const row = host.querySelector<HTMLElement>(`[data-sql-library-folder="${folderId}"]`);
  expect(row).not.toBeNull();
  return row!;
}

function fileRow(host: HTMLElement, fileId: string): HTMLElement {
  const row = host.querySelector<HTMLElement>(`[data-sql-library-file="${fileId}"]`);
  expect(row).not.toBeNull();
  return row!;
}

function mockRowRect(el: HTMLElement, top: number, height = 28) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: top,
    left: 0,
    right: 220,
    top,
    bottom: top + height,
    width: 220,
    height,
    toJSON: () => ({}),
  } as DOMRect);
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

describe("SqlLibraryPanel trackpad drag guard (issue #16494)", () => {
  it("opens a SQL file under a folder on a macOS trackpad tap (buttons=0) without dragging it", async () => {
    const { host, reorderFiles, moveFileToFolder, openSavedSql } = await mountLibrary();
    const first = fileRow(host, "sql-1");
    const second = fileRow(host, "sql-2");
    mockRowRect(second, 128);

    // macOS tap-to-click reports button=0 with buttons=0; immediate cursor drift must not arm a drag.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 0, clientX: 60, clientY: 112 }));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0, clientX: 60, clientY: 145 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 145 }));
    first.click();
    await vi.waitFor(() => expect(openSavedSql).toHaveBeenCalledTimes(1));

    expect(reorderFiles).not.toHaveBeenCalled();
    expect(moveFileToFolder).not.toHaveBeenCalled();
  });

  it("opens a SQL file under a folder when click jitter stays below the drag threshold", async () => {
    const { host, reorderFiles, moveFileToFolder, openSavedSql } = await mountLibrary();
    const first = fileRow(host, "sql-1");
    const second = fileRow(host, "sql-2");
    mockRowRect(second, 128);

    // 6px x + 6px y (~8.49px) finger roll on a trackpad click used to cross the old 5px threshold.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 124 }));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 66, clientY: 130 }));
    await nextTick();
    expect(first.classList.contains("opacity-50")).toBe(false);

    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 66, clientY: 130 }));
    first.click();
    await vi.waitFor(() => expect(openSavedSql).toHaveBeenCalledTimes(1));

    expect(reorderFiles).not.toHaveBeenCalled();
    expect(moveFileToFolder).not.toHaveBeenCalled();
  });

  it("cancels an active drag without moving the file on button release (buttons=0), Escape, or window blur", async () => {
    const { host, reorderFiles, moveFileToFolder, openSavedSql } = await mountLibrary();
    const first = fileRow(host, "sql-1");
    const second = fileRow(host, "sql-2");
    mockRowRect(second, 128);

    // Missed mouseup: pointer moves with buttons=0.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 100 }));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 148 }));
    await nextTick();
    expect(first.classList.contains("opacity-50")).toBe(true);
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0, clientX: 60, clientY: 150 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 150 }));
    await nextTick();
    expect(first.classList.contains("opacity-50")).toBe(false);
    expect(reorderFiles).not.toHaveBeenCalled();

    // Escape cancels and suppresses the eventual release click.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 100 }));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 148 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 148 }));
    first.click();
    await nextTick();
    expect(reorderFiles).not.toHaveBeenCalled();
    expect(openSavedSql).not.toHaveBeenCalled();

    // Window blur cancels cleanly without moving.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 100 }));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 148 }));
    window.dispatchEvent(new Event("blur"));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 148 }));
    await nextTick();
    expect(reorderFiles).not.toHaveBeenCalled();
    expect(moveFileToFolder).not.toHaveBeenCalled();
  });

  it("still reorders and moves SQL files on intentional drags >= threshold and recovers on a later tap", async () => {
    const { host, reorderFiles, moveFileToFolder, openSavedSql } = await mountLibrary();
    const first = fileRow(host, "sql-1");
    const second = fileRow(host, "sql-2");
    const archiveFolder = folderRow(host, "f2");
    mockRowRect(second, 128);
    mockRowRect(archiveFolder, 160);

    // Intentional drag >= 10px onto lower half of sibling file reorders it and suppresses release click.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 100 }));
    second.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 150 }));
    await nextTick();
    expect(first.classList.contains("opacity-50")).toBe(true);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 150 }));
    first.click();
    await nextTick();

    expect(reorderFiles).toHaveBeenCalledWith("sql-1", "sql-2", "after");
    expect(openSavedSql).not.toHaveBeenCalled();

    // A subsequent trackpad tap clears post-drag click suppression and opens the file immediately.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 0, clientX: 60, clientY: 100 }));
    first.click();
    await vi.waitFor(() => expect(openSavedSql).toHaveBeenCalledTimes(1));

    // Intentional drag onto another folder moves the file into that folder.
    first.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1, clientX: 60, clientY: 100 }));
    archiveFolder.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1, clientX: 60, clientY: 174 }));
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: 60, clientY: 174 }));
    await nextTick();

    expect(moveFileToFolder).toHaveBeenCalledWith("sql-1", "f2");
  });
});
