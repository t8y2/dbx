// @vitest-environment happy-dom
import { history, isolateHistory, redo, undo } from "@codemirror/commands";
import { MergeView, getChunks } from "@codemirror/merge";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createClipboardCompareChangeHighlights, CLIPBOARD_COMPARE_CHANGE_MARK_CLASS, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS, CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS, CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS } from "@/lib/editor/clipboardCompareDecorations";
import { createClipboardCompareDiffOverride, setClipboardCompareIgnoreWhitespace } from "@/lib/editor/clipboardCompareMergeDiff";

const merges: MergeView[] = [];
const hosts: HTMLElement[] = [];

async function createMerge(a: string, b: string): Promise<MergeView> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const extensions = [history(), createClipboardCompareChangeHighlights({ EditorView, ViewPlugin, Decoration })];
  const merge = new MergeView({
    a: { doc: a, extensions },
    b: { doc: b, extensions },
    parent: host,
    highlightChanges: false,
    gutter: false,
    diffConfig: { override: createClipboardCompareDiffOverride() },
  });
  merges.push(merge);
  // The left pane's highlight plugin defers its first build until the merge view has created both editors.
  await Promise.resolve();
  return merge;
}

function classes(merge: MergeView, side: "a" | "b", className: string): string[] {
  return Array.from(merge[side].dom.querySelectorAll(`.${className}`), (el) => el.textContent ?? "");
}

function lineHasClass(merge: MergeView, side: "a" | "b", lineNumber: number, className: string): boolean {
  const lines = merge[side].dom.querySelectorAll(".cm-line");
  return lines[lineNumber - 1]?.classList.contains(className) ?? false;
}

function ignoredLineNumbers(merge: MergeView, side: "a" | "b"): number[] {
  const lines = Array.from(merge[side].dom.querySelectorAll(".cm-line"));
  const numbers: number[] = [];
  lines.forEach((line, index) => {
    if (line.classList.contains(CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)) numbers.push(index + 1);
  });
  return numbers;
}

afterEach(() => {
  for (const merge of merges.splice(0)) merge.destroy();
  for (const host of hosts.splice(0)) host.remove();
});

