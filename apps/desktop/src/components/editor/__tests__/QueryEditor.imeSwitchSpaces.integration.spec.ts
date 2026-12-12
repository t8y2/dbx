// @vitest-environment happy-dom

import { createApp, h, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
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
  const props = reactive<QueryEditorProps>({ modelValue: "", connectionId: "ime-switch-test", databaseType: "mysql", dialect: "mysql", autoFocus: false, ...overrides });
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
  return { editor: editor.value!, view, props, host };
}

function dispatchComposition(view: EditorView, type: "compositionstart" | "compositionupdate" | "compositionend", data = "") {
  const event = Object.assign(new CompositionEvent(type, { bubbles: true, data }), { data });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function typePinyinPreedit(view: EditorView, steps: Array<{ code: string; preedit: string }>) {
  const startFrom = view.state.selection.main.from;
  let rangeEnd = view.state.selection.main.to;
  steps.forEach((step, index) => {
    if (index === 0) {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", code: step.code, keyCode: 229, bubbles: true, cancelable: true }));
      dispatchComposition(view, "compositionstart", "");
    } else {
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", code: step.code, keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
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

describe("QueryEditor Chinese-to-English IME switch syllable space cleanup (#16788)", () => {
  it("compacts uncommitted pinyin syllable spaces in the document and v-model on IME switch", async () => {
    const { view, props } = await mountEditor({ modelValue: "SELECT " });
    view.dispatch({ selection: { anchor: 7 } });

    typePinyinPreedit(view, [
      { code: "KeyS", preedit: "s" },
      { code: "KeyE", preedit: "se" },
      { code: "KeyL", preedit: "se l" },
      { code: "KeyE", preedit: "se le" },
      { code: "KeyC", preedit: "se lec" },
      { code: "KeyT", preedit: "se lect" },
    ]);

    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "CapsLock", code: "CapsLock", bubbles: true, cancelable: true }));
    dispatchComposition(view, "compositionend", "se lect");

    await vi.waitFor(() => {
      expect(view.state.doc.toString()).toBe("SELECT select");
      expect(props.modelValue).toBe("SELECT select");
    });
    expect(view.state.selection.main.head).toBe(13);

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT ");
  });

  it("preserves CJK and Space-confirmed compositions in QueryEditor", async () => {
    const { view, props } = await mountEditor({ modelValue: "" });

    const { startFrom, rangeEnd } = typePinyinPreedit(view, [
      { code: "KeyC", preedit: "c" },
      { code: "KeyE", preedit: "ce" },
      { code: "KeyS", preedit: "ce s" },
      { code: "KeyH", preedit: "ce sh" },
      { code: "KeyI", preedit: "ce shi" },
    ]);

    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", code: "Space", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    view.dispatch({
      changes: { from: startFrom, to: rangeEnd, insert: "测试 a b" },
      selection: { anchor: startFrom + "测试 a b".length },
      userEvent: "input.type.compose",
    });
    dispatchComposition(view, "compositionend", "测试 a b");

    await vi.waitFor(() => {
      expect(view.state.doc.toString()).toBe("测试 a b");
      expect(props.modelValue).toBe("测试 a b");
    });
  });
});
