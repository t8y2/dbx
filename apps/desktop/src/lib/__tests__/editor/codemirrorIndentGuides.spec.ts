// @vitest-environment happy-dom
import { Compartment } from "@codemirror/state";
import * as viewModule from "@codemirror/view";
import { expect, it, onTestFinished } from "vitest";
import { createIndentGuides } from "@/lib/editor/codemirrorIndentGuides";

it("tracks full indent levels in a routine with tabs, spaces and partial alignment", () => {
  const doc = "BEGIN\n  IF ok THEN\n  \t  SELECT 1;\n END IF;\nEND";
  const config = new Compartment();
  const view = new viewModule.EditorView({ doc, extensions: [config.of(createIndentGuides(viewModule, 2))], parent: document.body });
  onTestFinished(() => view.destroy());
  const widths = () => Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-dbx-indent-guides"), (line) => line.style.getPropertyValue("--dbx-indent-width"));
  expect(view.state.tabSize).toBe(2);
  expect(widths()).toEqual(["2ch", "6ch"]);
  view.dispatch({ effects: config.reconfigure(createIndentGuides(viewModule, 4)) });
  expect(view.state.tabSize).toBe(4);
  expect(widths()).toEqual(["4ch"]);
  expect(view.state.doc.toString()).toBe(doc);
  view.dispatch({ changes: { from: 0, insert: "    " } });
  expect(widths()).toEqual(["4ch", "4ch"]);
  view.dispatch({ effects: config.reconfigure([]) });
  expect(widths()).toEqual([]);
});
