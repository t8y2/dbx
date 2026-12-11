import { RangeSetBuilder, type EditorState, type Extension } from "@codemirror/state";
import type { Decoration as DecorationType, DecorationSet, EditorView as EditorViewType, ViewPlugin as ViewPluginType, ViewUpdate } from "@codemirror/view";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import type { SqlCodeBlock } from "@/lib/sql/sqlCodeBlocks";

export interface CodeBlockDecorationsOptions {
  EditorView: typeof EditorViewType;
  ViewPlugin: typeof ViewPluginType;
  Decoration: typeof DecorationType;
  getCodeBlocks: (state: EditorState) => readonly SqlCodeBlock[];
  shouldRefresh?: (update: ViewUpdate) => boolean;
}

export function createCodeBlockDecorationsExtension(options: CodeBlockDecorationsOptions): Extension {
  const { EditorView, ViewPlugin, Decoration, getCodeBlocks, shouldRefresh } = options;

  const headerLineDeco = Decoration.line({ class: "cm-code-block-header" });
  const bodyLineDeco = Decoration.line({ class: "cm-code-block-body" });
  const footerLineDeco = Decoration.line({ class: "cm-code-block-footer" });

  function buildDecorations(view: EditorViewType): DecorationSet {
    const blocks = getCodeBlocks(view.state);
    if (blocks.length === 0) return Decoration.none;

    const doc = view.state.doc;
    const lineClasses = new Map<number, "header" | "body" | "footer">();

    for (const visible of view.visibleRanges) {
      const startLine = doc.lineAt(visible.from).number;
      const endLine = doc.lineAt(visible.to).number;

      for (const block of blocks) {
        if (block.endLine < startLine || block.startLine > endLine) continue;
        const fromLine = Math.max(block.startLine, startLine);
        const toLine = Math.min(block.endLine, endLine);
        for (let lineNum = fromLine; lineNum <= toLine; lineNum += 1) {
          const existing = lineClasses.get(lineNum);
          if (lineNum === block.startLine) {
            lineClasses.set(lineNum, "header");
          } else if (lineNum === block.endLine) {
            if (existing !== "header") lineClasses.set(lineNum, "footer");
          } else if (!existing) {
            lineClasses.set(lineNum, "body");
          }
        }
      }
    }

    if (lineClasses.size === 0) return Decoration.none;

    const sortedLines = [...lineClasses.keys()].sort((a, b) => a - b);
    const builder = new RangeSetBuilder<DecorationType>();
    for (const lineNum of sortedLines) {
      if (lineNum < 1 || lineNum > doc.lines) continue;
      const lineFrom = doc.line(lineNum).from;
      const kind = lineClasses.get(lineNum)!;
      const deco = kind === "header" ? headerLineDeco : kind === "footer" ? footerLineDeco : bodyLineDeco;
      builder.add(lineFrom, lineFrom, deco);
    }
    return builder.finish();
  }

  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorViewType) {
        this.decorations = buildDecorations(view);
      }

      update(update: ViewUpdate) {
        const regionDialectChanged = update.transactions.some((transaction) => transaction.startState.facet(sqlRegionDialect) !== transaction.state.facet(sqlRegionDialect));
        if (regionDialectChanged || shouldRefresh?.(update)) {
          this.decorations = buildDecorations(update.view);
          return;
        }
        if (update.docChanged) {
          this.decorations = this.decorations.map(update.changes);
          return;
        }
        if (update.viewportChanged) {
          this.decorations = buildDecorations(update.view);
        }
      }
    },
    { decorations: (value) => value.decorations },
  );

  const theme = EditorView.baseTheme({
    "&light .cm-code-block-header": {
      backgroundColor: "rgb(59 130 246 / 0.07)",
      boxShadow: "inset 2px 0 0 rgb(59 130 246 / 0.55)",
    },
    "&light .cm-code-block-body": {
      boxShadow: "inset 2px 0 0 rgb(59 130 246 / 0.24)",
    },
    "&light .cm-code-block-footer": {
      boxShadow: "inset 2px 0 0 rgb(59 130 246 / 0.45)",
    },
    "&dark .cm-code-block-header": {
      backgroundColor: "rgb(59 130 246 / 0.14)",
      boxShadow: "inset 2px 0 0 rgb(96 165 250 / 0.65)",
    },
    "&dark .cm-code-block-body": {
      boxShadow: "inset 2px 0 0 rgb(96 165 250 / 0.28)",
    },
    "&dark .cm-code-block-footer": {
      boxShadow: "inset 2px 0 0 rgb(96 165 250 / 0.5)",
    },
  });

  return [plugin, theme];
}
