import { describe, expect, it } from "vitest";
import type { Change } from "@codemirror/merge";
import { createClipboardCompareDiffOverride, isWhitespaceOnlyChangeText } from "@/lib/editor/clipboardCompareMergeDiff";

/** Apply a change list the same way a merge view maps A onto B. */
function applyChanges(a: string, b: string, changes: readonly Change[]): string {
  let cursorA = 0;
  let result = "";
  for (const change of changes) {
    expect(change.fromA).toBeGreaterThanOrEqual(cursorA);
    expect(change.toA).toBeGreaterThanOrEqual(change.fromA);
    expect(change.toB).toBeGreaterThanOrEqual(change.fromB);
    result += a.slice(cursorA, change.fromA);
    result += b.slice(change.fromB, change.toB);
    cursorA = change.toA;
  }
  return result + a.slice(cursorA);
}

function expectWellFormed(a: string, b: string, changes: readonly Change[]): void {
  let lastToA = 0;
  let lastToB = 0;
  for (const change of changes) {
    expect(change.fromA).toBeGreaterThanOrEqual(lastToA);
    expect(change.fromB).toBeGreaterThanOrEqual(lastToB);
    expect(change.fromA).toBeLessThanOrEqual(change.toA);
    expect(change.fromB).toBeLessThanOrEqual(change.toB);
    expect(change.toA).toBeLessThanOrEqual(a.length);
    expect(change.toB).toBeLessThanOrEqual(b.length);
    lastToA = change.toA;
    lastToB = change.toB;
  }
  expect(applyChanges(a, b, changes)).toBe(b);
}

