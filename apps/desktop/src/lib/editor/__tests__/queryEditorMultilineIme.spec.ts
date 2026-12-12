// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, Prec, Transaction, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { canInterceptMultilineBeforeInput, createQueryEditorMultilineImeExtension, extractMultilineBeforeInputText, hasMultilineImeLineBreak, needsMultilineImeLineBreakNormalization, normalizeMultilineImeText, resolveMultilineCompositionRepair } from "../queryEditorMultilineIme";
import { createQueryEditorNativeSelectionGuard } from "../queryEditorNativeSelection";

const views: EditorView[] = [];

beforeEach(() => {
  // Browsers queue selectionchange; happy-dom dispatches it synchronously during DOM updates.
  const dispatch = document.dispatchEvent.bind(document);
  let selectionChangePending = false;
  vi.spyOn(document, "dispatchEvent").mockImplementation((event) => {
    if (event.type !== "selectionchange") return dispatch(event);
    if (!selectionChangePending) {
      selectionChangePending = true;
      queueMicrotask(() => {
        selectionChangePending = false;
        dispatch(event);
      });
    }
    return true;
  });
});

afterEach(() => {
  for (const view of views.splice(0).reverse()) {
    view.dom.parentElement?.remove();
    view.destroy();
  }
  vi.restoreAllMocks();
});

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function createView(doc = "", extraExtensions: Extension[] = []) {
  const parent = document.body.appendChild(document.createElement("div"));
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [history(), createQueryEditorMultilineImeExtension({ EditorView, ViewPlugin, Prec, Transaction }), ...extraExtensions],
    }),
  });
  views.push(view);
  view.focus();
  return view;
}

function dispatchBeforeInput(
  view: EditorView,
  options: {
    inputType: string;
    data?: string | null;
    cancelable?: boolean;
    isComposing?: boolean;
    plainTransferText?: string | null;
    targetRanges?: StaticRange[];
  },
): InputEvent {
  const event = new Event("beforeinput", {
    bubbles: true,
    cancelable: options.cancelable ?? true,
  }) as InputEvent;
  Object.defineProperty(event, "inputType", { value: options.inputType });
  Object.defineProperty(event, "data", { value: options.data ?? null });
  Object.defineProperty(event, "isComposing", { value: options.isComposing ?? false });
  if (options.plainTransferText !== undefined) {
    Object.defineProperty(event, "dataTransfer", {
      value: { getData: (type: string) => (type === "text/plain" ? (options.plainTransferText ?? "") : "") },
    });
  }
  if (options.targetRanges) {
    Object.defineProperty(event, "getTargetRanges", { value: () => options.targetRanges });
  }
  view.contentDOM.dispatchEvent(event);
  return event;
}

function dispatchComposition(view: EditorView, type: "compositionstart" | "compositionupdate" | "compositionend", data = "") {
  const event = new CompositionEvent(type, { bubbles: true, cancelable: type !== "compositionend", data });
  // happy-dom's CompositionEvent constructor ignores `init.data`.
  if (event.data !== data) Object.defineProperty(event, "data", { value: data });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function simulateCompositionEdit(view: EditorView, from: number, to: number, insert: string) {
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    userEvent: "input.type.compose",
  });
}

