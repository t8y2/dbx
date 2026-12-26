import { history, redo, undo } from "@codemirror/commands";
import { EditorState, type Transaction } from "@codemirror/state";
import { recordSqlRegionDocumentChange, sqlRegionFoldRanges } from "@/lib/editor/sqlRegionFoldRanges";
import { describe, expect, it, vi } from "vitest";

describe("incremental SQL region folding", () => {
  it("scans only affected lines across a batch of marker-free edits", () => {
    const state = EditorState.create({ doc: "SELECT 1;\nSELECT 2;\nSELECT 3;\nSELECT 4;" });
    expect(sqlRegionFoldRanges(state).size).toBe(0);

    const first = state.update({
      changes: [
        { from: state.doc.line(1).to, insert: " -- first" },
        { from: state.doc.line(4).to, insert: " -- last" },
      ],
    });
    const second = first.state.update({ changes: { from: first.newDoc.line(2).to, insert: " -- next" } });
    const firstScan = vi.spyOn(first.newDoc, "iterLines");
    const secondScan = vi.spyOn(second.newDoc, "iterLines");
    try {
      for (const transaction of [first, second]) recordSqlRegionDocumentChange(transaction);

      expect(sqlRegionFoldRanges(first.state).size).toBe(0);
      expect(sqlRegionFoldRanges(second.state).size).toBe(0);
      expect(firstScan.mock.calls).toEqual([
        [1, 2],
        [4, 5],
      ]);
      expect(secondScan.mock.calls).toEqual([[2, 3]]);
    } finally {
      firstScan.mockRestore();
      secondScan.mockRestore();
    }
  });

  it.each(["joining lines", "typing at EOF"])("rescans when %s completes a region marker", (edit) => {
    const sql = edit === "joining lines" ? "--reg\nion" : "--regio";
    const state = EditorState.create({ doc: sql });
    expect(sqlRegionFoldRanges(state).size).toBe(0);

    const completedMarker = state.update({
      changes: edit === "joining lines" ? { from: 5, to: 6 } : { from: sql.length, insert: "n" },
    });
    recordSqlRegionDocumentChange(completedMarker);
    expect(completedMarker.newDoc.toString()).toBe("--region");

    // An unpaired but complete marker must enter the regular scan instead of
    // inheriting the marker-free cache. Both paths would return an empty map.
    const scan = vi.spyOn(completedMarker.newDoc, "iterLines");
    try {
      expect(sqlRegionFoldRanges(completedMarker.state).size).toBe(0);
      expect(scan).toHaveBeenCalledWith();
    } finally {
      scan.mockRestore();
    }
  });

  it("restores fold ranges after undoing and redoing a region paste", () => {
    let state = EditorState.create({ doc: "SELECT 1;", extensions: [history()] });
    const dispatch = (transaction: Transaction) => {
      recordSqlRegionDocumentChange(transaction);
      state = transaction.state;
    };
    expect(sqlRegionFoldRanges(state).size).toBe(0);

    dispatch(
      state.update({
        changes: { from: state.doc.length, insert: "\n--region pasted\nSELECT 2;\n--endregion" },
        userEvent: "input.paste",
      }),
    );
    const folded = new Map([[2, { from: state.doc.line(2).to, to: state.doc.length }]]);
    expect(sqlRegionFoldRanges(state)).toEqual(folded);
    expect(sqlRegionFoldRanges(EditorState.create({ doc: state.doc.toString() }))).toEqual(folded);

    expect(undo({ state, dispatch })).toBe(true);
    expect(sqlRegionFoldRanges(state).size).toBe(0);
    expect(redo({ state, dispatch })).toBe(true);
    expect(sqlRegionFoldRanges(state)).toEqual(folded);
  });
});
