// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorSelection } from "@codemirror/state";
import { findNext, SearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView } from "@codemirror/view";

import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { restoreOpenTabsPayload, serializeOpenTabs } from "@/lib/app/openTabsPersistence";
import { __resetSavedSqlEditorPositionsForTests, createSavedSqlEditorPosition, restoreSavedSqlEditorPosition } from "@/lib/app/savedSqlEditorPosition";
import { setActiveTableReferencePayload } from "@/lib/editor/queryEditorTableDrop";
import type { QueryEditorProps } from "../queryEditorTypes";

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
  const onSelectionStateChange = vi.fn();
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
        onSelectionStateChange,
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
  return { editor: editor.value!, props, view, host, settingsStore, connectionStore, onExecute, onExecuteInNewResultTab, onSelectionStateChange, onClickTable, unmount };
}

async function switchAwayAndBack({ props, onSelectionStateChange }: Awaited<ReturnType<typeof mountEditor>>) {
  const { tabId, modelValue } = props;
  const store = useQueryStore();
  const id = store.createTab("conn", "db", "source");
  const tab = store.tabs.find((item) => item.id === id)!;
  if (props.initialSelection) store.updateEditorSelection(id, props.initialSelection);
  window.dispatchEvent(new CustomEvent("dbx:before-tab-switch", { detail: { fromTabId: tabId } }));
  const [selection, owner] = onSelectionStateChange.mock.lastCall!;
  expect.soft(owner).toBe(tabId);
  store.updateEditorSelection(id, selection);
  Object.assign(props, { tabId: "split-b", modelValue: "SELECT 99;", initialSelection: undefined });
  await nextTick();
  Object.assign(props, { tabId, modelValue, initialSelection: tab.editorSelection });
  await nextTick();
}

