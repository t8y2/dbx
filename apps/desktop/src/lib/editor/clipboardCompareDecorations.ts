import { getChunks, mergeViewSiblings, type Change, type Chunk } from "@codemirror/merge";
import { StateEffect, type Extension, type Range, type Text } from "@codemirror/state";
import type { Decoration as DecorationType, DecorationSet, EditorView as EditorViewType, ViewPlugin as ViewPluginType, ViewUpdate } from "@codemirror/view";
import { clipboardCompareIgnoreWhitespaceField, clipboardCompareIgnoreWhitespaceOf, CLIPBOARD_COMPARE_DISPLAY_DIFF_TIMEOUT_MS, createClipboardCompareDiffOverride, isWhitespaceOnlyChangeText } from "./clipboardCompareMergeDiff";

export const CLIPBOARD_COMPARE_CHANGE_MARK_CLASS = "cm-cc-change-text";
export const CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS = "cm-cc-change-whitespace";
export const CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS = "cm-cc-whitespace-line";
export const CLIPBOARD_COMPARE_IGNORED_LINE_CLASS = "cm-cc-ignored-line";

export interface ClipboardCompareChangeHighlightsOptions {
  EditorView: typeof EditorViewType;
  ViewPlugin: typeof ViewPluginType;
  Decoration: typeof DecorationType;
}

function clampPosition(position: number, length: number): number {
  return Math.max(0, Math.min(position, length));
}

/** Internal trigger used to rebuild once the merge view's sibling editor exists. */
const rebuildHighlights = StateEffect.define<null>();

const ignoreWhitespaceDiffOverride = createClipboardCompareDiffOverride({ ignoreWhitespace: true, timeoutMs: CLIPBOARD_COMPARE_DISPLAY_DIFF_TIMEOUT_MS });

/** Serialized document text memoized per immutable CodeMirror document. */
const docTextCache = new WeakMap<Text, string>();

function docText(doc: Text): string {
  let text = docTextCache.get(doc);
  if (text === undefined) {
    text = doc.toString();
    docTextCache.set(doc, text);
  }
  return text;
}

/**
 * Whitespace-insensitive diff of two full documents, memoized by the immutable
 * CodeMirror document objects. Both panes' highlight plugins read the same
 * pair, so an edit costs one diff per new document revision.
 */
const ignoreWhitespaceDiffCache = new WeakMap<Text, WeakMap<Text, readonly Change[]>>();

function ignoreWhitespaceDiff(docA: Text, docB: Text): readonly Change[] {
  let byB = ignoreWhitespaceDiffCache.get(docA);
  let changes = byB?.get(docB);
  if (!changes) {
    changes = ignoreWhitespaceDiffOverride(docText(docA), docText(docB));
    if (!byB) {
      byB = new WeakMap();
      ignoreWhitespaceDiffCache.set(docA, byB);
    }
    byB.set(docB, changes);
  }
  return changes;
}

/** Whether a range covers whole lines (or is empty). */
function isWholeLineSpan(doc: Text, from: number, to: number): boolean {
  if (to <= from) return true;
  const firstLine = doc.lineAt(clampPosition(from, doc.length));
  if (firstLine.from !== from) return false;
  const lastLine = doc.lineAt(clampPosition(to - 1, doc.length));
  // A line's `to` excludes its break; a span of whole lines ends after the
  // last line's break (or at the end of the document for the final line).
  return to === lastLine.to + (lastLine.to < doc.length ? 1 : 0);
}

/**
 * Draws the changed-character highlights for one side of the merge view and
 * separates whitespace-only differences from real ones.
 *
 * MergeView always runs with the exact diff (its chunks must map every
 * position between the two documents so incremental edits stay correct) and
 * with `highlightChanges: false`; this plugin draws the character highlights
 * instead:
 *
 * - exact mode renders every change, dimming whitespace-only fragments with
 *   neutral classes (#18279 feedback from gitzpw);
 * - ignore-whitespace mode draws a trimmed-line diff on top, hiding changes
 *   that only touch leading/trailing whitespace and neutralizing the merge
 *   view's line background for lines that have no remaining difference.
 */
