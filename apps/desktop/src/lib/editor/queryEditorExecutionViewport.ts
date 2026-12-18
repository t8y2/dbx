import { StateField, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export interface QueryEditorViewportRange {
  from: number;
  to: number;
}

export function isQueryEditorPositionVisible(position: number, visibleRanges: readonly QueryEditorViewportRange[] | undefined, viewport: QueryEditorViewportRange): boolean {
  const ranges = visibleRanges && visibleRanges.length > 0 ? visibleRanges : [viewport];
  return ranges.some((range) => position >= range.from && position <= range.to);
}

export function createQueryEditorExecutionViewportOwnership() {
  let nextRequestId = 0;
  let pendingRequestId: number | undefined;
  let acceptedRequestId: number | undefined;
  let executionActive = false;
  let userInteractedDuringExecution = false;
  let cursorVisibleBeforeExecution = false;

  return {
    beginRequest(): number {
      nextRequestId += 1;
      pendingRequestId = nextRequestId;
      return nextRequestId;
    },
    cancelPendingRequest(requestId?: number): boolean {
      if (requestId !== undefined && pendingRequestId !== requestId) return false;
      if (pendingRequestId === undefined) return false;
      pendingRequestId = undefined;
      return true;
    },
    acceptRequest(requestId: number): boolean {
      if (pendingRequestId !== requestId) return false;
      pendingRequestId = undefined;
      acceptedRequestId = requestId;
      return true;
    },
    // Captured while the editor viewport still has its pre-execution size: once
    // the results pane opens it shrinks the editor, and a cursor that was
    // comfortably visible before then can fall outside the smaller viewport,
    // which must not be read as "the user cannot see their cursor" (#10480).
    beginExecution(cursorVisible = false) {
      executionActive = true;
      userInteractedDuringExecution = false;
      cursorVisibleBeforeExecution = cursorVisible;
    },
    recordUserInteraction() {
      if (executionActive) userInteractedDuringExecution = true;
    },
    consumeErrorCompletion(): boolean {
      const canLocate = executionActive && !userInteractedDuringExecution;
      acceptedRequestId = undefined;
      executionActive = false;
      userInteractedDuringExecution = false;
      cursorVisibleBeforeExecution = false;
      return canLocate;
    },
    consumeCompletionPreservation(): boolean {
      const preserveViewport = acceptedRequestId !== undefined || userInteractedDuringExecution || cursorVisibleBeforeExecution;
      acceptedRequestId = undefined;
      executionActive = false;
      userInteractedDuringExecution = false;
      cursorVisibleBeforeExecution = false;
      return preserveViewport;
    },
    reset() {
      pendingRequestId = undefined;
      acceptedRequestId = undefined;
      executionActive = false;
      userInteractedDuringExecution = false;
      cursorVisibleBeforeExecution = false;
    },
  };
}

// Find selects its match for navigation. Only an explicit selection should
// override the statement chosen by the gutter button.
export function isAutomaticSearchSelection(view: EditorView): boolean {
  return view.state.field(searchMatchSelection, false);
}

export const searchMatchSelection = StateField.define<boolean>({
  create: () => false,
  update(active, tr) {
    if (tr.selection) return ["select.search", "input.replace", "input.replace.all"].includes(tr.annotation(Transaction.userEvent) ?? "");
    return active && !tr.docChanged;
  },
});

export interface GutterExecutionCursorResult {
  selectionOverlapsStatement: boolean;
  cursorRelocated: boolean;
}

export function locateCursorForGutterExecution(view: EditorView, statementRange: { from: number; to: number }, locateCursorOnGutterExecute: boolean): GutterExecutionCursorResult {
  const selection = view.state.selection.main;
  const hasSelectedSql = !selection.empty && !isAutomaticSearchSelection(view) && view.state.sliceDoc(selection.from, selection.to).trim().length > 0;
  const selectionOverlapsStatement = hasSelectedSql && selection.from < statementRange.to && statementRange.from < selection.to;

  // When an overlapping selection already exists within the statement, preserve the
  // explicit selection rather than collapsing the cursor to statement start (the editor
  // is still focused below).
  let cursorRelocated = false;
  if (locateCursorOnGutterExecute && !selectionOverlapsStatement) {
    view.dispatch({
      selection: { anchor: statementRange.from, head: statementRange.from },
      scrollIntoView: false,
      userEvent: "select.pointer",
    });
    cursorRelocated = true;
  }

  if (locateCursorOnGutterExecute) {
    view.focus();
  }

  return { selectionOverlapsStatement, cursorRelocated };
}
