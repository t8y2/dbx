import { RangeSet, RangeSetBuilder, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { SourceChangeKind, SourceChangeLine } from "@/lib/editor/sourceChangeMarkers";

/**
 * Marker chrome for the "what did I change" view of an object source editor:
 * a stripe in the gutter plus a tinted line background, so an edit is visible
 * without hunting for it. Only the gutter carries a deletion marker — a deleted
 * line has no text left to tint.
 *
 * The change set is computed by the caller and pushed in as an effect rather
 * than diffed inside the editor: the baseline lives on the tab, the diff is
 * shared with the save confirmation, and an edit-driven recompute would put a
 * whole-document diff on the typing path.
 */
export const setSourceChangeLines = StateEffect.define<readonly SourceChangeLine[]>();

class SourceChangeGutterMarker extends GutterMarker {
  constructor(readonly kind: SourceChangeKind) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return other instanceof SourceChangeGutterMarker && other.kind === this.kind;
  }

  toDOM(): HTMLElement {
    const element = document.createElement("div");
    element.className = `cm-db-source-change-gutter-marker cm-db-source-change-gutter-marker--${this.kind}`;
    return element;
  }
}

const gutterMarkers: Record<SourceChangeKind, GutterMarker> = {
  added: new SourceChangeGutterMarker("added"),
  modified: new SourceChangeGutterMarker("modified"),
  removed: new SourceChangeGutterMarker("removed"),
};

const lineDecorations: Record<SourceChangeKind, Decoration | null> = {
  added: Decoration.line({ class: "cm-db-source-change-line cm-db-source-change-line--added" }),
  modified: Decoration.line({ class: "cm-db-source-change-line cm-db-source-change-line--modified" }),
  // Nothing to tint: the line itself is unchanged, only a neighbour was deleted.
  removed: null,
};

interface SourceChangeState {
  changes: readonly SourceChangeLine[];
  gutter: RangeSet<GutterMarker>;
  lineDecorations: DecorationSet;
}

const emptyState: SourceChangeState = { changes: [], gutter: RangeSet.empty, lineDecorations: Decoration.none };

function buildState(doc: Text, changes: readonly SourceChangeLine[]): SourceChangeState {
  const gutterBuilder = new RangeSetBuilder<GutterMarker>();
  const lineBuilder = new RangeSetBuilder<Decoration>();
  const sorted = [...changes].sort((left, right) => left.line - right.line);
  let lastLine = 0;
  for (const change of sorted) {
    if (change.line < 1 || change.line > doc.lines || change.line === lastLine) continue;
    lastLine = change.line;
    const line = doc.line(change.line);
    gutterBuilder.add(line.from, line.from, gutterMarkers[change.kind]);
    const decoration = lineDecorations[change.kind];
    if (decoration) lineBuilder.add(line.from, line.from, decoration);
  }
  return { changes: sorted, gutter: gutterBuilder.finish(), lineDecorations: lineBuilder.finish() };
}

/**
 * Right-edge overview of the whole document's changes.
 *
 * The gutter stripe is only visible where the viewport happens to be, so on a
 * long package body an edit three screens down is invisible from the top. This
 * rail compresses the document into the editor's height so every change is on
 * screen at once, which is what makes "find what I changed" one glance instead
 * of a scroll hunt. Clicking jumps there.
 *
 * It is pinned to `.cm-editor` rather than to the scroller: the scroller moves,
 * the rail must not. It sits to the left of the native scrollbar rather than on
 * top of it, so the scrollbar keeps working.
 */