describe("queryEditorMultilineIme pure helpers", () => {
  it("detects LF, CRLF, CR, and Unicode line/paragraph separators", () => {
    expect(hasMultilineImeLineBreak("a\nb")).toBe(true);
    expect(hasMultilineImeLineBreak("a\r\nb")).toBe(true);
    expect(hasMultilineImeLineBreak("a\rb")).toBe(true);
    expect(hasMultilineImeLineBreak("a\u2028b")).toBe(true);
    expect(hasMultilineImeLineBreak("a\u2029b")).toBe(true);
    expect(hasMultilineImeLineBreak("single line")).toBe(false);
    expect(hasMultilineImeLineBreak("")).toBe(false);
    expect(hasMultilineImeLineBreak(null)).toBe(false);
    expect(hasMultilineImeLineBreak(undefined)).toBe(false);
  });

  it("identifies only non-LF separators as needing normalization", () => {
    expect(needsMultilineImeLineBreakNormalization("a\r\nb")).toBe(true);
    expect(needsMultilineImeLineBreakNormalization("a\rb")).toBe(true);
    expect(needsMultilineImeLineBreakNormalization("a\u2028b")).toBe(true);
    expect(needsMultilineImeLineBreakNormalization("a\u2029b")).toBe(true);
    expect(needsMultilineImeLineBreakNormalization("a\nb")).toBe(false);
    expect(needsMultilineImeLineBreakNormalization("plain")).toBe(false);
  });

  it("normalizes mixed line endings into LF without losing blank lines", () => {
    expect(normalizeMultilineImeText("line1\r\nline2\rline3\nline4\u2028line5\u2029line6")).toBe("line1\nline2\nline3\nline4\nline5\nline6");
    expect(normalizeMultilineImeText("\r\nline1\r\n\r\nline2\r\n")).toBe("\nline1\n\nline2\n");
  });

  it("extracts normalized text only for supported multi-line beforeinput types", () => {
    expect(extractMultilineBeforeInputText("insertText", "a\r\nb")).toBe("a\nb");
    expect(extractMultilineBeforeInputText("insertCompositionText", "a\rb")).toBe("a\nb");
    expect(extractMultilineBeforeInputText("insertFromComposition", "a\nb")).toBe("a\nb");
    expect(extractMultilineBeforeInputText("insertReplacementText", null, "a\r\nb")).toBe("a\nb");
    expect(extractMultilineBeforeInputText("insertText", "single line")).toBeNull();
    expect(extractMultilineBeforeInputText("insertFromPaste", "a\nb")).toBeNull();
    expect(extractMultilineBeforeInputText("insertParagraph", null)).toBeNull();
  });

  it("allows direct interception only when cancelable and safe for active composition", () => {
    expect(canInterceptMultilineBeforeInput("insertText", true, false)).toBe(true);
    expect(canInterceptMultilineBeforeInput("insertReplacementText", true, false)).toBe(true);
    expect(canInterceptMultilineBeforeInput("insertFromComposition", true, false)).toBe(true);
    expect(canInterceptMultilineBeforeInput("insertCompositionText", true, false)).toBe(true);
    expect(canInterceptMultilineBeforeInput("insertCompositionText", true, true)).toBe(false);
    expect(canInterceptMultilineBeforeInput("insertCompositionText", false, true)).toBe(false);
    expect(canInterceptMultilineBeforeInput("insertText", false, false)).toBe(false);
  });

  it("computes composition repair only when committed multi-line text diverges", () => {
    expect(resolveMultilineCompositionRepair("SELECT *", "SELECT *\nFROM users")).toBe("SELECT *\nFROM users");
    expect(resolveMultilineCompositionRepair("SELECT *\nFROM users\nSELECT *\nFROM users\nWHERE id = 1;", "SELECT *\nFROM users\nWHERE id = 1;")).toBe("SELECT *\nFROM users\nWHERE id = 1;");
    expect(resolveMultilineCompositionRepair("SELECT *\nFROM users", "SELECT *\nFROM users")).toBeNull();
    expect(resolveMultilineCompositionRepair("SELECT *", "SELECT *")).toBeNull();
  });
});

