// @vitest-environment happy-dom

import { createApp, h, nextTick, reactive, shallowRef } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import QueryEditor from "../QueryEditor.vue";
import { readTextFromClipboard } from "@/lib/common/clipboard";
import { LARGE_PASTE_NATIVE_RECOVERY_THRESHOLD } from "@/lib/editor/queryEditorLargePaste";
import { useSettingsStore } from "@/stores/settingsStore";
import { useConnectionStore } from "@/stores/connectionStore";
import type { QueryEditorProps } from "../queryEditorTypes";

vi.mock("@/lib/common/clipboard", () => ({
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
  readTextFromClipboard: vi.fn().mockResolvedValue(""),
}));

// Java 风格：字符串拼接 + 源码层 `\n` 转义
const SOURCE_SQL = '"SELECT * " +\n"FROM users \\n " +\n"WHERE id = 1"';
const RESTORED_SQL = "SELECT * FROM users \n WHERE id = 1";
const PLAIN_SQL = "SELECT * FROM users WHERE id = 1";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

async function mountEditor(overrides: Partial<QueryEditorProps> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const settingsStore = useSettingsStore();
  useConnectionStore();
  const props = reactive<QueryEditorProps>({ modelValue: "", tabId: "source-paste", databaseType: "mysql", dialect: "mysql", autoFocus: false, ...overrides });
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
  return { view, props, settingsStore };
}

/** 构造带纯文本剪贴板内容的 paste 事件（happy-dom 没有 ClipboardEvent 实现） */
function pasteEvent(text: string): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? text : "") } });
  return event;
}

async function pasteInto(view: EditorView, text: string): Promise<Event> {
  const event = pasteEvent(text);
  view.contentDOM.dispatchEvent(event);
  await nextTick();
  return event;
}

describe("QueryEditor source-code SQL paste", () => {
  it("restores concatenated source SQL when the setting is enabled", async () => {
    const { view, settingsStore } = await mountEditor();
    expect(settingsStore.editorSettings.restoreSqlFromSourcePasteEnabled).toBe(true);

    await pasteInto(view, SOURCE_SQL);
    expect(view.state.doc.toString()).toBe(RESTORED_SQL);
  });

  it("claims the paste event when it restores the SQL", async () => {
    const { view } = await mountEditor();

    // 还原路径自己完成插入并阻止默认粘贴，保证只写入一次
    const event = await pasteInto(view, SOURCE_SQL);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe(RESTORED_SQL);
  });

  it("keeps the pasted text untouched when the setting is disabled", async () => {
    const { view, settingsStore } = await mountEditor();
    settingsStore.editorSettings.restoreSqlFromSourcePasteEnabled = false;

    await pasteInto(view, SOURCE_SQL);
    expect(view.state.doc.toString()).not.toBe(RESTORED_SQL);
  });

  it("keeps the pasted text untouched when the editor is read-only", async () => {
    const { view } = await mountEditor({ readOnly: true });

    await pasteInto(view, SOURCE_SQL);
    expect(view.state.doc.toString()).toBe("");
  });

  it("replaces the current selection with the restored SQL as one undoable edit", async () => {
    const { view } = await mountEditor({ modelValue: "SELECT 0" });
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });

    await pasteInto(view, SOURCE_SQL);
    expect(view.state.doc.toString()).toBe(RESTORED_SQL);
  });

  it("leaves plain SQL paste to the default editor behavior", async () => {
    const { view } = await mountEditor();

    await pasteInto(view, PLAIN_SQL);
    expect(view.state.doc.toString()).not.toBe(RESTORED_SQL);
  });

  // happy-dom has no layout. Model a 240px viewport with room to scroll the last line to the top.
  function mockPastedHeight(view: EditorView, textHeight: number) {
    vi.spyOn(view.scrollDOM, "clientHeight", "get").mockReturnValue(240);
    vi.spyOn(view, "contentHeight", "get").mockReturnValue(textHeight + 220);
    vi.spyOn(view, "documentPadding", "get").mockReturnValue({ top: 0, bottom: 220 });
  }

  it.each([false, true])("shows both rows after pasting over a scrolled script (restoring viewport: %s)", async (restoring) => {
    const { view } = await mountEditor({ modelValue: "SELECT 0;\n".repeat(46), initialViewport: restoring ? { scrollTop: 600, scrollLeft: 0 } : undefined });
    mockPastedHeight(view, 40);
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    view.scrollDOM.scrollTop = 600;

    const sql = "SELECT 1;\nSELECT 2;";
    await pasteInto(view, sql);
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

    expect(view.state.doc.toString()).toBe(sql);
    expect(view.state.selection.main.head).toBe(sql.length);
    expect(view.scrollDOM.scrollTop).toBe(0);
  });

  it.each(["whole document", "partial selection", "moved caret"])("handles a native paste suffix arriving before layout (%s)", async (scenario) => {
    const original = "SELECT 0;\n".repeat(46);
    const { view } = await mountEditor({ modelValue: original, forceWordWrap: false });
    mockPastedHeight(view, 60);
    const from = scenario === "partial selection" ? original.indexOf("\n") + 1 : 0;
    view.dispatch({ selection: { anchor: from, head: original.length } });
    view.scrollDOM.scrollTop = 160;

    vi.stubGlobal("__TAURI__", {});
    const prefix = "SELECT '" + "x".repeat(LARGE_PASTE_NATIVE_RECOVERY_THRESHOLD) + "';\nSELECT 2";
    vi.mocked(readTextFromClipboard).mockResolvedValueOnce(prefix + ";");
    const paste = pasteInto(view, prefix);
    if (scenario === "moved caret") view.dispatch({ selection: { anchor: 1 } });
    await paste;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

    const expected = original.slice(0, from) + prefix + ";";
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.selection.main.head).toBe(scenario === "moved caret" ? 1 : expected.length);
    expect(view.scrollDOM.scrollTop).toBe(scenario === "whole document" ? 0 : 160);
    if (scenario !== "moved caret") {
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(original);
    }
  });

  it("does not rewind a replacement that wraps beyond the viewport", async () => {
    const { view } = await mountEditor({ modelValue: "SELECT 0;\n".repeat(46), forceWordWrap: true });
    mockPastedHeight(view, 400);
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    view.scrollDOM.scrollTop = 160;

    await pasteInto(view, "SELECT " + "1 + ".repeat(300) + "1;\nSELECT 2;");
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

    expect(view.scrollDOM.scrollTop).toBe(160);
  });
});
