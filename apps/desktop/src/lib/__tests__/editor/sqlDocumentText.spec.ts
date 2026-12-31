import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { selectedCharacterCount, sqlDocumentText } from "@/lib/editor/sqlDocumentText";

describe("selectedCharacterCount", () => {
  it("counts Unicode code points and normalized line breaks in a reversed selection", () => {
    const state = EditorState.create({ doc: " x中𠮷😀\r\ny " });
    const text = sqlDocumentText(state.doc);
    expect(selectedCharacterCount(text, EditorSelection.single(text.length - 1, 1))).toBe(6);
    expect(selectedCharacterCount(text, EditorSelection.single(1, 1))).toBe(0);
  });

  it("sums disjoint ranges without counting the gaps or empty cursors", () => {
    const ranges = [EditorSelection.range(0, 3), EditorSelection.cursor(4), EditorSelection.range(7, 5)];
    expect(selectedCharacterCount("A😀  𠮷!", EditorSelection.create(ranges))).toBe(3);
  });

  it("includes spaces and tabs and leaves a selection ending before a surrogate pair unchanged", () => {
    expect(selectedCharacterCount(" \t 😀", EditorSelection.single(0, 3))).toBe(3);
  });
});
