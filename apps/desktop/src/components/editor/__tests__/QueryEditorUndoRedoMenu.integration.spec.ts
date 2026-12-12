// @vitest-environment happy-dom

import { createApp, h, reactive } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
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

async function mountEditor(modelValue: string, overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  useConnectionStore();
  settingsStore.editorSettings.sidebarMenuLayout = "full";
  const props = reactive<QueryEditorProps>({ modelValue, tabId: "undo-redo-menu", databaseType: "mysql", dialect: "mysql", autoFocus: false, ...overrides });
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        "onUpdate:modelValue": (value: string) => {
          props.modelValue = value;
        },
      }),
  });
  app.use(pinia);
  app.use(createI18n({ legacy: false, locale: "en", messages: { en: {} }, missingWarn: false, fallbackWarn: false }));
  app.mount(host);
  cleanups.push(() => {
    app.unmount();
    host.remove();
  });
  await vi.waitFor(() => expect(host.querySelector(".cm-editor")).not.toBeNull(), { timeout: 5000 });
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  // happy-dom has no layout, so the click position resolves to the caret.
  vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(null);
  return { view };
}

async function openMenuButton(label: string): Promise<HTMLButtonElement> {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector("[data-dbx-context-menu]")).toBeNull());
  document.querySelector("[data-query-editor-root]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  return vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLButtonElement>("[data-dbx-context-menu] button")].find((b) => b.textContent?.includes(label));
    expect(found).toBeDefined();
    return found!;
  });
}

describe("QueryEditor context menu undo / redo", () => {
  it("steps back and forward through an edit, disabling each entry when its history is empty", async () => {
    const { view } = await mountEditor("SELECT 1;");
    expect((await openMenuButton("settings.shortcutUndo")).disabled).toBe(true);
    expect((await openMenuButton("settings.shortcutRedo")).disabled).toBe(true);

    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "SELECT 2;" }, userEvent: "input" });
    (await openMenuButton("settings.shortcutUndo")).click();
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("SELECT 1;"));
    expect((await openMenuButton("settings.shortcutUndo")).disabled).toBe(true);

    (await openMenuButton("settings.shortcutRedo")).click();
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("SELECT 2;"));
    expect((await openMenuButton("settings.shortcutRedo")).disabled).toBe(true);
  });

  it("keeps both entries disabled in a read-only editor", async () => {
    const { view } = await mountEditor("SELECT 1;", { readOnly: true });
    // A programmatic change still lands in the history of a read-only editor.
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "SELECT 2;" }, userEvent: "input" });
    expect((await openMenuButton("settings.shortcutUndo")).disabled).toBe(true);
    expect((await openMenuButton("settings.shortcutRedo")).disabled).toBe(true);
  });
});
