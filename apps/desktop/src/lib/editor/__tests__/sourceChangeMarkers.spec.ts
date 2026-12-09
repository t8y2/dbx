import { describe, expect, it } from "vitest";
import { buildSourceChangeSet, sourceChangeSummaryIsEmpty, SOURCE_CHANGE_MAX_CHARACTERS } from "../sourceChangeMarkers";

describe("buildSourceChangeSet", () => {
  it("reports nothing when the text is unchanged", () => {
    const result = buildSourceChangeSet("select 1\nfrom dual", "select 1\nfrom dual");
    expect(result.lines).toEqual([]);
    expect(result.skipped).toBe(false);
    expect(sourceChangeSummaryIsEmpty(result.summary)).toBe(true);
  });

  it("ignores line ending differences", () => {
    const result = buildSourceChangeSet("a\r\nb", "a\nb");
    expect(result.lines).toEqual([]);
    expect(sourceChangeSummaryIsEmpty(result.summary)).toBe(true);
  });

  it("marks an in-place edit as modified", () => {
    const result = buildSourceChangeSet("select 1\nfrom dual", "select 2\nfrom dual");
    expect(result.lines).toEqual([{ line: 1, kind: "modified" }]);
    expect(result.summary).toEqual({ added: 0, modified: 1, removed: 0 });
  });

  it("marks an inserted line as added and keeps following line numbers aligned", () => {
    const result = buildSourceChangeSet("a\nb\nc", "a\nx\nb\nc");
    expect(result.lines).toEqual([{ line: 2, kind: "added" }]);
    expect(result.summary).toEqual({ added: 1, modified: 0, removed: 0 });
  });

  it("anchors a deletion on the line that took its place", () => {
    const result = buildSourceChangeSet("a\nb\nc", "a\nc");
    expect(result.lines).toEqual([{ line: 2, kind: "removed" }]);
    expect(result.summary).toEqual({ added: 0, modified: 0, removed: 1 });
  });

  it("separates a replaced block into modified and added lines", () => {
    const result = buildSourceChangeSet("a\nb\nc\nd", "a\nB\nc\nD\nE");
    expect(result.lines).toEqual([
      { line: 2, kind: "modified" },
      { line: 4, kind: "modified" },
      { line: 5, kind: "added" },
    ]);
    expect(result.summary).toEqual({ added: 1, modified: 2, removed: 0 });
  });

  it("keeps an inserted line added when the line after it is later edited", () => {
    // The reported bug: insert "---- sssss" before an existing line, then edit
    // that existing line. Position-based pairing swapped the two markers, so the
    // insertion showed as modified and the edit as added.
    const baseline = "CLOSE C1;\nIF vtoken IS NULL THEN\nDECLARE";
    const current = "CLOSE C1;\n---- sssss\nIF vtoken IS NULL THEN ----\nDECLARE";
    const result = buildSourceChangeSet(baseline, current);
    expect(result.lines).toEqual([
      { line: 2, kind: "added" },
      { line: 3, kind: "modified" },
    ]);
    expect(result.summary).toEqual({ added: 1, modified: 1, removed: 0 });
  });

  it("keeps two insertions above an edited line as added", () => {
    const baseline = "BEGIN\nSELECT 1;\nEND;";
    const current = "BEGIN\n-- a\n-- b\nSELECT 2;\nEND;";
    const result = buildSourceChangeSet(baseline, current);
    expect(result.lines).toEqual([
      { line: 2, kind: "added" },
      { line: 3, kind: "added" },
      { line: 4, kind: "modified" },
    ]);
  });

  it("reports a block replaced wholesale as modified, not deleted plus added", () => {
    const baseline = "SELECT a FROM t";
    const current = "DELETE FROM u";
    const result = buildSourceChangeSet(baseline, current);
    expect(result.lines).toEqual([{ line: 1, kind: "modified" }]);
    expect(result.summary).toEqual({ added: 0, modified: 1, removed: 0 });
  });

  it("reports the first changed line for the preview jump", () => {
    const result = buildSourceChangeSet("a\nb\nc", "a\nb\nc\nd");
    expect(result.firstChangedLine).toBe(4);
  });

  it("skips the diff when the document exceeds the budget", () => {
    const huge = "x".repeat(SOURCE_CHANGE_MAX_CHARACTERS + 1);
    const result = buildSourceChangeSet(huge, `${huge}y`);
    expect(result.skipped).toBe(true);
    expect(result.lines).toEqual([]);
    expect(sourceChangeSummaryIsEmpty(result.summary)).toBe(true);
  });
});