describe("createQueryEditorMultilineImeExtension", () => {
  it.each([
    ["LF", "SELECT *\nFROM users\nWHERE id = 1;"],
    ["CRLF", "SELECT *\r\nFROM users\r\nWHERE id = 1;"],
    ["CR", "SELECT *\rFROM users\rWHERE id = 1;"],
    ["U+2028", "SELECT *\u2028FROM users\u2028WHERE id = 1;"],
    ["U+2029", "SELECT *\u2029FROM users\u2029WHERE id = 1;"],
  ])("preserves all lines on cancelable beforeinput insertText (%s) in one undo step", (_label, payload) => {
    const view = createView("SELECT ;");
    view.dispatch({ selection: { anchor: 7 } });

    const event = dispatchBeforeInput(view, { inputType: "insertText", data: payload, cancelable: true });

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT SELECT *\nFROM users\nWHERE id = 1;;");
    expect(view.state.doc.lines).toBe(3);
    expect(view.state.selection.main.head).toBe(7 + "SELECT *\nFROM users\nWHERE id = 1;".length);

    undo(view);
    expect(view.state.doc.toString()).toBe("SELECT ;");
  });

  it("preserves leading and trailing blank lines on cancelable beforeinput", () => {
    const view = createView();

    dispatchBeforeInput(view, { inputType: "insertText", data: "\r\nline1\r\nline2\r\n", cancelable: true });

    expect(view.state.doc.toString()).toBe("\nline1\nline2\n");
    expect(view.state.doc.lines).toBe(4);
  });

  it("supports insertReplacementText via dataTransfer plain text", () => {
    const view = createView("SELECT foo;");
    view.dispatch({ selection: { anchor: 7, head: 10 } });

    const event = dispatchBeforeInput(view, {
      inputType: "insertReplacementText",
      data: null,
      plainTransferText: "col_a,\r\ncol_b",
      cancelable: true,
    });

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT col_a,\ncol_b;");
  });

  it("replaces preedit cleanly on WebKit-style empty compositionend followed by cancelable insertText with target range", () => {
    const view = createView("SELECT ;");
    view.dispatch({ selection: { anchor: 7 } });

    dispatchComposition(view, "compositionstart");
    simulateCompositionEdit(view, 7, 7, "sq");
    dispatchComposition(view, "compositionend", "");

    const textNode = view.contentDOM.querySelector(".cm-line")?.firstChild;
    expect(textNode).toBeTruthy();
    const targetRange = {
      startContainer: textNode as Node,
      startOffset: 7,
      endContainer: textNode as Node,
      endOffset: 9,
      collapsed: false,
    } as StaticRange;

    const event = dispatchBeforeInput(view, {
      inputType: "insertText",
      data: "line1\r\nline2\r\nline3",
      cancelable: true,
      targetRanges: [targetRange],
    });

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT line1\nline2\nline3;");
    expect(view.state.doc.lines).toBe(3);

    // Preedit + post-compositionend replacement merge into a single undoable composition.
    undo(view);
    expect(view.state.doc.toString()).toBe("SELECT ;");
  });

  it("replaces preedit via tracked session bounds when WebKit insertText omits targetRanges", () => {
    const view = createView("SELECT ;");
    view.dispatch({ selection: { anchor: 7 } });

    dispatchComposition(view, "compositionstart");
    simulateCompositionEdit(view, 7, 7, "sq");
    dispatchComposition(view, "compositionend", "");

    dispatchBeforeInput(view, {
      inputType: "insertText",
      data: "line1\r\nline2",
      cancelable: true,
    });

    expect(view.state.doc.toString()).toBe("SELECT line1\nline2;");
    undo(view);
    expect(view.state.doc.toString()).toBe("SELECT ;");
  });

  it("supports multi-cursor insertion when beforeinput replaces current selections", () => {
    const view = createView("a\nb", [EditorState.allowMultipleSelections.of(true)]);
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(3)]),
    });

    dispatchBeforeInput(view, { inputType: "insertText", data: "1\r\n2", cancelable: true });

    expect(view.state.doc.toString()).toBe("a1\n2\nb1\n2");
  });

  it("respects custom EditorState.lineSeparator on multi-line IME insertion", () => {
    const view = createView("", [EditorState.lineSeparator.of("\r\n")]);

    dispatchBeforeInput(view, { inputType: "insertText", data: "line1\r\nline2\rline3", cancelable: true });

    expect(view.state.doc.lines).toBe(3);
    expect(view.state.sliceDoc()).toBe("line1\r\nline2\r\nline3");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it.each([
    ["LF", "SELECT *\nFROM users\nWHERE id = 1;"],
    ["CRLF", "SELECT *\r\nFROM users\r\nWHERE id = 1;"],
    ["CR", "SELECT *\rFROM users\rWHERE id = 1;"],
    ["U+2028", "SELECT *\u2028FROM users\u2028WHERE id = 1;"],
  ])("reconciles non-cancelable IME commit when only the first line lands in the DOM (%s)", async (_label, payload) => {
    const view = createView("/* prefix */\n");
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    dispatchComposition(view, "compositionstart");
    simulateCompositionEdit(view, 13, 13, "sq");
    dispatchBeforeInput(view, {
      inputType: "insertCompositionText",
      data: payload,
      cancelable: false,
      isComposing: true,
    });
    // Simulate Sogou IME / WebView2 only landing the first line in contenteditable.
    simulateCompositionEdit(view, 13, 15, "SELECT *");
    dispatchComposition(view, "compositionend", payload);

    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("/* prefix */\nSELECT *\nFROM users\nWHERE id = 1;");
    expect(view.state.doc.lines).toBe(4);
    expect(view.state.selection.main.head).toBe(view.state.doc.length);

    undo(view);
    expect(view.state.doc.toString()).toBe("/* prefix */\n");
  });

  it("reconciles cleanly even when CodeMirror findDiff slides preedit next to identical characters", async () => {
    const view = createView("SELECT select");
    view.dispatch({ selection: { anchor: 7 } });

    dispatchComposition(view, "compositionstart");
    // Simulate CodeMirror's findDiff sliding the inserted "s" after the existing "s" at pos 7.
    view.dispatch({
      changes: { from: 8, to: 8, insert: "s" },
      selection: { anchor: 8 },
      userEvent: "input.type.compose",
    });
    view.dispatch({
      changes: { from: 8, to: 8, insert: "q" },
      selection: { anchor: 9 },
      userEvent: "input.type.compose",
    });
    dispatchBeforeInput(view, {
      inputType: "insertCompositionText",
      data: "line1\r\nline2",
      cancelable: false,
      isComposing: true,
    });
    // Browser truncates commit to first line while replacing "sq" at 7..9.
    simulateCompositionEdit(view, 7, 9, "line1");
    dispatchComposition(view, "compositionend", "line1\r\nline2");

    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT line1\nline2select");
    expect(view.state.selection.main.head).toBe(7 + "line1\nline2".length);
  });

  it("repairs TSF single-session multiline duplication during compositionend", async () => {
    const view = createView("SELECT ;");
    view.dispatch({ selection: { anchor: 7 } });

    const payload = "line1\r\nline2\r\nline3";
    dispatchComposition(view, "compositionstart");
    dispatchComposition(view, "compositionupdate", payload);
    // Simulate Chromium TSF inserting the first two lines twice when findCompositionRange misses multi-line text.
    simulateCompositionEdit(view, 7, 7, "line1\nline2\nline1\nline2\nline3");
    dispatchComposition(view, "compositionend", payload);

    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT line1\nline2\nline3;");
    undo(view);
    expect(view.state.doc.toString()).toBe("SELECT ;");
  });

  it("recovers remaining lines when compositionend arrives without a prior compositionstart", async () => {
    const view = createView("SELECT ");
    view.dispatch({ selection: { anchor: 7 } });

    // Only the first line landed before an orphaned compositionend.
    simulateCompositionEdit(view, 7, 7, "col_a,");
    dispatchComposition(view, "compositionend", "col_a,\r\ncol_b\r\nFROM t;");

    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT col_a,\ncol_b\nFROM t;");
  });

  it("reconciles standalone non-cancelable beforeinput insertText truncated to first line", async () => {
    const view = createView();

    dispatchBeforeInput(view, {
      inputType: "insertText",
      data: "SELECT *\r\nFROM orders;",
      cancelable: false,
      isComposing: false,
    });
    view.dispatch({
      changes: { from: 0, to: 0, insert: "SELECT *" },
      selection: { anchor: 8 },
      userEvent: "input.type",
    });

    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT *\nFROM orders;");
  });

  it("normalizes raw CR/CRLF/U+2028 passed directly through EditorView.inputHandler", () => {
    const view = createView("ab");
    const handlers = view.state.facet(EditorView.inputHandler);

    const handled = handlers.some((handler) => handler(view, 1, 1, "x\r\ny\rz\u2028w", () => view.state.update({})));

    expect(handled).toBe(true);
    expect(view.state.doc.toString()).toBe("ax\ny\nz\nwb");
    expect(view.state.doc.lines).toBe(4);
  });

  it("leaves single-line IME compositions completely untouched", async () => {
    const view = createView();
    const dispatchSpy = vi.spyOn(view, "dispatch");

    dispatchComposition(view, "compositionstart");
    simulateCompositionEdit(view, 0, 0, "测试");
    dispatchComposition(view, "compositionend", "测试");
    dispatchSpy.mockClear();

    await flushMicrotasks();

    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("测试");
  });

  it("does not mutate read-only editors", async () => {
    const view = createView("SELECT 1;", [EditorState.readOnly.of(true)]);

    const event = dispatchBeforeInput(view, { inputType: "insertText", data: "line1\r\nline2", cancelable: true });
    expect(event.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe("SELECT 1;");

    dispatchComposition(view, "compositionstart");
    dispatchComposition(view, "compositionend", "line1\r\nline2");
    await flushMicrotasks();
    expect(view.state.doc.toString()).toBe("SELECT 1;");
  });

  it("respects higher-precedence inputHandler guards such as Vim normal mode", async () => {
    const blockAll = EditorView.inputHandler.of(() => true);
    const view = createView("SELECT 1;", [blockAll]);

    // 1. Cancelable beforeinput is still blocked by the guard.
    dispatchBeforeInput(view, { inputType: "insertText", data: "line1\r\nline2", cancelable: true });
    expect(view.state.doc.toString()).toBe("SELECT 1;");

    // 2. Non-cancelable compositionend reconciliation is also blocked by the guard.
    dispatchComposition(view, "compositionstart");
    dispatchComposition(view, "compositionend", "line1\r\nline2");
    await flushMicrotasks();
    expect(view.state.doc.toString()).toBe("SELECT 1;");

    // 3. Direct inputHandler invocation runs blockAll BEFORE our low-precedence normalizer.
    const handlers = view.state.facet(EditorView.inputHandler);
    handlers.some((handler) => handler(view, 0, 0, "line1\r\nline2", () => view.state.update({})));
    expect(view.state.doc.toString()).toBe("SELECT 1;");
  });

  it("invalidates reconciliation if an external non-typing edit updates the document during composition", async () => {
    const view = createView("SELECT 1;");
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    dispatchComposition(view, "compositionstart");
    simulateCompositionEdit(view, 9, 9, "sq");
    // External document swap (e.g. tab model sync) runs mid-composition.
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "SELECT 2;" },
      annotations: Transaction.addToHistory.of(false),
    });
    dispatchComposition(view, "compositionend", "line1\r\nline2");

    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT 2;");
  });

  it("normalizes multiline insertText even when macOS native selection guard has parked a large selection", () => {
    const largeSql = Array.from({ length: 120 }, (_, i) => `SELECT ${i};`).join("\n");
    const view = createView(largeSql, [
      createQueryEditorNativeSelectionGuard(ViewPlugin, {
        enabled: true,
        inputHandler: EditorView.inputHandler,
        parkLongSelections: true,
      }),
    ]);
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });

    const event = dispatchBeforeInput(view, {
      inputType: "insertText",
      data: "SELECT *\r\nFROM users\u2028WHERE id = 1;",
      cancelable: true,
    });

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT *\nFROM users\nWHERE id = 1;");
    expect(view.state.doc.lines).toBe(3);
  });
});
