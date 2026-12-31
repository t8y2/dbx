// @vitest-environment happy-dom
import { vi, expect, it, afterEach } from "vitest";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { EditorState, EditorSelection } from "@codemirror/state";
import { inlineSqlCompletion, insertionOnly, cancelInlineSql, type InlineSqlOptions } from "../inlineSqlCompletion";
import { normalizeInlineSqlPreferences } from "@/lib/settings/inlineSqlPreferences";
let view: EditorView;
function setup(extra: Partial<InlineSqlOptions> = {}, readOnly = false) {
  vi.useFakeTimers();
  const complete = vi.fn(async () => "name FROM users");
  view = new EditorView({ parent: document.body, extensions: [EditorState.allowMultipleSelections.of(true), EditorState.readOnly.of(readOnly), inlineSqlCompletion({ enabled: () => true, delay: () => 300, acceptKey: () => "Tab", complete, ...extra })] });
  vi.spyOn(view, "hasFocus", "get").mockReturnValue(true);
  return complete;
}
function type(insert = "SELECT ") {
  const from = view.state.selection.main.head;
  view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: "input.type" });
}
function ghost() {
  return view.dom.querySelector(".dbx-sql-ghost")?.textContent;
}
function press(key: string, ctrlKey = false) {
  return runScopeHandlers(view, new KeyboardEvent("keydown", { key, ctrlKey }), "editor");
}
afterEach(() => {
  view?.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("defaults to off and clamps invalid delay and shortcut input", () => {
  expect(normalizeInlineSqlPreferences()).toEqual({ enabled: false, delay: 700, acceptKey: "Tab" });
  expect(normalizeInlineSqlPreferences({ delay: 100000, acceptKey: "Mod-ArrowRight" })).toMatchObject({ delay: 5000, acceptKey: "Mod-ArrowRight" });
  expect(normalizeInlineSqlPreferences({ delay: -1 }).delay).toBe(250);
});
it("debounces without touching the document and accepts exactly once", async () => {
  const complete = setup();
  type("SEL");
  await vi.advanceTimersByTimeAsync(250);
  type("ECT ");
  await vi.advanceTimersByTimeAsync(250);
  expect(complete).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(50);
  expect(complete).toHaveBeenCalledOnce();
  expect(ghost()).toBe("name FROM users");
  expect(view.state.doc.toString()).toBe("SELECT ");
  expect(press("Tab")).toBe(true);
  expect(view.state.doc.toString()).toBe("SELECT name FROM users");
  expect(press("Tab")).toBe(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(complete).toHaveBeenCalledOnce();
});
it("honors alternate shortcut and Esc without consuming Tab", async () => {
  setup({ acceptKey: () => "Mod-ArrowRight" });
  type();
  await vi.advanceTimersByTimeAsync(300);
  expect(press("Tab")).toBe(false);
  expect(press("Escape")).toBe(true);
  expect(ghost()).toBeUndefined();
  type(" ");
  await vi.advanceTimersByTimeAsync(300);
  expect(press("ArrowRight", true)).toBe(true);
});
it.each(["off", "readonly", "multi", "selection", "composition", "nonTyping", "cancel"])("suppresses requests for %s", async (mode) => {
  const complete = setup({ enabled: () => mode !== "off" }, mode === "readonly");
  if (mode === "nonTyping") view.dispatch({ changes: { from: 0, insert: "SELECT" } });
  else type();
  if (mode === "multi") view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(2)]) });
  if (mode === "selection") view.dispatch({ selection: { anchor: 1, head: 3 } });
  if (mode === "composition") view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
  if (mode === "cancel") view.dispatch({ effects: cancelInlineSql.of(null) });
  await vi.advanceTimersByTimeAsync(400);
  expect(complete).not.toHaveBeenCalled();
});
it.each(["type", "escape", "switch", "destroy"])("invalidates in-flight responses on %s", async (mode) => {
  let finish!: (value: string) => void;
  const complete = vi.fn<InlineSqlOptions["complete"]>(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  setup({ complete });
  type();
  await vi.advanceTimersByTimeAsync(300);
  if (mode === "escape") press("Escape");
  if (mode === "type") type("id");
  if (mode === "switch") view.dispatch({ effects: cancelInlineSql.of(null) });
  if (mode === "destroy") view.destroy();
  expect(complete.mock.calls[0][2].aborted).toBe(true);
  finish("oops");
  await Promise.resolve();
  expect(ghost()).toBeUndefined();
});
it("accepts only a bounded single missing fragment", () => {
  expect(insertionOnly("\x60\x60\x60sql\nSELECT id FROM t\n\x60\x60\x60", "SELECT ", " FROM t")).toBe("id");
  expect(insertionOnly("a\nDROP", "SELECT ", "")).toBe("a");
  expect(insertionOnly("z".repeat(2000), "SELECT ", "")).toHaveLength(512);
});
