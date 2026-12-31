// @vitest-environment happy-dom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createApp, h, ref, shallowRef, type App } from "vue";
import { createI18n } from "vue-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import { useQueryEditorTextActions } from "../useQueryEditorTextActions";
import type { QueryEditorProps } from "../queryEditorTypes";

const { readTextFromClipboard, copyToClipboard, toast } = vi.hoisted(() => ({
  readTextFromClipboard: vi.fn(async () => ""),
  copyToClipboard: vi.fn(async () => {}),
  toast: vi.fn(),
}));

vi.mock("@/lib/common/clipboard", () => ({ readTextFromClipboard, copyToClipboard }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast }) }));

let app: App | null = null;
let view: EditorView | null = null;
let actions: ReturnType<typeof useQueryEditorTextActions> | null = null;
let readOnlyRef: { value: boolean };

function setup(doc: string, selection?: { anchor: number; head?: number }): ReturnType<typeof useQueryEditorTextActions> {
  view = new EditorView({ state: EditorState.create({ doc, selection }), parent: document.body });
  const viewRef = shallowRef(view);
  const props = { readOnly: false } as QueryEditorProps;
  readOnlyRef = { value: false };
  const propsProxy = new Proxy(props, {
    get: (target, key) => (key === "readOnly" ? readOnlyRef.value : (target as Record<PropertyKey, unknown>)[key]),
  }) as QueryEditorProps;
  const mountedApp = createApp({
    setup() {
      actions = useQueryEditorTextActions({
        props: propsProxy,
        view: viewRef,
        selectedSql: ref(""),
        settingsStore: {} as never,
        sqlBehaviorDialect: () => "mysql",
        focusEditor: vi.fn(),
        getEditorSelection: () => null,
        toggleLineComment: vi.fn(),
        toggleBlockComment: vi.fn(),
      });
      return () => h("div");
    },
  });
  mountedApp.use(createI18n({ legacy: false, locale: "en", messages: { en } }));
  mountedApp.mount(document.createElement("div"));
  app = mountedApp;
  return actions!;
}

beforeEach(() => {
  readTextFromClipboard.mockReset();
  toast.mockReset();
});

afterEach(() => {
  app?.unmount();
  app = null;
  view?.destroy();
  view = null;
  actions = null;
});

describe("useQueryEditorTextActions clipboard compare", () => {
  it("captures the selection and opens the dialog with the clipboard text", async () => {
    const actions = setup("SELECT a\nFROM t\nWHERE x = 1", { anchor: 9, head: 15 });
    readTextFromClipboard.mockResolvedValue("FROM other");

    await actions.openClipboardCompare();

    expect(actions.clipboardCompareOpen.value).toBe(true);
    expect(actions.clipboardCompareSnapshot.value).toEqual({
      editorText: "FROM t",
      clipboardText: "FROM other",
      selectionOnly: true,
      selection: { from: 9, to: 15 },
      documentText: "SELECT a\nFROM t\nWHERE x = 1",
    });
  });

  it("does not open when the clipboard is empty", async () => {
    const actions = setup("SELECT a");
    readTextFromClipboard.mockResolvedValue("");

    await actions.openClipboardCompare();

    expect(actions.clipboardCompareOpen.value).toBe(false);
    expect(actions.clipboardCompareSnapshot.value).toBeNull();
    expect(toast).toHaveBeenCalledWith(en.editor.clipboardCompare.clipboardEmpty, 3000);
  });

  it("applies the edited text to the captured range and closes the dialog", async () => {
    const actions = setup("SELECT a\nFROM t\nWHERE x = 1", { anchor: 9, head: 15 });
    readTextFromClipboard.mockResolvedValue("FROM other");
    await actions.openClipboardCompare();

    const outcome = actions.applyClipboardCompareResult("FROM edited");

    expect(outcome).toBe("applied");
    expect(actions.clipboardCompareOpen.value).toBe(false);
    expect(view!.state.doc.toString()).toBe("SELECT a\nFROM edited\nWHERE x = 1");
  });

  it("reports stale without touching the document when the editor changed while open", async () => {
    const actions = setup("SELECT a\nFROM t", { anchor: 9, head: 15 });
    readTextFromClipboard.mockResolvedValue("FROM other");
    await actions.openClipboardCompare();
    view!.dispatch({ changes: { from: 0, to: 0, insert: "-- edited\n" } });

    const outcome = actions.applyClipboardCompareResult("FROM edited");

    expect(outcome).toBe("stale");
    expect(actions.clipboardCompareOpen.value).toBe(true);
    expect(view!.state.doc.toString()).toBe("-- edited\nSELECT a\nFROM t");
  });

  it("reports read-only when the query editor is read-only", async () => {
    const actions = setup("SELECT a");
    readTextFromClipboard.mockResolvedValue("SELECT b");
    await actions.openClipboardCompare();
    readOnlyRef.value = true;

    const outcome = actions.applyClipboardCompareResult("SELECT c");

    expect(outcome).toBe("read-only");
    expect(actions.clipboardCompareOpen.value).toBe(true);
    expect(view!.state.doc.toString()).toBe("SELECT a");
  });

  it("refreshes the editor side against the current document and keeps the clipboard side", async () => {
    const actions = setup("SELECT a");
    readTextFromClipboard.mockResolvedValue("SELECT b");
    await actions.openClipboardCompare();
    readTextFromClipboard.mockResolvedValue("should not be read again");
    view!.dispatch({ changes: { from: 0, to: 0, insert: "-- new\n" } });

    actions.refreshClipboardCompareSnapshot();

    expect(actions.clipboardCompareSnapshot.value?.editorText).toBe("-- new\nSELECT a");
    expect(actions.clipboardCompareSnapshot.value?.clipboardText).toBe("SELECT b");

    // After refreshing, applying against the refreshed snapshot succeeds and writes only the compared text.
    expect(actions.applyClipboardCompareResult("SELECT edited")).toBe("applied");
    expect(view!.state.doc.toString()).toBe("SELECT edited");
  });
});
