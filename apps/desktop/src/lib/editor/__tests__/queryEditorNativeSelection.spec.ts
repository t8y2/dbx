// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import { keepNativeSelectionParkedDuringDrag } from "../queryEditorNativeSelection";

it("restores a reverse whitespace selection before input can arrive on mouseup", () => {
  const prefix = "select 1;\n".repeat(188) + "SELECT t.*";
  const gap = "\n\n\n    ";
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: prefix + gap + "from t", selection: { anchor: prefix.length + gap.length, head: prefix.length } }),
  });
  try {
    const start = view.domAtPos(prefix.length);

    const selection = document.getSelection()!;
    selection.collapse(start.node, start.offset);
    const drag = keepNativeSelectionParkedDuringDrag(view);
    expect(selection.anchorNode).toBe(view.contentDOM);
    drag.release();
    expect(view.posAtDOM(selection.focusNode!, selection.focusOffset)).toBe(prefix.length);
    expect(view.posAtDOM(selection.anchorNode!, selection.anchorOffset)).toBe(prefix.length + gap.length);
  } finally {
    view.destroy();
  }
});

it("publishes the clicked caret before a drag ends so native input uses the right offset", () => {
  const firstLine = "CREATE OR REPLACE PROCEDURE PROC_HELLO_DM";
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: firstLine + "\n\n\nAS", selection: { anchor: 5, head: 12 } }),
  });
  const start = view.domAtPos(5);
  const selection = document.getSelection()!;
  selection.collapse(start.node, start.offset);
  const drag = keepNativeSelectionParkedDuringDrag(view);
  try {
    expect(selection.anchorNode).toBe(view.contentDOM);
    view.dispatch({ selection: { anchor: firstLine.length }, userEvent: "select.pointer" });
    expect(view.posAtDOM(selection.focusNode!, selection.focusOffset)).toBe(firstLine.length);
    expect(selection.isCollapsed).toBe(true);
  } finally {
    drag.release();
    view.destroy();
  }
});