describe("clipboard compare merge view highlights", () => {
  it("marks real content changes with the change class on both sides", async () => {
    const merge = await createMerge("SELECT a\nFROM t", "SELECT b\nFROM t");
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["a"]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["b"]);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
    expect(merge.a.dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`)).toHaveLength(0);
  });

  it("dims whitespace-only line changes with the neutral classes", async () => {
    const merge = await createMerge("  SELECT a\nFROM t", "SELECT a\nFROM t");
    // The two leading spaces are highlighted as whitespace on the left side.
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS).join("")).toBe("  ");
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    expect(merge.a.dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`)).toHaveLength(1);
    expect(merge.b.dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`)).toHaveLength(1);
  });

  it("keeps whitespace-only lines dimmed and real changes highlighted on the same side", async () => {
    const merge = await createMerge("  SELECT a\nSELECT x", "SELECT a\nSELECT y");
    expect(lineHasClass(merge, "a", 1, CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS)).toBe(true);
    expect(lineHasClass(merge, "a", 1, "cm-changedLine")).toBe(true);
    expect(lineHasClass(merge, "a", 2, CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS)).toBe(false);
    expect(lineHasClass(merge, "a", 2, "cm-changedLine")).toBe(true);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["x"]);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS).join("")).toBe("  ");
  });

  it("updates the highlights when a pane is edited", async () => {
    const merge = await createMerge("SELECT a\nFROM t", "SELECT b\nFROM t");
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["a"]);
    merge.a.dispatch({ changes: { from: 7, to: 8, insert: "b" } });
    expect(merge.a.state.doc.toString()).toBe("SELECT b\nFROM t");
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    expect(getChunks(merge.a.state)?.chunks ?? []).toHaveLength(0);
  });
});

describe("setClipboardCompareIgnoreWhitespace", () => {
  it("hides whitespace-only differences without mutating either pane and toggles back", async () => {
    const merge = await createMerge("  SELECT a\n  FROM t", "SELECT a\nFROM t");
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS).join("")).toBe("    ");

    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(merge.a.state.doc.toString()).toBe("  SELECT a\n  FROM t");
    expect(merge.b.state.doc.toString()).toBe("SELECT a\nFROM t");
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    expect(merge.a.dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`)).toHaveLength(0);
    // The exact chunks stay in place for MergeView's incremental mapping; the
    // lines are only visually neutralized.
    expect(getChunks(merge.a.state)?.chunks.length).toBeGreaterThan(0);
    expect(ignoredLineNumbers(merge, "a")).toEqual([1, 2]);
    expect(ignoredLineNumbers(merge, "b")).toEqual([1, 2]);

    setClipboardCompareIgnoreWhitespace(merge, false);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS).join("")).toBe("    ");
    expect(ignoredLineNumbers(merge, "a")).toEqual([]);
  });

  it("keeps real differences visible under ignoreWhitespace and ignores the indentation", async () => {
    const merge = await createMerge("  SELECT a\nFROM t", "SELECT b\nFROM t");
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["a"]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["b"]);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
    expect(ignoredLineNumbers(merge, "a")).toEqual([]);
  });

  it("keeps incremental edits correct after enabling ignoreWhitespace on a long document", async () => {
    // Every line is ~120 characters so positions past the 1000-character
    // incremental update margin still land in rendered lines.
    const plain = Array.from({ length: 24 }, (_, index) => `SELECT '${"x".repeat(100)}${index}';`).join("\n");
    const indented = plain
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
    const merge = await createMerge(plain, indented);
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    const renderedLines = merge.a.dom.querySelectorAll(".cm-line").length;
    expect(renderedLines).toBe(24);
    expect(ignoredLineNumbers(merge, "a")).toHaveLength(24);

    // Edit line 16 (past the incremental update margin) on the left: only that
    // line's content difference may show, not shifted ranges from the
    // accumulated indentation of earlier lines.
    const editAt = plain.indexOf(`${"x".repeat(100)}15`) + 100;
    expect(editAt).toBeGreaterThan(1_000);
    merge.a.dispatch({ changes: { from: editAt, to: editAt, insert: "9" } });
    expect(merge.a.state.doc.toString().split("\n")[15]).toContain(`${"x".repeat(100)}915`);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["9"]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
    expect(ignoredLineNumbers(merge, "a")).toHaveLength(23);
    expect(lineHasClass(merge, "a", 16, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)).toBe(false);
    expect(lineHasClass(merge, "a", 17, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)).toBe(true);
    expect(lineHasClass(merge, "b", 16, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)).toBe(false);
    expect(lineHasClass(merge, "b", 17, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)).toBe(true);

    // Same for an edit on the right pane, on line 22.
    const editedPlain = merge.a.state.doc.toString();
    const rightEditAt = indented.indexOf(`${"x".repeat(100)}21`) + 100;
    merge.b.dispatch({ changes: { from: rightEditAt, to: rightEditAt, insert: "7" } });
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["9"]);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["7"]);
    expect(ignoredLineNumbers(merge, "a")).toHaveLength(22);
    expect(merge.a.state.doc.toString()).toBe(editedPlain);
  });

  it("preserves the undo history, including edits larger than the incremental update margin", async () => {
    const base = `${"a".repeat(1_500)}\n${"b".repeat(1_500)}\n${"c".repeat(1_500)}`;
    const merge = await createMerge(base, base);
    merge.b.dispatch({ changes: { from: 0, to: 0, insert: "X" }, annotations: isolateHistory.of("full") });
    merge.b.dispatch({ changes: { from: 2_005, to: 2_005, insert: "Y" }, annotations: isolateHistory.of("full") });
    expect(merge.b.state.doc.toString()).toBe(`X${base.slice(0, 2004)}Y${base.slice(2004)}`);

    setClipboardCompareIgnoreWhitespace(merge, true);
    setClipboardCompareIgnoreWhitespace(merge, false);
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(merge.b.state.doc.toString()).toBe(`X${base.slice(0, 2004)}Y${base.slice(2004)}`);

    expect(undo(merge.b)).toBe(true);
    expect(merge.b.state.doc.toString()).toBe(`X${base.slice(0, 2004)}${base.slice(2004)}`);
    expect(undo(merge.b)).toBe(true);
    expect(merge.b.state.doc.toString()).toBe(base);
    expect(redo(merge.b)).toBe(true);
    expect(merge.b.state.doc.toString()).toBe(`X${base.slice(0, 2004)}${base.slice(2004)}`);
    expect(redo(merge.b)).toBe(true);
    expect(merge.b.state.doc.toString()).toBe(`X${base.slice(0, 2004)}Y${base.slice(2004)}`);
  });

  it("preserves undo of an insertion at the very start of the right pane", async () => {
    const merge = await createMerge("abc", "abc");
    merge.b.dispatch({ changes: { from: 0, to: 0, insert: "X" } });
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(und(merge.b)).toBe("abc");
    expect(redo(merge.b)).toBe(true);
    expect(merge.b.state.doc.toString()).toBe("Xabc");
  });

  it("preserves undo on the left pane when the right pane is empty", async () => {
    const merge = await createMerge("SELECT a", "");
    merge.a.dispatch({ changes: { from: 8, to: 8, insert: "c" } });
    setClipboardCompareIgnoreWhitespace(merge, true);
    setClipboardCompareIgnoreWhitespace(merge, false);
    expect(undo(merge.a)).toBe(true);
    expect(merge.a.state.doc.toString()).toBe("SELECT a");
  });

  it("works when one side is empty", async () => {
    const merge = await createMerge("", "SELECT a");
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(merge.b.state.doc.toString()).toBe("SELECT a");
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toHaveLength(1);
    setClipboardCompareIgnoreWhitespace(merge, false);
    expect(merge.b.state.doc.toString()).toBe("SELECT a");
  });

  it("handles documents longer than the incremental update margin", async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `SELECT col_${index} FROM table_${index};`);
    const a = lines.map((line) => `  ${line}`).join("\n");
    const b = lines.join("\n");
    const merge = await createMerge(a, b);
    expect(merge.a.dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`).length).toBeGreaterThan(0);
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(merge.a.state.doc.toString()).toBe(a);
    expect(merge.b.state.doc.toString()).toBe(b);
    expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
    const renderedLines = merge.a.dom.querySelectorAll(".cm-line").length;
    expect(renderedLines).toBeGreaterThan(0);
    expect(ignoredLineNumbers(merge, "a")).toHaveLength(renderedLines);
    setClipboardCompareIgnoreWhitespace(merge, false);
    expect(merge.a.dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`).length).toBeGreaterThan(0);
  });
  it("does not mark the adjacent unchanged line when a whole line is inserted on the right", async () => {
    const merge = await createMerge("SELECT 1;\nSELECT 2;", "SELECT 1;\nSELECT 2;");
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(ignoredLineNumbers(merge, "a")).toEqual([]);

    merge.b.dispatch({ changes: { from: 10, to: 10, insert: "SELECT 3;\n" } });
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS).join("")).toContain("SELECT 3;");
    expectNoVisibleDifferences(merge, "a");
    expect(lineHasClass(merge, "a", 2, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)).toBe(false);

    // Removing the inserted line again restores a clean comparison.
    merge.b.dispatch({ changes: { from: 10, to: 20, insert: "" } });
    expectNoVisibleDifferences(merge, "a");
    expectNoVisibleDifferences(merge, "b");
    expect(ignoredLineNumbers(merge, "a")).toEqual([]);
  });

  it("does not mark the adjacent unchanged line when a whole line is inserted before the first line", async () => {
    const merge = await createMerge("SELECT 1;\nSELECT 2;", "SELECT 1;\nSELECT 2;");
    setClipboardCompareIgnoreWhitespace(merge, true);

    merge.a.dispatch({ changes: { from: 0, to: 0, insert: "SELECT 0;\n" } });
    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS).join("")).toContain("SELECT 0;");
    expectNoVisibleDifferences(merge, "b");
    expect(lineHasClass(merge, "b", 1, CLIPBOARD_COMPARE_IGNORED_LINE_CLASS)).toBe(false);
  });

  it("ignores a whole-line difference that exists from the start without marking the unchanged side", async () => {
    const merge = await createMerge("SELECT 1;\nSELECT 2;", "SELECT 1;\nSELECT 3;\nSELECT 2;");
    setClipboardCompareIgnoreWhitespace(merge, true);
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS).join("")).toContain("SELECT 3;");
    expectNoVisibleDifferences(merge, "a");
  });

  it("does not mark the adjacent unchanged line when the last line is deleted", async () => {
    const merge = await createMerge("SELECT 1;\nSELECT 2;\nSELECT 3;", "SELECT 1;\nSELECT 2;");
    setClipboardCompareIgnoreWhitespace(merge, true);

    expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS).join("")).toContain("SELECT 3;");
    expectNoVisibleDifferences(merge, "b");
  });

  it("handles a whole-line insertion combined with an indentation difference", async () => {
    const merge = await createMerge("  SELECT 1;\n  SELECT 2;", "SELECT 1;\nSELECT 2;");
    setClipboardCompareIgnoreWhitespace(merge, true);
    expectNoVisibleDifferences(merge, "a");
    expectNoVisibleDifferences(merge, "b");

    merge.b.dispatch({ changes: { from: 10, to: 10, insert: "  SELECT 3;\n" } });
    expect(classes(merge, "b", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS).join("")).toContain("SELECT 3;");
    expectNoVisibleDifferences(merge, "a");
  });

  it("keeps typing responsive with ignoreWhitespace on a document with a distant changed region", async () => {
    const common = Array.from({ length: 300 }, (_, index) => `SELECT col_${index} FROM table_${index};`);
    const differing = (char: string) => Array.from({ length: 100 }, (_, index) => `SELECT '${char.repeat(280).replace(/.{8}/g, (chunk) => `${chunk}${index % 10}`)}_${index}';`);
    const a = [...common, ...differing("a")].join("\n");
    const b = [...common, ...differing("b")].join("\n");
    const merge = await createMerge(a, b);
    setClipboardCompareIgnoreWhitespace(merge, true);

    const startedAt = Date.now();
    merge.a.dispatch({ changes: { from: 0, to: 0, insert: "-- edit\n" } });
    expect(Date.now() - startedAt).toBeLessThan(400);
    const secondStart = Date.now();
    merge.a.dispatch({ changes: { from: 8, to: 8, insert: "-- edit2\n" } });
    expect(Date.now() - secondStart).toBeLessThan(400);
    expect(merge.a.state.doc.toString().startsWith("-- edit\n-- edit2\n")).toBe(true);
  });

  it("stays responsive editing the middle of a 3000-line re-indented document", async () => {
    const lines = Array.from({ length: 3_000 }, (_, index) => `SELECT col_${index};`);
    const left = lines.join("\n");
    const right = lines.map((line) => `    ${line}`).join("\n");
    const merge = await createMerge(left, right);
    const editAt = left.indexOf("SELECT col_1500;") + "SELECT col_".length;

    for (const ignoreWhitespace of [false, true]) {
      setClipboardCompareIgnoreWhitespace(merge, ignoreWhitespace);
      const startedAt = Date.now();
      merge.a.dispatch({ changes: { from: editAt, to: editAt, insert: "x" }, annotations: isolateHistory.of("full") });
      expect(Date.now() - startedAt).toBeLessThan(400);
      expect(merge.a.state.doc.toString()).toBe(`${left.slice(0, editAt)}x${left.slice(editAt)}`);
      expect(merge.b.state.doc.toString()).toBe(right);
      const chunks = getChunks(merge.a.state)?.chunks ?? [];
      const covering = chunks.filter((chunk) => chunk.fromA <= editAt && chunk.toA >= editAt && (chunk.fromA !== chunk.toA || chunk.fromB !== chunk.toB));
      expect(covering.length).toBeGreaterThan(0);
      // Bring line 1500 into the rendered viewport and confirm the real
      // character difference is highlighted while the indentation stays dimmed.
      merge.a.dispatch({ effects: EditorView.scrollIntoView(editAt) });
      await Promise.resolve();
      expect(classes(merge, "a", CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual(["x"]);
      if (ignoreWhitespace) {
        expect(classes(merge, "a", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
        expect(classes(merge, "b", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
      } else {
        expect(classes(merge, "b", CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS).length).toBeGreaterThan(0);
      }
      expect(undo(merge.a)).toBe(true);
      expect(merge.a.state.doc.toString()).toBe(left);
    }
  });
});

function expectNoVisibleDifferences(merge: MergeView, side: "a" | "b"): void {
  expect(classes(merge, side, CLIPBOARD_COMPARE_CHANGE_MARK_CLASS)).toEqual([]);
  expect(classes(merge, side, CLIPBOARD_COMPARE_WHITESPACE_MARK_CLASS)).toEqual([]);
  expect(merge[side].dom.querySelectorAll(`.${CLIPBOARD_COMPARE_WHITESPACE_LINE_CLASS}`)).toHaveLength(0);
  const ignored = new Set(ignoredLineNumbers(merge, side));
  const changedLines: number[] = [];
  Array.from(merge[side].dom.querySelectorAll(".cm-line")).forEach((line, index) => {
    if (line.classList.contains("cm-changedLine")) changedLines.push(index + 1);
  });
  for (const lineNumber of changedLines) expect(ignored.has(lineNumber)).toBe(true);
}

function und(view: EditorView): string {
  expect(undo(view)).toBe(true);
  return view.state.doc.toString();
}
