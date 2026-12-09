// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import type { QueryEditorProps } from "../queryEditorTypes";
import { useSettingsStore } from "@/stores/settingsStore";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

async function mountEditor(overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settings = useSettingsStore();
  settings.editorSettings.completionTriggerMode = "manual";
  const props = reactive<QueryEditorProps>({ modelValue: "S", connectionId: "line-endings-test", databaseType: "sqlserver", dialect: "sqlserver", autoFocus: false, ...overrides });
  const editor = shallowRef<InstanceType<typeof QueryEditor>>();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(QueryEditor, {
        ...props,
        ref: editor,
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
  return { editor: editor.value!, view, props, host, settings };
}

describe("QueryEditor line ending preservation (#16230)", () => {
  function replaceOne(view: EditorView, from: string, insert: string) {
    const at = view.state.doc.toString().indexOf(from);
    expect(at).toBeGreaterThanOrEqual(0);
    view.dispatch({ changes: { from: at, to: at + from.length, insert }, userEvent: "input.type" });
  }

  it("restores the tab's CRLF style in the model while the document stays LF", async () => {
    const crlfSql = "CREATE PROCEDURE dbo.p1\r\nAS\r\nBEGIN\r\n  SELECT 1;\r\nEND";
    const { view, props } = await mountEditor({ modelValue: crlfSql });
    expect(view.state.doc.toString()).toBe(crlfSql.replace(/\r\n/g, "\n"));

    replaceOne(view, "SELECT 1", "SELECT 2");
    await nextTick();
    expect(props.modelValue.includes("\r\n")).toBe(true);
    expect(props.modelValue).toBe(view.state.doc.toString().replace(/\n/g, "\r\n"));

    // The parent stores the emitted CRLF text back into the model; that echo must
    // not be dispatched into the document again.
    await nextTick();
    expect(view.state.doc.toString().includes("\r")).toBe(false);
    expect(props.modelValue).toBe("CREATE PROCEDURE dbo.p1\r\nAS\r\nBEGIN\r\n  SELECT 2;\r\nEND");
  });

  it("keeps LF documents untouched", async () => {
    const lfSql = "CREATE PROCEDURE dbo.p1\nAS\nBEGIN\n  SELECT 1;\nEND";
    const { view, props } = await mountEditor({ modelValue: lfSql });
    replaceOne(view, "SELECT 1", "SELECT 2");
    await nextTick();
    expect(props.modelValue).toBe(view.state.doc.toString());
    expect(props.modelValue.includes("\r")).toBe(false);
    expect(props.modelValue).toBe("CREATE PROCEDURE dbo.p1\nAS\nBEGIN\n  SELECT 2;\nEND");
  });
});
