import { EditorSelection, type EditorState } from "@codemirror/state";
import { SearchCursor, selectNextOccurrence } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { createLiteralTextMatcher } from "@/lib/editor/literalTextMatch";

const MAX_OCCURRENCE_SELECTIONS = 1000;

function selectionOccurrenceQuery(state: EditorState): string | null {
  const ranges = state.selection.ranges;
  if (ranges.length === 1 && ranges[0].empty) {
    const word = state.wordAt(ranges[0].head);
    return word ? state.sliceDoc(word.from, word.to) : null;
  }

  const query = state.sliceDoc(ranges[0].from, ranges[0].to);
  if (!query.trim()) return null;
  return ranges.every((range) => !range.empty && state.sliceDoc(range.from, range.to) === query) ? query : null;
}

export function addNextQueryEditorSelectionOccurrence(view: EditorView): boolean {
  const ranges = view.state.selection.ranges;
  const hasEmptyRange = ranges.some((range) => range.empty);
  if (hasEmptyRange && ranges.length > 1) {
    // The single-cursor word-expansion helper cannot run with multiple
    // cursors; CodeMirror's native command word-expands every empty range
    // and adds the next occurrence of the shared query.
    return selectNextOccurrence(view);
  }
  if (hasEmptyRange && !selectCurrentWord(view)) return false;
  return selectNextLiteralOccurrence(view);
}

export function selectAllQueryEditorSelectionOccurrences(view: EditorView): boolean {
  const query = selectionOccurrenceQuery(view.state);
  if (!query) return false;

  const doc = view.state.doc;
  const matchesQuery = createLiteralTextMatcher(query, true);
  const ranges = [];
  let mainIndex = 0;
  const main = view.state.selection.main;
  const cursor = new SearchCursor(doc, query, 0, doc.length, undefined, (from, to) => matchesQuery(doc.sliceString(from, to)));
  for (let match = cursor.next(); !match.done; match = cursor.next()) {
    if (ranges.length >= MAX_OCCURRENCE_SELECTIONS) return false;
    if (match.value.from === main.from) mainIndex = ranges.length;
    ranges.push(EditorSelection.range(match.value.from, match.value.to));
  }
  if (!ranges.length) return false;
  view.dispatch({ selection: EditorSelection.create(ranges, mainIndex), userEvent: "select.search.matches" });
  return true;
}

function selectNextLiteralOccurrence(view: EditorView): boolean {
  const { state } = view;
  const ranges = state.selection.ranges;
  // Mirror @codemirror/search's selectNextOccurrence: any shared text is a
  // valid query (whitespace included), as long as every range selects it.
  const query = state.sliceDoc(ranges[0].from, ranges[0].to);
  if (ranges.some((range) => state.sliceDoc(range.from, range.to) !== query)) return false;

  const range = findNextLiteralOccurrence(state, query);
  if (!range) return false;

  view.dispatch({
    selection: state.selection.addRange(EditorSelection.range(range.from, range.to), false),
    effects: EditorView.scrollIntoView(range.to),
  });
  return true;
}

/**
 * Mirrors `@codemirror/search`'s `findNextOccurrence` (wrap-around included),
 * but filters hits through the literal matcher: the upstream cursor folds
 * NFKD compatibility characters, so selecting "," would also select "，".
 */
function findNextLiteralOccurrence(state: EditorState, query: string) {
  const { main, ranges } = state.selection;
  const word = state.wordAt(main.head);
  const fullWord = !!word && word.from === main.from && word.to === main.to;
  const matchesQuery = createLiteralTextMatcher(query, true);
  const cursorAt = (from: number, to: number) => new SearchCursor(state.doc, query, from, to, undefined, (matchFrom, matchTo) => matchesQuery(state.doc.sliceString(matchFrom, matchTo)));

  for (let cycled = false, cursor = cursorAt(ranges[ranges.length - 1].to, state.doc.length); ;) {
    cursor.next();
    if (cursor.done) {
      if (cycled) return null;
      cursor = cursorAt(0, Math.max(0, ranges[ranges.length - 1].from - 1));
      cycled = true;
    } else {
      if (cycled && ranges.some((range) => range.from === cursor.value.from)) continue;
      if (fullWord) {
        const matchWord = state.wordAt(cursor.value.from);
        if (!matchWord || matchWord.from !== cursor.value.from || matchWord.to !== cursor.value.to) continue;
      }
      return cursor.value;
    }
  }
}

function selectCurrentWord(view: EditorView): boolean {
  const selection = view.state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;

  const word = view.state.wordAt(selection.main.head);
  if (!word || word.from === word.to) return false;

  view.dispatch({ selection: EditorSelection.single(word.from, word.to), scrollIntoView: true, userEvent: "select.keyboard" });
  return true;
}
