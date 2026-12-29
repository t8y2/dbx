import { RangeSet, StateEffect, StateField } from "@codemirror/state";
import { EditorView, GutterMarker, gutterLineClass } from "@codemirror/view";

export const setCompilerErrorLines = StateEffect.define<readonly number[]>();

class CompilerErrorMarker extends GutterMarker {
  elementClass = "cm-compilerError";
}

const marker = new CompilerErrorMarker();
const lines = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setCompilerErrorLines)) continue;
      const doc = transaction.newDoc;
      const marks = [...new Set(effect.value)].filter((line) => Number.isInteger(line) && line > 0 && line <= doc.lines).map((line) => marker.range(doc.line(line).from));
      return RangeSet.of(marks, true);
    }
    return transaction.docChanged ? RangeSet.empty : value;
  },
  provide: (field) => gutterLineClass.from(field),
});

export const compilerErrorGutter = [
  lines,
  EditorView.baseTheme({
    ".cm-lineNumbers .cm-gutterElement.cm-compilerError": {
      boxShadow: "inset 3px 0 var(--destructive)",
      color: "var(--destructive)",
      fontWeight: "bold",
    },
  }),
];
