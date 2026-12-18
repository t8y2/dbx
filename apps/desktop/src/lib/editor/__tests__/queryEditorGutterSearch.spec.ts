// @vitest-environment happy-dom
import { findNext, findPrevious, search, SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { addNextQueryEditorSelectionOccurrence } from "../queryEditorOccurrenceSelection";
import { locateCursorForGutterExecution, searchMatchSelection } from "../queryEditorExecutionViewport";
import { executableStatementRangeCacheForDoc, executableStatementRangeStartingAt } from "@/lib/sql/executableStatementRangeCache";

const table = "party_sync_error_log";
const statement = `SELECT *\nFROM ${table} psel where psel.data_key = '1'\nLIMIT 100;`;
const doc = `SELECT 0;\n${statement}\nSELECT 2;`;
let view: EditorView;

function findTable() {
  view = new EditorView({ doc, parent: document.body, extensions: [search(), searchMatchSelection] });
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: table })) });
  expect(findNext(view)).toBe(true);
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(table);
  const cache = executableStatementRangeCacheForDoc(null, view.state.doc, "postgres");
  return executableStatementRangeStartingAt(cache, doc.indexOf(statement))!;
}

afterEach(() => view.destroy());

describe("gutter execution after Find", () => {
  it.each([true, false])("uses the clicked statement with cursor relocation %s", (relocate) => {
    const range = findTable();
    expect(range.sql).toContain("LIMIT 100");
    expect(range.sql).not.toContain("SELECT 2");
    view.dispatch({ scrollIntoView: true });
    expect(locateCursorForGutterExecution(view, range, relocate)).toEqual({ selectionOverlapsStatement: false, cursorRelocated: relocate });
  });

  it("keeps explicit word selection via the occurrence shortcut", () => {
    const range = findTable();
    view.dispatch({ selection: { anchor: doc.indexOf(table) + 1 } });
    addNextQueryEditorSelectionOccurrence(view);
    expect(locateCursorForGutterExecution(view, range, true).selectionOverlapsStatement).toBe(true);
  });

  it("honors manual reselection of the same text until the next search", () => {
    const range = findTable();
    view.dispatch({ selection: view.state.selection, userEvent: "select.pointer" });
    expect(locateCursorForGutterExecution(view, range, true).selectionOverlapsStatement).toBe(true);
    expect(findPrevious(view)).toBe(true);
    expect(locateCursorForGutterExecution(view, range, false).selectionOverlapsStatement).toBe(false);
  });
});
