// @vitest-environment happy-dom
import { createApp, nextTick } from "vue";
import { createPinia } from "pinia";
import { createI18n, type DefineLocaleMessage } from "vue-i18n";
import { expect, it, vi } from "vitest";
import zhMessages from "@/i18n/locales/zh-CN";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSqlFileOpenMode } from "@/lib/sqlFile/sqlFileInteraction";
import { shouldBlockAppNativeSelectAll } from "@/lib/common/clipboard";
import { shouldFocusQueryEditorOnMount } from "@/lib/editor/queryEditorFocus";
import { SQL_LIBRARY_DISPLAY_MODE_STORAGE_KEY, SQL_LIBRARY_EXPANDED_CONNECTIONS_STORAGE_KEY, SQL_LIBRARY_EXPANDED_FOLDERS_STORAGE_KEY } from "@/lib/savedSql/savedSqlUiState";
import type { SavedSqlFile, SavedSqlFolder } from "@/types/database";
import SqlLibraryPanel from "./SqlLibraryPanel.vue";

vi.mock("@/lib/app/savedSqlEditorPosition", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app/savedSqlEditorPosition")>()),
  refreshSavedSqlEditorPositions: vi.fn(async () => undefined),
}));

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
  // Simulate the parent editor boundary: an explicit open requests the editor's
  // focus, unless a later selection has already retaken the library focus.
  const focusRequest = vi.fn((_tabId: string) => {
    if (shouldFocusQueryEditorOnMount()) editor.focus();
  });
  const app = createApp(SqlLibraryPanel, { onFocusEditor: focusRequest });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "zh", messages: { zh: zhMessages as DefineLocaleMessage } }));
  const store = useSavedSqlStore(pinia);
  store.folders = [folder("parent"), folder("nested", "parent"), folder("other")];
  store.files = [file("one", "parent"), file("two", "parent"), file("deep", "nested"), file("elsewhere", "other"), file("root-one"), file("root-two", undefined, "second")];
  store.loadState = "loaded";
  vi.spyOn(store, "ensureFileContent").mockResolvedValue(undefined);
  vi.spyOn(store, "recordFileUsage").mockResolvedValue(undefined);
  const openSavedSql = vi.spyOn(useQueryStore(pinia), "openSavedSql").mockReturnValue("query-tab");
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
  return { host, editor, tree, row, selectedFiles, count, pressA, click, cleanup, openMode, store, openSavedSql, focusRequest };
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

