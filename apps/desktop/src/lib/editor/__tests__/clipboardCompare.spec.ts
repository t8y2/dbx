// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { applyClipboardCompareSnapshot, captureClipboardCompareSnapshot, clipboardCompareSideText, paneDocumentText, type ClipboardCompareSnapshot } from "@/lib/editor/clipboardCompare";

const views: EditorView[] = [];

function createView(doc: string, selection?: { anchor: number; head?: number }): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, selection }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

describe("captureClipboardCompareSnapshot", () => {
  it("captures the whole document when the selection is empty", () => {
    const view = createView("SELECT a\nFROM t");
    const snapshot = captureClipboardCompareSnapshot(view, "SELECT b\nFROM t");
    expect(snapshot).toEqual({
      editorText: "SELECT a\nFROM t",
      clipboardText: "SELECT b\nFROM t",
      selectionOnly: false,
      selection: null,
      documentText: "SELECT a\nFROM t",
    });
  });

  it("captures the selected range and its absolute offsets", () => {
    const view = createView("SELECT a\nFROM t\nWHERE x = 1", { anchor: 9, head: 15 });
    const snapshot = captureClipboardCompareSnapshot(view, "FROM other");
    expect(snapshot.editorText).toBe("FROM t");
    expect(snapshot.selectionOnly).toBe(true);
    expect(snapshot.selection).toEqual({ from: 9, to: 15 });
    expect(snapshot.documentText).toBe("SELECT a\nFROM t\nWHERE x = 1");
  });
});

describe("applyClipboardCompareSnapshot", () => {
  const wholeDocSnapshot = (view: EditorView, clipboardText: string): ClipboardCompareSnapshot => captureClipboardCompareSnapshot(view, clipboardText);

  it("replaces the captured selection with the edited text", () => {
    const view = createView("SELECT a\nFROM t\nWHERE x = 1", { anchor: 0, head: 8 });
    const snapshot = captureClipboardCompareSnapshot(view, "SELECT b");
    expect(applyClipboardCompareSnapshot(view, snapshot, "SELECT b")).toBe("applied");
    expect(view.state.doc.toString()).toBe("SELECT b\nFROM t\nWHERE x = 1");
    expect(view.state.selection.main.head).toBe(8);
  });

  it("replaces the whole document when nothing was selected", () => {
    const view = createView("SELECT a\nFROM t");
    const snapshot = wholeDocSnapshot(view, "x");
    expect(applyClipboardCompareSnapshot(view, snapshot, "SELECT b\nFROM t\nLIMIT 1")).toBe("applied");
    expect(view.state.doc.toString()).toBe("SELECT b\nFROM t\nLIMIT 1");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it("treats identical text as a no-op that still reports applied", () => {
    const view = createView("SELECT a\nFROM t");
    const snapshot = wholeDocSnapshot(view, "x");
    view.dispatch({ selection: { anchor: 3 } });
    expect(applyClipboardCompareSnapshot(view, snapshot, "SELECT a\nFROM t")).toBe("applied");
    expect(view.state.doc.toString()).toBe("SELECT a\nFROM t");
    expect(view.state.selection.main.head).toBe(3);
  });

  it("refuses with stale when the document changed after the snapshot was taken", () => {
    const view = createView("SELECT a\nFROM t");
    const snapshot = wholeDocSnapshot(view, "x");
    view.dispatch({ changes: { from: 0, to: 0, insert: "-- edited\n" } });
    expect(applyClipboardCompareSnapshot(view, snapshot, "SELECT b\nFROM t")).toBe("stale");
    expect(view.state.doc.toString()).toBe("-- edited\nSELECT a\nFROM t");
  });

  it("refuses when the editor or the snapshot is read-only or missing", () => {
    const view = createView("SELECT a");
    const snapshot = wholeDocSnapshot(view, "x");
    expect(applyClipboardCompareSnapshot(view, snapshot, "SELECT b", true)).toBe("read-only");
    expect(applyClipboardCompareSnapshot(null, snapshot, "SELECT b")).toBe("unavailable");
    expect(applyClipboardCompareSnapshot(view, null, "SELECT b")).toBe("unavailable");

    const readOnlyView = new EditorView({
      state: EditorState.create({ doc: "SELECT a", extensions: [EditorState.readOnly.of(true)] }),
      parent: document.body,
    });
    views.push(readOnlyView);
    expect(applyClipboardCompareSnapshot(readOnlyView, wholeDocSnapshot(readOnlyView, "x"), "SELECT b")).toBe("read-only");
  });
});

describe("clipboardCompareSideText / paneDocumentText", () => {
  it("returns snapshot text per side and edited overrides", () => {
    const snapshot: ClipboardCompareSnapshot = {
      editorText: "SELECT a",
      clipboardText: "SELECT b",
      selectionOnly: false,
      selection: null,
      documentText: "SELECT a",
    };
    expect(clipboardCompareSideText(snapshot, "editor")).toBe("SELECT a");
    expect(clipboardCompareSideText(snapshot, "clipboard")).toBe("SELECT b");
    expect(clipboardCompareSideText(snapshot, "editor", { editor: "SELECT c", clipboard: "SELECT d" })).toBe("SELECT c");
    expect(clipboardCompareSideText(snapshot, "clipboard", { editor: "SELECT c", clipboard: "SELECT d" })).toBe("SELECT d");
  });

  it("reads pane text from a CodeMirror document and tolerates a missing one", () => {
    expect(paneDocumentText(EditorState.create({ doc: "SELECT 1\nFROM dual" }).doc)).toBe("SELECT 1\nFROM dual");
    expect(paneDocumentText(undefined)).toBe("");
  });
});
