// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { toggleLineComment, undo } from "@codemirror/commands";
import { ensureSyntaxTree, foldable, foldedRanges, syntaxTree } from "@codemirror/language";
import { diagnosticCount, forceLinting } from "@codemirror/lint";
import { acceptCompletion, closeCompletion, completionStatus, currentCompletions, selectedCompletion, selectedCompletionIndex, setSelectedCompletion, startCompletion } from "@codemirror/autocomplete";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { createTableReferenceDropEvent, createTableReferenceHoverEvent, setActiveTableReferencePayload, type QueryEditorTableReferencePayload } from "@/lib/editor/queryEditorTableDrop";
import type { QueryEditorProps } from "../queryEditorTypes";
import { focusedQueryEditorView, queryEditorInsertContext } from "@/lib/editor/focusedQueryEditorView";
import type { SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import * as api from "@/lib/backend/api";

vi.mock("@/lib/common/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/common/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
  readTextFromClipboard: vi.fn().mockResolvedValue("alice\nbob"),
}));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  setActiveTableReferencePayload(null);
  vi.restoreAllMocks();
});

async function mountEditor(overrides: Partial<QueryEditorProps> = {}, vimEnabled = false, beforeMount?: (stores: { connectionStore: ReturnType<typeof useConnectionStore> }) => void) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  const connectionStore = useConnectionStore();
  settingsStore.editorSettings.vimModeEnabled = vimEnabled;
  settingsStore.editorSettings.showExecutionTargetPicker = false;
  settingsStore.editorSettings.executeMode = "current";
  settingsStore.editorSettings.executeAllOnBlankLine = false;
  const props = reactive<QueryEditorProps>({ modelValue: "SELECT 1;\nSELECT 2;", tabId: "split-a", databaseType: "mysql", dialect: "mysql", autoFocus: false, ...overrides });
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const onExecute = vi.fn();
  const onExecuteInNewResultTab = vi.fn();
  const onClickTable = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        ref: editor,
        onExecute,
        onExecuteInNewResultTab,
        onClickTable,
        "onUpdate:modelValue": (value: string) => {
          props.modelValue = value;
        },
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  // Lets a test stub store methods before the component setup (and any eager
  // setup-time work such as completion prefetch) runs during mount.
  beforeMount?.({ connectionStore });
  app.mount(host);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    app.unmount();
    host.remove();
  };
  cleanups.push(unmount);
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  return { editor: editor.value!, props, view, host, settingsStore, connectionStore, onExecute, onExecuteInNewResultTab, onClickTable, unmount };
}

