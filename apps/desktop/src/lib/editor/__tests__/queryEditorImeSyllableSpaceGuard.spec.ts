// @vitest-environment happy-dom

import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { history, redo, undo } from "@codemirror/commands";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryEditorImeSyllableSpaceGuard, isSpaceSeparatedAsciiPinyin } from "../queryEditorImeSyllableSpaceGuard";

const views: EditorView[] = [];

function createEditor(doc = "", options: { selection?: EditorSelection | { anchor: number; head?: number }; readOnly?: boolean } = {}) {
  const extensions = [history(), createQueryEditorImeSyllableSpaceGuard(ViewPlugin), EditorState.allowMultipleSelections.of(true)];
  if (options.readOnly) extensions.push(EditorState.readOnly.of(true));
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: options.selection,
      extensions,
    }),
  });
  views.push(view);
  return view;
}

function dispatchKey(view: EditorView, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function dispatchComposition(view: EditorView, type: "compositionstart" | "compositionupdate" | "compositionend", data = "") {
  // happy-dom's CompositionEvent constructor ignores `init.data`, so attach it explicitly.
  const event = Object.assign(new CompositionEvent(type, { bubbles: true, data }), { data });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

/**
 * Simulate macOS Pinyin typing each letter key and updating the preedit text
 * inside CodeMirror (matching WebKit's per-keystroke compositionupdate + DOM sync).
 */
function typePinyinSteps(view: EditorView, steps: Array<{ code: string; preedit: string }>) {
  const startFrom = view.state.selection.main.from;
  let rangeEnd = view.state.selection.main.to;

  steps.forEach((step, index) => {
    if (index === 0) {
      // First keydown typically precedes compositionstart in WebKit.
      dispatchKey(view, { key: "Process", code: step.code, keyCode: 229, isComposing: false });
      dispatchComposition(view, "compositionstart", "");
    } else {
      dispatchKey(view, { key: "Process", code: step.code, keyCode: 229, isComposing: true });
    }
    dispatchComposition(view, "compositionupdate", step.preedit);
    view.dispatch({
      changes: { from: startFrom, to: rangeEnd, insert: step.preedit },
      selection: { anchor: startFrom + step.preedit.length },
      userEvent: index === 0 ? "input.type.compose.start" : "input.type.compose",
    });
    rangeEnd = startFrom + step.preedit.length;
  });

  return { startFrom, rangeEnd };
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe("isSpaceSeparatedAsciiPinyin", () => {
  it("matches pure ASCII syllable groups separated by space, NBSP, or U+2006", () => {
    expect(isSpaceSeparatedAsciiPinyin("se lect")).toBe(true);
    expect(isSpaceSeparatedAsciiPinyin("se le c t")).toBe(true);
    expect(isSpaceSeparatedAsciiPinyin("ce shi")).toBe(true);
    expect(isSpaceSeparatedAsciiPinyin("ce\u2006shi")).toBe(true);
    expect(isSpaceSeparatedAsciiPinyin("ce\u00A0shi")).toBe(true);
    expect(isSpaceSeparatedAsciiPinyin("Se lect")).toBe(true);
  });

  it("rejects single words, CJK, punctuation, digits, and leading/trailing spaces", () => {
    expect(isSpaceSeparatedAsciiPinyin("select")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin("测试")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin("测试 a b")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin("select *")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin("a 1")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin(" se lect")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin("se lect ")).toBe(false);
    expect(isSpaceSeparatedAsciiPinyin("")).toBe(false);
  });
});

describe("createQueryEditorImeSyllableSpaceGuard", () => {
  it("strips syllable spaces when switching to English via CapsLock while candidates are open", async () => {
    const view = createEditor();
    typePinyinSteps(view, [
      { code: "KeyS", preedit: "s" },
      { code: "KeyE", preedit: "se" },
      { code: "KeyL", preedit: "se l" },
      { code: "KeyE", preedit: "se le" },
      { code: "KeyC", preedit: "se lec" },
      { code: "KeyT", preedit: "se lect" },
    ]);

    dispatchKey(view, { key: "CapsLock", code: "CapsLock" });
    dispatchComposition(view, "compositionend", "se lect");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("select");
    expect(view.state.selection.main.head).toBe(6);
  });

  it("strips multi-syllable spaces when switching via Ctrl+Space without mistaking it for an intentional Space press", async () => {
    const view = createEditor();
    typePinyinSteps(view, [
      { code: "KeyS", preedit: "s" },
      { code: "KeyE", preedit: "se" },
      { code: "KeyL", preedit: "se l" },
      { code: "KeyE", preedit: "se le" },
      { code: "KeyC", preedit: "se le c" },
      { code: "KeyT", preedit: "se le c t" },
    ]);

    // macOS default input-source switch shortcut uses Space with ctrlKey=true.
    dispatchKey(view, { key: " ", code: "Space", ctrlKey: true, isComposing: true });
    dispatchComposition(view, "compositionend", "se le c t");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("select");
    expect(view.state.selection.main.head).toBe(6);
  });

  it("strips Apple Pinyin U+2006 six-per-em spaces even when compositionend reports ASCII spaces", async () => {
    const view = createEditor();
    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce\u2006s" },
      { code: "KeyH", preedit: "ce\u2006sh" },
      { code: "KeyI", preedit: "ce\u2006shi" },
    ]);

    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("ceshi");
    expect(view.state.selection.main.head).toBe(5);
  });

  it("strips syllable spaces when the final DOM mutation flushes through CodeMirror's DOMObserver on compositionend", async () => {
    const view = createEditor();
    view.focus();

    dispatchKey(view, { key: "Process", code: "KeyC", keyCode: 229, isComposing: false });
    dispatchComposition(view, "compositionstart", "");
    dispatchComposition(view, "compositionupdate", "c");
    view.contentDOM.querySelector(".cm-line")!.textContent = "c";

    dispatchKey(view, { key: "Process", code: "KeyE", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionupdate", "ce");
    dispatchKey(view, { key: "Process", code: "KeyS", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionupdate", "ce s");
    dispatchKey(view, { key: "Process", code: "KeyH", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionupdate", "ce sh");
    dispatchKey(view, { key: "Process", code: "KeyI", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionupdate", "ce shi");
    view.contentDOM.querySelector(".cm-line")!.textContent = "ce shi";

    dispatchComposition(view, "compositionend", "ce shi");

    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("ceshi"));
  });

  it("preserves surrounding SQL, selection replacement, cursor position, and single-step undo/redo", async () => {
    const view = createEditor("SELECT foo FROM users", { selection: { anchor: 7, head: 10 } });

    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT ceshi FROM users");
    expect(view.state.selection.main.head).toBe(12);

    // One undo reverts directly to the pre-composition document without stopping at "ce shi".
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT foo FROM users");

    expect(redo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT ceshi FROM users");
  });

  it("handles Backspace during composition, mixed case, and multiple consecutive compositions", async () => {
    const view = createEditor("SELECT ");
    view.dispatch({ selection: { anchor: 7 } });

    const { startFrom } = typePinyinSteps(view, [
      { code: "KeyS", preedit: "S" },
      { code: "KeyE", preedit: "Se" },
      { code: "KeyL", preedit: "Se l" },
      { code: "KeyE", preedit: "Se le" },
      { code: "KeyC", preedit: "Se lec" },
      { code: "KeyT", preedit: "Se lect" },
      { code: "KeyT", preedit: "Se lectt" },
    ]);

    dispatchKey(view, { key: "Backspace", code: "Backspace", isComposing: true });
    dispatchComposition(view, "compositionupdate", "Se lect");
    view.dispatch({
      changes: { from: startFrom, to: startFrom + "Se lectt".length, insert: "Se lect" },
      selection: { anchor: startFrom + "Se lect".length },
      userEvent: "input.type.compose",
    });
    dispatchComposition(view, "compositionend", "Se lect");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT Select");
    expect(view.state.selection.main.head).toBe(13);

    // Subsequent English space followed by a second Pinyin composition.
    view.dispatch({ changes: { from: 13, insert: " " }, selection: { anchor: 14 }, userEvent: "input.type" });
    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);
    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT Select ceshi");
    expect(view.state.selection.main.head).toBe(19);
  });

  it("keeps a trailing English space typed immediately after switching IME", async () => {
    const view = createEditor();
    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    dispatchComposition(view, "compositionend", "ce shi");
    // Simulate a space arriving right after compositionend before the microtask runs.
    view.dispatch({ changes: { from: 6, insert: " " }, selection: { anchor: 7 }, userEvent: "input.type" });
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("ceshi ");
    expect(view.state.selection.main.head).toBe(6);
  });

  it("cleans syllable spaces across multiple cursors in one transaction", async () => {
    const view = createEditor("a\nb", {
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(3)], 1),
    });

    dispatchKey(view, { key: "Process", code: "KeyC", keyCode: 229, isComposing: false });
    dispatchComposition(view, "compositionstart", "");
    dispatchKey(view, { key: "Process", code: "KeyE", keyCode: 229, isComposing: true });
    dispatchKey(view, { key: "Process", code: "KeyS", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionupdate", "ce shi");
    view.dispatch({
      changes: [
        { from: 1, insert: "ce shi" },
        { from: 3, insert: "ce shi" },
      ],
      selection: EditorSelection.create([EditorSelection.cursor(7), EditorSelection.cursor(15)], 1),
      userEvent: "input.type.compose.start",
    });

    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("aceshi\nbceshi");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([6, 13]);
  });

  it("never strips spaces from normal English typing outside composition", async () => {
    const view = createEditor();
    view.dispatch({ changes: { from: 0, insert: "select from users" }, selection: { anchor: 17 }, userEvent: "input.type" });
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("select from users");
  });

  it("never strips spaces when the user pressed unmodified Space during composition", async () => {
    const view = createEditor();
    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    // User intentionally pressed Space (e.g. accepting an English phrase candidate).
    dispatchKey(view, { key: "Process", code: "Space", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("ce shi");
  });

  it("never strips spaces when a digit candidate key selected the committed phrase", async () => {
    const view = createEditor();
    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    dispatchKey(view, { key: "Process", code: "Digit2", keyCode: 229, isComposing: true });
    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("ce shi");
  });

  it("never strips spaces when the committed candidate differs from the pinyin preedit", async () => {
    const view = createEditor();
    const { startFrom, rangeEnd } = typePinyinSteps(view, [
      { code: "KeyH", preedit: "h" },
      { code: "KeyE", preedit: "he" },
      { code: "KeyL", preedit: "he l" },
      { code: "KeyL", preedit: "he ll" },
      { code: "KeyO", preedit: "he llo" },
      { code: "KeyW", preedit: "he llo w" },
    ]);

    view.dispatch({
      changes: { from: startFrom, to: rangeEnd, insert: "hello world" },
      selection: { anchor: startFrom + "hello world".length },
      userEvent: "input.type.compose",
    });
    dispatchComposition(view, "compositionend", "hello world");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("hello world");
  });

  it("never strips spaces when committed text contains CJK or non-ASCII characters", async () => {
    const view = createEditor();
    const { startFrom, rangeEnd } = typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    view.dispatch({
      changes: { from: startFrom, to: rangeEnd, insert: "测试 a b" },
      selection: { anchor: startFrom + "测试 a b".length },
      userEvent: "input.type.compose",
    });
    dispatchComposition(view, "compositionend", "测试 a b");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("测试 a b");
  });

  it("never strips spaces from non-keyboard compositions such as voice dictation", async () => {
    const view = createEditor();

    // Dictation delivers multi-word updates without any keyboard letter events.
    dispatchComposition(view, "compositionstart", "");
    dispatchComposition(view, "compositionupdate", "select");
    view.dispatch({ changes: { from: 0, insert: "select" }, selection: { anchor: 6 }, userEvent: "input.type.compose.start" });
    dispatchComposition(view, "compositionupdate", "select from");
    view.dispatch({ changes: { from: 0, to: 6, insert: "select from" }, selection: { anchor: 11 }, userEvent: "input.type.compose" });
    dispatchComposition(view, "compositionend", "select from");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("select from");
  });

  it("cleans only the active composition range without touching earlier spaced text or failing on blur before compositionend", async () => {
    const view = createEditor("SELECT 'se lect' ");
    view.dispatch({ selection: { anchor: "SELECT 'se lect' ".length } });

    typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    view.contentDOM.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    dispatchComposition(view, "compositionend", "ce shi");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT 'se lect' ceshi");
    expect(view.state.selection.main.head).toBe("SELECT 'se lect' ceshi".length);
  });

  it("does nothing on cancelled compositions or read-only editors", async () => {
    const view = createEditor("SELECT ");
    view.dispatch({ selection: { anchor: 7 } });
    const { startFrom, rangeEnd } = typePinyinSteps(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    // Cancel reverts preedit and sends empty compositionend data.
    view.dispatch({ changes: { from: startFrom, to: rangeEnd, insert: "" }, selection: { anchor: startFrom }, userEvent: "input.type.compose" });
    dispatchComposition(view, "compositionend", "");
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("SELECT ");

    const readOnlyView = createEditor("se lect", { readOnly: true });
    dispatchComposition(readOnlyView, "compositionstart", "");
    dispatchKey(readOnlyView, { key: "Process", code: "KeyE", keyCode: 229, isComposing: true });
    dispatchComposition(readOnlyView, "compositionupdate", "se lect");
    dispatchComposition(readOnlyView, "compositionend", "se lect");
    await flushMicrotasks();

    expect(readOnlyView.state.doc.toString()).toBe("se lect");
  });

  it("strips when desktop WebKit delivers IME letter keydowns without a physical code", async () => {
    const view = createEditor();
    dispatchComposition(view, "compositionstart", "");
    const preedits = ["c", "ce", "ce s", "ce sh", "ce shi"];
    let rangeEnd = 0;
    // WebKit orders each IME keystroke as compositionupdate and input first, keydown
    // after it (webkit.org/b/165004), and reports the key without a physical code.
    for (let index = 0; index < preedits.length; index += 1) {
      const preedit = preedits[index];
      dispatchComposition(view, "compositionupdate", preedit);
      view.dispatch({
        changes: { from: 0, to: rangeEnd, insert: preedit },
        selection: { anchor: preedit.length },
        userEvent: index === 0 ? "input.type.compose.start" : "input.type.compose",
      });
      dispatchKey(view, { key: "Process", code: "", keyCode: 229, isComposing: true });
      rangeEnd = preedit.length;
    }
    // The committing keydown arrives after compositionend, once no session is tracked.
    dispatchComposition(view, "compositionend", "ce shi");
    dispatchKey(view, { key: "Process", code: "CapsLock", keyCode: 229, isComposing: false });
    await flushMicrotasks();

    expect(view.state.doc.toString()).toBe("ceshi");
    expect(view.state.selection.main.head).toBe(5);
  });
});
