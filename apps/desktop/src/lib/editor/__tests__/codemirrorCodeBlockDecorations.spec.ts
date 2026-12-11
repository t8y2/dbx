// @vitest-environment happy-dom
import { Compartment, EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { createCodeBlockDecorationsExtension } from "@/lib/editor/codemirrorCodeBlockDecorations";
import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";

describe("code block decorations", () => {
  it("clears and restores code block styling when the editor mode is reconfigured", () => {
    const modeCompartment = new Compartment();
    const sqlDialect = {};
    const shellDialect = {};
    const doc = "-- region A\nSELECT 1;\n-- endregion";
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [
          modeCompartment.of(sqlRegionDialect.of(sqlDialect)),
          createCodeBlockDecorationsExtension({
            EditorView,
            ViewPlugin,
            Decoration,
            getCodeBlocks: (state) => (state.facet(sqlRegionDialect) === sqlDialect ? [{ name: "A", startLine: 1, endLine: 3, headerFrom: 0, headerTo: 11, footerFrom: 22, footerTo: 34, bodyFrom: 12, bodyTo: 21, depth: 0 }] : []),
          }),
        ],
      }),
    });

    try {
      const headerCount = () => view.dom.querySelectorAll(".cm-code-block-header").length;

      expect(headerCount()).toBe(1);

      view.dispatch({ effects: modeCompartment.reconfigure(sqlRegionDialect.of(shellDialect)) });
      expect(view.state.doc.toString()).toBe(doc);
      expect(headerCount()).toBe(0);

      view.dispatch({ effects: modeCompartment.reconfigure(sqlRegionDialect.of(sqlDialect)) });
      expect(view.state.doc.toString()).toBe(doc);
      expect(headerCount()).toBe(1);
    } finally {
      view.destroy();
    }
  });
});