it("limits root selection to the focused connection when the click is selection-only", async () => {
  const fixture = mountLibrary("connection");
  try {
    // A single click in double-open mode selects the row rather than opening it.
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

it("hands focus to the editor for single-click opens, including an already-open tab, while modified clicks retain the list", async () => {
  const fixture = mountLibrary();
  try {
    fixture.openMode.value = "single";
    vi.mocked(fixture.store.ensureFileContent).mockImplementation(async (id) => fixture.store.getFile(id));
    for (let i = 0; i < 2; i++) {
      // The WebView can focus the list on mousedown before the click.
      fixture.tree.focus();
      await fixture.click("one");
      await vi.waitFor(() => expect(fixture.focusRequest).toHaveBeenCalledTimes(i + 1));
      expect(fixture.openSavedSql).toHaveBeenLastCalledWith(expect.objectContaining({ id: "one" }), { targetMode: undefined, reveal: undefined });
      expect(document.activeElement).toBe(fixture.editor);
      expect(fixture.pressA(fixture.editor).defaultPrevented).toBe(false);
    }

    await fixture.click("one", "file", { ctrlKey: true });
    expect(document.activeElement).toBe(fixture.tree);
    expect(shouldFocusQueryEditorOnMount()).toBe(false);
    fixture.pressA(fixture.tree);
    await nextTick();
    expect(fixture.selectedFiles()).toEqual(["one", "two"]);
    expect(fixture.count()).toBe("(2)");
    expect(fixture.openSavedSql).toHaveBeenCalledTimes(2);
  } finally {
    fixture.cleanup();
  }
});

it("hands focus to the editor when double-clicking or choosing Open SQL from the context menu", async () => {
  const fixture = mountLibrary();
  try {
    vi.mocked(fixture.store.ensureFileContent).mockImplementation(async (id) => fixture.store.getFile(id));
    await fixture.click("one");
    expect(document.activeElement).toBe(fixture.tree);
    expect(fixture.openSavedSql).not.toHaveBeenCalled();
    fixture.row("one").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 }));
    await vi.waitFor(() => expect(fixture.focusRequest).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(fixture.editor);

    await fixture.click("two");
    expect(document.activeElement).toBe(fixture.tree);
    fixture.row("two").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    await nextTick();
    const openButton = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")).find((button) => button.textContent?.trim() === "打开 SQL");
    expect(openButton).toBeDefined();
    openButton!.click();
    await vi.waitFor(() => expect(fixture.focusRequest).toHaveBeenCalledTimes(2));
    expect(fixture.openSavedSql).toHaveBeenLastCalledWith(expect.objectContaining({ id: "two" }), { targetMode: undefined, reveal: undefined });
    expect(document.activeElement).toBe(fixture.editor);
  } finally {
    fixture.cleanup();
  }
});

it("does not steal list focus if the user starts selecting while file content is loading", async () => {
  const fixture = mountLibrary();
  try {
    fixture.openMode.value = "single";
    let finishOpen!: (file: SavedSqlFile | undefined) => void;
    vi.mocked(fixture.store.ensureFileContent).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        }),
    );
    fixture.tree.focus();
    await fixture.click("one");
    expect(document.activeElement).not.toBe(fixture.tree);
    await fixture.click("two", "file", { shiftKey: true });
    expect(document.activeElement).toBe(fixture.tree);
    finishOpen(fixture.store.getFile("one"));
    await vi.waitFor(() => expect(fixture.focusRequest).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(fixture.tree);
    fixture.pressA(fixture.tree);
    await nextTick();
    expect(fixture.count()).toBe("(2)");
  } finally {
    fixture.cleanup();
  }
});

function prepareMarquee(fixture: ReturnType<typeof mountLibrary>, viewportHeight = 320) {
  const rows = Array.from(fixture.tree.querySelectorAll<HTMLElement>("[data-sql-library-file], [data-sql-library-folder], [data-sql-library-connection]"));
  vi.spyOn(fixture.tree, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 240, viewportHeight));
  Object.defineProperties(fixture.tree, {
    clientHeight: { configurable: true, value: viewportHeight },
    clientWidth: { configurable: true, value: 240 },
    scrollHeight: { configurable: true, value: Math.max(viewportHeight, rows.length * 24) },
  });
  rows.forEach((row, index) => {
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(100, 100 + index * 24 - fixture.tree.scrollTop, 240, 24));
  });
  const y = (id: string, type: "file" | "folder" = "file") => fixture.row(id, type).getBoundingClientRect().top + 12;
  const mouse = (target: EventTarget, type: string, x: number, y: number, buttons: number, flags: MouseEventInit = {}) => target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y, ...flags }));
  const start = (id: string, flags: MouseEventInit = {}) => mouse(fixture.row(id), "mousedown", 140, y(id), 1, flags);
  const move = (x: number, y: number, target: EventTarget = document) => mouse(target, "mousemove", x, y, 1);
  const release = (x: number, y: number, target: EventTarget = document) => mouse(target, "mouseup", x, y, 0);
  const overlay = () => document.querySelector<HTMLElement>("[data-sql-library-marquee]");
  return { y, mouse, start, move, release, overlay };
}

