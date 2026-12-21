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