describe("QueryEditor component split integration", () => {
  it.each(["SELECT :skipped;\nSELECT :kept;", "SELECT :kept;\nSELECT :skipped;"])("executes only secondary SQL after restoring a zero main caret in %s", async (modelValue) => {
    const original = await mountEditor({ modelValue });
    const store = useQueryStore();
    const tabId = store.createTab("conn", "db", "reopen", "query", undefined, modelValue);
    const start = modelValue.indexOf("SELECT :kept;");
    original.view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.range(start + "SELECT :kept;".length, start)], 0) });
    window.dispatchEvent(new CustomEvent("dbx:before-tab-switch", { detail: { fromTabId: original.props.tabId } }));
    store.updateEditorSelection(tabId, original.onSelectionStateChange.mock.lastCall![0]);
    const saved = JSON.stringify(serializeOpenTabs(store.tabs));
    original.unmount();
    const restored = restoreOpenTabsPayload({ tabs: JSON.parse(saved) }).tabs.find((tab) => tab.id === tabId)!;
    const { view, onExecute } = await mountEditor({ tabId, modelValue: restored.sql, initialSelection: restored.editorSelection });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "x", code: "KeyX", altKey: true, bubbles: true, cancelable: true }));
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cursorPos: 0, executionScope: "selection", selectedSql: "SELECT :kept;" }));
  });

  it("restores Find as navigation when a saved file loads after the empty editor mounts", async () => {
    const sql = "SELECT 1;\nSELECT 2;";
    const position = createSavedSqlEditorPosition({ savedSqlId: "find", sql, selection: { anchor: 7, head: 8, automaticSearch: true } });
    __resetSavedSqlEditorPositionsForTests([JSON.parse(JSON.stringify(position))]);
    cleanups.push(() => __resetSavedSqlEditorPositionsForTests());
    const { props, editor, view } = await mountEditor({ modelValue: "" });
    Object.assign(props, { modelValue: sql, initialSelection: restoreSavedSqlEditorPosition("find", sql).selection });
    await nextTick();
    expect(view.state.selection.main).toMatchObject({ from: 7, to: 8 });
    expect(editor.captureExecutionSnapshot()).toBeUndefined();
    view.dispatch({ selection: view.state.selection, userEvent: "select.pointer" });
    expect(editor.captureExecutionSnapshot()?.selectedSql).toBe("1");
  });

  it("restores secondary ranges and an empty main caret before running the script shortcut", async () => {
    const modelValue = "SELECT :one;\nSELECT :skipped;\nSELECT :two;";
    const caret = modelValue.indexOf(":skipped");
    const mounted = await mountEditor({ modelValue, initialSelection: { anchor: caret, head: caret } });
    const { view, onExecute } = mounted;
    const selection = EditorSelection.create([EditorSelection.range(0, 12), EditorSelection.cursor(caret), EditorSelection.range(modelValue.length, modelValue.lastIndexOf("SELECT"))], 1);
    view.dispatch({ selection });
    await switchAwayAndBack(mounted);
    expect(view.state.selection.toJSON()).toEqual(selection.toJSON());
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "x", code: "KeyX", altKey: true, bubbles: true, cancelable: true }));
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedSql: "SELECT :one;\nSELECT :two;", executionScope: "selection", cursorPos: caret, disjointSelection: true }));
  });

  it("keeps Find navigation separate from manually reselecting the same text after switching tabs", async () => {
    const mounted = await mountEditor({ initialSelection: { anchor: 7, head: 8 } });
    const { editor, view, onExecute, props } = mounted;
    view.dispatch({ selection: { anchor: 0 }, effects: setSearchQuery.of(new SearchQuery({ search: "1" })) });
    expect(findNext(view)).toBe(true);
    await switchAwayAndBack(mounted);
    expect(view.state.selection.main).toMatchObject({ from: 7, to: 8 });
    expect(editor.captureExecutionSnapshot()).toBeUndefined();
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "x", code: "KeyX", altKey: true, bubbles: true, cancelable: true }));
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedSql: props.modelValue, executionScope: "all" }));
    view.dispatch({ selection: view.state.selection, userEvent: "select.pointer" });
    await switchAwayAndBack(mounted);
    expect(editor.captureExecutionSnapshot()?.selectedSql).toBe("1");
  });

  it("only advertises the script shortcut for Execute All when every range is empty", async () => {
    const { host, view, settingsStore } = await mountEditor();
    settingsStore.editorSettings.sidebarMenuLayout = "full";
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    async function openMenu() {
      host.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await nextTick();
      const executeAll = document.querySelector('[data-menu-action="toolbar.executeAllSql"]');
      expect(executeAll).not.toBeNull();
      return executeAll!;
    }
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect((await openMenu()).querySelector("kbd")).not.toBeNull();
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.range(10, 18)], 0) });
    expect((await openMenu()).querySelector("kbd")).toBeNull();
  });

  it.each([
    { from: 12, to: 25, executionScope: "cursor", selectedSql: "SELECT :id" },
    { from: 7, to: 10, executionScope: "selection", selectedSql: ":id" },
  ])("labels a gutter run as $executionScope according to the overlapping range", async ({ from, to, executionScope, selectedSql }) => {
    const { host, view, onExecute, settingsStore } = await mountEditor({ modelValue: "SELECT :id;\nSELECT :other;" });
    settingsStore.editorSettings.showStatementRunButtons = true;
    await vi.waitFor(() => expect(host.querySelector(".cm-run-statement-marker")).not.toBeNull());
    view.dispatch({ selection: EditorSelection.range(from, to) });
    host.querySelector(".cm-run-statement-marker")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executionScope, selectedSql }));
  });

  it.each(["current", "all"] as const)("keeps selection priority in %s mode and immutable toolbar snapshots", async (executeMode) => {
    const { editor, props, view, settingsStore, onExecute } = await mountEditor();
    settingsStore.editorSettings.executeMode = executeMode;
    view.dispatch({ selection: EditorSelection.range(10, 18) });
    const snapshot = editor.captureExecutionSnapshot();
    expect(snapshot).toEqual({ fullSql: props.modelValue, selectedSql: "SELECT 2", cursorPos: 18, selectionFrom: 10, selectionTo: 18, executionScope: "selection" });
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
    view.dispatch({ selection });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "x", code: "KeyX", altKey: true, bubbles: true, cancelable: true }));
    expect(onExecute).toHaveBeenCalledTimes(3);
    expect(onExecute).toHaveBeenLastCalledWith(snapshot);
    expect(editor.requestExecuteAll()).toBe(true);
    expect(onExecute).toHaveBeenLastCalledWith(expect.objectContaining({ selectedSql: props.modelValue, executionScope: "all" }));
  });

  it.each(["current", "all"] as const)("runs the selection or the entire script with Alt+X in %s mode", async (executeMode) => {
    const { host, view, props, settingsStore, onExecute } = await mountEditor();
    settingsStore.editorSettings.executeMode = executeMode;
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    const executeScript = () => view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "x", code: "KeyX", altKey: true, bubbles: true, cancelable: true }));
    view.dispatch({ selection: EditorSelection.range(10, 18) });
    executeScript();
    expect(onExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedSql: "SELECT 2", selectionFrom: 10, selectionTo: 18, executionScope: "selection" }));
    view.dispatch({ selection: { anchor: 12 } });
    executeScript();
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(onExecute).toHaveBeenLastCalledWith(expect.objectContaining({ selectedSql: props.modelValue, executionScope: "all" }));
    expect(host.querySelector('[role="listbox"]')).toBeNull();
  });

  it.each(["redis", "mongodb", "elasticsearch"] as const)("preserves the non-SQL %s execution path", async (databaseType) => {
    const { editor, props, host, settingsStore, onExecute } = await mountEditor({ databaseType, modelValue: databaseType === "redis" ? "GET key" : "{}" });
    settingsStore.editorSettings.showExecutionTargetPicker = true;
    expect(editor.requestExecute()).toBe(true);
    await nextTick();
    expect(onExecute).toHaveBeenCalledWith({
      fullSql: props.modelValue,
      selectedSql: databaseType === "mongodb" ? "" : props.modelValue,
      cursorPos: 0,
      selectionFrom: 0,
      selectionTo: databaseType === "mongodb" ? 0 : props.modelValue.length,
      executionScope: databaseType === "mongodb" ? undefined : "all",
    });
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(await editor.pasteClipboardAsSqlInCondition()).toBe(false);
  });
});
