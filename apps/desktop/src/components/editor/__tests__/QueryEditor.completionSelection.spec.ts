// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";

import { EditorView } from "@codemirror/view";

import { selectedCompletionIndex, startCompletion } from "@codemirror/autocomplete";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { setActiveTableReferencePayload } from "@/lib/editor/queryEditorTableDrop";
import type { QueryEditorProps } from "../queryEditorTypes";

vi.mock("@/lib/common/clipboard", () => ({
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

describe("QueryEditor component split integration", () => {
  it.each(["Enter", "ArrowDown", "Tab"])("distinguishes automatic highlighting from an explicit choice with %s", async (key) => {
    const { view, settingsStore } = await mountEditor({ modelValue: "SEL", initialSelection: { anchor: 3, head: 3 }, connectionId: "completion-test" });
    settingsStore.editorSettings.completionTriggerMode = "manual";
    settingsStore.editorSettings.selectFirstCompletionOnOpen = true;
    settingsStore.editorSettings.completionEnterMode = "manual";
    await nextTick();
    view.focus();
    expect(startCompletion(view)).toBe(true);
    await vi.waitFor(() => expect(selectedCompletionIndex(view.state)).toBe(0));
    // Wait for CodeMirror's interaction delay before sending navigation keys.
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (key === "ArrowDown") {
      keydown(view.contentDOM, "ArrowDown");
      keydown(view.contentDOM, "ArrowUp");
      expect(selectedCompletionIndex(view.state)).toBe(0);
    }
    keydown(view.contentDOM, key === "Tab" ? "Tab" : "Enter");
    if (key === "Enter") expect(view.state.doc.toString()).toBe("SEL\n");
    else expect(view.state.doc.toString()).toMatch(/^SELECT\b/i);
  });
});