function keydown(target: HTMLElement, key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function pressToggleLineCommentAndAdvance(view: EditorView) {
  const event = new KeyboardEvent("keydown", { key: "C", code: "KeyC", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function foldedRangeCount(view: EditorView): number {
  let count = 0;
  foldedRanges(view.state).between(0, view.state.doc.length, () => count++);
  return count;
}

function currentFoldRanges(view: EditorView): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => {
    ranges.push({ from, to });
  });
  return ranges.sort((a, b) => a.from - b.from);
}

function visibleFoldMarkers(host: HTMLElement, side: "start" | "end", action: "fold" | "unfold" = "fold"): HTMLElement[] {
  return [...host.querySelectorAll<HTMLElement>(`.cm-foldGutter [data-fold-side="${side}"][data-fold-action="${action}"]`)].filter((marker) => (marker.closest(".cm-gutterElement") as HTMLElement | null)?.style.visibility !== "hidden");
}

function clickFoldMarker(view: EditorView, marker: HTMLElement, position: number) {
  // happy-dom has no layout. Only stub hit testing; the SVG click still passes
  // through the real gutter handler and updates CodeMirror folding state.
  const hitTest = vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.lineBlockAt(position));
  try {
    marker.querySelector("path")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  } finally {
    hitTest.mockRestore();
  }
}

describe("QueryEditor component split integration", () => {
  it.each(["mysql", "sqlserver"] as const)("folds the outer SQL statement from a shared ending line in %s", async (databaseType) => {
    const source = "SELECT\n  (\n    SELECT 1\n  ) AS value;";
    const { host, view } = await mountEditor({ modelValue: source, databaseType, dialect: databaseType });
    const endLine = view.state.doc.line(4);

    await vi.waitFor(() => expect(visibleFoldMarkers(host, "end")).toHaveLength(1));
    clickFoldMarker(view, visibleFoldMarkers(host, "end")[0], endLine.from);

    expect(currentFoldRanges(view)).toEqual([{ from: view.state.doc.line(1).to, to: source.length - 1 }]);
    expect(visibleFoldMarkers(host, "end")).toHaveLength(0);
    expect(view.state.doc.toString()).toBe(source);

    expect(visibleFoldMarkers(host, "start", "unfold")).toHaveLength(1);
    clickFoldMarker(view, visibleFoldMarkers(host, "start", "unfold")[0], 0);
    expect(foldedRangeCount(view)).toBe(0);
    expect(view.state.doc.toString()).toBe(source);
  });

  it.each(["mysql", "sqlserver"] as const)("folds an outer statement from the bottom after its subquery is collapsed in %s", async (databaseType) => {
    const source = "SELECT\n  (\n    SELECT 1\n  ) AS value;";
    const { host, view, props } = await mountEditor({ modelValue: source, databaseType, dialect: databaseType });
    const innerLine = view.state.doc.line(2);
    const endLine = view.state.doc.line(4);
    const inner = { from: innerLine.to, to: source.indexOf(")") };
    const outer = { from: view.state.doc.line(1).to, to: source.length - 1 };

    await vi.waitFor(() => expect(visibleFoldMarkers(host, "start")).toHaveLength(2));
    clickFoldMarker(view, visibleFoldMarkers(host, "start")[1], innerLine.from);
    expect(currentFoldRanges(view)).toEqual([inner]);
    expect(view.lineBlockAt(endLine.from).from).toBe(innerLine.from);
    expect(view.lineBlockAt(endLine.from).to).toBe(endLine.to);

    // The closing SQL is still visible on the joined line, alongside the
    // subquery placeholder. Its bottom marker must target the outer query.
    expect(visibleFoldMarkers(host, "end")).toHaveLength(1);
    expect(visibleFoldMarkers(host, "end")[0].parentElement).toBe(visibleFoldMarkers(host, "start", "unfold")[0].parentElement);
    clickFoldMarker(view, visibleFoldMarkers(host, "end")[0], endLine.from);
    expect(currentFoldRanges(view)).toEqual([outer, inner]);
    expect(visibleFoldMarkers(host, "end")).toHaveLength(0);

    // Unfolding the parent preserves the child fold and restores the bottom
    // action; unfolding the child then restores the original document view.
    clickFoldMarker(view, visibleFoldMarkers(host, "start", "unfold")[0], 0);
    expect(currentFoldRanges(view)).toEqual([inner]);
    expect(visibleFoldMarkers(host, "end")).toHaveLength(1);
    clickFoldMarker(view, visibleFoldMarkers(host, "start", "unfold")[0], innerLine.from);
    expect(currentFoldRanges(view)).toEqual([]);
    expect(visibleFoldMarkers(host, "end")).toHaveLength(1);
    expect(view.state.doc.toString()).toBe(source);
    expect(props.modelValue).toBe(source);
  });

  it("keeps end and start folding independent on an END ELSE BEGIN line", async () => {
    const source = "IF @condition = 1\nBEGIN\n  SELECT 1;\nEND ELSE BEGIN\n  SELECT 2;\nEND";
    const { host, view, props } = await mountEditor({ modelValue: source, databaseType: "sqlserver", dialect: "sqlserver" });
    const sharedLine = view.state.doc.line(4);
    const first = { from: view.state.doc.line(2).to, to: sharedLine.from };
    const second = { from: sharedLine.to, to: view.state.doc.line(6).from };
    const sharedMarkers = () => visibleFoldMarkers(host, "end")[0].closest(".cm-gutterElement")!;

    await vi.waitFor(() => {
      expect(visibleFoldMarkers(host, "end")).toHaveLength(2);
      expect(sharedMarkers().querySelectorAll(".cm-foldMarker-svg")).toHaveLength(2);
    });
    clickFoldMarker(view, sharedMarkers().querySelector<HTMLElement>('[data-fold-side="end"]')!, sharedLine.from);
    expect(currentFoldRanges(view)).toEqual([first]);

    clickFoldMarker(view, visibleFoldMarkers(host, "start", "unfold")[0], view.state.doc.line(2).from);
    expect(currentFoldRanges(view)).toEqual([]);
    clickFoldMarker(view, sharedMarkers().querySelector<HTMLElement>('[data-fold-side="start"]')!, sharedLine.from);
    expect(currentFoldRanges(view)).toEqual([second]);

    // Collapsing the following block must not hide or hijack the ending action.
    expect(sharedMarkers().querySelector('[data-fold-action="unfold"]')).not.toBeNull();
    clickFoldMarker(view, sharedMarkers().querySelector<HTMLElement>('[data-fold-side="end"]')!, sharedLine.from);
    expect(currentFoldRanges(view)).toEqual([first, second]);

    clickFoldMarker(view, visibleFoldMarkers(host, "start", "unfold")[0], view.state.doc.line(2).from);
    expect(currentFoldRanges(view)).toEqual([second]);
    clickFoldMarker(view, sharedMarkers().querySelector<HTMLElement>('[data-fold-side="start"]')!, sharedLine.from);
    expect(currentFoldRanges(view)).toEqual([]);
    expect(view.state.doc.toString()).toBe(source);
    expect(props.modelValue).toBe(source);
  });

  it("returns keyboard focus without changing SQL, cursor selection, or scroll position", async () => {
    const { editor, view } = await mountEditor({ modelValue: Array.from({ length: 80 }, (_, index) => `SELECT ${index};`).join("\n") });
    const selection = EditorSelection.range(37, 45);
    view.dispatch({ selection });
    view.scrollDOM.scrollTop = 240;
    view.scrollDOM.scrollLeft = 32;
    const sql = view.state.doc.toString();
    const grid = document.createElement("div");
    grid.tabIndex = 0;
    document.body.append(grid);
    try {
      grid.focus();
      expect(view.hasFocus).toBe(false);
      expect(editor.focusEditor()).toBe(true);
      expect(view.hasFocus).toBe(true);
      expect(view.state.doc.toString()).toBe(sql);
      expect(view.state.selection.main).toEqual(selection);
      expect(view.scrollDOM.scrollTop).toBe(240);
      expect(view.scrollDOM.scrollLeft).toBe(32);
    } finally {
      grid.remove();
    }
  });
  it.each(["elasticsearch", "easysearch"] as const)("enables nested JSON folding and linting for %s without changing execution text", async (databaseType) => {
    const text = 'POST /orders/_search\n{\n  "query": {\n    "match_all": {}\n  }\n}';
    const { editor, view, onExecute } = await mountEditor({ databaseType, modelValue: text });
    ensureSyntaxTree(view.state, text.length, 5000);
    const line = view.state.doc.line(3);
    expect(foldable(view.state, line.from, line.to)).not.toBeNull();
    expect(syntaxTree(view.state).resolveInner(text.indexOf('"query"') + 1).name).toBe("PropertyName");
    expect(editor.requestExecute({ bypassPicker: true })).toBe(true);
    expect(onExecute.mock.calls[0][0].selectedSql).toBe(text);

    const close = text.lastIndexOf("}");
    view.dispatch({ changes: { from: close, insert: "," } });
    await nextTick();
    forceLinting(view);
    await vi.waitFor(() => expect(diagnosticCount(view.state)).toBe(1));
    view.dispatch({ changes: { from: close, to: close + 1, insert: "" } });
    await nextTick();
    forceLinting(view);
    await vi.waitFor(() => expect(diagnosticCount(view.state)).toBe(0));
  });

  it("reconfigures REST JSON and SQL languages on the existing editor", async () => {
    const { view, props } = await mountEditor({ modelValue: 'POST /orders/_search\n{ "query": {} }' });
    props.databaseType = "elasticsearch";
    await nextTick();
    await vi.waitFor(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5000);
      expect(syntaxTree(view.state).resolveInner(props.modelValue.indexOf('"query"') + 1).name).toBe("PropertyName");
    });
    props.databaseType = "mysql";
    props.modelValue = "SELECT 1";
    await nextTick();
    await vi.waitFor(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5000);
      expect(syntaxTree(view.state).resolveInner(2).name).toBe("Keyword");
    });
  });

  it("renders and remains editable when completion prefetch is enabled across scope changes", async () => {
    const { host, view, props, connectionStore } = await mountEditor({ prefetchCompletion: true });
    expect(host.querySelector(".cm-content")?.textContent).toContain("SELECT 1;");
    const prefetch = vi.spyOn(connectionStore, "listCompletionTables").mockResolvedValue([]);
    props.connectionId = "prefetch-test";
    props.database = "demo";
    await nextTick();
    expect(prefetch).toHaveBeenCalled();
    props.database = "updated";
    props.catalog = "catalog";
    props.schema = "public";
    await nextTick();
    // The prefetch listing is scoped to the tab schema so schema-aware backends
    // index the results under the schema scope the editor's local lookup reads.
    expect(prefetch).toHaveBeenLastCalledWith("prefetch-test", "updated", "", expect.any(Number), "public", false, "public", "catalog", { activateConnection: false });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nSELECT 3;" } });
    await vi.waitFor(() => expect(props.modelValue).toContain("SELECT 3;"));
    expect(host.querySelector(".cm-editor")).toBe(view.dom);
    prefetch.mockClear();
    props.prefetchCompletion = false;
    props.database = "disabled";
    await nextTick();
    expect(prefetch).not.toHaveBeenCalled();
  });

  it("keeps composing Vim navigation and committed IME text out of the SQL model", async () => {
    const { view, props } = await mountEditor({}, true);
    const original = props.modelValue;
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const event = new KeyboardEvent("keydown", { key: "Process", code: "KeyL", keyCode: 229, isComposing: true, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.selection.main.head).toBe(1);
    const position = view.state.selection.main.head;
    const handled = view.state.facet(EditorView.inputHandler).some((handler) => handler(view, position, position, "hjkl", () => view.state.update({ changes: { from: position, insert: "hjkl" } })));
    expect(handled).toBe(true);
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "hjkl" }));
    await nextTick();
    expect(view.state.doc.toString()).toBe(original);
    expect(props.modelValue).toBe(original);
  });

  it("executes each IRIS query separately after the Contains operator", async () => {
    const first = "select * from oec_order_adminstatus where STAT_Code [ '123'";
    const second = "select top 10 * from Ens_HOSDocument";
    const source = first + "\n\n" + second;
    const { editor, view, onExecute } = await mountEditor({ modelValue: source, databaseType: "iris", dialect: "postgres" });
    view.dispatch({ selection: { anchor: source.indexOf(second) + 7 } });
    expect(editor.requestExecute({ bypassPicker: true })).toBe(true);
    expect(onExecute.mock.lastCall?.[0].selectedSql).toBe(second);

    view.dispatch({ selection: { anchor: 7 } });
    expect(editor.requestExecute({ bypassPicker: true })).toBe(true);
    expect(onExecute.mock.lastCall?.[0].selectedSql).toBe(first);
  });

  it("preserves upstream structure-peek focus and insertion context across updates and unmount", async () => {
    const { view, props, unmount } = await mountEditor({ connectionId: "peek-a", database: "demo", schema: "public" });
    expect(queryEditorInsertContext(view)).toEqual({ connectionId: "peek-a", database: "demo", schema: "public", databaseType: "mysql" });
    view.focus();
    await nextTick();
    const panel = document.createElement("div");
    panel.setAttribute("data-structure-peek-panel", "");
    document.body.append(panel);
    cleanups.push(() => panel.remove());
    await vi.waitFor(() => expect(focusedQueryEditorView(panel)).toBe(view));
    props.connectionId = "peek-b";
    props.database = "updated";
    props.schema = "reporting";
    await nextTick();
    expect(queryEditorInsertContext(view)).toEqual({ connectionId: "peek-b", database: "updated", schema: "reporting", databaseType: "mysql" });
    unmount();
    expect(queryEditorInsertContext(view)).toBeUndefined();
    expect(focusedQueryEditorView(panel)).toBeNull();
  });

  it("preserves the public editor API and the direct CodeMirror host", async () => {
    const { editor, host, view } = await mountEditor();
    for (const method of [
      "openSearch",
      "openReplace",
      "scrollCursorIntoView",
      "beginExecutionViewportTracking",
      "acceptGutterExecutionViewport",
      "cancelGutterExecutionViewport",
      "shouldBlockExecutionShortcut",
      "requestExecute",
      "requestExecuteAll",
      "requestExecuteInNewResultTab",
      "requestPreviewChanges",
      "captureExecutionSnapshot",
      "pasteClipboardAsSqlInCondition",
      "focusStatementRange",
      "focusErrorPosition",
      "previewStatementRange",
      "refreshCompletionCache",
    ]) {
      expect(typeof editor[method as keyof typeof editor], method).toBe("function");
    }
    expect(host.querySelector("[data-query-editor-root] > .cm-editor")).toBe(view.dom);
    expect(host.querySelectorAll(".cm-editor")).toHaveLength(1);
    expect(editor.openSearch()).toBe(true);
    await nextTick();
    expect(host.querySelector(".cm-editor")).toBe(view.dom);
  });

  it.each(["current", "all"] as const)("keeps selection priority in %s mode and immutable toolbar snapshots", async (executeMode) => {
    const { editor, props, view, settingsStore, onExecute } = await mountEditor();
    settingsStore.editorSettings.executeMode = executeMode;
    view.dispatch({ selection: EditorSelection.range(10, 18) });
    const snapshot = editor.captureExecutionSnapshot();
    expect(snapshot).toEqual({ fullSql: props.modelValue, selectedSql: "SELECT 2", cursorPos: 18, selectionFrom: 10, selectionTo: 18 });
    expect(editor.requestExecute()).toBe(true);
    expect(onExecute).toHaveBeenLastCalledWith(snapshot);
    view.dispatch({ selection: { anchor: 0 } });
    expect(snapshot?.selectedSql).toBe("SELECT 2");
    expect(editor.captureExecutionSnapshot()).toBeUndefined();
  });

  it.each(["first range", "last range", "empty caret"] as const)("executes disjoint SQL selections in document order with the %s as main", async (main) => {
    const setup = "SET @dealer_id = 42;";
    const query = "# selected query\nSELECT @dealer_id\nWHERE @dealer_id = 42;";
    const modelValue = `${setup}\n\nSELECT 'skipped';\n\n${query}`;
    const queryFrom = modelValue.indexOf(query);
    const { editor, view, props, host, settingsStore, onExecute, onExecuteInNewResultTab } = await mountEditor({ modelValue });
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    const selection = EditorSelection.create([EditorSelection.range(0, setup.length), EditorSelection.cursor(setup.length + 2), EditorSelection.range(modelValue.length, queryFrom)], main === "first range" ? 0 : main === "empty caret" ? 1 : 2);
    view.dispatch({ selection });

    const snapshot = editor.captureExecutionSnapshot();
    expect(snapshot).toMatchObject({ fullSql: modelValue, selectedSql: `${setup}\n${query}`, selectionFrom: 0, selectionTo: modelValue.length, disjointSelection: true });
    expect(editor.requestExecute()).toBe(true);
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    view.dispatch({ selection });
    const mac = /Mac/.test(navigator.platform);
    const executeShortcut = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true });
    view.contentDOM.dispatchEvent(executeShortcut);
    expect(executeShortcut.defaultPrevented).toBe(true);
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(onExecute).toHaveBeenLastCalledWith(snapshot);
    view.dispatch({ selection });
    expect(editor.requestExecuteInNewResultTab()).toBe(true);
    expect(onExecuteInNewResultTab).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(editor.requestExecuteAll()).toBe(true);
    expect(onExecute).toHaveBeenLastCalledWith(expect.objectContaining({ selectedSql: props.modelValue }));
  });

  it.each(["current", "all"] as const)("keeps %s execution ranges without a manual selection", async (executeMode) => {
    const { editor, props, view, settingsStore, onExecute } = await mountEditor();
    settingsStore.editorSettings.executeMode = executeMode;
    view.dispatch({ selection: { anchor: 12 } });
    expect(editor.requestExecute({ bypassPicker: true })).toBe(true);
    const source = onExecute.mock.calls[0][0];
    expect(source.fullSql).toBe(props.modelValue);
    expect(source.cursorPos).toBe(12);
    expect(source.selectedSql).toBe(executeMode === "current" ? "SELECT 2" : props.modelValue);
    expect(source.selectionFrom).toBe(executeMode === "current" ? 10 : 0);
    expect(source.selectionTo).toBe(executeMode === "current" ? 18 : props.modelValue.length);
  });

  it.each(["current", "all"] as const)("executes the full document despite a selection and the %s execution mode", async (executeMode) => {
    const { editor, host, view, props, settingsStore, onExecute } = await mountEditor();
    settingsStore.editorSettings.executeMode = executeMode;
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    view.dispatch({ selection: EditorSelection.range(10, 18) });

    expect(editor.requestExecuteAll()).toBe(true);
    await nextTick();

    expect(onExecute).toHaveBeenCalledTimes(1);
    const snapshot = onExecute.mock.calls[0][0];
    expect(snapshot.fullSql).toBe(props.modelValue);
    expect(snapshot.selectedSql).toBe(props.modelValue);
    expect(snapshot.selectionFrom).toBe(0);
    expect(snapshot.selectionTo).toBe(props.modelValue.length);
    expect(host.querySelector('[role="listbox"]')).toBeNull();
  });

  it("keeps the new-result-tab shortcut independent of the optional picker", async () => {
    const { editor, host, settingsStore, onExecute, onExecuteInNewResultTab } = await mountEditor();
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    expect(editor.requestExecuteInNewResultTab()).toBe(true);
    await nextTick();
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(onExecute).not.toHaveBeenCalled();
    expect(onExecuteInNewResultTab).toHaveBeenCalledTimes(1);
    expect(onExecuteInNewResultTab.mock.calls[0][0].selectedSql).toBe("SELECT 1");
  });

  it("opens, navigates, cancels and confirms the execution picker without replacing the editor", { retry: 5 }, async () => {
    const { editor, host, view, props, settingsStore, onExecute } = await mountEditor();
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ left: 10, right: 12, top: 20, bottom: 40 });
    vi.spyOn(host.querySelector("[data-query-editor-root]")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
    expect(editor.requestExecute()).toBe(true);
    await nextTick();
    // Vue guards newly attached listeners by timestamp; nextTick alone can still
    // dispatch a synthetic key in the same millisecond as the picker mount.
    const firstMountTime = Date.now();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(firstMountTime), { interval: 1 });
    let picker = host.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(picker).not.toBeNull();
    expect(picker.style.left).toBe("400px");
    expect(onExecute).not.toHaveBeenCalled();
    keydown(picker, "ArrowDown");
    await nextTick();
    expect(picker.querySelectorAll('[role="option"]')[1].getAttribute("aria-selected")).toBe("true");
    keydown(picker, "Escape");
    await nextTick();
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(onExecute).not.toHaveBeenCalled();
    expect(view.hasFocus).toBe(true);
    editor.requestExecute();
    await nextTick();
    const secondMountTime = Date.now();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(secondMountTime), { interval: 1 });
    picker = host.querySelector<HTMLElement>('[role="listbox"]')!;
    keydown(picker, "ArrowDown");
    await nextTick();
    keydown(picker, "Enter");
    await vi.waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute.mock.calls[0][0].selectedSql).toBe(props.modelValue);
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(host.querySelector(".cm-editor")).toBe(view.dom);
  });

  it("preselects the configured statement when offering a nested query", async () => {
    const sql = "SELECT * FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)";
    const { editor, host, view, settingsStore, onExecute } = await mountEditor({ modelValue: sql });
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    view.dispatch({ selection: { anchor: sql.indexOf("SELECT 1") + 3 } });
    expect(editor.requestExecute()).toBe(true);
    await nextTick();
    const picker = host.querySelector<HTMLElement>('[role="listbox"]')!;
    const options = picker.querySelectorAll('[role="option"]');
    expect(options).toHaveLength(2);
    expect(options[0].getAttribute("aria-selected")).toBe("false");
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    expect(onExecute).not.toHaveBeenCalled();
  });

  it.each(["redis", "mongodb", "elasticsearch"] as const)("preserves the non-SQL %s execution path", async (databaseType) => {
    const { editor, props, host, settingsStore, onExecute } = await mountEditor({ databaseType, modelValue: databaseType === "redis" ? "GET key" : "{}" });
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    expect(editor.requestExecute()).toBe(true);
    await nextTick();
    expect(onExecute).toHaveBeenCalledWith({ fullSql: props.modelValue, selectedSql: databaseType === "mongodb" ? "" : props.modelValue, cursorPos: 0, selectionFrom: 0, selectionTo: databaseType === "mongodb" ? 0 : props.modelValue.length });
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(await editor.pasteClipboardAsSqlInCondition()).toBe(false);
  });

  function pasteText(view: EditorView, text: string) {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? text : "") } });
    view.contentDOM.dispatchEvent(event);
  }

  it.each(["", "SELECT 0;\n"])("runs the pasted statement immediately after a paste ending in blank lines (%j)", async (prefix) => {
    const { editor, view, onExecute } = await mountEditor({ modelValue: prefix });
    const sql = "SELECT 1;\nSELECT 2;";
    view.dispatch({ selection: { anchor: prefix.length } });

    pasteText(view, sql.replaceAll("\n", "\r\n") + "\r\n \r\n");
    expect(view.state.doc.toString()).toBe(prefix + sql + "\n \n");
    expect(editor.requestExecute({ bypassPicker: true })).toBe(true);
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedSql: "SELECT 2", cursorPos: prefix.length + sql.length }));

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(prefix);
  });

  it("preserves the normal paste caret when inserting in the middle of a query", async () => {
    const { view } = await mountEditor({ modelValue: "SELECT 2;" });
    pasteText(view, "SELECT 1;\n");

    expect(view.state.doc.toString()).toBe("SELECT 1;\nSELECT 2;");
    expect(view.state.selection.main.head).toBe("SELECT 1;\n".length);
  });

  it.each([false, true])("preserves the blank-line execution fallback setting (%s)", async (fallback) => {
    const { editor, view, props, settingsStore, onExecute } = await mountEditor({ modelValue: "SELECT 1;\n\nSELECT 2;" });
    settingsStore.editorSettings.executeAllOnBlankLine = fallback;
    view.dispatch({ selection: { anchor: 10 } });
    expect(editor.requestExecute()).toBe(true);
    expect(onExecute).toHaveBeenCalledTimes(fallback ? 1 : 0);
    if (fallback) expect(onExecute.mock.calls[0][0].selectedSql).toBe(props.modelValue);
  });

  it("reads current read-only props for extracted clipboard actions and keeps undo history", async () => {
    const { editor, props, view } = await mountEditor({ modelValue: "" });
    expect(await editor.pasteClipboardAsSqlInCondition()).toBe(true);
    expect(view.state.doc.toString()).toContain("'alice'");
    expect(view.state.doc.toString()).toContain("'bob'");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("");
    props.readOnly = true;
    await nextTick();
    expect(await editor.pasteClipboardAsSqlInCondition()).toBe(false);
    expect(view.state.doc.toString()).toBe("");
  });

  it("preserves per-tab undo isolation, external model updates and the editor instance", async () => {
    const { editor, props, view, host } = await mountEditor({ modelValue: "SELECT 1;" });
    view.dispatch({ changes: { from: 7, to: 8, insert: "10" }, userEvent: "input" });
    await nextTick();
    props.tabId = "split-b";
    props.modelValue = "SELECT 2;";
    await nextTick();
    expect(view.state.doc.toString()).toBe("SELECT 2;");
    expect(undo(view)).toBe(false);
    props.tabId = "split-a";
    props.modelValue = "SELECT 10;";
    await nextTick();
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT 1;");
    props.modelValue = "SELECT 3;";
    await nextTick();
    expect(view.state.doc.toString()).toBe("SELECT 3;");
    expect(editor.captureExecutionSnapshot()).toBeUndefined();
    expect(host.querySelector(".cm-editor")).toBe(view.dom);
  });

  it("does not accumulate page styles while repeatedly restoring cached SQL tabs", async () => {
    const { props, view, settingsStore } = await mountEditor({ modelValue: "SELECT 1;", tabId: "styles-a" });
    settingsStore.editorSettings.theme = "cursor-light";
    const activate = async (tabId: string, sql: string) => {
      props.tabId = tabId;
      props.modelValue = sql;
      await nextTick();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await activate("styles-b", "SELECT 2;");
    await activate("styles-a", "SELECT 1;");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const stylesheetSize = () => [...document.head.querySelectorAll("style")].reduce((total, style) => total + (style.textContent?.length ?? 0), 0);
    const initialSize = stylesheetSize();
    for (let index = 0; index < 20; index += 1) {
      await activate("styles-b", "SELECT 2;");
      await activate("styles-a", "SELECT 1;");
    }
    expect(stylesheetSize() - initialSize).toBe(0);
    view.dispatch({ selection: { anchor: 0, head: 6 } });
    expect(view.state.sliceDoc(0, 6)).toBe("SELECT");
  });

  it("connects manual completion to the provider without preselecting a candidate", async () => {
    const { view, settingsStore } = await mountEditor({ modelValue: "SEL", initialSelection: { anchor: 3, head: 3 }, connectionId: "completion-test" });
    settingsStore.editorSettings.completionTriggerMode = "manual";
    settingsStore.editorSettings.selectFirstCompletionOnOpen = false;
    await nextTick();
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    expect(currentCompletions(view.state).map((option) => option.label)).toContain("SELECT");
    expect(selectedCompletionIndex(view.state)).toBeNull();
    expect(view.state.doc.toString()).toBe("SEL");
    expect(closeCompletion(view)).toBe(true);
  });

  async function mountOracleColumnActions(databaseType: "oracle" | "oceanbase-oracle", sql: string) {
    const resolveOwner = vi.spyOn(api, "executeQuery").mockResolvedValue({ columns: ["CURRENT_SCHEMA"], rows: [["SALES"]], affected_rows: 0, execution_time_ms: 0 });
    const appColumns = [{ name: "APP_ONLY", table: "EMPLOYEES", schema: "APP" }];
    const salesColumns = [
      { name: "SALE_ID", table: "EMPLOYEES", schema: "SALES" },
      { name: "SALE_TOTAL", table: "EMPLOYEES", schema: "SALES" },
    ];
    const mounted = await mountEditor(
      { modelValue: sql, initialSelection: { anchor: sql.length, head: sql.length }, databaseType, syntaxDialect: "oracle", connectionId: "oracle-worksheet", database: "service", schema: "APP", clientSessionId: "worksheet", autoCommit: true },
      false,
      ({ connectionStore }) => {
        vi.spyOn(connectionStore, "lookupLocalCompletionColumns").mockImplementation((_id, _database, _table, schema) => (schema === "APP" ? appColumns : []));
        vi.spyOn(connectionStore, "listCompletionColumns").mockImplementation(async (_id, _database, _table, schema, context) => (schema === "SALES" || context?.currentSchema === "SALES" ? salesColumns : appColumns));
      },
    );
    mounted.settingsStore.editorSettings.sidebarMenuLayout = "full";
    mounted.settingsStore.editorSettings.completionTriggerMode = "manual";
    await nextTick();
    return { ...mounted, resolveOwner, salesColumns };
  }

  async function clickExpandSelectStar(view: EditorView, star: number) {
    vi.spyOn(view, "posAtCoords").mockReturnValue(star);
    view.contentDOM.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }));
    const textGroup = await vi.waitFor(() => {
      const group = document.querySelector<HTMLButtonElement>('[data-menu-action="menu.editor.text"]');
      expect(group).not.toBeNull();
      return group!;
    });
    textGroup.click();
    const action = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-dbx-context-menu] [data-menu-action="editor.contextMenu.expandSelectStar"]');
      expect(button?.disabled).toBe(false);
      return button!;
    });
    action.click();
  }

  it.each(["oracle", "oceanbase-oracle"] as const)("expands an aliased SELECT star from the %s session's current owner", async (databaseType) => {
    const sql = "SELECT e.* FROM employees e";
    const { view, connectionStore, resolveOwner } = await mountOracleColumnActions(databaseType, sql);
    await clickExpandSelectStar(view, sql.indexOf("*"));

    await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^SELECT e\."?SALE_ID"?, e\."?SALE_TOTAL"? FROM employees e$/));
    expect(resolveOwner).toHaveBeenCalledOnce();
    expect(connectionStore.listCompletionColumns).toHaveBeenCalledWith(
      "oracle-worksheet",
      "service",
      "EMPLOYEES",
      databaseType === "oracle" ? "SALES" : undefined,
      expect.objectContaining({ ...(databaseType === "oceanbase-oracle" ? { currentSchema: "SALES" } : {}), clientSessionId: "worksheet" }),
      undefined,
    );
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("expands an explicitly qualified SELECT star in %s without probing the session owner", async (databaseType) => {
    const sql = "SELECT e.* FROM APP.employees e";
    const { view, resolveOwner } = await mountOracleColumnActions(databaseType, sql);
    await clickExpandSelectStar(view, sql.indexOf("*"));

    await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^SELECT e\."?APP_ONLY"? FROM APP.employees e$/));
    expect(resolveOwner).not.toHaveBeenCalled();
  });

  it("discards pending SELECT star columns after switching to the same Oracle table on another connection", async () => {
    const sql = "SELECT e.* FROM employees e";
    const { view, props, connectionStore, salesColumns } = await mountOracleColumnActions("oracle", sql);
    let finish!: (value: typeof salesColumns) => void;
    const pending = new Promise<typeof salesColumns>((resolve) => {
      finish = resolve;
    });
    vi.mocked(connectionStore.listCompletionColumns).mockReturnValueOnce(pending);
    await clickExpandSelectStar(view, sql.indexOf("*"));
    await vi.waitFor(() => expect(connectionStore.listCompletionColumns).toHaveBeenCalledOnce());

    props.connectionId = "another-oracle-worksheet";
    await nextTick();
    finish(salesColumns);
    await pending;
    await nextTick();

    expect(view.state.doc.toString()).toBe(sql);
    vi.mocked(connectionStore.listCompletionColumns).mockResolvedValueOnce([{ name: "NEW_SALE_ID", table: "EMPLOYEES", schema: "SALES" }]);
    await clickExpandSelectStar(view, sql.indexOf("*"));

    await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^SELECT e\."?NEW_SALE_ID"? FROM employees e$/));
    expect(vi.mocked(connectionStore.listCompletionColumns).mock.calls.map(([id]) => id)).toEqual(["oracle-worksheet", "another-oracle-worksheet"]);
  });

  it.each(["oracle", "oceanbase-oracle"] as const)("accepts all INSERT columns from the %s session's current owner", async (databaseType) => {
    const sql = "INSERT INTO employees (";
    const { view, resolveOwner } = await mountOracleColumnActions(databaseType, sql);
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => {
      const labels = currentCompletions(view.state).map((option) => option.label.toUpperCase());
      expect(labels).toContain("EMPLOYEES.*");
      view.dispatch({ effects: setSelectedCompletion(labels.indexOf("EMPLOYEES.*")) });
      expect(selectedCompletion(view.state)?.label.toUpperCase()).toBe("EMPLOYEES.*");
      expect(acceptCompletion(view)).toBe(true);
    });

    expect(view.state.doc.toString()).toMatch(/^INSERT INTO employees \("?SALE_ID"?, "?SALE_TOTAL"?\) VALUES \(value, value\)$/);
    expect(resolveOwner).toHaveBeenCalledOnce();
  });

  async function openPartialTableCompletion() {
    const sql = "SELECT * FROM monthly";
    const cached: SqlCompletionTable[] = [
      { name: "monthly_archive", type: "table" },
      { name: "monthly_sales", type: "table" },
    ];
    let resolveTables!: (tables: SqlCompletionTable[]) => void;
    const remoteTables = new Promise<SqlCompletionTable[]>((resolve) => {
      resolveTables = resolve;
    });
    const mounted = await mountEditor({ modelValue: sql, initialSelection: { anchor: sql.length, head: sql.length }, database: "shop", connectionId: "completion-test" }, false, ({ connectionStore }) => {
      vi.spyOn(connectionStore, "lookupLocalCompletionTables").mockReturnValue(cached);
      vi.spyOn(connectionStore, "lookupLocalCompletionSchemas").mockReturnValue([]);
      vi.spyOn(connectionStore, "lookupLocalCompletionDatabases").mockReturnValue([]);
      vi.spyOn(connectionStore, "refreshCompletionSchemas").mockResolvedValue([]);
      vi.spyOn(connectionStore, "refreshCompletionDatabases").mockResolvedValue([]);
      vi.spyOn(connectionStore, "refreshCompletionTables").mockImplementation((...args) => {
        args[8]?.onRemote?.(remoteTables);
        return remoteTables;
      });
    });
    mounted.settingsStore.editorSettings.completionTriggerMode = "manual";
    await nextTick();
    mounted.view.focus();
    expect(startCompletion(mounted.view)).toBe(true);
    await vi.waitFor(() => expect(currentCompletions(mounted.view.state).map((option) => option.label)).toContain("monthly_sales"));
    return {
      ...mounted,
      finish() {
        const results: SqlCompletionTable[] = [{ name: "monthly", type: "table" }, ...cached];
        vi.mocked(mounted.connectionStore.lookupLocalCompletionTables).mockReturnValue(results);
        resolveTables(results);
        return remoteTables;
      },
    };
  }

  it("merges table metadata in the open list and preserves the user's chosen item", async () => {
    const { view, host, connectionStore, finish } = await openPartialTableCompletion();
    const originalList = host.querySelector(".cm-tooltip-autocomplete");
    expect(originalList).toBeTruthy();
    const picked = currentCompletions(view.state).findIndex((option) => option.label === "monthly_sales");
    view.dispatch({ effects: setSelectedCompletion(picked) });
    await vi.waitFor(() => expect(originalList?.querySelector(":scope > .cm-completion-metadata-loading")).not.toBeNull());
    expect(host.querySelector(".cm-completion-loading")).toBeNull();

    await finish();

    await vi.waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toContain("monthly"));
    expect(host.querySelector(".cm-tooltip-autocomplete")).toBe(originalList);
    expect(selectedCompletion(view.state)?.label).toBe("monthly_sales");
    expect(connectionStore.refreshCompletionTables).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".cm-completion-metadata-loading")).toBeNull();
  });

  async function mountColdTableCompletion(table: string, databaseType: "saphana" | "mysql" = "saphana") {
    const sql = `SELECT * FROM ${table}`;
    let finish!: (tables: SqlCompletionTable[]) => void;
    const remoteTables = new Promise<SqlCompletionTable[]>((resolve) => {
      finish = resolve;
    });
    const mounted = await mountEditor(
      { modelValue: sql, initialSelection: { anchor: sql.length, head: sql.length }, databaseType, dialect: databaseType, database: "tenant", schema: "SelectedOwner", connectionId: databaseType === "saphana" ? "hana-test" : "mysql-test" },
      false,
      ({ connectionStore }) => {
        vi.spyOn(connectionStore, "lookupLocalCompletionTables").mockReturnValue([]);
        vi.spyOn(connectionStore, "lookupLocalCompletionSchemas").mockReturnValue([]);
        vi.spyOn(connectionStore, "lookupLocalCompletionDatabases").mockReturnValue([]);
        vi.spyOn(connectionStore, "listCompletionSchemas").mockResolvedValue([]);
        vi.spyOn(connectionStore, "listCompletionDatabases").mockResolvedValue([]);
        vi.spyOn(connectionStore, "listCompletionTables").mockImplementation((...args) => {
          if (!args[2]) return Promise.resolve([]);
          args[8]?.onRemote?.(remoteTables);
          return remoteTables;
        });
      },
    );
    mounted.settingsStore.editorSettings.completionTriggerMode = "manual";
    await nextTick();
    mounted.view.focus();
    return { ...mounted, finish };
  }

  it.each([
    ["acdoc", "ACDOC", "SelectedOwner"],
    ['"Act', "Act", "SelectedOwner"],
    ['"Local""Owner"."Act""i', 'Act"i', 'Local"Owner'],
    ["saphanadb.acdoc", "ACDOC", "SAPHANADB"],
  ])("requests SAP HANA completion metadata for %s using the SQL identifier and selected schema", async (table, filter, schema) => {
    const { view, connectionStore, finish } = await mountColdTableCompletion(table);
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(connectionStore.listCompletionTables).toHaveBeenCalledWith("hana-test", "tenant", filter, expect.any(Number), schema, false, "SelectedOwner", undefined, expect.any(Object)));
    expect(connectionStore.lookupLocalCompletionTables).toHaveBeenCalledWith("hana-test", "tenant", filter, expect.any(Number), schema, undefined);
    finish([]);
    await vi.waitFor(() => expect(completionStatus(view.state)).not.toBe("pending"));
  });

  it.each(["settled", "scope change"] as const)("shows one SAP HANA loading tooltip after 150 ms until %s", async (end) => {
    const { view, host, props, connectionStore, finish } = await mountColdTableCompletion("acdoc");
    const loading = () => host.querySelectorAll(".cm-completion-loading, .cm-completion-metadata-loading");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(startCompletion(view)).toBe(true);
      await vi.advanceTimersByTimeAsync(149);
      expect(completionStatus(view.state)).toBe("pending");
      expect(currentCompletions(view.state)).toHaveLength(0);
      expect(loading()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(host.querySelector(".cm-completion-loading")).not.toBeNull();
      expect(loading()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(250);
      expect(connectionStore.listCompletionTables).toHaveBeenCalled();
      expect(loading()).toHaveLength(1);
      if (end === "scope change") {
        props.schema = "NewOwner";
        await nextTick();
        expect(loading()).toHaveLength(0);
      }
      finish([{ name: "ACDOCA", type: "table", schema: "SelectedOwner" }]);
      await vi.advanceTimersByTimeAsync(100);
      expect(loading()).toHaveLength(0);
      if (end === "settled") expect(currentCompletions(view.state).map(({ label }) => label)).toContain("ACDOCA");
      else expect(completionStatus(view.state)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the scoped loading tooltip for an empty MySQL list", async () => {
    const { view, host, finish } = await mountColdTableCompletion("monthly", "mysql");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(startCompletion(view)).toBe(true);
      await vi.advanceTimersByTimeAsync(150);
      expect(completionStatus(view.state)).toBe("pending");
      expect(host.querySelector(".cm-completion-loading")).toBeNull();

      await vi.advanceTimersByTimeAsync(250);
      expect(host.querySelectorAll(".cm-completion-loading")).toHaveLength(1);
      expect(host.querySelector(".cm-completion-metadata-loading")).toBeNull();

      finish([{ name: "monthly_sales", type: "table" }]);
      await vi.advanceTimersByTimeAsync(100);
      expect(host.querySelector(".cm-completion-loading")).toBeNull();
      expect(currentCompletions(view.state).map(({ label }) => label)).toContain("monthly_sales");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["escape", "blur", "prefix", "scope"] as const)("ignores the previous table request after %s", async (change) => {
    const { view, props, host, connectionStore, finish } = await openPartialTableCompletion();
    if (change === "escape") keydown(view.contentDOM, "Escape");
    else if (change === "blur") {
      const button = document.createElement("button");
      host.append(button);
      button.focus();
    } else if (change === "prefix") {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "_new" }, selection: { anchor: view.state.doc.length + 4 }, userEvent: "input.type" });
    } else {
      props.database = "other";
      await nextTick();
    }
    const dispatch = vi.spyOn(view, "dispatch");

    await finish();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(currentCompletions(view.state).map((option) => option.label)).not.toContain("monthly");
    expect(dispatch.mock.calls.flat().some((transaction) => "userEvent" in transaction && transaction.userEvent === "input.type.dbxCompletionRefresh")).toBe(false);
    expect(connectionStore.refreshCompletionTables).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".cm-completion-metadata-loading")).toBeNull();
  });

  it("advances a single cursor after toggling a line comment and keeps the change undoable", async () => {
    const source = "SELECT 1;\nSELECT 2;\nSELECT 3;";
    const { view, settingsStore } = await mountEditor({ modelValue: source });
    settingsStore.editorSettings.shortcuts.toggleLineCommentAndAdvance = "Ctrl+Shift+C";
    await nextTick();
    view.dispatch({ selection: { anchor: 2 } });

    const event = pressToggleLineCommentAndAdvance(view);

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("-- SELECT 1;\nSELECT 2;\nSELECT 3;");
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).from + 2);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(source);
  });

  it("keeps a selected range on the commented line instead of advancing", async () => {
    const { view, settingsStore } = await mountEditor({ modelValue: "SELECT 1;\nSELECT 2;" });
    settingsStore.editorSettings.shortcuts.toggleLineCommentAndAdvance = "Ctrl+Shift+C";
    await nextTick();
    view.dispatch({ selection: EditorSelection.range(1, 7) });

    pressToggleLineCommentAndAdvance(view);

    expect(view.state.doc.toString()).toBe("-- SELECT 1;\nSELECT 2;");
    expect(view.state.selection.main.from).toBeGreaterThanOrEqual(3);
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(1);
  });

  it("leaves the cursor on the last line after toggling its comment", async () => {
    const { view, settingsStore } = await mountEditor({ modelValue: "SELECT 1;\nSELECT 2;" });
    settingsStore.editorSettings.shortcuts.toggleLineCommentAndAdvance = "Ctrl+Shift+C";
    await nextTick();
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 2 } });

    pressToggleLineCommentAndAdvance(view);

    expect(view.state.doc.toString()).toBe("SELECT 1;\n-- SELECT 2;");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(2);
  });

  it("reconfigures language and wrapping extensions without replacing the view", async () => {
    const { view, props, host } = await mountEditor({ modelValue: "SELECT 1" });
    expect(toggleLineComment(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("-- SELECT 1");
    props.databaseType = "mongodb";
    props.modelValue = "db.users.find({})";
    await nextTick();
    expect(toggleLineComment(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("// db.users.find({})");
    props.forceWordWrap = true;
    await nextTick();
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(true);
    props.forceWordWrap = false;
    await nextTick();
    expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(false);
    expect(host.querySelector(".cm-editor")).toBe(view.dom);
  });

  it("keeps result-source decorations connected to public navigation methods", async () => {
    const { view, host, editor } = await mountEditor();
    editor.previewStatementRange({ from: 10, to: 19 });
    expect(view.state.selection.main.anchor).toBe(10);
    expect(host.querySelector(".cm-db-result-source-highlight")?.textContent).toBe("SELECT 2;");
    editor.previewStatementRange(null);
    expect(host.querySelector(".cm-db-result-source-highlight")).toBeNull();
    expect(view.state.doc.toString()).toBe("SELECT 1;\nSELECT 2;");
  });

  it("folds and unfolds all available ranges through the exposed handles", async () => {
    const source = "BEGIN\nSELECT 1;\nEND;\n\nBEGIN\nSELECT 2;\nEND;";
    const { editor, view } = await mountEditor({ modelValue: source });
    expect(typeof editor.foldAll).toBe("function");
    expect(typeof editor.unfoldAll).toBe("function");
    expect(editor.foldAll()).toBe(true);
    expect(foldedRangeCount(view)).toBe(2);
    expect(editor.unfoldAll()).toBe(true);
    expect(foldedRangeCount(view)).toBe(0);
  });

  it("isolates extension reconfiguration and disposal between editor instances", async () => {
    const first = await mountEditor({ modelValue: "SELECT 1;", tabId: "independent-a" });
    const second = await mountEditor({ modelValue: "SELECT 2;", tabId: "independent-b" });
    first.props.forceWordWrap = true;
    await nextTick();
    expect(first.view.contentDOM.classList.contains("cm-lineWrapping")).toBe(true);
    expect(second.view.contentDOM.classList.contains("cm-lineWrapping")).toBe(false);
    first.unmount();
    second.view.dispatch({ changes: { from: 7, to: 8, insert: "3" } });
    expect(second.view.state.doc.toString()).toBe("SELECT 3;");
    expect(second.host.querySelectorAll(".cm-editor")).toHaveLength(1);
  });

  it("selects the CTE definition and renders its source range before focusing", async () => {
    const sql = "WITH picked AS (SELECT id FROM users) SELECT id FROM picked";
    const { view, host, connectionStore, onClickTable } = await mountEditor({ modelValue: sql, connectionId: "navigation-test", database: "demo", databaseType: "postgres", dialect: "postgres" });
    const originalFocus = view.focus.bind(view);
    let navigationSnapshot: { selection: string; highlightedSource: string | null | undefined } | undefined;
    const focus = vi.spyOn(view, "focus").mockImplementation(() => {
      navigationSnapshot = {
        selection: view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
        highlightedSource: host.querySelector(".cm-db-result-source-highlight")?.textContent,
      };
      originalFocus();
    });
    vi.spyOn(view, "posAtCoords").mockReturnValue(sql.lastIndexOf("picked") + 2);
    const lookupTables = vi.spyOn(connectionStore, "lookupLocalCompletionTables");
    view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { ctrlKey: true, button: 0, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
    expect(navigationSnapshot).toEqual({ selection: "picked", highlightedSource: "picked AS (SELECT id FROM users)" });
    expect(view.state.selection.main.from).toBe(sql.indexOf("picked"));
    expect(onClickTable).not.toHaveBeenCalled();
    expect(lookupTables).not.toHaveBeenCalled();
  });

  it("emits table navigation from the local cache without consuming Alt-modified gestures", async () => {
    const sql = "SELECT * FROM users";
    const { view, connectionStore, onClickTable } = await mountEditor({ modelValue: sql, connectionId: "navigation-test", database: "demo" });
    vi.spyOn(view, "posAtCoords").mockReturnValue(sql.indexOf("users") + 2);
    // happy-dom has no text layout. The multi-cursor handler also needs the
    // position and side returned by CodeMirror's mouse-selection hit test.
    vi.spyOn(view, "posAndSideAtCoords").mockReturnValue({ pos: sql.indexOf("users") + 2, assoc: 1 });
    vi.spyOn(connectionStore, "lookupLocalCompletionTables").mockReturnValue([{ name: "users", schema: "demo" }]);
    view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { ctrlKey: true, altKey: true, button: 0, detail: 1, bubbles: true, cancelable: true }));
    document.dispatchEvent(new MouseEvent("mouseup", { ctrlKey: true, altKey: true, button: 0, detail: 1, bubbles: true, cancelable: true }));
    await nextTick();
    expect(onClickTable).not.toHaveBeenCalled();
    expect(view.state.selection.main.head).toBe(sql.indexOf("users") + 2);
    view.dispatch({ selection: { anchor: 0 } });
    view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { ctrlKey: true, button: 0, bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(onClickTable).toHaveBeenCalledWith(expect.objectContaining({ name: "users" })));
    expect(view.state.doc.toString()).toBe(sql);
  });

  it.each([false, true])("preserves selection drag edits with copy=%s through the real mouse handlers", async (copy) => {
    const { view, props } = await mountEditor({ modelValue: "abc def ghi" });
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    const position = vi.spyOn(view, "posAtCoords").mockReturnValue(5);
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ left: 50, right: 51, top: 20, bottom: 38 });
    view.contentDOM.dispatchEvent(new MouseEvent("mousedown", { button: 0, detail: 1, clientX: 10, clientY: 10, ctrlKey: copy, bubbles: true, cancelable: true }));
    position.mockReturnValue(11);
    document.dispatchEvent(new MouseEvent("mousemove", { clientX: 30, clientY: 10, ctrlKey: copy, cancelable: true }));
    expect(document.querySelector(".dbx-editor-selection-drop-cursor")).not.toBeNull();
    document.dispatchEvent(new MouseEvent("mouseup", { clientX: 30, clientY: 10, ctrlKey: copy, cancelable: true }));
    await nextTick();
    expect(view.state.doc.toString()).toBe(copy ? "abc def ghidef" : "abc  ghidef");
    expect(props.modelValue).toBe(view.state.doc.toString());
    expect(document.querySelector(".dbx-editor-selection-drop-cursor")).toBeNull();
  });

  it.each(["native", "window"])("connects %s table-reference drops to document updates and caret cleanup", async (source) => {
    const { view, props, host } = await mountEditor({ modelValue: "SELECT old", databaseType: "postgres", dialect: "postgres" });
    const root = host.querySelector("[data-query-editor-root]") as HTMLElement;
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 100));
    const position = vi.spyOn(view, "posAtCoords").mockReturnValue(7);
    vi.spyOn(view, "coordsAtPos").mockReturnValue({ left: 25, right: 26, top: 30, bottom: 48 });
    view.dispatch({ selection: { anchor: 7, head: 10 } });
    const payload: QueryEditorTableReferencePayload = { kind: "dbx-table-reference", connectionId: "drop-test", database: "demo", tableName: "users", referenceType: "column", columnName: "id" };
    setActiveTableReferencePayload(payload);
    window.dispatchEvent(createTableReferenceHoverEvent({ clientX: 30, clientY: 40 }));
    await nextTick();
    const caret = host.querySelector("[data-query-editor-drop-caret]") as HTMLElement;
    expect(caret.style.display).not.toBe("none");
    position.mockReturnValue(null);
    if (source === "native") view.contentDOM.dispatchEvent(new DragEvent("drop", { clientX: 30, clientY: 40, bubbles: true, cancelable: true }));
    else window.dispatchEvent(createTableReferenceDropEvent({ payload, clientX: 30, clientY: 40 }));
    await nextTick();
    expect(view.state.doc.toString()).toBe("SELECT id");
    expect(props.modelValue).toBe("SELECT id");
    expect(caret.style.display).toBe("none");
  });

  it("keeps readonly table drops inert and removes global drop listeners on unmount", async () => {
    const { view, host, props, unmount } = await mountEditor({ modelValue: "SELECT old", readOnly: true });
    const root = host.querySelector("[data-query-editor-root]") as HTMLElement;
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 100));
    const position = vi.spyOn(view, "posAtCoords").mockReturnValue(10);
    const payload: QueryEditorTableReferencePayload = { kind: "dbx-table-reference", connectionId: "drop-test", database: "demo", tableName: "users", referenceType: "column", columnName: "id" };
    window.dispatchEvent(createTableReferenceDropEvent({ payload, clientX: 30, clientY: 40 }));
    expect(position).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("SELECT old");
    props.readOnly = false;
    await nextTick();
    unmount();
    position.mockClear();
    window.dispatchEvent(createTableReferenceDropEvent({ payload, clientX: 30, clientY: 40 }));
    expect(position).not.toHaveBeenCalled();
  });

  it("prefetches completion tables for the active database instead of recursing on mount", async () => {
    // Regression for #13529 / #13531: QueryEditor setup called the prefetch
    // helper unconditionally, so prefetchCompletion: true (set for query tabs)
    // recursed until RangeError killed the editor mount.
    const listCompletionTables = vi.fn().mockResolvedValue([{ name: "users", type: "table" }]);
    await mountEditor({ prefetchCompletion: true, connectionId: "c1", database: "shop" }, false, ({ connectionStore: store }) => {
      vi.spyOn(store, "listCompletionTables").mockImplementation(listCompletionTables);
    });
    await vi.waitFor(() => expect(listCompletionTables).toHaveBeenCalled());
    expect(listCompletionTables).toHaveBeenCalledWith("c1", "shop", "", 500, undefined, false, undefined, undefined, { activateConnection: false });
  });
});
