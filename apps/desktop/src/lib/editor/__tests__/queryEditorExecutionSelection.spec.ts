// @vitest-environment happy-dom
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shallowRef } from "vue";
import { useQueryEditorExecution } from "@/components/editor/useQueryEditorExecution";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const firstStatement = "SELECT * FROM Table1;";
const secondStatement = "SELECT * FROM Table2;";
const doc = `${firstStatement}\n\n${secondStatement}`;
const secondFrom = doc.indexOf(secondStatement);
const secondTo = secondFrom + secondStatement.length;

let view: EditorView | undefined;

afterEach(() => {
  view?.destroy();
  view = undefined;
});

function mountExecution(selection: EditorSelection) {
  const currentView = new EditorView({ doc, parent: document.body, selection, extensions: [EditorState.allowMultipleSelections.of(true)] });
  view = currentView;
  const emitExecutionRequest = vi.fn();
  const execution = useQueryEditorExecution({
    props: { databaseType: undefined },
    view: shallowRef(currentView),
    settingsStore: { editorSettings: { executeMode: "all" } },
    executionViewportOwnership: { cancelPendingRequest: vi.fn() },
    sqlStatementParameterOptions: () => undefined,
    supportsMultiRangeExecution: () => true,
    emitExecutionRequest,
  } as unknown as Parameters<typeof useQueryEditorExecution>[0]);
  return { execution, emitExecutionRequest };
}

describe("execute-all entry and manual selections (#17415)", () => {
  it("executes only the selected statement", () => {
    const { execution, emitExecutionRequest } = mountExecution(EditorSelection.single(secondFrom, secondTo));

    expect(execution.requestExecuteAll()).toBe(true);
    expect(emitExecutionRequest.mock.calls[0]![0]).toMatchObject({
      fullSql: doc,
      selectedSql: secondStatement,
      selectionFrom: secondFrom,
      selectionTo: secondTo,
    });
  });

  it("flattens the document only once across snapshots of the same revision", () => {
    const { execution } = mountExecution(EditorSelection.single(secondFrom, secondTo));
    const flatten = vi.spyOn(view!.state.doc, "toString");
    try {
      expect(execution.captureExecutionSnapshot()?.selectedSql).toBe(secondStatement);
      expect(execution.captureExecutionSnapshot()?.fullSql).toBe(doc);
      expect(flatten).toHaveBeenCalledTimes(1);
    } finally {
      flatten.mockRestore();
    }
  });

  it("keeps the whole document when nothing is selected", () => {
    const { execution, emitExecutionRequest } = mountExecution(EditorSelection.single(0));

    expect(execution.requestExecuteAll()).toBe(true);
    expect(emitExecutionRequest.mock.calls[0]![0]).toMatchObject({
      fullSql: doc,
      selectedSql: doc,
      selectionFrom: 0,
      selectionTo: doc.length,
    });
  });

  // Downstream resolution trims the selection, so a whitespace-only selection
  // must not narrow the run to the statement at the cursor.
  it("ignores a whitespace-only selection", () => {
    const { execution, emitExecutionRequest } = mountExecution(EditorSelection.single(firstStatement.length, secondFrom));

    expect(doc.slice(firstStatement.length, secondFrom)).toBe("\n\n");
    expect(execution.captureExecutionSnapshot()).toBeUndefined();
    expect(execution.requestExecuteAll()).toBe(true);
    expect(emitExecutionRequest.mock.calls[0]![0]).toMatchObject({ selectedSql: doc, selectionFrom: 0, selectionTo: doc.length });
  });

  // #16633 semantics: a multi-range selection runs in document order as one script.
  it("submits disjoint selections as one script in document order", () => {
    const { execution, emitExecutionRequest } = mountExecution(EditorSelection.create([EditorSelection.range(0, firstStatement.length), EditorSelection.range(secondFrom, doc.length)], 0));

    expect(execution.requestExecuteAll()).toBe(true);
    expect(emitExecutionRequest.mock.calls[0]![0]).toMatchObject({
      selectedSql: `${firstStatement}\n${secondStatement}`,
      selectionFrom: 0,
      selectionTo: doc.length,
      disjointSelection: true,
    });
  });
});
