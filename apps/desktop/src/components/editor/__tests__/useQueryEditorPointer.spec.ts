// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { expect, it, vi } from "vitest";
import { useQueryEditorPointer } from "../useQueryEditorPointer";

const firstLine = "CREATE OR REPLACE PROCEDURE PROC_HELLO_DM";
const sql = firstLine + "\n\n\nAS\n" + "  -- Body\n".repeat(120);

function pressInsideSelection() {
  const pointer = useQueryEditorPointer({
    props: { modelValue: sql },
    emit: vi.fn(),
    clearTableNavigationHover: vi.fn(),
    getInputHandler: () => EditorView.inputHandler,
  });
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: sql,
      selection: { anchor: 0, head: sql.length },
      extensions: [history(), EditorView.domEventHandlers({ mousedown: (event, current) => pointer.startEditorSelectionDrag(current, event) })],
    }),
  });
  vi.spyOn(view, "posAtCoords").mockReturnValue(firstLine.length);
  pointer.registerEditorNativeSelectionDragGuard(view);
  const pos = view.domAtPos(0);
  document.getSelection()!.collapse(pos.node, pos.offset);
  view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1 }));
  return {
    view,
    release: () => document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true })),
    dispose: () => {
      pointer.dispose();
      view.destroy();
    },
  };
}

it("commits a pending click before typing and ignores the late release", () => {
  const { view, release, dispose } = pressInsideSelection();
  try {
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "2" }));
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.selection.main.head).toBe(firstLine.length);
    view.dispatch(view.state.replaceSelection("2"));
    release();
    expect(view.state.selection.main.head).toBe(firstLine.length + 1);
  } finally {
    dispose();
  }
});

it("routes native input without keydown to the pending click exactly once", () => {
  const { view, release, dispose } = pressInsideSelection();
  try {
    const input = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: "222222" });
    view.contentDOM.dispatchEvent(input);
    expect(input.defaultPrevented).toBe(true);
    release();
    expect(view.state.doc.toString()).toBe(sql.replace(firstLine, firstLine + "222222"));
    expect(view.state.selection.main.head).toBe(firstLine.length + 6);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(sql);
  } finally {
    dispose();
  }
});

it("leaves copy shortcuts and input in another field alone", () => {
  const { view, dispose } = pressInsideSelection();
  const field = document.body.appendChild(document.createElement("input"));
  try {
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "c", ctrlKey: true }));
    field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: "2" }));
    expect(view.state.selection.main.to).toBe(sql.length);
    expect(view.state.doc.toString()).toBe(sql);
  } finally {
    field.remove();
    dispose();
  }
});
