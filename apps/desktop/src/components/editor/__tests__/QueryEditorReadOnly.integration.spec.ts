// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { insertNewlineAndIndent, undo } from "@codemirror/commands";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { QueryEditorProps } from "../queryEditorTypes";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

async function mountEditor(readOnly: boolean) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore().editorSettings.showExecutionTargetPicker = false;
  useConnectionStore();
  const props = reactive<QueryEditorProps>({ modelValue: "SELECT 1;", tabId: "source-a", databaseType: "oceanbase-oracle", dialect: "oracle", autoFocus: false, hideExecutionControls: true, readOnly });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({ render: () => h(QueryEditor, { ...props, "onUpdate:modelValue": (value: string) => (props.modelValue = value) }) });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  return { props, view };
}

function expectReadOnly(view: EditorView, readOnly: boolean) {
  expect(view.state.readOnly).toBe(readOnly);
  expect(view.state.facet(EditorView.editable)).toBe(!readOnly);
  expect(view.contentDOM.getAttribute("contenteditable")).toBe(String(!readOnly));
  expect(view.contentDOM.getAttribute("tabindex")).toBe(readOnly ? "0" : null);
}

const mac = /Mac/.test(navigator.platform);
const mod = mac ? { metaKey: true } : { ctrlKey: true };
function keydown(key: string, modifiers: KeyboardEventInit = {}) {
  return document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers }));
}

describe("QueryEditor controlled source editing", () => {
  it("selects the entire read-only DDL with the keyboard without allowing edits", async () => {
    const { props, view } = await mountEditor(true);
    const ddl = "CREATE TABLE users (\n  id INT PRIMARY KEY\n);";
    props.modelValue = ddl;
    await nextTick();
    expectReadOnly(view, true);
    view.focus();
    expect(document.activeElement).toBe(view.contentDOM);
    expect(keydown("a", mod)).toBe(false);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(ddl);
    expect(keydown("L", { shiftKey: true, altKey: true, code: "KeyL" })).toBe(false);
    expect(view.state.doc.toString()).toBe(ddl);
    view.dispatch({ selection: { anchor: 6 } });
    expect(keydown("Tab")).toBe(true);
    expect(keydown("Tab", { shiftKey: true })).toBe(true);
    expect(view.state.doc.toString()).toBe(ddl);
  });

  it("can undo a selection but cannot undo a DDL refresh with the same shortcut", async () => {
    const { props, view } = await mountEditor(true);
    const refreshed = "CREATE TABLE users (id INT);";
    props.modelValue = refreshed;
    await nextTick();
    view.focus();
    keydown("a", mod);
    expect(view.state.selection.main.empty).toBe(false);
    keydown("u", mod);
    expect(view.state.selection.main.empty).toBe(true);
    keydown("u", mod);
    expect(view.state.doc.toString()).toBe(refreshed);
  });

  it("keeps a pending redo intact while the source is read-only", async () => {
    const { props, view } = await mountEditor(false);
    // On macOS toggle-case shares CodeMirror's selection-redo shortcut.
    useSettingsStore().editorSettings.shortcuts.toggleCaseSelection = "";
    await nextTick();
    const redoSelection = () => keydown(mac ? "U" : "u", mac ? { metaKey: true, shiftKey: true, code: "KeyU" } : { altKey: true, code: "KeyU" });
    view.focus();
    const original = view.state.doc.toString();
    view.dispatch({ changes: { from: 0, insert: "-- edited\n" }, userEvent: "input.type" });
    const edited = view.state.doc.toString();
    keydown("u", mod);
    expect(view.state.doc.toString()).toBe(original);
    props.readOnly = true;
    await nextTick();
    view.focus();
    redoSelection();
    expect(view.state.doc.toString()).toBe(original);
    props.readOnly = false;
    await nextTick();
    redoSelection();
    expect(view.state.doc.toString()).toBe(edited);
  });

  it("still indents and unindents selected SQL after returning to edit mode", async () => {
    const { props, view } = await mountEditor(true);
    props.readOnly = false;
    await nextTick();
    view.focus();
    keydown("a", mod);
    const original = view.state.doc.toString();
    expect(keydown("Tab")).toBe(false);
    expect(view.state.doc.toString()).toMatch(/^\s+SELECT 1;/);
    expect(keydown("Tab", { shiftKey: true })).toBe(false);
    expect(view.state.doc.toString()).toBe(original);
  });

  it("applies explicit editing and returns to read-only without replacing the view, draft or undo history", async () => {
    const { props, view } = await mountEditor(true);
    expectReadOnly(view, true);
    expect(insertNewlineAndIndent(view)).toBe(false);
    props.readOnly = false;
    await nextTick();
    expectReadOnly(view, false);
    expect(insertNewlineAndIndent(view)).toBe(true);
    await nextTick();
    const edited = view.state.doc.toString();
    props.readOnly = true;
    await nextTick();
    expectReadOnly(view, true);
    expect(insertNewlineAndIndent(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(edited);
    props.readOnly = false;
    await nextTick();
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT 1;");
  });

  it.each([true, false])("rechecks a cached read-only=%s tab when the active prop does not change", async (cachedReadOnly) => {
    const { props, view } = await mountEditor(cachedReadOnly);
    props.tabId = "source-b";
    props.modelValue = "SELECT 2;";
    await nextTick();
    expect(view.state.doc.toString()).toBe("SELECT 2;");
    props.readOnly = !cachedReadOnly;
    await nextTick();
    expectReadOnly(view, !cachedReadOnly);
    props.tabId = "source-a";
    props.modelValue = "SELECT 3;";
    await nextTick();
    expectReadOnly(view, !cachedReadOnly);
    expect(view.state.doc.toString()).toBe("SELECT 3;");
  });
});
