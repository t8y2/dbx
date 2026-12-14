// @vitest-environment happy-dom

import * as langSql from "@codemirror/lang-sql";
import { sql } from "@codemirror/lang-sql";
import { forceParsing, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { SQL_FUNCTION_NAME_CLASS, createSqlFunctionHighlight } from "@/lib/editor/codemirrorSqlFunctionHighlight";
import { IDE_EDITOR_THEMES, loadEditorTheme } from "@/lib/editor/editorThemes";
import { DEFAULT_CUSTOM_THEME_COLORS } from "@/stores/settingsStore";

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
});

function mount(doc: string, theme?: import("@codemirror/state").Extension) {
  const dialect = createDbxCodeMirrorSqlDialect(langSql, "oracle", "oracle");
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [sql({ dialect }), createSqlFunctionHighlight({ ViewPlugin, Decoration, syntaxTree }), theme ?? []],
    }),
    parent: document.body,
  });
  return view;
}

function decoratedTexts(editor: EditorView): string[] {
  // Under CI load the initial parse can yield before reaching the second call.
  expect(forceParsing(editor, editor.state.doc.length, 1000)).toBe(true);
  return Array.from(editor.dom.querySelectorAll(`.${SQL_FUNCTION_NAME_CLASS}`)).map((node) => node.textContent ?? "");
}

/** style-mod mounts the editor theme as document-owned `<style>` rules. */
function mountedCss(): string {
  return Array.from(document.head.querySelectorAll("style"))
    .map((node) => node.textContent ?? "")
    .join("\n");
}

describe("createSqlFunctionHighlight", () => {
  it("marks function calls so the theme can colour them", () => {
    const editor = mount("SELECT count(*), nvl(a, b) FROM t");
    expect(decoratedTexts(editor)).toEqual(["count", "nvl"]);
  });

  it("leaves clause keywords and table column lists untouched", () => {
    const editor = mount("INSERT INTO t (a, b) SELECT x FROM u WHERE id IN (1, 2)");
    expect(decoratedTexts(editor)).toEqual([]);
  });

  it("rebuilds decorations when the document changes", () => {
    const editor = mount("SELECT 1 FROM t");
    expect(decoratedTexts(editor)).toEqual([]);

    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "SELECT upper(c) FROM t" } });
    expect(decoratedTexts(editor)).toEqual(["upper"]);
  });

  // #16791: the grammar has no function token, so the decoration only shows the
  // chosen colour if the built-in/custom and IDE themes both style the class.
  it("binds the custom theme's function colour to the decoration class", async () => {
    const theme = await loadEditorTheme("custom", "dark", { ...DEFAULT_CUSTOM_THEME_COLORS, function: "#123456" });
    expect(decoratedTexts(mount("SELECT count(*) FROM t", theme))).toEqual(["count"]);
    expect(mountedCss()).toMatch(/\.cm-sql-function-name[^{}]*\{[^{}]*color:\s*#123456 !important/);
  });

  it("binds the IDE themes' function colour to the decoration class as well", async () => {
    mount("SELECT count(*) FROM t", await loadEditorTheme("idea-dark", "dark"));
    expect(mountedCss()).toMatch(new RegExp(`\\.cm-sql-function-name[^{}]*\\{[^{}]*color:\\s*${IDE_EDITOR_THEMES.ideaDark.function} !important`));
  });
});
