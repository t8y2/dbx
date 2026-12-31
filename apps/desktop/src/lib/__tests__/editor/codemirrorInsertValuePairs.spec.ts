// @vitest-environment happy-dom
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { createInsertValueHintsExtension, requestInsertValueHintsRefresh } from "@/lib/editor/codemirrorInsertValueHints";

it("highlights explicit columns and complete expressions in both directions without reparsing on cursor movement", () => {
  const sql = "SELECT 0; INSERT INTO t ([id], [label]) VALUES (1, concat('x,y', 2)), (2, 'z'); INSERT INTO u (a,b) VALUES (42);";
  let enabled = true;
  const getDialectId = vi.fn(() => "sqlserver");
  const view = new EditorView({ doc: sql, extensions: [createInsertValueHintsExtension({ getDialectId, isEnabled: () => enabled })] });
  const pairs = () => Array.from(view.dom.querySelectorAll(".cm-insert-value-pair"), (element) => element.textContent);
  const move = (text: string) => view.dispatch({ selection: { anchor: sql.indexOf(text) + 1 } });
  try {
    const parsed = getDialectId.mock.calls.length;
    move("[label]");
    expect(pairs()).toEqual(["[label]", "concat('x,y', 2)", "'z'"]);
    move("x,y");
    expect(pairs()).toEqual(["[label]", "concat('x,y', 2)"]);
    move("'z'");
    expect(pairs()).toEqual(["[label]", "'z'"]);
    move("VALUES");
    expect(pairs()).toEqual([]);
    move("42");
    expect(pairs()).toEqual([]);
    expect(getDialectId).toHaveBeenCalledTimes(parsed);
    move("[id]");
    expect(pairs()).toEqual(["[id]", "1", "2"]);
    enabled = false;
    requestInsertValueHintsRefresh(view);
    expect(pairs()).toEqual([]);
    enabled = true;
    requestInsertValueHintsRefresh(view);
    expect(pairs()).toEqual(["[id]", "1", "2"]);
    view.dispatch({ changes: { from: sql.indexOf("VALUES"), to: sql.length } });
    expect(pairs()).toEqual([]);
  } finally {
    view.destroy();
  }
});
