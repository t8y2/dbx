// @vitest-environment happy-dom

import { shallowRef } from "vue";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { snippetCompletion } from "@codemirror/autocomplete";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useQueryEditorBatchSelection, type QueryCompletionOption } from "../useQueryEditorBatchSelection";
import type { SqlCompletionItem } from "@/lib/sql/sqlCompletion";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));

type Options = Parameters<typeof useQueryEditorBatchSelection>[0];
const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(EditorView.prototype, "focus").mockImplementation(() => {});
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  toast.mockReset();
});

function createHarness(doc = "SELECT  FROM users", mode: "select" | "insert" = "select", customItems?: SqlCompletionItem[], customFrom?: number) {
  const completionComp = new Compartment();
  const parent = document.createElement("div");
  document.body.append(parent);
  const currentView = new EditorView({ parent, state: EditorState.create({ doc, extensions: [completionComp.of([])] }) });
  const view = shallowRef<EditorView | null>(currentView);
  const runtime: Options["runtime"] = {
    completionComp,
    buildSqlCompletionExtension: vi.fn(() => []),
    codeMirrorCompletionStatus: vi.fn(() => "active"),
    codeMirrorStartCompletion: vi.fn(() => true),
    codeMirrorCurrentCompletions: vi.fn(() => []),
    codeMirrorSetSelectedCompletion: null,
    codeMirrorSelectedCompletion: vi.fn(() => null),
    codeMirrorSnippetCompletion: snippetCompletion,
  };
  const accepted = vi.fn();
  const settingsStore = { editorSettings: { sqlFormatter: { keywordCase: "upper" }, batchColumnSelectionIncludeComments: true } } as Options["settingsStore"];
  const batch = useQueryEditorBatchSelection({ view, runtime, settingsStore, markCompletionAccepted: accepted });
  const items: SqlCompletionItem[] = customItems ?? ["id", "name", "email"].map((label) => ({ label, apply: label, type: "column", batchSelectionMode: mode }));
  const from = customFrom ?? (mode === "select" ? 7 : doc.length);
  const session = batch.prepareBatchColumnSelectionSession(items, doc, from, from)!;
  batch.attach(currentView, parent);
  cleanups.push(() => {
    batch.dispose();
    currentView.destroy();
    parent.remove();
  });
  function completion(index: number): QueryCompletionOption {
    return { label: items[index].label, dbxBatchColumnSelection: batch.batchColumnSelectionMarkerForItem(items[index]) };
  }
  function row(index: number) {
    const element = document.createElement("li");
    element.setAttribute("role", "option");
    const checkbox = batch.renderBatchColumnSelectionCheckbox(completion(index), currentView.state, currentView) as HTMLInputElement;
    const label = document.createElement("span");
    label.textContent = items[index].label;
    element.append(checkbox, label);
    parent.append(element);
    return { element, checkbox, label };
  }
  return { batch, currentView, view, runtime, settingsStore, accepted, items, session, completion, row };
}

