// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { expect, it, onTestFinished, vi } from "vitest";
import { createQueryEditorNativeSelectionGuard, keepNativeSelectionParkedDuringDrag } from "../queryEditorNativeSelection";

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

function guardedEditor(enabled = true, parkLongSelections = true) {
  // Happy DOM emits selectionchange synchronously, re-entering CodeMirror mid-transaction.
  const skipSynchronousChange = (event: Event) => event.stopImmediatePropagation();
  document.addEventListener("selectionchange", skipSynchronousChange, true);
  onTestFinished(() => document.removeEventListener("selectionchange", skipSynchronousChange, true));
  const view = new EditorView({
    parent: document.body,
    doc: "select a, b from t;\n".repeat(100),
    extensions: [createQueryEditorNativeSelectionGuard(ViewPlugin, { enabled, parkLongSelections, inputHandler: EditorView.inputHandler })],
  });
  view.focus();
  view.dispatch({ selection: { anchor: 7 } });
  return view;
}

it("never publishes a range during a short drag, on release, or while extending it by keyboard", () => {
  const view = guardedEditor();
  const selection = document.getSelection()!;
  const extend = vi.spyOn(selection, "extend");
  const drag = keepNativeSelectionParkedDuringDrag(view);
  try {
    for (let head = 8; head <= 18; head++) view.dispatch({ selection: { anchor: 7, head }, userEvent: "select.pointer" });
    drag.release();
    expect(view.state.sliceDoc(7, view.state.selection.main.head)).toBe("a, b from t");
    for (let head = 19; head <= 130; head++) view.dispatch({ selection: { anchor: 7, head }, userEvent: "select" });
    expect(extend).not.toHaveBeenCalled();
    expect(selection.isCollapsed).toBe(true);
    expect(view.state.selection.main.head).toBe(130);
    view.dispatch({ selection: { anchor: 15 }, userEvent: "select.pointer" });
    expect(view.posAtDOM(selection.focusNode!, selection.focusOffset)).toBe(15);
  } finally {
    extend.mockRestore();
    drag.release();
    view.destroy();
  }
});

it.each([9, 1500])("keeps the range private when focus returns with no native anchor (head %i)", (head) => {
  const view = guardedEditor();
  const selection = document.getSelection()!;
  const field = document.body.appendChild(document.createElement("input"));
  const extend = vi.spyOn(selection, "extend");
  try {
    view.dispatch({ selection: { anchor: 7, head } });
    field.focus();
    selection.removeAllRanges();
    view.focus();
    expect(extend).not.toHaveBeenCalled();
    expect(selection.isCollapsed).toBe(true);
    expect(view.contentDOM.contains(selection.focusNode)).toBe(true);
    expect(view.state.selection.main.head).toBe(head);
  } finally {
    extend.mockRestore();
    field.remove();
    view.destroy();
  }
});

it("replaces the reverse selection once when WebKit sends input immediately after mouseup without keydown", () => {
  const view = guardedEditor();
  const drag = keepNativeSelectionParkedDuringDrag(view);
  try {
    const before = view.state.doc.toString();
    view.dispatch({ selection: { anchor: 11, head: 7 }, userEvent: "select.pointer" });
    drag.release();
    const input = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: "列" });
    view.contentDOM.dispatchEvent(input);
    expect(input.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(before.slice(0, 7) + "列" + before.slice(11));
    expect(view.state.selection.main.head).toBe(8);
  } finally {
    drag.release();
    view.destroy();
  }
});

it.each([
  [false, true],
  [true, false],
])("preserves native short ranges with enabled=%s and parking=%s", (enabled, parking) => {
  const view = guardedEditor(enabled, parking);
  try {
    view.dispatch({ selection: { anchor: 7, head: 11 } });
    expect(document.getSelection()!.toString()).toBe("a, b");
  } finally {
    view.destroy();
  }
});

it.each(["c", "x"])("restores the native range for Cmd+%s and parks it again if it survives the command", async (key) => {
  const view = guardedEditor();
  try {
    view.dispatch({ selection: { anchor: 11, head: 7 } });
    expect(document.getSelection()!.isCollapsed).toBe(true);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, metaKey: true, key }));
    expect(document.getSelection()!.toString()).toBe("a, b");
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    expect(document.getSelection()!.isCollapsed).toBe(true);
    expect(view.state.selection.main.anchor).toBe(11);
    expect(view.state.selection.main.head).toBe(7);
  } finally {
    view.destroy();
  }
});

it("lets the IME replace a selected word at its actual position", () => {
  const view = guardedEditor();
  try {
    view.dispatch({ selection: { anchor: 7, head: 11 } });
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(document.getSelection()!.toString()).toBe("a, b");
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  } finally {
    view.destroy();
  }
});

it("leaves a different field's selection and clipboard alone while the editor keeps its selection", () => {
  const view = guardedEditor();
  const field = view.dom.appendChild(document.createElement("input"));
  try {
    view.dispatch({ selection: { anchor: 7, head: 11 } });
    field.focus();
    field.value = "search";
    field.select();
    const copy = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
    field.dispatchEvent(copy);
    expect(copy.defaultPrevented).toBe(false);
    expect(field.selectionEnd).toBe(6);
    expect(view.state.selection.main.head).toBe(11);
  } finally {
    view.destroy();
  }
});
