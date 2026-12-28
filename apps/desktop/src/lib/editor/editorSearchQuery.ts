import type { EditorState, TransactionSpec } from "@codemirror/state";
import { SearchQuery } from "@codemirror/search";
import { createLiteralTextMatcher } from "@/lib/editor/literalTextMatch";

export interface EditorSearchQueryOptions {
  search: string;
  replace?: string;
  caseSensitive: boolean;
  useRegex: boolean;
  wholeWord?: boolean;
}

export function createEditorSearchQuery(options: EditorSearchQueryOptions): SearchQuery {
  return new SearchQuery({
    search: options.search,
    replace: options.replace ?? "",
    caseSensitive: options.caseSensitive,
    regexp: options.useRegex,
    literal: !options.useRegex,
    wholeWord: options.wholeWord ?? false,
    // Regex cursors compare raw text already, but literal cursors normalize both
    // sides with NFKD ("," would also match "，"), so keep only exact raw hits.
    test: options.useRegex ? undefined : createLiteralTextMatcher(options.search, options.caseSensitive),
  });
}

export interface EditorSearchMatch {
  from: number;
  to: number;
}

export interface EditorSearchMatchCount {
  count: number;
  currentIndex: number;
}

export function countEditorSearchMatches(query: SearchQuery, state: EditorState, from: number, to: number, current?: EditorSearchMatch): EditorSearchMatchCount {
  return createEditorSearchMatchCounter(query, state, from, to, current)(Infinity)!;
}

// Resume the same cursor across idle callbacks. Restarting at an arbitrary
// offset changes regex anchors, lookbehind and non-overlapping match order.
export function createEditorSearchMatchCounter(query: SearchQuery, state: EditorState, from: number, to: number, current?: EditorSearchMatch) {
  let count = 0;
  let currentIndex = 0;
  const cursor = query.getCursor(state);
  return (budgetMs: number): EditorSearchMatchCount | null => {
    const deadline = performance.now() + budgetMs;
    let scanned = 0;
    do {
      const result = cursor.next();
      if (result.done || result.value.from > to) return { count, currentIndex };
      const match = result.value;
      if (match.from >= from && match.to <= to) {
        count++;
        if (current && match.from === current.from && match.to === current.to) currentIndex = count;
      }
    } while (++scanned % 64 !== 0 || performance.now() < deadline);
    return null;
  };
}

export function collectEditorSearchMatches(query: SearchQuery, state: EditorState, from: number, to: number, limit = Number.POSITIVE_INFINITY): EditorSearchMatch[] {
  const matches: EditorSearchMatch[] = [];
  const cursor = query.getCursor(state);

  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    if (result.value.from >= from && result.value.to <= to) {
      matches.push({ from: result.value.from, to: result.value.to });
      if (matches.length >= limit) break;
    }
  }

  return matches;
}

export function replaceEditorSearchMatches(view: { dispatch(spec: TransactionSpec): void }, matches: readonly EditorSearchMatch[], replacement: (match: EditorSearchMatch) => string): boolean {
  if (matches.length === 0) return false;

  view.dispatch({
    changes: matches.map((match) => ({
      from: match.from,
      to: match.to,
      insert: replacement(match),
    })),
  });
  return true;
}