export function createClipboardCompareChangeHighlights(options: ClipboardCompareChangeHighlightsOptions): Extension {
  const { EditorView, ViewPlugin, Decoration } = options;
  const changeMark = Decoration.mark({ class: CLIPBOARD_COMPARE_CHANGE_MARK_CLASS });
  const whitespaceMark = Decoration.mark({ class: CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS });
  const whitespaceLine = Decoration.line({ class: CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS });
  const ignoredLine = Decoration.line({ class: CLIPBOARD_COMPARE_IGNORED_LINE_CLASS });

  function buildDecorations(view: EditorViewType): DecorationSet {
    const chunkInfo = getChunks(view.state);
    const siblings = mergeViewSiblings(view);
    const ignoreWhitespace = clipboardCompareIgnoreWhitespaceOf(view.state);
    if (!chunkInfo || !chunkInfo.side || !siblings || !siblings.a || !siblings.b || (chunkInfo.chunks.length === 0 && !ignoreWhitespace)) return Decoration.none;

    const isA = chunkInfo.side === "a";
    const docA = siblings.a.state.doc;
    const docB = siblings.b.state.doc;
    const ownDoc = view.state.doc;
    const viewport = view.viewport;
    const viewportFirstLine = ownDoc.lineAt(clampPosition(viewport.from, ownDoc.length)).number;
    const viewportLastLine = ownDoc.lineAt(clampPosition(viewport.to, ownDoc.length)).number;
    const decorations: Range<DecorationType>[] = [];
    const lineWhitespaceOnly = new Map<number, boolean>();

    const markLine = (lineNumber: number, whitespaceOnly: boolean) => {
      const previous = lineWhitespaceOnly.get(lineNumber);
      lineWhitespaceOnly.set(lineNumber, previous === undefined ? whitespaceOnly : previous && whitespaceOnly);
    };

    const markChange = (aFrom: number, aTo: number, bFrom: number, bTo: number) => {
      const from = isA ? aFrom : bFrom;
      const to = isA ? aTo : bTo;
      if (to < viewport.from || from > viewport.to) return;
      const whitespaceOnly = isWhitespaceOnlyChangeText(docA.sliceString(aFrom, aTo), docB.sliceString(bFrom, bTo));
      if (to > from) decorations.push((whitespaceOnly ? whitespaceMark : changeMark).range(from, to));
      const startLine = ownDoc.lineAt(clampPosition(from, ownDoc.length)).number;
      const endLineObj = ownDoc.lineAt(clampPosition(Math.max(from, to), ownDoc.length));
      // A fragment ending at a line start (the removed/added line break) still
      // belongs to the line before it.
      const endLine = to > from && endLineObj.from === to ? ownDoc.lineAt(clampPosition(to - 1, ownDoc.length)).number : endLineObj.number;
      for (let lineNumber = startLine; lineNumber <= endLine; lineNumber += 1) markLine(lineNumber, whitespaceOnly);
    };

    if (ignoreWhitespace) {
      const markIgnoreChange = (aFrom: number, aTo: number, bFrom: number, bTo: number) => {
        const ownFrom = isA ? aFrom : bFrom;
        const ownTo = isA ? aTo : bTo;
        if (ownFrom === ownTo) {
          const otherDoc = isA ? docB : docA;
          const otherFrom = isA ? bFrom : aFrom;
          const otherTo = isA ? bTo : aTo;
          // A whole-line insertion or deletion anchors at the start of the next
          // unchanged line on this side; that line itself did not change.
          if (isWholeLineSpan(otherDoc, otherFrom, otherTo)) return;
        }
        markChange(aFrom, aTo, bFrom, bTo);
      };
      for (const change of ignoreWhitespaceDiff(docA, docB)) {
        markIgnoreChange(clampPosition(change.fromA, docA.length), clampPosition(change.toA, docA.length), clampPosition(change.fromB, docB.length), clampPosition(change.toB, docB.length));
      }
      // Lines with visible differences: whitespace-only ones get the dim line
      // background, real ones keep MergeView's changed-line background.
      for (const [lineNumber, whitespaceOnly] of lineWhitespaceOnly) {
        if (whitespaceOnly) decorations.push(whitespaceLine.range(ownDoc.line(lineNumber).from));
      }
      // Lines that the exact diff considers changed but that have no visible
      // difference in this mode get the neutralized background.
      for (const chunk of chunkInfo.chunks) {
        const chunkFrom = isA ? chunk.fromA : chunk.fromB;
        const chunkTo = isA ? chunk.toA : chunk.toB;
        if (chunkFrom >= viewport.to) break;
        if (chunkTo <= viewport.from || chunkFrom >= chunkTo) continue;
        const firstLine = Math.max(viewportFirstLine, ownDoc.lineAt(clampPosition(chunkFrom, ownDoc.length)).number);
        const lastLine = Math.min(viewportLastLine, ownDoc.lineAt(clampPosition(chunkTo - 1, ownDoc.length)).number);
        for (let lineNumber = firstLine; lineNumber <= lastLine; lineNumber += 1) {
          if (!lineWhitespaceOnly.has(lineNumber)) decorations.push(ignoredLine.range(ownDoc.line(lineNumber).from));
        }
      }
      if (decorations.length === 0) return Decoration.none;
      return Decoration.set(decorations, true);
    }

    for (const chunk of chunkInfo.chunks) {
      const chunkFrom = isA ? chunk.fromA : chunk.fromB;
      const chunkTo = isA ? chunk.toA : chunk.toB;
      if (chunkFrom >= viewport.to) break;
      if (chunkTo <= viewport.from) continue;

      // Per-chunk verdict: a line stays whitespace-only while every change that
      // touches it is whitespace-only.
      const chunkLineWhitespaceOnly = new Map<number, boolean>();
      const markChunkLine = (lineNumber: number, whitespaceOnly: boolean) => {
        const previous = chunkLineWhitespaceOnly.get(lineNumber);
        chunkLineWhitespaceOnly.set(lineNumber, previous === undefined ? whitespaceOnly : previous && whitespaceOnly);
      };

      for (const change of chunk.changes) {
        const aFrom = clampPosition(chunk.fromA + change.fromA, docA.length);
        const aTo = clampPosition(chunk.fromA + change.toA, docA.length);
        const bFrom = clampPosition(chunk.fromB + change.fromB, docB.length);
        const bTo = clampPosition(chunk.fromB + change.toB, docB.length);
        const whitespaceOnly = isWhitespaceOnlyChangeText(docA.sliceString(aFrom, aTo), docB.sliceString(bFrom, bTo));

        const from = isA ? aFrom : bFrom;
        const to = isA ? aTo : bTo;
        if (to > from) decorations.push((whitespaceOnly ? whitespaceMark : changeMark).range(from, to));

        const startLine = ownDoc.lineAt(clampPosition(from, ownDoc.length)).number;
        const endLineObj = ownDoc.lineAt(clampPosition(Math.max(from, to), ownDoc.length));
        const endLine = to > from && endLineObj.from === to ? ownDoc.lineAt(clampPosition(to - 1, ownDoc.length)).number : endLineObj.number;
        for (let lineNumber = startLine; lineNumber <= endLine; lineNumber += 1) markChunkLine(lineNumber, whitespaceOnly);
      }

      if (chunkFrom < chunkTo) {
        const firstLine = ownDoc.lineAt(clampPosition(chunkFrom, ownDoc.length)).number;
        const lastLine = ownDoc.lineAt(clampPosition(chunkTo - 1, ownDoc.length)).number;
        for (let lineNumber = firstLine; lineNumber <= lastLine; lineNumber += 1) {
          if (chunkLineWhitespaceOnly.get(lineNumber) === true) {
            decorations.push(whitespaceLine.range(ownDoc.line(lineNumber).from));
          }
        }
      }
    }

    if (decorations.length === 0) return Decoration.none;
    // Sorting keeps RangeSet invariants regardless of change ordering; the
    // collected ranges come from monotonic chunk positions in practice.
    return Decoration.set(decorations, true);
  }

  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      chunks: readonly Chunk[] | null;
      ignoreWhitespace: boolean;

      constructor(view: EditorViewType) {
        this.ignoreWhitespace = clipboardCompareIgnoreWhitespaceOf(view.state);
        this.chunks = getChunks(view.state)?.chunks ?? null;
        this.decorations = buildDecorations(view);
        // MergeView constructs editor A before editor B exists, so A's plugin
        // cannot read the other side's document yet. Rebuild on the next
        // microtask, when the constructor has finished wiring both views.
        const siblings = mergeViewSiblings(view);
        if (siblings && (!siblings.a || !siblings.b)) {
          queueMicrotask(() => {
            // `destroyed` is public at runtime but declared private in the type definitions.
            if (!(view as unknown as { destroyed: boolean }).destroyed) view.dispatch({ effects: rebuildHighlights.of(null) });
          });
        }
      }

      update(update: ViewUpdate) {
        const chunks = getChunks(update.state)?.chunks ?? null;
        const ignoreWhitespace = clipboardCompareIgnoreWhitespaceOf(update.state);
        const forced = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(rebuildHighlights)));
        // The sibling editor's changes arrive here as a setChunks effect with a
        // fresh chunks array, so identity comparison catches them too.
        if (forced || update.docChanged || update.viewportChanged || chunks !== this.chunks || ignoreWhitespace !== this.ignoreWhitespace) {
          this.chunks = chunks;
          this.ignoreWhitespace = ignoreWhitespace;
          this.decorations = buildDecorations(update.view);
        }
      }
    },
    { decorations: (value) => value.decorations },
  );

  // Selectors mirror @codemirror/merge's base theme so the real-change colors
  // match the library's defaults; the extra classes win the specificity tie
  // with the library's line background rule.
  const theme = EditorView.baseTheme({
    "&light.cm-merge-a .cm-cc-change-text": { backgroundImage: "linear-gradient(#ee443366, #ee443366)", backgroundPosition: "bottom", backgroundSize: "100% 2px", backgroundRepeat: "no-repeat" },
    "&dark.cm-merge-a .cm-cc-change-text": { backgroundImage: "linear-gradient(#ffaa9966, #ffaa9966)", backgroundPosition: "bottom", backgroundSize: "100% 2px", backgroundRepeat: "no-repeat" },
    "&light.cm-merge-b .cm-cc-change-text": { backgroundImage: "linear-gradient(#22bb22aa, #22bb22aa)", backgroundPosition: "bottom", backgroundSize: "100% 2px", backgroundRepeat: "no-repeat" },
    "&dark.cm-merge-b .cm-cc-change-text": { backgroundImage: "linear-gradient(#88ff88aa, #88ff88aa)", backgroundPosition: "bottom", backgroundSize: "100% 2px", backgroundRepeat: "no-repeat" },
    // Whitespace-only changes: a faded neutral gray, clearly weaker than the
    // red/green real-change underline above.
    "&light .cm-cc-change-whitespace": { backgroundColor: "rgba(100, 116, 139, 0.10)", backgroundImage: "linear-gradient(rgba(100, 116, 139, 0.42), rgba(100, 116, 139, 0.42))", backgroundPosition: "bottom", backgroundSize: "100% 2px", backgroundRepeat: "no-repeat" },
    "&dark .cm-cc-change-whitespace": { backgroundColor: "rgba(148, 163, 184, 0.10)", backgroundImage: "linear-gradient(rgba(148, 163, 184, 0.42), rgba(148, 163, 184, 0.42))", backgroundPosition: "bottom", backgroundSize: "100% 2px", backgroundRepeat: "no-repeat" },
    "&light.cm-merge-a .cm-changedLine.cm-cc-whitespace-line": { backgroundColor: "rgba(100, 116, 139, 0.05)" },
    "&light.cm-merge-b .cm-changedLine.cm-cc-whitespace-line": { backgroundColor: "rgba(100, 116, 139, 0.05)" },
    "&dark.cm-merge-a .cm-changedLine.cm-cc-whitespace-line": { backgroundColor: "rgba(148, 163, 184, 0.06)" },
    "&dark.cm-merge-b .cm-changedLine.cm-cc-whitespace-line": { backgroundColor: "rgba(148, 163, 184, 0.06)" },
    // Ignore-whitespace mode: lines whose only differences are ignored keep
    // MergeView's `cm-changedLine` class but render with no background.
    "&light.cm-merge-a .cm-changedLine.cm-cc-ignored-line": { backgroundColor: "transparent" },
    "&light.cm-merge-b .cm-changedLine.cm-cc-ignored-line": { backgroundColor: "transparent" },
    "&dark.cm-merge-a .cm-changedLine.cm-cc-ignored-line": { backgroundColor: "transparent" },
    "&dark.cm-merge-b .cm-changedLine.cm-cc-ignored-line": { backgroundColor: "transparent" },
  });

  return [clipboardCompareIgnoreWhitespaceField, plugin, theme];
}
