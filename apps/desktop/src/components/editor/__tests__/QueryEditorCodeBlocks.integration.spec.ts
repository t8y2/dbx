// @vitest-environment happy-dom

import { undo } from "@codemirror/commands";
import { foldEffect, foldedRanges } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";
import { createI18n } from "vue-i18n";
import QueryEditor from "../QueryEditor.vue";
import type { QueryEditorProps } from "../queryEditorTypes";
import { useSettingsStore } from "@/stores/settingsStore";
import { executableStatementRanges } from "@/lib/sql/sqlStatementRanges";
import type { SqlExecutionSnapshot } from "@/lib/sql/sqlExecutionTarget";

let app: App | undefined;
let host: HTMLElement | undefined;
const blockSynchronousSelectionChange = (event: Event) => event.stopImmediatePropagation();

beforeEach(() => {
  // Browsers deliver selectionchange asynchronously. happy-dom delivers it
  // synchronously during CodeMirror's DOM update, causing reentrant updates.
  document.addEventListener("selectionchange", blockSynchronousSelectionChange, true);
});

afterEach(() => {
  document.removeEventListener("selectionchange", blockSynchronousSelectionChange, true);
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

async function mountCodeBlockEditor(sql: string, opts: { layout?: "full" | "grouped"; locateCursorOnGutterExecute?: boolean } = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore(pinia);
  settings.editorSettings.showStatementRunButtons = true;
  settings.editorSettings.sidebarMenuLayout = opts.layout ?? "full";
  if (opts.locateCursorOnGutterExecute !== undefined) {
    settings.editorSettings.locateCursorOnGutterExecute = opts.locateCursorOnGutterExecute;
  }

  const onExecute = vi.fn<(snapshot: SqlExecutionSnapshot) => void>();
  const props = reactive<QueryEditorProps>({
    modelValue: sql,
    tabId: "code-blocks-test",
    databaseType: "mysql",
    dialect: "mysql",
    autoFocus: false,
  });

  host = document.createElement("div");
  document.body.append(host);
  app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        "onUpdate:modelValue": (value: string) => {
          props.modelValue = value;
        },
        onExecute,
      }),
  });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      messages: {
        en: {
          editor: {
            codeBlock: {
              execute: "Execute code block",
              executeNamed: "Execute code block: {name}",
              defaultName: "Block",
            },
            contextMenu: {
              executeCurrent: "Execute SQL",
              defineCodeBlock: "Define as Code Block",
              executeCodeBlock: "Execute Code Block",
              executeCodeBlockNamed: "Execute Code Block: {name}",
              removeCodeBlock: "Remove Code Block",
            },
          },
        },
      },
      missingWarn: false,
      fallbackWarn: false,
    }),
  );
  app.mount(host);

  const view = await vi.waitFor(
    () => {
      const el = host!.querySelector<HTMLElement>(".cm-editor");
      expect(el).not.toBeNull();
      return EditorView.findFromDOM(el!)!;
    },
    { timeout: 5000 },
  );

  return { host: host!, props, view, onExecute };
}

async function openContextMenuAndClick(hostEl: HTMLElement, rightClickPos: number, labelSubstring: string) {
  vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(rightClickPos);
  hostEl.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 12, clientY: 12 }));
  await nextTick();
  if (![...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].some((item) => item.textContent?.includes(labelSubstring))) {
    const parent = document.querySelector<HTMLButtonElement>('[data-dbx-context-menu] [data-menu-action="common.more"]');
    if (parent) {
      parent.click();
      await nextTick();
      await nextTick();
    }
  }
  const button = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((item) => item.textContent?.includes(labelSubstring));
    expect(found, labelSubstring).toBeDefined();
    return found!;
  });
  button.click();
  await nextTick();
}

