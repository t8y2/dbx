import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { createEditorSearchMatchCounter, collectEditorSearchMatches, countEditorSearchMatches, createEditorSearchQuery, replaceEditorSearchMatches } from "@/lib/editor/editorSearchQuery";

function matchedText(search: string, useRegex: boolean): string[] {
  const state = EditorState.create({
    doc: String.raw`SELECT '\n' AS escaped;
SELECT 1 AS actual_line_break;`,
  });
  const cursor = createEditorSearchQuery({ search, caseSensitive: false, useRegex }).getCursor(state);
  const matches: string[] = [];

  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    matches.push(state.sliceDoc(result.value.from, result.value.to));
  }

  return matches;
}

function literalMatchedText(doc: string, search: string, caseSensitive: boolean, options: { useRegex?: boolean } = {}): string[] {
  const state = EditorState.create({ doc });
  const cursor = createEditorSearchQuery({ search, caseSensitive, useRegex: options.useRegex ?? false }).getCursor(state);
  const matches: string[] = [];

  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    matches.push(state.sliceDoc(result.value.from, result.value.to));
  }

  return matches;
}

describe("editorSearchQuery", () => {
  it("treats escape sequences literally in normal search mode", () => {
    expect(matchedText(String.raw`\n`, false)).toEqual([String.raw`\n`]);
  });

  it("allows regular expression mode to match actual line breaks", () => {
    expect(matchedText(String.raw`\n`, true)).toEqual(["\n"]);
  });

  it("caps a large match collection without materializing every result", () => {
    const state = EditorState.create({ doc: Array.from({ length: 50000 }, () => "x").join(" ") });
    const query = createEditorSearchQuery({ search: "x", caseSensitive: true, useRegex: false });
    const matches = collectEditorSearchMatches(query, state, 0, state.doc.length, 1000);

    expect(matches).toHaveLength(1000);
    expect(matches.at(-1)).toEqual({ from: 1998, to: 1999 });
  });

  it("counts every match without materializing an unbounded range array", () => {
    const state = EditorState.create({ doc: Array.from({ length: 50000 }, () => "x").join(" ") });
    const query = createEditorSearchQuery({ search: "x", caseSensitive: true, useRegex: false });
    const startedAt = performance.now();
    const result = countEditorSearchMatches(query, state, 0, state.doc.length, { from: 49998, to: 49999 });
    const elapsed = performance.now() - startedAt;

    expect(result).toEqual({ count: 50000, currentIndex: 25000 });
    expect(elapsed).toBeLessThan(250);
  });

  it("collects zero-width regular expression matches within the requested limit", () => {
    const state = EditorState.create({ doc: "xxxxx" });
    const query = createEditorSearchQuery({ search: "(?=x)", caseSensitive: true, useRegex: true });

    expect(collectEditorSearchMatches(query, state, 0, state.doc.length, 3)).toEqual([
      { from: 0, to: 0 },
      { from: 1, to: 1 },
      { from: 2, to: 2 },
    ]);
  });

  it("counts every zero-width regular expression match", () => {
    const state = EditorState.create({ doc: "x".repeat(50000) });
    const query = createEditorSearchQuery({ search: "(?=x)", caseSensitive: true, useRegex: true });

    expect(countEditorSearchMatches(query, state, 0, state.doc.length)).toEqual({ count: 50000, currentIndex: 0 });
  });

  it("defaults whole-word matching to off", () => {
    const state = EditorState.create({ doc: "cat concat cathedral" });
    const query = createEditorSearchQuery({ search: "cat", caseSensitive: false, useRegex: false });

    expect(countEditorSearchMatches(query, state, 0, state.doc.length)).toEqual({ count: 3, currentIndex: 0 });
  });

  it("matches whole words only in literal mode", () => {
    const state = EditorState.create({ doc: "cat concat cathedral" });
    const query = createEditorSearchQuery({ search: "cat", caseSensitive: true, useRegex: false, wholeWord: true });

    expect(collectEditorSearchMatches(query, state, 0, state.doc.length)).toEqual([{ from: 0, to: 3 }]);
  });

  it("combines whole-word matching with regular expressions", () => {
    // @codemirror/search applies a word-boundary test to regex cursors too, so the
    // toggle composes with useRegex instead of being disabled in regex mode.
    const state = EditorState.create({ doc: "cat concat cathedral" });
    const query = createEditorSearchQuery({ search: "cat+", caseSensitive: true, useRegex: true, wholeWord: true });

    expect(collectEditorSearchMatches(query, state, 0, state.doc.length)).toEqual([{ from: 0, to: 3 }]);
  });

  it("keeps replacement collection uncapped", () => {
    const state = EditorState.create({ doc: Array.from({ length: 1001 }, () => "x").join(" ") });
    const query = createEditorSearchQuery({ search: "x", caseSensitive: true, useRegex: false });
    const matches = collectEditorSearchMatches(query, state, 0, state.doc.length);
    const dispatch = vi.fn();

    expect(matches).toHaveLength(1001);
    expect(replaceEditorSearchMatches({ dispatch }, matches, () => "y")).toBe(true);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[0].changes).toHaveLength(1001);
  });
});