function createOverviewRuler(field: StateField<SourceChangeState>): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      readonly dom = document.createElement("div");
      readonly onMouseDown = (event: MouseEvent) => this.jumpTo(event);

      constructor(readonly view: EditorView) {
        this.dom.className = "cm-db-source-change-ruler";
        this.dom.addEventListener("mousedown", this.onMouseDown);
        view.dom.appendChild(this.dom);
        this.render();
      }

      update(update: ViewUpdate) {
        const changed = update.startState.field(field) !== update.state.field(field);
        if (!changed && !update.geometryChanged) return;
        this.render();
      }

      destroy() {
        this.dom.removeEventListener("mousedown", this.onMouseDown);
        this.dom.remove();
      }

      /**
       * A mark jumps to its own line; empty rail space jumps proportionally to
       * where it was clicked, so the rail works as a miniature scrollbar too.
       */
      jumpTo(event: MouseEvent) {
        if (event.button !== 0) return;
        event.preventDefault();
        const doc = this.view.state.doc;
        const mark = (event.target as Element | null)?.closest<HTMLElement>(".cm-db-source-change-ruler-mark");
        let pos: number;
        const markedLine = Number(mark?.dataset.line ?? "");
        if (mark && Number.isInteger(markedLine)) {
          pos = doc.line(Math.min(Math.max(markedLine, 1), doc.lines)).from;
        } else {
          const rect = this.dom.getBoundingClientRect();
          if (rect.height <= 0) return;
          const totalHeight = this.view.contentHeight;
          if (totalHeight <= 0) return;
          const height = ((event.clientY - rect.top) / rect.height) * totalHeight;
          pos = this.view.lineBlockAtHeight(Math.min(Math.max(height, 0), totalHeight)).from;
        }
        this.view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
        this.view.focus();
      }

      render() {
        const { changes } = this.view.state.field(field);
        const totalHeight = this.view.contentHeight;
        // Keep the rail clear of the native scrollbar instead of covering it.
        const scroller = this.view.scrollDOM;
        this.dom.style.right = `${Math.max(0, scroller.offsetWidth - scroller.clientWidth)}px`;
        this.dom.replaceChildren();
        if (totalHeight <= 0 || changes.length === 0) return;
        const marks = document.createDocumentFragment();
        for (const change of changes) {
          if (change.line < 1 || change.line > this.view.state.doc.lines) continue;
          const block = this.view.lineBlockAt(this.view.state.doc.line(change.line).from);
          const mark = document.createElement("div");
          mark.className = `cm-db-source-change-ruler-mark cm-db-source-change-ruler-mark--${change.kind}`;
          mark.dataset.line = String(change.line);
          mark.style.top = `${(block.top / totalHeight) * 100}%`;
          // Floor the height so a single line stays clickable-looking at any zoom.
          mark.style.height = `${Math.max((block.height / totalHeight) * 100, 0.12)}%`;
          marks.appendChild(mark);
        }
        this.dom.appendChild(marks);
      }
    },
  );
  return plugin;
}

/**
 * Gutter stripes, line tints, and the right-edge overview for the pushed change
 * set.
 *
 * The stored ranges are anchored to the document, so CodeMirror maps them
 * through edits until the next push replaces them. That keeps the markers
 * roughly right while typing between pushes without any per-keystroke diff.
 */
export function createSourceChangeMarkerExtension(): Extension {
  const field = StateField.define<SourceChangeState>({
    create: () => emptyState,
    update(state, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setSourceChangeLines)) return buildState(transaction.state.doc, effect.value);
      }
      if (transaction.docChanged) {
        return {
          // Line numbers are kept as pushed; the next debounced diff replaces
          // them. Mapping decorations keeps the stripes roughly in place until then.
          changes: state.changes,
          gutter: state.gutter.map(transaction.changes),
          lineDecorations: state.lineDecorations.map(transaction.changes),
        };
      }
      return state;
    },
    provide: (self) => [
      gutter({
        class: "cm-db-source-change-gutter",
        markers: (view) => view.state.field(self).gutter,
        initialSpacer: () => gutterMarkers.added,
      }),
      EditorView.decorations.compute([self], (state) => state.field(self).lineDecorations),
    ],
  });
  return [field, createOverviewRuler(field)];
}