it("shows the marquee after the rightward threshold, selects downward, and retains selection after mouseup/click", async () => {
  const fixture = mountLibrary();
  try {
    const drag = prepareMarquee(fixture);
    const moveSpy = vi.spyOn(fixture.store, "moveFileToFolder").mockResolvedValue(undefined);
    const reorderSpy = vi.spyOn(fixture.store, "reorderFiles").mockResolvedValue(undefined);
    drag.start("one");
    drag.move(150, drag.y("one"));
    await nextTick();
    expect(drag.overlay()).toBeNull();
    drag.move(164, drag.y("one"));
    await nextTick();
    expect(drag.overlay()?.style.width).toBe("24px");
    expect(fixture.count()).toBe("(1)");
    drag.move(195, drag.y("two"), fixture.row("two"));
    await nextTick();
    expect(fixture.selectedFiles()).toEqual(["one", "two"]);
    expect(fixture.count()).toBe("(2)");
    drag.release(195, drag.y("two"), fixture.row("two"));
    // Native mouseup is followed by a synthesized click on the row or its common ancestor.
    drag.mouse(fixture.row("two"), "click", 195, drag.y("two"), 0);
    await nextTick();
    expect(drag.overlay()).toBeNull();
    expect(fixture.selectedFiles()).toEqual(["one", "two"]);
    expect(fixture.count()).toBe("(2)");
    expect(moveSpy).not.toHaveBeenCalled();
    expect(reorderSpy).not.toHaveBeenCalled();
    expect(fixture.store.ensureFileContent).not.toHaveBeenCalled();
  } finally {
    fixture.cleanup();
  }
});

it("selects upward across visible file rows, ignores folders, and restores the old selection on Escape", async () => {
  const fixture = mountLibrary();
  try {
    await fixture.click("other", "folder", { ctrlKey: true });
    const drag = prepareMarquee(fixture);
    drag.start("two");
    drag.move(165, drag.y("two"));
    drag.move(190, drag.y("elsewhere"));
    await nextTick();
    expect(drag.overlay()).not.toBeNull();
    expect(fixture.selectedFiles()).toEqual(["elsewhere", "deep", "one", "two"]);
    expect(fixture.count()).toBe("(4)");
    expect(fixture.row("other", "folder").classList.contains("bg-accent")).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    drag.release(190, drag.y("elsewhere"), fixture.row("elsewhere"));
    drag.mouse(fixture.row("elsewhere"), "click", 190, drag.y("elsewhere"), 0);
    await nextTick();
    expect(drag.overlay()).toBeNull();
    expect(fixture.selectedFiles()).toEqual([]);
    expect(fixture.count()).toBe("(1)");
    expect(fixture.row("other", "folder").classList.contains("bg-accent")).toBe(true);
  } finally {
    fixture.cleanup();
  }
});

it("preserves normal vertical reorder and ignores modifier drags", async () => {
  const fixture = mountLibrary();
  try {
    const drag = prepareMarquee(fixture);
    const reorderSpy = vi.spyOn(fixture.store, "reorderFiles").mockResolvedValue(undefined);
    drag.start("one", { ctrlKey: true });
    drag.move(180, drag.y("two"));
    await nextTick();
    expect(drag.overlay()).toBeNull();
    drag.release(180, drag.y("two"));
    drag.start("one");
    drag.move(140, drag.y("two") + 4, fixture.row("two"));
    await nextTick();
    expect(drag.overlay()).toBeNull();
    drag.release(140, drag.y("two") + 4, fixture.row("two"));
    expect(reorderSpy).toHaveBeenCalledWith("one", "two", "after");
  } finally {
    fixture.cleanup();
  }
});

it("keeps the marquee anchored to content while scrolling and cancels if the button is lost", async () => {
  const fixture = mountLibrary();
  try {
    const drag = prepareMarquee(fixture, 120);
    drag.start("elsewhere");
    drag.move(170, drag.y("elsewhere"));
    fixture.tree.scrollTop = 48;
    fixture.tree.dispatchEvent(new Event("scroll"));
    drag.move(185, 210);
    await nextTick();
    expect(drag.overlay()).not.toBeNull();
    expect(drag.overlay()?.style.top).toBe("100px");
    expect(fixture.selectedFiles()).toContain("elsewhere");
    drag.mouse(document, "mousemove", 185, 210, 0);
    await nextTick();
    expect(drag.overlay()).toBeNull();
    expect(fixture.count()).toBeUndefined();
  } finally {
    fixture.cleanup();
  }
});