describe("QueryEditor SQL code blocks", () => {
  it("toggles only end markers and preserves existing folded regions", async () => {
    const sql = ["-- region First", "SELECT 1;", "-- endregion", "-- region Second", "SELECT 2;", "-- endregion"].join("\n");
    const { host: hostEl, view } = await mountCodeBlockEditor(sql);
    const settings = useSettingsStore();
    const endMarkers = () => hostEl.querySelectorAll('.cm-foldGutter [data-fold-side="end"]');
    await vi.waitFor(() => expect(endMarkers().length).toBe(2));
    view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(3).to }) });
    expect(endMarkers().length).toBe(1);

    settings.editorSettings.showStatementEndFoldMarkers = false;
    await nextTick();
    expect(endMarkers().length).toBe(0);
    expect(hostEl.querySelector('.cm-foldGutter [data-fold-side="start"][data-fold-action="fold"]')).not.toBeNull();
    expect(foldedRanges(view.state).size).toBe(1);

    settings.editorSettings.showStatementEndFoldMarkers = true;
    await nextTick();
    expect(endMarkers().length).toBe(1);
    expect(foldedRanges(view.state).size).toBe(1);
  });

  it("wraps selected statements via context menu, shows both block and inner statement gutter buttons, and undoes cleanly", async () => {
    const initial = ["SET @keyword = '123';", "SET @keyword = TRIM(@keyword);", "SET @is_numeric = 1;"].join("\n");
    const { host: hostEl, view } = await mountCodeBlockEditor(initial, { layout: "grouped" });

    const from = initial.indexOf("SET @keyword = '123';");
    const to = initial.indexOf("SET @is_numeric");
    view.dispatch({ selection: { anchor: from, head: to } });

    await openContextMenuAndClick(hostEl, from + 3, "Define as Code Block");

    expect(view.state.doc.toString()).toBe(["-- region Block 1", "SET @keyword = '123';", "SET @keyword = TRIM(@keyword);", "-- endregion", "SET @is_numeric = 1;"].join("\n"));
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("Block 1");

    await vi.waitFor(() => {
      const codeBlockButtons = hostEl.querySelectorAll(".cm-run-statement-marker--code-block");
      const statementButtons = hostEl.querySelectorAll(".cm-run-statement-marker--active");
      expect(codeBlockButtons).toHaveLength(1);
      expect(codeBlockButtons[0]!.tagName).toBe("BUTTON");
      expect(codeBlockButtons[0]!.getAttribute("data-code-block-marker")).toBe("true");
      expect(codeBlockButtons[0]!.getAttribute("aria-label")).toBe("Execute code block: Block 1");
      expect(codeBlockButtons[0]!.getAttribute("title")).toBe("Execute code block: Block 1");
      // Inner statements keep their individual run buttons
      expect(statementButtons).toHaveLength(3);
    });

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(initial);
  });

  it("executes the entire code block from the gutter button with exact offsets, even when folded or with an inner selection", async () => {
    const sql = ["-- region 1. Params", "SET @a = 1;", "SET @b = 2;", "-- endregion", "SELECT @a, @b;"].join("\n");
    const { host: hostEl, view, onExecute } = await mountCodeBlockEditor(sql, { locateCursorOnGutterExecute: true });

    await vi.waitFor(() => {
      expect(hostEl.querySelectorAll(".cm-run-statement-marker--code-block")).toHaveLength(1);
    });

    // Selecting a single inner statement must not hijack clicking the code block gutter button
    const innerStart = sql.indexOf("SET @b");
    view.dispatch({
      selection: { anchor: innerStart, head: innerStart + "SET @b = 2;".length },
    });

    const blockButton = hostEl.querySelector<HTMLButtonElement>(".cm-run-statement-marker--code-block")!;
    blockButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));

    expect(onExecute).toHaveBeenCalledTimes(1);
    const snapshot = onExecute.mock.calls[0]![0];
    expect(snapshot.selectedSql).toBe("SET @a = 1;\nSET @b = 2;");
    expect(snapshot.selectionFrom).toBe(sql.indexOf("SET @a = 1;"));
    expect(snapshot.selectionTo).toBe(sql.indexOf("SET @b = 2;") + "SET @b = 2;".length);

    const parsed = executableStatementRanges(snapshot.selectedSql, "mysql");
    expect(parsed.map((item) => item.sql)).toEqual(["SET @a = 1", "SET @b = 2"]);
    for (const item of parsed) {
      expect(snapshot.selectionFrom + item.from).toBe(sql.indexOf(item.sql));
    }

    // Folding the block and executing from the gutter keeps the folded block collapsed
    view.dispatch({
      selection: { anchor: sql.length, head: sql.length },
      effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(4).to }),
    });
    const foldedBlockButton = hostEl.querySelector<HTMLButtonElement>(".cm-run-statement-marker--code-block")!;
    foldedBlockButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(onExecute.mock.calls[1]![0].selectedSql).toBe("SET @a = 1;\nSET @b = 2;");

    let foldCount = 0;
    foldedRanges(view.state).between(0, view.state.doc.length, () => {
      foldCount += 1;
    });
    expect(foldCount).toBe(1);
  });

  it("keeps an outside manual selection distinct from folded region execution", async () => {
    const sql = ["SELECT 101;", "-- region Pair", "SELECT 202;", "SELECT 303;", "-- endregion", "SELECT 404;"].join("\n");
    const { host: hostEl, view, onExecute } = await mountCodeBlockEditor(sql, { locateCursorOnGutterExecute: false });
    await vi.waitFor(() => expect(hostEl.querySelector(".cm-run-statement-marker--code-block")).not.toBeNull());
    view.dispatch({
      selection: { anchor: 0, head: "SELECT 101;".length },
      effects: foldEffect.of({ from: view.state.doc.line(2).to, to: view.state.doc.line(5).to }),
    });
    // happy-dom reports zero rectangles for every gutter element. Resolve the
    // clicked second line explicitly, rather than accidentally running line 1.
    const lineAtHeight = vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.lineBlockAt(view.state.doc.line(2).from));
    try {
      hostEl.querySelector<HTMLButtonElement>(".cm-run-statement-marker--code-block")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    } finally {
      lineAtHeight.mockRestore();
    }
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute.mock.calls[0]![0].selectedSql).toBe("SELECT 202;\nSELECT 303;");
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("SELECT 101;");
    let foldCount = 0;
    foldedRanges(view.state).between(0, view.state.doc.length, () => {
      foldCount++;
    });
    expect(foldCount).toBe(1);
  });

  it.each(["full", "grouped"] as const)("executes and removes an enclosing code block via the %s context menu", async (layout) => {
    const sql = ["-- region Init", "SET @x = 1;", "SET @y = 2;", "-- endregion", "SELECT @x + @y;"].join("\n");
    const { host: hostEl, view, onExecute } = await mountCodeBlockEditor(sql, { layout });

    const insideBlock = sql.indexOf("SET @y");
    await openContextMenuAndClick(hostEl, insideBlock, "Execute Code Block: Init");

    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute.mock.calls[0]![0].selectedSql).toBe("SET @x = 1;\nSET @y = 2;");

    await openContextMenuAndClick(hostEl, insideBlock, "Remove Code Block");
    expect(view.state.doc.toString()).toBe(["SET @x = 1;", "SET @y = 2;", "SELECT @x + @y;"].join("\n"));
    await vi.waitFor(() => {
      expect(hostEl.querySelectorAll(".cm-run-statement-marker--code-block")).toHaveLength(0);
    });
  });
});