describe("createClipboardCompareDiffOverride", () => {
  it("returns no changes for identical text", () => {
    const override = createClipboardCompareDiffOverride();
    expect(override("SELECT a\nFROM t", "SELECT a\nFROM t")).toEqual([]);
  });

  it("narrows a modified line to the differing characters", () => {
    const override = createClipboardCompareDiffOverride();
    const a = "SELECT a\nFROM t";
    const b = "SELECT b\nFROM t";
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    expect(changes.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [7, 8, 7, 7],
      [8, 8, 7, 8],
    ]);
  });

  it("reports pure insertions and deletions at line boundaries", () => {
    const override = createClipboardCompareDiffOverride();
    const a = "a\nb";
    const b = "a\nb\nc";
    const added = override(a, b);
    expectWellFormed(a, b, added);
    // First the line break that "b" gains, then the new "c" line.
    expect(added.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [3, 3, 3, 4],
      [3, 3, 4, 5],
    ]);

    const removed = override(b, a);
    expectWellFormed(b, a, removed);
    expect(removed.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [3, 4, 3, 3],
      [4, 5, 3, 3],
    ]);
  });

  it("keeps exact comparison by default: leading whitespace is a real change", () => {
    const override = createClipboardCompareDiffOverride();
    const a = "  SELECT a\nFROM t";
    const b = "SELECT a\n  FROM t";
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    expect(changes.length).toBeGreaterThan(0);
    expect(isWhitespaceOnlyChangeText(a, b)).toBe(false);
  });

  it("under ignoreWhitespace hides differences that only move leading whitespace in a line", () => {
    const override = createClipboardCompareDiffOverride({ ignoreWhitespace: true });
    const a = "  SELECT a\nFROM t";
    const b = "SELECT a\n  FROM t";
    expect(override(a, b)).toEqual([]);
  });

  it("under ignoreWhitespace never matches a missing space inside a line", () => {
    const override = createClipboardCompareDiffOverride({ ignoreWhitespace: true });
    const a = "SELECT a FROM t";
    const b = "SELECTa FROM t";
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ fromA: 6, toA: 7, fromB: 6, toB: 6 });
  });

  it("under ignoreWhitespace still reports internal-space differences", () => {
    const override = createClipboardCompareDiffOverride({ ignoreWhitespace: true });
    const internal = override("SELECT  a FROM t", "SELECT a FROM t");
    expectWellFormed("SELECT  a FROM t", "SELECT a FROM t", internal);
    expect(internal.length).toBeGreaterThan(0);
  });

  it("under ignoreWhitespace pairs lines by trimmed content across moved whitespace", () => {
    const override = createClipboardCompareDiffOverride({ ignoreWhitespace: true });
    const a = "SELECT a\n  FROM t\nWHERE x = 1";
    const b = "SELECT a\nFROM t\n  WHERE x = 1";
    expect(override(a, b)).toEqual([]);
  });

  it("handles an empty side and CRLF-free trailing newlines", () => {
    const override = createClipboardCompareDiffOverride();
    expectWellFormed("", "a\nb", override("", "a\nb"));
    expectWellFormed("a\nb\n", "", override("a\nb\n", ""));
    const a = "a\nb\n";
    const b = "a\nc\n";
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    expect(changes.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [2, 3, 2, 2],
      [3, 3, 2, 3],
    ]);
  });

  it("under ignoreWhitespace excludes leading/trailing whitespace even on changed lines", () => {
    const override = createClipboardCompareDiffOverride({ ignoreWhitespace: true });
    const changes = override("  SELECT 1   \nFROM t", "SELECT 2\nFROM t");
    // Only the trimmed body difference of the first line is reported.
    expect(changes.map((change) => [change.fromA, change.toA, change.fromB, change.toB])).toEqual([
      [9, 10, 7, 7],
      [10, 10, 7, 8],
    ]);
  });

  it("under ignoreWhitespace ignores a missing or extra final line break", () => {
    const override = createClipboardCompareDiffOverride({ ignoreWhitespace: true });
    expect(override("SELECT 1  ", "SELECT 1")).toEqual([]);
    expect(override("SELECT 1", "SELECT 1\n")).toEqual([]);
    expect(override("SELECT 1\n", "SELECT 1")).toEqual([]);
  });

  it("bounds the character diff of long, heavily changed lines", () => {
    const side = (char: string) => ("SELECT '" + char.repeat(1_800) + "';\n").repeat(5);
    const a = side("a");
    const b = side("b");
    const override = createClipboardCompareDiffOverride();
    const startedAt = Date.now();
    const changes = override(a, b);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expectWellFormed(a, b, changes);
    // Each changed line collapses to one change over its differing middle instead of exploring thousands of edits.
    expect(changes).toHaveLength(5);
  });

  it("produces a complete positional change list past the line edit-distance cap", () => {
    // 600 changed lines cost 1,200 edits, well above CLIPBOARD_COMPARE_MAX_LINE_EDIT_DISTANCE.
    const lines = 600;
    const a = Array.from({ length: lines }, (_, index) => `line-${index}`).join("\n");
    const b = Array.from({ length: lines }, (_, index) => `other-${index}`).join("\n");
    const override = createClipboardCompareDiffOverride();
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    expect(changes.length).toBeGreaterThanOrEqual(lines);
  });

  it("keeps equal leading and trailing lines intact in the positional fallback", () => {
    // 600 paired differences plus one extra line force the positional fallback.
    const midA = Array.from({ length: 600 }, (_, index) => `B${index};`).join("\n");
    const midB = `${Array.from({ length: 600 }, (_, index) => `X${index};`).join("\n")}\nY;`;
    const a = `A;\n${midA}\nC;`;
    const b = `A;\n${midB}\nC;`;
    const override = createClipboardCompareDiffOverride();
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    const prefixLength = "A;\n".length;
    const suffixStartA = a.length - "C;".length;
    const suffixStartB = b.length - "C;".length;
    // Neither the leading "A;" nor the trailing "C;" is part of any change.
    expect(changes.every((change) => change.fromA >= prefixLength && change.toA <= suffixStartA && change.fromB >= prefixLength && change.toB <= suffixStartB)).toBe(true);
    // The unpaired "Y;" line becomes one insertion anchored at the trailing "C;".
    const last = changes[changes.length - 1];
    expect([last.fromA, last.toA, last.fromB, last.toB]).toEqual([suffixStartA, suffixStartA, suffixStartB - "Y;\n".length, suffixStartB]);
  });

  it("caps the line diff so thousands of re-indented lines stay fast", () => {
    const lines = Array.from({ length: 3_000 }, (_, index) => `SELECT ${index};`);
    const a = lines.join("\n");
    const b = lines.map((line) => `    ${line}`).join("\n");
    const override = createClipboardCompareDiffOverride();
    const startedAt = Date.now();
    const changes = override(a, b);
    expect(Date.now() - startedAt).toBeLessThan(400);
    expectWellFormed(a, b, changes);
    // Every line is paired positionally and reports only its four added spaces.
    expect(changes).toHaveLength(3_000);
    expect(changes.every((change) => change.fromA === change.toA && change.toB - change.fromB === 4)).toBe(true);
  });

  it("keeps oversized single-line replacements bounded", () => {
    const override = createClipboardCompareDiffOverride();
    const a = `prefix ${"a".repeat(5_000)}`;
    const b = `prefix ${"b".repeat(5_000)}`;
    const changes = override(a, b);
    expectWellFormed(a, b, changes);
    expect(changes).toHaveLength(1);
  });
});

describe("isWhitespaceOnlyChangeText", () => {
  it("classifies change fragments made purely of whitespace as whitespace-only", () => {
    expect(isWhitespaceOnlyChangeText("  ", "")).toBe(true);
    expect(isWhitespaceOnlyChangeText("", "   ")).toBe(true);
    expect(isWhitespaceOnlyChangeText(" ", "  ")).toBe(true);
    expect(isWhitespaceOnlyChangeText("", "\n")).toBe(true);
    expect(isWhitespaceOnlyChangeText("\t", "")).toBe(true);
  });

  it("keeps real content differences distinct", () => {
    expect(isWhitespaceOnlyChangeText("  SELECT a", "SELECT a")).toBe(false);
    expect(isWhitespaceOnlyChangeText("SELECT a FROM t", "SELECTa FROM t")).toBe(false);
    expect(isWhitespaceOnlyChangeText("SELECT  a", "SELECT a")).toBe(false);
    expect(isWhitespaceOnlyChangeText("a", "b")).toBe(false);
    expect(isWhitespaceOnlyChangeText("SELECT a", "SELECT a")).toBe(false);
  });
});
