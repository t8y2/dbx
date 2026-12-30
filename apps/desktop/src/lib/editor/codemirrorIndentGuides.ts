import { countColumn, EditorState, type Extension } from "@codemirror/state";
import type { DecorationSet, EditorView, ViewUpdate } from "@codemirror/view";

export function createIndentGuides(viewModule: typeof import("@codemirror/view"), tabWidth: number): Extension {
  const { Decoration, EditorView, ViewPlugin } = viewModule;

  function build(view: EditorView): DecorationSet {
    const ranges = [];
    let lastLine = -1;
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos);
        pos = line.to + 1;
        if (line.number === lastLine) continue;
        lastLine = line.number;
        // 只计算行首完整缩进，忽略用于对齐的零散空格。
        const leading = /^[ \t]+/.exec(line.text)?.[0];
        if (!leading) continue;
        const width = Math.floor(countColumn(leading, tabWidth) / tabWidth) * tabWidth;
        if (width) ranges.push(Decoration.line({ class: "cm-dbx-indent-guides", attributes: { style: `--dbx-indent-width: ${width}ch` } }).range(line.from));
      }
    }
    return Decoration.set(ranges);
  }

  const guides = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = build(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );

  return [
    EditorState.tabSize.of(tabWidth),
    guides,
    EditorView.baseTheme({
      ".cm-line.cm-dbx-indent-guides": {
        backgroundImage: `repeating-linear-gradient(to right, color-mix(in srgb, currentColor 22%, transparent) 0 1px, transparent 1px ${tabWidth}ch)`,
        backgroundOrigin: "content-box",
        backgroundRepeat: "no-repeat",
        backgroundSize: "var(--dbx-indent-width) 1lh",
      },
    }),
  ];
}
