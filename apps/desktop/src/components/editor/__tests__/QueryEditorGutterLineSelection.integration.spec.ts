// @vitest-environment happy-dom

import { EditorView } from "@codemirror/view";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, type App } from "vue";
import { createI18n } from "vue-i18n";
import QueryEditor from "../QueryEditor.vue";
import type { QueryEditorProps } from "../queryEditorTypes";
import { useSettingsStore } from "@/stores/settingsStore";

let app: App | undefined;
let host: HTMLElement | undefined;
const blockSynchronousSelectionChange = (event: Event) => event.stopImmediatePropagation();

beforeEach(() => {
  // happy-dom fires selectionchange synchronously during CodeMirror's DOM update.
  document.addEventListener("selectionchange", blockSynchronousSelectionChange, true);
});

afterEach(() => {
  document.removeEventListener("selectionchange", blockSynchronousSelectionChange, true);
  app?.unmount();
  host?.remove();
  app = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

async function mountLineNumberEditor(sql: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore(pinia);
  settings.editorSettings.showLineNumbers = true;
  settings.editorSettings.wordWrap = false;

  const props: QueryEditorProps = {
    modelValue: sql,
    tabId: "gutter-line-selection-test",
    databaseType: "mysql",
    dialect: "mysql",
    autoFocus: false,
  };

  host = document.createElement("div");
  document.body.append(host);
  app = createApp({
    render: () => h(QueryEditor, { ...props }),
  });
  app.use(pinia);
  app.use(
    createI18n({
      legacy: false,
      locale: "en",
      messages: { en: {} },
      missingWarn: false,
      fallbackWarn: false,
    }),
  );
  app.mount(host);

  return await vi.waitFor(
    () => {
      const el = host!.querySelector<HTMLElement>(".cm-editor");
      expect(el).not.toBeNull();
      return EditorView.findFromDOM(el!)!;
    },
    { timeout: 5000 },
  );
}

describe("QueryEditor gutter line selection", () => {
  it("selects the clicked line without requesting scrollIntoView for the line end", async () => {
    const longLine = `select ${"col_".repeat(200)} from ZJ_SYN_MON_CONFIG order by latest_date;`;
    const sql = ["select 1;", "select 2;", "select 3;", "select 4;", "select 5;", longLine, "select 7;"].join("\n");
    const view = await mountLineNumberEditor(sql);
    const targetLine = view.state.doc.line(6);
    const gutterElement = view.dom.querySelector<HTMLElement>(".cm-lineNumbers .cm-gutterElement");
    expect(gutterElement).not.toBeNull();
    // happy-dom has zero-sized rectangles, so pin the hit-tested gutter line to line 6.
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.state.doc.line(targetLine.number));
    const dispatchSpy = vi.spyOn(view, "dispatch");

    gutterElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));

    expect(view.state.selection.main.anchor).toBe(targetLine.from);
    expect(view.state.selection.main.head).toBe(targetLine.to);
    const selectionSpec = dispatchSpy.mock.calls.map(([spec]) => spec).find((spec) => typeof spec === "object" && spec !== null && "selection" in spec);
    expect(selectionSpec).toBeDefined();
    expect("scrollIntoView" in selectionSpec! ? selectionSpec.scrollIntoView : false).toBe(false);
  });

  it("leaves non-left-button gutter clicks unhandled", async () => {
    const sql = ["select 1;", "select 2;", "select 3;"].join("\n");
    const view = await mountLineNumberEditor(sql);
    const initialSelection = view.state.selection.main;
    const gutterElement = view.dom.querySelector<HTMLElement>(".cm-lineNumbers .cm-gutterElement")!;
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.state.doc.line(2));

    gutterElement.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 }));

    expect(view.state.selection.main.from).toBe(initialSelection.from);
    expect(view.state.selection.main.to).toBe(initialSelection.to);
  });
});
