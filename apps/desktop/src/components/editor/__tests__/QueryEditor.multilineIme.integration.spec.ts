// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { QueryEditorProps } from "../queryEditorTypes";

vi.mock("@/lib/common/clipboard", () => ({
  clipboardLineEndings: (text: string) => text,
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
  readTextFromClipboard: vi.fn().mockResolvedValue(""),
}));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

async function mountEditor(overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  useSettingsStore();
  useConnectionStore();
  const props = reactive<QueryEditorProps>({
    modelValue: "",
    tabId: "multiline-ime",
    databaseType: "mysql",
    dialect: "mysql",
    autoFocus: false,
    ...overrides,
  });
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
  return { view, props };
}

function dispatchBeforeInput(
  view: EditorView,
  options: {
    inputType: string;
    data?: string | null;
    cancelable?: boolean;
    isComposing?: boolean;
    targetRanges?: StaticRange[];
  },
) {
  const event = new Event("beforeinput", {
    bubbles: true,
    cancelable: options.cancelable ?? true,
  }) as InputEvent;
  Object.defineProperty(event, "inputType", { value: options.inputType });
  Object.defineProperty(event, "data", { value: options.data ?? null });
  Object.defineProperty(event, "isComposing", { value: options.isComposing ?? false });
  if (options.targetRanges) {
    Object.defineProperty(event, "getTargetRanges", { value: () => options.targetRanges });
  }
  view.contentDOM.dispatchEvent(event);
  return event;
}

function dispatchComposition(view: EditorView, type: "compositionstart" | "compositionupdate" | "compositionend", data = "") {
  const event = new CompositionEvent(type, { bubbles: true, cancelable: type !== "compositionend", data });
  // happy-dom's CompositionEvent constructor ignores `init.data`.
  if (event.data !== data) Object.defineProperty(event, "data", { value: data });
  view.contentDOM.dispatchEvent(event);
  return event;
}

describe("QueryEditor multi-line IME custom phrase input", () => {
  it.each([
    ["CRLF", "SELECT *\r\nFROM users\r\nWHERE status = 'active';"],
    ["LF", "SELECT *\nFROM users\nWHERE status = 'active';"],
    ["CR", "SELECT *\rFROM users\rWHERE status = 'active';"],
  ])("preserves all lines and syncs modelValue when Sogou IME commits a %s phrase whose DOM only lands line 1", async (_label, phrase) => {
    const { view, props } = await mountEditor({ modelValue: "-- query\n" });
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    // Simulate Sogou IME typing abbreviation "sq" and committing a multi-line custom phrase.
    dispatchComposition(view, "compositionstart");
    view.dispatch({
      changes: { from: 9, to: 9, insert: "sq" },
      selection: { anchor: 11 },
      userEvent: "input.type.compose",
    });
    dispatchBeforeInput(view, {
      inputType: "insertCompositionText",
      data: phrase,
      cancelable: false,
      isComposing: true,
    });
    // Browser/WebView2 only mutates the active composition text node with line 1.
    view.dispatch({
      changes: { from: 9, to: 11, insert: "SELECT *" },
      selection: { anchor: 17 },
      userEvent: "input.type.compose",
    });
    dispatchComposition(view, "compositionend", phrase);

    const expected = "-- query\nSELECT *\nFROM users\nWHERE status = 'active';";
    await vi.waitFor(() => {
      expect(view.state.doc.toString()).toBe(expected);
      expect(props.modelValue).toBe(expected);
    });
    expect(view.state.doc.lines).toBe(4);
    expect(view.state.selection.main.head).toBe(expected.length);

    undo(view);
    await nextTick();
    expect(view.state.doc.toString()).toBe("-- query\n");
  });

  it("preserves exact lines without CRLF doubling on macOS WKWebView empty compositionend + insertText", async () => {
    const { view, props } = await mountEditor();

    dispatchComposition(view, "compositionstart");
    view.dispatch({
      changes: { from: 0, to: 0, insert: "sq" },
      selection: { anchor: 2 },
      userEvent: "input.type.compose",
    });
    dispatchComposition(view, "compositionend", "");

    const textNode = view.contentDOM.querySelector(".cm-line")?.firstChild as Node;
    const event = dispatchBeforeInput(view, {
      inputType: "insertText",
      data: "SELECT id\r\nFROM orders\r\nLIMIT 10;",
      cancelable: true,
      targetRanges: [
        {
          startContainer: textNode,
          startOffset: 0,
          endContainer: textNode,
          endOffset: 2,
          collapsed: false,
        } as StaticRange,
      ],
    });

    const expected = "SELECT id\nFROM orders\nLIMIT 10;";
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(view.state.doc.toString()).toBe(expected);
      expect(props.modelValue).toBe(expected);
    });
    expect(view.state.doc.lines).toBe(3);
  });

  it("ignores multi-line IME insertion when QueryEditor is read-only", async () => {
    const { view, props } = await mountEditor({ modelValue: "SELECT 1;", readOnly: true });

    const event = dispatchBeforeInput(view, {
      inputType: "insertText",
      data: "line1\r\nline2",
      cancelable: true,
    });
    await nextTick();

    expect(event.defaultPrevented).toBe(false);
    expect(view.state.doc.toString()).toBe("SELECT 1;");
    expect(props.modelValue).toBe("SELECT 1;");
  });
});
