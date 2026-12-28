import type { Extension } from "@codemirror/state";
import type { DecorationSet, EditorView as EditorViewType, GutterMarker as GutterMarkerType } from "@codemirror/view";
import type { ObjectSourceLineMarker } from "./objectSourceDiff";

export interface ObjectSourceDiffModules {
  Compartment: typeof import("@codemirror/state").Compartment;
  EditorView: typeof import("@codemirror/view").EditorView;
  StateField: typeof import("@codemirror/state").StateField;
  StateEffect: typeof import("@codemirror/state").StateEffect;
  Decoration: typeof import("@codemirror/view").Decoration;
  GutterMarker: typeof import("@codemirror/view").GutterMarker;
  gutter: typeof import("@codemirror/view").gutter;
}

export interface ObjectSourceDiffExtensionHandle {
  extension: Extension;
  setMarkers(view: EditorViewType, markers: ReadonlyMap<number, ObjectSourceLineMarker> | undefined): void;
}

export function createObjectSourceDiffExtension(modules: ObjectSourceDiffModules): ObjectSourceDiffExtensionHandle {
  const { EditorView, StateField, StateEffect, Decoration, GutterMarker, gutter } = modules;

  const setDiffMarkersEffect = StateEffect.define<ReadonlyMap<number, ObjectSourceLineMarker>>();

  class DiffGutterMarker extends GutterMarker {
    constructor(readonly marker: ObjectSourceLineMarker) {
      super();
    }

    override eq(other: GutterMarkerType): boolean {
      return other instanceof DiffGutterMarker && other.marker.kind === this.marker.kind && Boolean(other.marker.hasDeletedAbove) === Boolean(this.marker.hasDeletedAbove) && Boolean(other.marker.hasDeletedBelow) === Boolean(this.marker.hasDeletedBelow);
    }

    override toDOM(): HTMLElement {
      const el = document.createElement("span");
      const classes = ["cm-object-source-diff-marker"];
      if (this.marker.kind === "added") classes.push("cm-object-source-diff-marker--added");
      else if (this.marker.kind === "modified") classes.push("cm-object-source-diff-marker--modified");
      if (this.marker.hasDeletedAbove) classes.push("cm-object-source-diff-marker--deleted-above");
      if (this.marker.hasDeletedBelow) classes.push("cm-object-source-diff-marker--deleted-below");
      el.className = classes.join(" ");
      el.setAttribute("aria-hidden", "true");
      return el;
    }
  }

  const addedLineDeco = Decoration.line({ class: "cm-object-source-line-added" });
  const modifiedLineDeco = Decoration.line({ class: "cm-object-source-line-modified" });

  const diffMarkersField = StateField.define<ReadonlyMap<number, ObjectSourceLineMarker>>({
    create: () => new Map(),
    update(value, transaction) {
      for (const effect of transaction.effects) {
        if (effect.is(setDiffMarkersEffect)) {
          return effect.value;
        }
      }
      return transaction.docChanged && value.size ? new Map() : value;
    },
  });

  const diffLineDecorationsField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
      let nextMarkers: ReadonlyMap<number, ObjectSourceLineMarker> | undefined;
      for (const effect of transaction.effects) {
        if (effect.is(setDiffMarkersEffect)) nextMarkers = effect.value;
      }
      if (!nextMarkers) {
        return transaction.docChanged ? Decoration.none : value;
      }
      if (nextMarkers.size === 0) return Decoration.none;

      const doc = transaction.newDoc;
      const entries: Array<{ from: number; deco: typeof addedLineDeco }> = [];
      for (const [lineNumber, marker] of nextMarkers) {
        if (!marker.kind || lineNumber < 1 || lineNumber > doc.lines) continue;
        const line = doc.line(lineNumber);
        entries.push({ from: line.from, deco: marker.kind === "added" ? addedLineDeco : modifiedLineDeco });
      }
      entries.sort((a, b) => a.from - b.from);
      return Decoration.set(entries.map((entry) => entry.deco.range(entry.from)));
    },
    provide: (field) => EditorView.decorations.from(field),
  });

  const diffGutter = gutter({
    class: "cm-object-source-diff-gutter",
    renderEmptyElements: false,
    lineMarker(view, line) {
      const markers = view.state.field(diffMarkersField);
      if (markers.size === 0) return null;
      const lineNumber = view.state.doc.lineAt(line.from).number;
      const marker = markers.get(lineNumber);
      return marker ? new DiffGutterMarker(marker) : null;
    },
    lineMarkerChange(update) {
      return update.startState.field(diffMarkersField) !== update.state.field(diffMarkersField);
    },
  });

  const compartment = new modules.Compartment();
  return {
    extension: compartment.of([]),
    setMarkers(view, markers) {
      const current = view.state.field(diffMarkersField, false);
      // The same editor can switch between SQL and a persisted object source.
      if (markers === undefined) {
        if (current) view.dispatch({ effects: compartment.reconfigure([]) });
        return;
      }
      if (!current) view.dispatch({ effects: compartment.reconfigure([diffMarkersField, diffLineDecorationsField, diffGutter]) });
      if (!current?.size && !markers.size) return;
      view.dispatch({ effects: setDiffMarkersEffect.of(markers) });
    },
  };
}