describe("editorSearchQuery literal matching", () => {
  it.each([
    ["comma", ",", "，"],
    ["semicolon", ";", "；"],
    ["parenthesis", "(", "（"],
    ["full-width query", "，", ","],
  ])("does not fold %s look-alikes", (_name, search, lookAlike) => {
    expect(literalMatchedText(`${search}${lookAlike}${search}`, search, false)).toEqual([search, search]);
    expect(literalMatchedText(`${search}${lookAlike}${search}`, search, true)).toEqual([search, search]);
  });

  it("folds ASCII case without folding full-width letters", () => {
    expect(literalMatchedText("a A ａ Ａ", "a", false)).toEqual(["a", "A"]);
    expect(literalMatchedText("a A ａ Ａ", "a", true)).toEqual(["a"]);
  });

  it("does not fold full-width or circled digits", () => {
    expect(literalMatchedText("1 １ ① ❶", "1", false)).toEqual(["1"]);
  });

  it("keeps canonical composition equivalence", () => {
    const decomposed = `e${String.fromCharCode(0x0301)}x`;
    const composed = `${String.fromCharCode(0x00e9)}x`;
    expect(literalMatchedText(decomposed, composed, false)).toEqual([decomposed]);
  });

  it("leaves regular expression matching untouched", () => {
    expect(literalMatchedText(", ， ; ；", "[,，]", false, { useRegex: true })).toEqual([",", "，"]);
  });

  it("replaces only the exact literal matches", () => {
    const state = EditorState.create({ doc: ", ， ," });
    const query = createEditorSearchQuery({ search: ",", caseSensitive: false, useRegex: false });
    const matches = collectEditorSearchMatches(query, state, 0, state.doc.length);
    const dispatch = vi.fn();

    expect(replaceEditorSearchMatches({ dispatch }, matches, () => ";")).toBe(true);
    expect(dispatch.mock.calls[0]?.[0].changes).toEqual([
      { from: 0, to: 1, insert: ";" },
      { from: 4, to: 5, insert: ";" },
    ]);
  });
});

it("resumes scoped regex counting without losing match context or the current index", () => {
  const state = EditorState.create({ doc: "x123\n".repeat(5000) });
  const query = createEditorSearchQuery({ search: "(?<=x)123", caseSensitive: true, useRegex: true });
  const countNext = createEditorSearchMatchCounter(query, state, 6, state.doc.length - 2, { from: 501, to: 504 });
  expect(countNext(0)).toBeNull();
  expect(countNext(Infinity)).toEqual({ count: 4998, currentIndex: 100 });
});
