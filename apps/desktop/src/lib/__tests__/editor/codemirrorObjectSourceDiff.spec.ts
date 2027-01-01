// @vitest-environment happy-dom
import { Compartment, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker } from "@codemirror/view";
import { expect, it, onTestFinished } from "vitest";
import { createObjectSourceDiffExtension } from "@/lib/editor/codemirrorObjectSourceDiff";

it("installs the gutter only for source tabs and clears both decorations after an edit", () => {
  const diff = createObjectSourceDiffExtension({ Compartment, StateEffect, StateField, Decoration, EditorView, gutter, GutterMarker });
  const view = new EditorView({ doc: "one\ntwo", extensions: [diff.extension], parent: document.body });
  onTestFinished(() => view.destroy());
  const gutterElement = () => view.dom.querySelector(".cm-object-source-diff-gutter");
  const marker = () => view.dom.querySelector(".cm-object-source-diff-marker--modified");
  const line = () => view.dom.querySelector(".cm-object-source-line-modified");
  expect(gutterElement()).toBeNull();
  diff.setMarkers(view, new Map([[2, { kind: "modified" }]]));
  expect(marker()).not.toBeNull();
  expect(line()?.textContent).toBe("two");
  view.dispatch({ changes: { from: 0, insert: "zero\n" } });
  expect(marker()).toBeNull();
  expect(line()).toBeNull();
  diff.setMarkers(view, new Map([[3, { kind: "modified" }]]));
  expect(line()?.textContent).toBe("two");
  diff.setMarkers(view, undefined);
  expect(gutterElement()).toBeNull();
  expect(line()).toBeNull();
});
