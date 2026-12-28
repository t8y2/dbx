// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { expect, it, vi } from "vitest";
import zhMessages from "@/i18n/locales/zh-CN";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useSqlFileOpenMode } from "@/lib/sqlFile/sqlFileInteraction";
import { shouldBlockAppNativeSelectAll } from "@/lib/common/clipboard";
import { shouldFocusQueryEditorOnMount } from "@/lib/editor/queryEditorFocus";
import { SQL_LIBRARY_DISPLAY_MODE_STORAGE_KEY, SQL_LIBRARY_EXPANDED_CONNECTIONS_STORAGE_KEY, SQL_LIBRARY_EXPANDED_FOLDERS_STORAGE_KEY } from "@/lib/savedSql/savedSqlUiState";
import type { SavedSqlFile, SavedSqlFolder } from "@/types/database";
import SqlLibraryPanel from "./SqlLibraryPanel.vue";

const timestamps = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const folder = (id: string, parentFolderId?: string): SavedSqlFolder => ({ id, name: id, connectionId: "first", parentFolderId, ...timestamps });
const file = (id: string, folderId?: string, connectionId = "first"): SavedSqlFile => ({ id, name: `${id}.sql`, connectionId, folderId, database: "", sql: "SELECT 1", ...timestamps });

function mountLibrary(mode: "folder" | "connection" = "folder") {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    get length() {
      return storage.size;
    },
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
  });
  localStorage.setItem(SQL_LIBRARY_DISPLAY_MODE_STORAGE_KEY, mode);
  localStorage.setItem(SQL_LIBRARY_EXPANDED_CONNECTIONS_STORAGE_KEY, JSON.stringify(["first", "second"]));
  localStorage.setItem(SQL_LIBRARY_EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify(["parent", "nested", "other"]));
  const openMode = useSqlFileOpenMode();
  const previousMode = openMode.value;
  openMode.value = "double";
  const host = document.createElement("div");
  const editor = document.createElement("textarea");
  document.body.append(host, editor);
  const pinia = createPinia();
  const app = createApp(SqlLibraryPanel);
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zhMessages as DefineLocaleMessage } }));
  const store = useSavedSqlStore(pinia);
  store.folders = [folder("parent"), folder("nested", "parent"), folder("other")];
  store.files = [file("one", "parent"), file("two", "parent"), file("deep", "nested"), file("elsewhere", "other"), file("root-one"), file("root-two", undefined, "second")];
  store.loadState = "loaded";
  vi.spyOn(store, "ensureFileContent").mockResolvedValue(undefined);
  // Exercise the same capture handler that blocks the browser's page-wide select-all.
  const blockNative = (event: KeyboardEvent) => {
    if (shouldBlockAppNativeSelectAll(event)) event.preventDefault();
  };
  window.addEventListener("keydown", blockNative, true);
  app.mount(host);
  const tree = host.querySelector<HTMLElement>("[data-sql-library-select-all]")!;
  const row = (id: string, type: "file" | "folder" = "file") => host.querySelector<HTMLElement>(`[data-sql-library-${type}="${id}"]`)!;
  const selectedFiles = () => Array.from(host.querySelectorAll<HTMLElement>("[data-sql-library-file].bg-accent")).map((el) => el.dataset.sqlLibraryFile);
  const count = () => host.querySelector(".h-9 .text-muted-foreground.ml-1")?.textContent?.trim();
  const pressA = (target: HTMLElement, flags: KeyboardEventInit = { ctrlKey: true }) => {
    const event = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true, ...flags });
    target.dispatchEvent(event);
    return event;
  };
  const click = async (id: string, type: "file" | "folder" = "file", flags: MouseEventInit = {}) => {
    row(id, type).dispatchEvent(new MouseEvent("click", { bubbles: true, ...flags }));
    await nextTick();
  };
  function cleanup() {
    app.unmount();
    window.removeEventListener("keydown", blockNative, true);
    host.remove();
    editor.remove();
    openMode.value = previousMode;
    vi.unstubAllGlobals();
  }
  return { host, editor, tree, row, selectedFiles, count, pressA, click, cleanup, openMode };
}

it("Ctrl+A selects visible siblings and replaces an earlier folder selection", async () => {
  const fixture = mountLibrary();
  try {
    await fixture.click("other", "folder", { ctrlKey: true });
    await fixture.click("one", "file", { ctrlKey: true });
    expect(document.activeElement).toBe(fixture.tree);
    expect(fixture.pressA(fixture.tree).defaultPrevented).toBe(true);
    await nextTick();
    expect(fixture.selectedFiles()).toEqual(["one", "two"]);
    expect(fixture.count()).toBe("(2)");
    expect(fixture.row("other", "folder").classList.contains("bg-accent")).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

it("keeps Cmd+A in the focused folder's parent level and leaves editor/search shortcuts alone", async () => {
  const fixture = mountLibrary();
  try {
    await fixture.click("nested", "folder");
    fixture.pressA(fixture.tree, { metaKey: true });
    await nextTick();
    expect(fixture.selectedFiles()).toEqual(["one", "two"]);
    expect(fixture.count()).toBe("(2)");
    fixture.editor.focus();
    expect(fixture.pressA(fixture.editor).defaultPrevented).toBe(false);
    const search = fixture.host.querySelector<HTMLInputElement>("[data-sql-library-search]")!;
    search.focus();
    expect(fixture.pressA(search).defaultPrevented).toBe(false);
    await nextTick();
    expect(fixture.count()).toBe("(2)");
  } finally {
    fixture.cleanup();
  }
});

it("limits root selection to the focused connection and keeps single-click list focus", async () => {
  const fixture = mountLibrary("connection");
  try {
    fixture.openMode.value = "single";
    await fixture.click("root-one");
    expect(document.activeElement).toBe(fixture.tree);
    expect(shouldFocusQueryEditorOnMount()).toBe(false);
    fixture.pressA(fixture.tree, { ctrlKey: true, shiftKey: true });
    await nextTick();
    expect(fixture.count()).toBeUndefined();
    fixture.pressA(fixture.tree);
    await nextTick();
    expect(fixture.selectedFiles()).toEqual(["root-one"]);
    expect(fixture.count()).toBe("(1)");
  } finally {
    fixture.cleanup();
  }
});
