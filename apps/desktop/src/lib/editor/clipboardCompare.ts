import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { sqlDocumentText } from "./sqlDocumentText";

/** Which pane of the compare dialog a side label or copy button belongs to. */
export type ClipboardCompareSide = "editor" | "clipboard";

/**
 * Immutable view of one "compare with clipboard" session.
 *
 * The dialog edits temporary copies only, so the snapshot keeps everything
 * needed to write the edited text back later: the compared range, the text it
 * had, and the whole-document text at open time (used to detect that the
 * underlying editor changed while the dialog was open).
 */
export interface ClipboardCompareSnapshot {
  /** Original text of the compared range (selection, or the whole document). */
  editorText: string;
  clipboardText: string;
  /** True when only the selected text of the editor is compared, not the whole document. */
  selectionOnly: boolean;
  /** Absolute selection range captured at open; null when the whole document is compared. */
  selection: { from: number; to: number } | null;
  /** Whole-document text at open; any later change makes applying unsafe. */
  documentText: string;
}

/**
 * Captures the editor side of a comparison session.
 *
 * The selection is only read here, never modified: the dialog's panes are the
 * only editable surfaces and they work on copies.
 */
export function captureClipboardCompareSnapshot(view: EditorView, clipboardText: string): ClipboardCompareSnapshot {
  const selection = view.state.selection.main;
  const selectionOnly = !selection.empty;
  const documentText = sqlDocumentText(view.state.doc);
  return {
    editorText: selectionOnly ? view.state.sliceDoc(selection.from, selection.to) : documentText,
    clipboardText,
    selectionOnly,
    selection: selectionOnly ? { from: selection.from, to: selection.to } : null,
    documentText,
  };
}

export type ClipboardCompareApplyOutcome = "applied" | "stale" | "read-only" | "unavailable";

/**
 * Writes the edited editor-side text back into the document.
 *
 * Refuses with `"stale"` when the document changed while the dialog was open:
 * the captured selection offsets would then point at unrelated text, so the
 * user has to restart the comparison instead of silently overwriting edits.
 */
export function applyClipboardCompareSnapshot(view: EditorView | null, snapshot: ClipboardCompareSnapshot | null, text: string, readOnly = false): ClipboardCompareApplyOutcome {
  if (!view || !snapshot) return "unavailable";
  if (readOnly || view.state.readOnly) return "read-only";
  // `sqlDocumentText` is cached per immutable document revision, so this is an
  // exact, O(1) staleness check rather than a re-serialization of the text.
  if (sqlDocumentText(view.state.doc) !== snapshot.documentText) return "stale";

  const target = snapshot.selection ?? { from: 0, to: view.state.doc.length };
  // Applying unchanged text is a no-op: close without dispatching so the editor
  // gains no empty undo entry and the cursor does not move.
  if (view.state.sliceDoc(target.from, target.to) === text) return "applied";
  view.dispatch({
    changes: { from: target.from, to: target.to, insert: text },
    selection: { anchor: target.from + text.length },
    scrollIntoView: true,
    userEvent: "input.paste",
  });
  return "applied";
}

/** Text of a CodeMirror document, used for copy buttons and reset baselines. */
export function clipboardCompareSideText(snapshot: ClipboardCompareSnapshot, side: ClipboardCompareSide, edited?: { editor: string; clipboard: string }): string {
  if (!edited) return side === "editor" ? snapshot.editorText : snapshot.clipboardText;
  return side === "editor" ? edited.editor : edited.clipboard;
}

/** The document a merge-view pane holds, or "" while the editors are still loading. */
export function paneDocumentText(doc: Text | undefined): string {
  return doc ? sqlDocumentText(doc) : "";
}
