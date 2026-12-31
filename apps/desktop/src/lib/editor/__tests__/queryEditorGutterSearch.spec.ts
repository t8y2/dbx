// @vitest-environment happy-dom
import { findNext, findPrevious, replaceNext, search, SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addNextQueryEditorSelectionOccurrence } from "../queryEditorOccurrenceSelection";
import { locateCursorForGutterExecution, searchMatchSelection } from "../queryEditorExecutionViewport";
import { executableStatementRangeCacheForDoc, executableStatementRangeStartingAt } from "@/lib/sql/executableStatementRangeCache";

import { shallowRef } from "vue";
import { useQueryEditorExecution } from "@/components/editor/useQueryEditorExecution";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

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

describe("execution requests after Find", () => {
  it.each(["postgres", "mongodb", undefined] as const)("ignores navigation but honors explicit selection for %s", (databaseType) => {
    const range = findTable();
    const emitExecutionRequest = vi.fn();
    const execution = useQueryEditorExecution({
      props: { databaseType },
      view: shallowRef(view),
      settingsStore: { editorSettings: { executeMode: "current" } },
      executionViewportOwnership: { cancelPendingRequest: vi.fn() },
      sqlStatementParameterOptions: () => undefined,
      statementCache: () => null,
      supportsMultiRangeExecution: () => true,
      emitExecutionRequest,
    } as unknown as Parameters<typeof useQueryEditorExecution>[0]);
    expect(execution.captureExecutionSnapshot()).toBeUndefined();
    const cursorPos = view.state.selection.main.head;
    execution.requestExecute();
    const expected = databaseType === "postgres" ? { selectedSql: range.sql } : { selectedSql: "", selectionFrom: cursorPos, selectionTo: cursorPos };
    expect(emitExecutionRequest.mock.calls[0][0]).toMatchObject(expected);
    view.dispatch({ selection: view.state.selection, userEvent: "select.pointer" });
    expect(execution.captureExecutionSnapshot()?.selectedSql).toBe(table);
    execution.requestExecute();
    expect(emitExecutionRequest.mock.calls[1][0].selectedSql).toBe(table);
  });

  it("ignores the next match selected by Replace", () => {
    view = new EditorView({ doc: "SELECT a, a FROM t;", parent: document.body, extensions: [search(), searchMatchSelection] });
    view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "a", replace: "b" })) });
    expect(findNext(view)).toBe(true);
    expect(replaceNext(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT b, a FROM t;");
    expect(view.state.selection.main.from).toBe(10);
    expect(locateCursorForGutterExecution(view, { from: 0, to: view.state.doc.length }, false).selectionOverlapsStatement).toBe(false);
  });
});
