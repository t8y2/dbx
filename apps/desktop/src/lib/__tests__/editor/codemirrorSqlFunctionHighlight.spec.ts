// @vitest-environment happy-dom

import * as langSql from "@codemirror/lang-sql";
import { sql } from "@codemirror/lang-sql";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createDbxCodeMirrorSqlDialect } from "@/lib/editor/codemirrorSqlDialect";
import { SQL_FUNCTION_NAME_CLASS, createSqlFunctionHighlight } from "@/lib/editor/codemirrorSqlFunctionHighlight";

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
});

function mount(doc: string) {
  const dialect = createDbxCodeMirrorSqlDialect(langSql, "oracle", "oracle");
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [sql({ dialect }), createSqlFunctionHighlight({ ViewPlugin, Decoration, syntaxTree })],
    }),
    parent: document.body,
  });
  return view;
}

function decoratedTexts(editor: EditorView): string[] {
  return Array.from(editor.dom.querySelectorAll(`.${SQL_FUNCTION_NAME_CLASS}`)).map((node) => node.textContent ?? "");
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
});
