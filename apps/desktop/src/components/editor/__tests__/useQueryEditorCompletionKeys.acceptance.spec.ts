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

function createHarness(overrides: Partial<QueryEditorProps> = {}) {
  const props = reactive<QueryEditorProps>({ modelValue: "abc", databaseType: "postgres", ...overrides });
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView({ parent: host, state: EditorState.create({ doc: props.modelValue, selection: { anchor: props.modelValue.length }, extensions: [EditorState.allowMultipleSelections.of(true)] }) });
  const runtime = createQueryEditorCodeMirrorRuntime();
  const status = vi.fn<NonNullable<typeof runtime.codeMirrorCompletionStatus>>(() => null);
  const accept = vi.fn(() => false);
  const snippet = vi.fn(() => false);
  const indent = vi.fn(() => true);
  const composing = vi.fn(() => false);
  const batch = vi.fn(() => false);
  const newline = vi.fn((currentView: EditorView) => {
    currentView.dispatch(currentView.state.replaceSelection("\n"));
    return true;
  });
  Object.assign(runtime, {
    codeMirrorCompletionStatus: status,
    codeMirrorAcceptCompletion: accept,
    codeMirrorNextSnippetField: snippet,
    codeMirrorIndentMore: indent,
    codeMirrorCloseCompletion: vi.fn(() => false),
    codeMirrorSelectedCompletionIndex: vi.fn(() => null),
    codeMirrorSelectFirstCompletion: vi.fn(() => false),
    codeMirrorInsertNewlineKeepIndent: newline,
  });
  const settings = reactive({
    editorSettings: {
      sqlFormatter: { useTabs: false, tabWidth: 2, keywordCase: "upper" as "upper" | "lower" | "preserve", autoCaseKeywordsOnSpace: false },
      shortcuts: { acceptCompletion: "Tab" },
      selectFirstCompletionOnOpen: false,
      completionEnterMode: "manual" as "manual" | "always" | "newline",
      sqlServerSpaceConfirmsCompletion: true,
      snippetTriggerKey: "tab" as const,
    },
  });
  const completion = { suppressAutoStartUntil: 0, exactSqlSnippet: () => null };
  const keys = useQueryEditorCompletionKeys({ props, settingsStore: settings as Options["settingsStore"], runtime, completion, batchSelection: { applySelectedBatchColumnSelection: batch }, isEditorComposing: composing, retryDelayMs: 5, tabMaxWaitMs: 40, enterMaxWaitMs: 20 });
  cleanups.push(() => {
    keys.clearPendingCompletionEnter();
    keys.clearPendingCompletionTab();
    view.destroy();
    host.remove();
  });
  return { props, view, runtime, status, accept, snippet, indent, composing, batch, newline, settings, completion, keys };
}

describe("QueryEditor completion-key ownership", () => {
  it.each(["manual", "always", "newline"] as const)("confirms explicitly checked columns before applying the %s Enter policy", (mode) => {
    const { keys, view, status, settings, batch, accept, newline } = createHarness();
    settings.editorSettings.completionEnterMode = mode;
    status.mockReturnValue("active");
    batch.mockReturnValue(true);
    expect(keys.handleEnter(view)).toBe(true);
    expect(batch).toHaveBeenCalledWith(view);
    expect(accept).not.toHaveBeenCalled();
    expect(newline).not.toHaveBeenCalled();
  });

  it.each(["active", "pending"] as const)("immediately inserts a newline for %s automatic suggestions", async (state) => {
    const { keys, view, status, runtime, settings, accept } = createHarness();
    settings.editorSettings.selectFirstCompletionOnOpen = true;
    status.mockReturnValue(state);
    runtime.codeMirrorSelectedCompletion = () => ({ label: "SELECT" });
    accept.mockReturnValue(true);
    expect(keys.handleEnter(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("abc\n");
    status.mockReturnValue("active");
    await vi.advanceTimersByTimeAsync(50);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each(["manual", "newline", "edited", "reopened", "replaced"] as const)("checks the current candidate after navigation (%s)", (scenario) => {
    const { keys, view, status, runtime, settings, accept, newline } = createHarness();
    const candidate = { label: "SELECT" };
    status.mockReturnValue("active");
    runtime.codeMirrorSelectedCompletion = () => candidate;
    runtime.codeMirrorMoveCompletionSelection = () => () => true;
    accept.mockReturnValue(true);
    expect(keys.moveCompletionSelection(true)(view)).toBe(true);
    if (scenario === "newline") settings.editorSettings.completionEnterMode = "newline";
    if (scenario === "edited") keys.invalidateCompletionSelection(view, true);
    if (scenario === "reopened") {
      runtime.codeMirrorSelectedCompletion = () => null;
      keys.invalidateCompletionSelection(view, false);
      runtime.codeMirrorSelectedCompletion = () => candidate;
    }
    if (scenario === "replaced") runtime.codeMirrorSelectedCompletion = () => ({ ...candidate });
    expect(keys.handleEnter(view)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(scenario === "manual" ? 1 : 0);
    expect(newline).toHaveBeenCalledTimes(scenario === "manual" ? 0 : 1);
  });
});
