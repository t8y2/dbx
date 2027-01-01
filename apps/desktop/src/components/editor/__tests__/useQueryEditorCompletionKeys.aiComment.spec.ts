// @vitest-environment happy-dom

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryEditorCodeMirrorRuntime } from "../queryEditorCodeMirrorRuntime";
import { useQueryEditorCompletionKeys } from "../useQueryEditorCompletionKeys";
import type { QueryEditorProps } from "../queryEditorTypes";

type Options = Parameters<typeof useQueryEditorCompletionKeys>[0];

const cleanups: Array<() => void> = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createHarness(onAiCommentEnter: (view: EditorView) => boolean) {
  const props = reactive<QueryEditorProps>({ modelValue: "abc", databaseType: "postgres" });
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({ parent: host, state: EditorState.create({ doc: props.modelValue, selection: { anchor: props.modelValue.length } }) });
  const runtime = createQueryEditorCodeMirrorRuntime();
  const status = vi.fn<NonNullable<typeof runtime.codeMirrorCompletionStatus>>(() => null);
  const newline = vi.fn((currentView: EditorView) => {
    currentView.dispatch(currentView.state.replaceSelection("\n"));
    return true;
  });
  Object.assign(runtime, {
    codeMirrorCompletionStatus: status,
    codeMirrorAcceptCompletion: vi.fn(() => false),
    codeMirrorNextSnippetField: vi.fn(() => false),
    codeMirrorIndentMore: vi.fn(() => true),
    codeMirrorCloseCompletion: vi.fn(() => false),
    codeMirrorSelectedCompletionIndex: vi.fn(() => null),
    codeMirrorSelectFirstCompletion: vi.fn(() => false),
    codeMirrorInsertNewlineKeepIndent: newline,
  });
  const settingsStore = reactive({
    editorSettings: {
      sqlFormatter: { useTabs: false, tabWidth: 2, keywordCase: "upper" as const, autoCaseKeywordsOnSpace: false },
      shortcuts: { acceptCompletion: "Tab" },
      selectFirstCompletionOnOpen: false,
      sqlServerSpaceConfirmsCompletion: true,
      snippetTriggerKey: "tab" as const,
    },
  });
  const keys = useQueryEditorCompletionKeys({
    props,
    settingsStore: settingsStore as Options["settingsStore"],
    runtime,
    completion: { suppressAutoStartUntil: 0 },
    batchSelection: { applySelectedBatchColumnSelection: vi.fn(() => false) },
    isEditorComposing: vi.fn(() => false),
    onAiCommentEnter,
    retryDelayMs: 5,
    tabMaxWaitMs: 40,
    enterMaxWaitMs: 20,
  });
  cleanups.push(() => {
    keys.clearPendingCompletionEnter();
    keys.clearPendingCompletionTab();
    view.destroy();
    host.remove();
  });
  return { view, status, settingsStore, newline, keys };
}

describe("QueryEditor completion keys with AI comment hook", () => {
  it("Enter 重试过期时先尝试 AI 注释触发", async () => {
    const aiTrigger = vi.fn(() => true);
    const { view, status, settingsStore, newline, keys } = createHarness(aiTrigger);
    status.mockReturnValue("active");
    settingsStore.editorSettings.selectFirstCompletionOnOpen = true;
    expect(keys.handleEnter(view)).toBe(true);
    expect(newline).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25);
    expect(aiTrigger).toHaveBeenCalledOnce();
    expect(aiTrigger).toHaveBeenCalledWith(view);
    expect(newline).not.toHaveBeenCalled();
  });

  it("AI 注释触发未消费时 Enter 重试过期仍回退换行", async () => {
    const aiTrigger = vi.fn(() => false);
    const { view, status, settingsStore, newline, keys } = createHarness(aiTrigger);
    status.mockReturnValue("active");
    settingsStore.editorSettings.selectFirstCompletionOnOpen = true;
    expect(keys.handleEnter(view)).toBe(true);
    await vi.advanceTimersByTimeAsync(25);
    expect(aiTrigger).toHaveBeenCalledOnce();
    expect(newline).toHaveBeenCalledOnce();
    expect(view.state.doc.toString()).toBe("abc\n");
  });
});