describe("QueryEditor batch selection ownership", () => {
  it("keeps checked fields and cached options across refreshes, pruning removed fields", () => {
    const { batch, session, items, completion, currentView } = createHarness();
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    const option = completion(0);
    expect(batch.cacheBatchColumnSelectionOption(option.dbxBatchColumnSelection, option)).toBe(option);
    expect(batch.cacheBatchColumnSelectionOption(option.dbxBatchColumnSelection, completion(0))).toBe(option);
    const refreshed = batch.prepareBatchColumnSelectionSession(items.slice(0, 2), session.document, session.from, session.to)!;
    expect(refreshed).toBe(session);
    expect(refreshed.selectedKeys).toEqual(new Set(refreshed.candidates.map((candidate) => candidate.key)));
    expect(refreshed.completionOptions.size).toBe(1);
  });

  it("starts a fresh session when the document changes and ignores old select-all actions", () => {
    const { batch, session, items, currentView } = createHarness();
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    const next = batch.prepareBatchColumnSelectionSession(items, session.document + " ", session.from, session.to)!;
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(next.selectedKeys.size).toBe(0);
    expect(next.completionOptions.size).toBe(0);
  });

  it("keeps the checked fields when a sibling result carries no column candidates (dbx#9973)", () => {
    const { batch, session, items, currentView, row } = createHarness();
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    // One completion request builds several result sets and only some of them
    // carry column candidates. The empty one must not drop the session that the
    // rendered checkbox rows still point at.
    expect(batch.prepareBatchColumnSelectionSession([], session.document, session.from, session.to)).toBeNull();
    expect(batch.expandedRendering).toBe(true);
    expect(batch.prepareBatchColumnSelectionSession(items, session.document, session.from, session.to)).toBe(session);
    expect(session.selectedKeys).toEqual(new Set(session.candidates.map((candidate) => candidate.key)));
    const { checkbox } = row(0);
    expect(checkbox.checked).toBe(true);
    checkbox.dispatchEvent(new PointerEvent("pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerId: 5, bubbles: true }));
    expect(session.selectedKeys.has(session.candidates[0].key)).toBe(false);
    document.body.style.userSelect = "";
  });

  it("guards label clicks and applies checked fields together, never an individual row", () => {
    const { batch, session, currentView, row, accepted } = createHarness();
    const { label } = row(1);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(label);
    const mouseDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
    label.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);
    expect(session.selectedKeys).toEqual(new Set([session.candidates[1].key]));
    expect(currentView.state.doc.toString()).toBe(session.document);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe("SELECT name FROM users");
    expect(accepted).toHaveBeenCalledOnce();
    expect(batch.expandedRendering).toBe(false);
  });

  // #15929: the double-click's second press must reach CodeMirror's own
  // completion handler. @codemirror/autocomplete applies the completion from the
  // row's *mousedown* (CompletionTooltip's listener), so the mousedown is the
  // event that has to get through — not the trailing click.
  it("lets a same-row double-click mousedown reach single-completion handling", () => {
    const { session, row } = createHarness();
    const { label } = row(1);
    vi.spyOn(document, "elementFromPoint").mockReturnValue(label);
    const firstMouseDown = new MouseEvent("mousedown", { button: 0, detail: 1, bubbles: true, cancelable: true });
    label.dispatchEvent(firstMouseDown);
    expect(firstMouseDown.defaultPrevented).toBe(true);
    expect(session.selectedKeys).toEqual(new Set([session.candidates[1].key]));

    const secondMouseDown = new MouseEvent("mousedown", { button: 0, detail: 2, bubbles: true, cancelable: true });
    label.dispatchEvent(secondMouseDown);
    expect(secondMouseDown.defaultPrevented).toBe(false);
    expect(session.selectedKeys).toEqual(new Set([session.candidates[1].key]));
  });

  it("uses the live selected completion and inserts fields in candidate order", () => {
    const { batch, session, runtime, currentView, completion } = createHarness();
    runtime.codeMirrorSelectedCompletion = () => completion(2);
    expect(batch.toggleSelectedBatchColumnSelection(currentView)).toBe(true);
    runtime.codeMirrorSelectedCompletion = () => completion(0);
    batch.toggleSelectedBatchColumnSelection(currentView);
    expect(session.selectedKeys.size).toBe(2);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe("SELECT id, email FROM users");
  });

  it("inserts fields with column comments formatted with indentation and comments (#11354)", () => {
    const doc = "SELECT\n  t.\nFROM users";
    const from = "SELECT\n  t.".length;
    const items: SqlCompletionItem[] = [
      { label: "id", apply: "id", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t", comment: "编号" },
      { label: "name", apply: "name", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t", comment: "名称" },
    ];
    const { batch, session, currentView } = createHarness(doc, "select", items, from);
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe("SELECT\n  t.id, -- 编号\n  t.name -- 名称\nFROM users");
  });

  it("pushes trailing SQL to a new line when inserting commented columns on a single line (#11354)", () => {
    const doc = "SELECT t. FROM users";
    const from = "SELECT t.".length;
    const items: SqlCompletionItem[] = [
      { label: "id", apply: "id", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t", comment: "编号" },
      { label: "name", apply: "name", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t", comment: "名称" },
    ];
    const { batch, session, currentView } = createHarness(doc, "select", items, from);
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe("SELECT t.id, -- 编号\n  t.name -- 名称\nFROM users");
  });

  // #11330 / #15190: the repeated qualifier must be the text already in the
  // document. Re-quoting an Oracle alias (`ap` -> `"ap"`) breaks the statement.
  it("repeats an unquoted qualifier without adding quotes", () => {
    const doc = "SELECT ap. FROM orders ap";
    const from = "SELECT ap.".length;
    const items: SqlCompletionItem[] = [
      { label: "ID", apply: "ID", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "ap" },
      { label: "STATUS", apply: "STATUS", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "ap" },
    ];
    const { batch, session, currentView, settingsStore } = createHarness(doc, "select", items, from);
    settingsStore.editorSettings.batchColumnSelectionIncludeComments = false;
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe("SELECT ap.ID, ap.STATUS FROM orders ap");
  });

  it("keeps the quotes of a quoted qualifier", () => {
    const doc = 'SELECT "ap". FROM orders "ap"';
    const from = 'SELECT "ap".'.length;
    const items: SqlCompletionItem[] = [
      { label: "ID", apply: "ID", type: "column", batchSelectionMode: "select", batchSelectionQualifier: '"ap"' },
      { label: "STATUS", apply: "STATUS", type: "column", batchSelectionMode: "select", batchSelectionQualifier: '"ap"' },
    ];
    const { batch, session, currentView, settingsStore } = createHarness(doc, "select", items, from);
    settingsStore.editorSettings.batchColumnSelectionIncludeComments = false;
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe('SELECT "ap".ID, "ap".STATUS FROM orders "ap"');
  });

  it("moves existing trailing comma before comment when inserting commented columns (#11354)", () => {
    const doc = "SELECT\n  t.,\n  other\nFROM users";
    const from = "SELECT\n  t.".length;
    const items: SqlCompletionItem[] = [{ label: "id", apply: "id", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t", comment: "编号" }];
    const { batch, session, currentView } = createHarness(doc, "select", items, from);
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe("SELECT\n  t.id, -- 编号\n  other\nFROM users");
  });

  it.each([
    ["SELECT t. FROM users", "SELECT t.id, t.name FROM users"],
    ["SELECT t., other FROM users", "SELECT t.id, t.name, other FROM users"],
    ["SELECT t.\nFROM users", "SELECT t.id, t.name\nFROM users"],
  ])("omits disabled column comments without changing the SQL suffix: %s", (doc, expected) => {
    const items: SqlCompletionItem[] = [
      { label: "id", apply: "id", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t", comment: "编号\n主键" },
      { label: "name", apply: "name", type: "column", batchSelectionMode: "select", batchSelectionQualifier: "t" },
    ];
    const { batch, session, currentView, settingsStore } = createHarness(doc, "select", items, "SELECT t.".length);
    settingsStore.editorSettings.batchColumnSelectionIncludeComments = false;
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(true);
    expect(currentView.state.doc.toString()).toBe(expected);
    expect(items[0].comment).toBe("编号\n主键");
  });

  it("rejects stale documents and pending completion without recording acceptance", () => {
    const { batch, session, runtime, currentView, accepted } = createHarness();
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    runtime.codeMirrorCompletionStatus = () => "pending";
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(false);
    runtime.codeMirrorCompletionStatus = () => "active";
    currentView.dispatch({ changes: { from: 0, insert: " " } });
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(false);
    expect(accepted).not.toHaveBeenCalled();
  });

  it("preserves the empty-selection warning and INSERT snippet application", () => {
    const { batch, session, currentView, accepted } = createHarness("INSERT INTO users (", "insert");
    const action = { label: "insert", type: "text" as const, detail: "", boost: 0, batchColumnSelectionAction: true as const, sessionKey: session.key };
    batch.applyBatchColumnSelection(currentView, action, session.from, session.to);
    expect(toast).toHaveBeenCalledWith("editor.completion.selectColumnsBeforeInsert", 3000);
    expect(accepted).not.toHaveBeenCalled();
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    batch.applySelectedBatchColumnSelection(currentView);
    expect(currentView.state.doc.toString()).toMatch(/^INSERT INTO users \(id, name, email\) VALUES \(/);
    expect(currentView.state.doc.toString()).not.toContain("${");
    expect(accepted).toHaveBeenCalledOnce();
  });

  it("restores selection styles and cancels refresh work when disposed during a drag", () => {
    const { batch, row, currentView, runtime } = createHarness();
    const { checkbox } = row(0);
    document.body.style.userSelect = "text";
    checkbox.dispatchEvent(new PointerEvent("pointerdown", { button: 0, buttons: 1, isPrimary: true, pointerId: 9, bubbles: true }));
    expect(document.body.style.userSelect).toBe("none");
    const remove = vi.spyOn(window, "removeEventListener");
    batch.dispose();
    expect(document.body.style.userSelect).toBe("text");
    expect(remove.mock.calls.map(([event]) => event)).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel", "blur"]));
    const dispatch = vi.spyOn(currentView, "dispatch");
    vi.advanceTimersByTime(2000);
    expect(dispatch).not.toHaveBeenCalled();
    expect(runtime.codeMirrorStartCompletion).not.toHaveBeenCalled();
    expect(batch.applySelectedBatchColumnSelection(currentView)).toBe(false);
    document.body.style.userSelect = "";
  });

  it("cancels pending refresh timers and document row guards on disposal", () => {
    const { batch, session, currentView, runtime, row } = createHarness();
    const { label } = row(0);
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    batch.dispose();
    vi.advanceTimersByTime(2000);
    expect(runtime.codeMirrorStartCompletion).not.toHaveBeenCalled();
    const mouseDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
    label.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(false);
  });

  it("does not reconfigure a replaced editor through an old render timer", () => {
    const { view, currentView } = createHarness();
    const dispatch = vi.spyOn(currentView, "dispatch");
    view.value = null;
    vi.advanceTimersByTime(1);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not consume an INSERT completion before the lazy snippet API is ready", () => {
    const { batch, session, currentView, accepted, runtime } = createHarness("INSERT INTO users (", "insert");
    Object.assign(runtime, { codeMirrorSnippetCompletion: undefined });
    batch.toggleAllBatchColumnSelection(currentView, session.key);
    batch.applySelectedBatchColumnSelection(currentView);
    expect(accepted).not.toHaveBeenCalled();
    expect(currentView.state.doc.toString()).toBe(session.document);
    expect(batch.expandedRendering).toBe(false);
  });
});
