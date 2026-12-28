import { readFileSync } from "node:fs";
import ts from "typescript";
import type { EditorView } from "@codemirror/view";
import { createCapsLockShiftShortcutHandler, needsCapsLockGuard } from "@/lib/editor/capsLockShiftShortcut";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acceptSelectedCompletionWithRetry, acceptSelectedOrFirstCompletion } from "@/lib/editor/queryEditorCompletionAcceptance";
import { createQueryEditorEscapeHandler } from "@/lib/editor/queryEditorEscape";
import { DEFAULT_SHORTCUT_SETTINGS, normalizeShortcutSettings, shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";
import { excludedCompletionLabelSet, filterExcludedCompletions } from "@/lib/editor/excludedCompletions";

const queryEditorSource = readFileSync(new URL("../../../components/editor/QueryEditor.vue", import.meta.url), "utf8");

const batchSource = readFileSync(new URL("../../../components/editor/useQueryEditorBatchSelection.ts", import.meta.url), "utf8");

const completionSource = readFileSync(new URL("../../../components/editor/useQueryEditorCompletion.ts", import.meta.url), "utf8");
const completionKeysSource = readFileSync(new URL("../../../components/editor/useQueryEditorCompletionKeys.ts", import.meta.url), "utf8");

function extractFunction(name: string): string {
  const source = [queryEditorSource, completionSource, batchSource, completionKeysSource].find((candidate) => candidate.includes(`function ${name}(`)) ?? "";
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Missing QueryEditor function: ${name}`);
  const bodyStart = source.indexOf("{", start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index++) {
    const character = source[index];
    if (character === "{") depth++;
    if (character === "}" && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`Unterminated QueryEditor function: ${name}`);
}

function extractDeclaration(pattern: RegExp, label: string): string {
  const match = queryEditorSource.match(pattern);
  if (!match) throw new Error(`Missing QueryEditor declaration: ${label}`);
  return match[0];
}

interface MockSelection {
  anchor: number;
  head: number;
  from: number;
  empty: boolean;
}

interface MockState {
  doc: {
    lineAt: (position: number) => { from: number; text: string };
  };
  sliceDoc: (from: number, to: number) => string;
  selection: { main: MockSelection; ranges: MockSelection[] };
  replaceSelection: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
}

interface MockView {
  state: MockState;
  dispatch: ReturnType<typeof vi.fn>;
}

interface TabHarness {
  handleTab: (view: MockView) => boolean;
  handleEnter: (view: MockView) => boolean;
  insertNewlineWithoutCompletion: (view: MockView) => boolean;
  acceptCompletionOrNextSnippetField: (view: MockView) => boolean;
  acceptSqlServerCompletionOnSpace: (view: MockView) => boolean;
  clearPendingCompletionTab: () => void;
  consumeSqlCompletionAutoStartSuppression: () => boolean;
}

function createHarness(options: {
  databaseType?: string;
  completionStatus: (state: MockState) => "active" | "pending" | null;
  selectedCompletion?: (state: MockState) => { type?: string } | null;
  currentCompletions?: (state: MockState) => { type?: string }[];
  acceptCompletion?: (view: MockView) => boolean;
  selectedCompletionIndex?: (state: MockState) => number | null;
  selectFirstCompletion?: (view: MockView) => boolean;
  applySelectedBatchColumnSelection?: (view: MockView) => boolean;
  closeCompletion?: (view: MockView) => boolean;
  insertNewlineKeepIndent?: (view: MockView) => boolean;
  nextSnippetField?: (view: MockView) => boolean;
  indentMore?: (view: MockView) => boolean;
  acceptCompletionShortcut?: string;
  selectFirstCompletionOnOpen?: boolean;
  sqlServerSpaceConfirmsCompletion?: boolean;
  imeComposing?: (view: MockView) => boolean;
}): TabHarness {
  const source = [
    extractDeclaration(/const COMPLETION_REMOTE_LATENCY_BUDGET_MS = \d+;/, "remote completion latency budget"),
    extractDeclaration(/const COMPLETION_DEBOUNCE_DELAY_MS = \d+;/, "completion debounce delay"),
    extractDeclaration(/const COMPLETION_TAB_RETRY_DELAY_MS = \d+;/, "completion retry delay"),
    extractDeclaration(/const COMPLETION_TAB_MAX_WAIT_MS = [^;]+;/, "completion wait timeout"),
    extractDeclaration(/const COMPLETION_ENTER_MAX_WAIT_MS = [^;]+;/, "completion Enter wait timeout"),
    "let pendingCompletionTabTimer: ReturnType<typeof setTimeout> | null = null;",
    "let cancelPendingCompletionEnter: (() => void) | null = null;",
    "let suppressNextSqlCompletionAutoStartUntil = 0;",
    "const completion = { get suppressAutoStartUntil() { return suppressNextSqlCompletionAutoStartUntil; }, set suppressAutoStartUntil(value) { suppressNextSqlCompletionAutoStartUntil = value; } };",
    "const codeMirrorRuntime = { codeMirrorCompletionStatus, codeMirrorSelectedCompletion, codeMirrorCurrentCompletions: typeof codeMirrorCurrentCompletions !== 'undefined' ? codeMirrorCurrentCompletions : undefined, codeMirrorAcceptCompletion, codeMirrorSelectedCompletionIndex, codeMirrorSelectFirstCompletion, codeMirrorCloseCompletion, codeMirrorInsertNewlineKeepIndent, codeMirrorNextSnippetField, codeMirrorIndentMore };",
    extractFunction("editorIndentUnit"),
    extractFunction("handleTab"),
    extractFunction("tabKeyAcceptsCompletion"),
    extractFunction("handleTabWithoutAcceptingCompletion"),
    extractFunction("performNormalTab"),
    "let manualSelection = null;",
    extractFunction("handleEnter"),
    extractFunction("clearPendingCompletionEnter"),
    extractFunction("insertNewlineWithoutCompletion"),
    extractFunction("getTargetCompletion"),
    extractFunction("canAcceptCurrentCompletionOnTab"),
    extractFunction("acceptCompletionOrNextSnippetField"),
    extractFunction("acceptSnippetCompletionOnSpace"),
    extractFunction("acceptSqlServerCompletionOnSpace"),
    extractFunction("handleSpace"),
    extractFunction("clearPendingCompletionTab"),
    extractFunction("waitForCompletionTab"),
    extractFunction("consumeSqlCompletionAutoStartSuppression"),
  ].join("\n");
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const factory = new Function(
    "codeMirrorCompletionStatus",
    "codeMirrorSelectedCompletion",
    "codeMirrorCurrentCompletions",
    "isBatchColumnSelectionCompletionActive",
    "codeMirrorAcceptCompletion",
    "codeMirrorSelectedCompletionIndex",
    "codeMirrorSelectFirstCompletion",
    "acceptSelectedCompletionWithRetry",
    "acceptSelectedOrFirstCompletion",
    "applySelectedBatchColumnSelection",
    "codeMirrorCloseCompletion",
    "codeMirrorInsertNewlineKeepIndent",
    "insertQueryEditorNewline",
    "codeMirrorNextSnippetField",
    "codeMirrorIndentMore",
    "settingsStore",
    "normalizeShortcutSettings",
    "shortcutToCodeMirrorKey",
    "props",
    "isEditorComposing",
    `${javascript}\nreturn { handleTab, handleEnter, insertNewlineWithoutCompletion, acceptCompletionOrNextSnippetField, acceptSqlServerCompletionOnSpace, clearPendingCompletionTab, consumeSqlCompletionAutoStartSuppression };`,
  );
  return factory(
    options.completionStatus,
    options.selectedCompletion ?? (() => ({ type: "column" })),
    options.currentCompletions ?? (() => undefined),
    (status: "active" | "pending" | null) => status === "active",
    options.acceptCompletion ?? (() => false),
    options.selectedCompletionIndex ?? (() => 0),
    options.selectFirstCompletion ?? (() => false),
    acceptSelectedCompletionWithRetry,
    acceptSelectedOrFirstCompletion,
    options.applySelectedBatchColumnSelection ?? (() => false),
    options.closeCompletion ?? (() => false),
    options.insertNewlineKeepIndent ?? (() => false),
    (view: MockView, fallback: ((view: MockView) => boolean) | null | undefined) => fallback?.(view) ?? false,
    options.nextSnippetField ?? (() => false),
    options.indentMore ?? (() => false),
    {
      editorSettings: {
        sqlFormatter: { useTabs: false, tabWidth: 2 },
        shortcuts: { ...DEFAULT_SHORTCUT_SETTINGS, acceptCompletion: options.acceptCompletionShortcut ?? DEFAULT_SHORTCUT_SETTINGS.acceptCompletion },
        selectFirstCompletionOnOpen: options.selectFirstCompletionOnOpen ?? false,
        completionEnterMode: "always",
        sqlServerSpaceConfirmsCompletion: options.sqlServerSpaceConfirmsCompletion ?? true,
      },
    },
    normalizeShortcutSettings,
    shortcutToCodeMirrorKey,
    { databaseType: options.databaseType ?? "mysql" },
    options.imeComposing ?? ((view: MockView) => (view as MockView & { composing?: boolean }).composing === true || (view as MockView & { compositionStarted?: boolean }).compositionStarted === true),
  ) as TabHarness;
}

function createView(text = "SELECT", position = text.length, selectionOverrides: Partial<MockSelection> = {}, additionalRanges: MockSelection[] = []): MockView {
  const selection: MockSelection = { anchor: position, head: position, from: position, empty: true, ...selectionOverrides };
  const state: MockState = {
    doc: {
      lineAt: () => ({ from: 0, text }),
    },
    sliceDoc: (from, to) => text.slice(from, to),
    selection: { main: selection, ranges: [selection, ...additionalRanges] },
    replaceSelection: vi.fn((insert: string) => ({ insert })),
    update: vi.fn((change: unknown, options: unknown) => ({ change, options })),
  };
  return { state, dispatch: vi.fn() };
}

function createMultiLineSelectionView(text = "SELECT 1\nSELECT 2"): MockView {
  return createView(text, 0, { anchor: 0, head: text.length, from: 0, empty: false });
}

function createMixedMultiRangeView(text = "SELECT 1\nSELECT 2"): MockView {
  return createView(text, text.length, {}, [{ anchor: 0, head: 6, from: 0, empty: false }]);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("QueryEditor completion Tab keymap", () => {
  it("closes completion and suppresses its restart for the Enter newline", () => {
    const closeCompletion = vi.fn(() => true);
    let harness: TabHarness;
    const insertNewlineKeepIndent = vi.fn(() => harness.consumeSqlCompletionAutoStartSuppression());
    harness = createHarness({ completionStatus: () => "active", closeCompletion, insertNewlineKeepIndent });
    const view = createView("SELECT * FROM demo WHERE id IN ()", 32);

    expect(harness.insertNewlineWithoutCompletion(view)).toBe(true);
    expect(closeCompletion).toHaveBeenCalledWith(view);
    expect(insertNewlineKeepIndent).toHaveBeenCalledWith(view);
    expect(harness.consumeSqlCompletionAutoStartSuppression()).toBe(false);
  });

  it("accepts the selected completion on Enter in always mode", () => {
    const acceptCompletion = vi.fn(() => true);
    const closeCompletion = vi.fn(() => true);
    const insertNewlineKeepIndent = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", acceptCompletion, closeCompletion, insertNewlineKeepIndent, selectFirstCompletionOnOpen: true });
    const view = createView();

    expect(harness.handleEnter(view)).toBe(true);
    expect(acceptCompletion).toHaveBeenCalledWith(view);
    expect(closeCompletion).not.toHaveBeenCalled();
    expect(insertNewlineKeepIndent).not.toHaveBeenCalled();
  });

  it("lets the IME keep Enter while a composition is active instead of accepting a completion (#8029)", () => {
    const acceptCompletion = vi.fn(() => true);
    const closeCompletion = vi.fn(() => true);
    const insertNewlineKeepIndent = vi.fn(() => true);
    const harness = createHarness({
      completionStatus: () => "active",
      acceptCompletion,
      closeCompletion,
      insertNewlineKeepIndent,
      selectFirstCompletionOnOpen: true,
      imeComposing: () => true,
    });
    const view = createView();

    expect(harness.handleEnter(view)).toBe(false);
    expect(acceptCompletion).not.toHaveBeenCalled();
    expect(closeCompletion).not.toHaveBeenCalled();
    expect(insertNewlineKeepIndent).not.toHaveBeenCalled();
  });

  it("lets the IME keep Tab while a composition is active instead of accepting a completion (#8029)", () => {
    const acceptCompletion = vi.fn(() => true);
    const nextSnippetField = vi.fn(() => true);
    const harness = createHarness({
      completionStatus: () => "active",
      acceptCompletion,
      nextSnippetField,
      imeComposing: () => true,
    });
    const view = createView();

    expect(harness.acceptCompletionOrNextSnippetField(view)).toBe(false);
    expect(acceptCompletion).not.toHaveBeenCalled();
    expect(nextSnippetField).not.toHaveBeenCalled();
  });

  it("does not suppress later completion when Enter cannot insert a newline", () => {
    const harness = createHarness({ completionStatus: () => null, insertNewlineKeepIndent: () => false });

    expect(harness.insertNewlineWithoutCompletion(createView())).toBe(false);
    expect(harness.consumeSqlCompletionAutoStartSuppression()).toBe(false);
  });

  it("does not apply a stale batch selection after the completion popup closes", () => {
    const applySelectedBatchColumnSelection = vi.fn(() => true);
    const insertNewlineKeepIndent = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => null, applySelectedBatchColumnSelection, insertNewlineKeepIndent, acceptCompletionShortcut: "Tab" });
    const view = createView();

    expect(harness.handleEnter(view)).toBe(true);
    expect(harness.handleTab(view)).toBe(true);
    expect(applySelectedBatchColumnSelection).not.toHaveBeenCalled();
    expect(insertNewlineKeepIndent).toHaveBeenCalled();
  });

  it("applies a batch selection only while the completion popup is active", () => {
    const applySelectedBatchColumnSelection = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", applySelectedBatchColumnSelection });

    expect(harness.handleEnter(createView())).toBe(true);
    expect(applySelectedBatchColumnSelection).toHaveBeenCalledOnce();
  });

  it("keeps CodeMirror prefix filtering enabled for SQL completion results", () => {
    const source = [extractFunction("isBatchColumnSelectionAction"), extractFunction("buildCompletionResult")].join("\n");
    const javascript = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const buildCompletionResult = new Function("completionOptionForItem", "filterExcludedCompletions", "excludedCompletionLabelSet", "settingsStore", `const optionIdentities = new WeakMap();\n${javascript}\nreturn buildCompletionResult;`)(
      () => ({ label: "created_at" }),
      filterExcludedCompletions,
      excludedCompletionLabelSet,
      {
        editorSettings: { excludedCompletionItems: [] },
      },
    ) as (items: Array<{ label: string }>, from: number) => { filter?: boolean; options: Array<{ label: string }>; from: number } | null;

    const result = buildCompletionResult([{ label: "created_at" }], 0);

    expect(result).not.toBeNull();
    expect(result).not.toHaveProperty("filter");
  });

  it("keeps ASCII single-character filtering while allowing Han pinyin matches", () => {
    const source = [extractFunction("isBatchColumnSelectionAction"), extractFunction("itemHasHanText"), extractFunction("completionItemsForBypassedFilter"), extractFunction("shouldBypassCompletionFilter"), extractFunction("buildCompletionResult")].join("\n");
    const javascript = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const buildCompletionResult = new Function("completionOptionForItem", "completionMatchRanges", "filterExcludedCompletions", "excludedCompletionLabelSet", "settingsStore", `const optionIdentities = new WeakMap();\n${javascript}\nreturn buildCompletionResult;`)(
      (item: { label: string }) => item,
      () => [],
      filterExcludedCompletions,
      excludedCompletionLabelSet,
      { editorSettings: { excludedCompletionItems: [] } },
    ) as (items: Array<{ label: string }>, from: number, validFor?: RegExp, prefix?: string) => { filter?: boolean; options: Array<{ label: string }> } | null;

    const result = buildCompletionResult([{ label: "amount" }, { label: "memo" }, { label: "明细" }], 0, undefined, "m");

    expect(result?.filter).toBe(false);
    expect(result?.options.map((item) => item.label)).toEqual(["memo", "明细"]);
  });

  it("keeps alias-qualified columns matched by filterText during single-character bypassed filtering", () => {
    const source = [extractFunction("isBatchColumnSelectionAction"), extractFunction("itemHasHanText"), extractFunction("completionItemsForBypassedFilter"), extractFunction("shouldBypassCompletionFilter"), extractFunction("buildCompletionResult")].join("\n");
    const javascript = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const matchesIdentifierSearch = (text: string, prefix: string) => text.toLowerCase().includes(prefix.toLowerCase());
    const buildCompletionResult = new Function("completionOptionForItem", "completionMatchRanges", "matchesIdentifierSearch", "filterExcludedCompletions", "excludedCompletionLabelSet", "settingsStore", `const optionIdentities = new WeakMap();\n${javascript}\nreturn buildCompletionResult;`)(
      (item: { label: string }) => item,
      () => [],
      matchesIdentifierSearch,
      filterExcludedCompletions,
      excludedCompletionLabelSet,
      { editorSettings: { excludedCompletionItems: [] } },
    ) as (items: Array<{ label: string; filterText?: string; detail?: string }>, from: number, validFor?: RegExp, prefix?: string) => { filter?: boolean; options: Array<{ label: string }> } | null;

    const result = buildCompletionResult(
      [
        { label: "t.created_at", filterText: "created_at", detail: "user_detail  [datetime]" },
        { label: "t.user_id", filterText: "user_id", detail: "user_detail  [bigint]" },
        { label: "COUNT", detail: "返回行数" },
      ],
      0,
      undefined,
      "c",
    );

    expect(result?.filter).toBe(false);
    expect(result?.options.map((item) => item.label)).toEqual(["t.created_at", "COUNT"]);
  });

  it("bypasses CodeMirror filtering for Han substring matches", () => {
    const javascript = ts.transpileModule([extractFunction("itemHasHanText"), extractFunction("shouldBypassCompletionFilter")].join("\n"), {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const matchesIdentifierSearch = (text: string, prefix: string) => text.toLowerCase().includes(prefix.toLowerCase());
    const shouldBypassCompletionFilter = new Function("matchesIdentifierSearch", `${javascript}\nreturn shouldBypassCompletionFilter;`)(matchesIdentifierSearch) as (prefix: string, items: Array<{ label: string; filterText?: string; detail?: string }>) => boolean;

    expect(shouldBypassCompletionFilter("金", [{ label: "总租金" }])).toBe(true);
    expect(shouldBypassCompletionFilter("m", [{ label: "amount" }, { label: "memo" }])).toBe(false);
    expect(shouldBypassCompletionFilter("a", [{ label: "t.amount", filterText: "amount", detail: "orders  [decimal]" }])).toBe(false);
  });

  it("keeps normal Tab indentation when completion is inactive", () => {
    const harness = createHarness({ completionStatus: () => null });
    const view = createView();

    expect(harness.handleTab(view)).toBe(true);
    expect(view.state.replaceSelection).toHaveBeenCalledWith("  ");
    expect(view.dispatch).toHaveBeenCalledOnce();
  });

  it("keeps snippet-field navigation when no completion is open", () => {
    const nextSnippetField = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => null, nextSnippetField });
    const view = createView();

    expect(harness.handleTab(view)).toBe(true);
    expect(nextSnippetField).toHaveBeenCalledWith(view);
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it.each(["Tab", "Enter"])("advances the snippet after Escape dismisses completion with %s acceptance", (acceptCompletionShortcut) => {
    let status: "active" | null = "active";
    const nextSnippetField = vi.fn(() => true);
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => status, nextSnippetField, acceptCompletion, acceptCompletionShortcut });
    const closeCompletion = vi.fn(() => {
      status = null;
      return true;
    });
    const escape = createQueryEditorEscapeHandler({
      clearBatchSelection: vi.fn(),
      cancelPendingAcceptance: harness.clearPendingCompletionTab,
      closeSearch: () => false,
      closeCompletion,
    });
    const view = createView();

    expect(escape(view as unknown as Parameters<typeof escape>[0])).toBe(true);
    expect(harness.handleTab(view)).toBe(true);
    expect(nextSnippetField).toHaveBeenCalledWith(view);
    expect(acceptCompletion).not.toHaveBeenCalled();
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it("cancels a queued Tab on Escape without advancing until the next explicit Tab", async () => {
    vi.useFakeTimers();
    let status: "pending" | null = "pending";
    const nextSnippetField = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => status, nextSnippetField });
    const escape = createQueryEditorEscapeHandler({
      clearBatchSelection: vi.fn(),
      cancelPendingAcceptance: harness.clearPendingCompletionTab,
      closeSearch: () => false,
      closeCompletion: () => {
        status = null;
        return true;
      },
    });
    const view = createView();
    expect(harness.handleTab(view)).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    expect(escape(view as unknown as Parameters<typeof escape>[0])).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(nextSnippetField).not.toHaveBeenCalled();
    expect(view.dispatch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    expect(harness.handleTab(view)).toBe(true);
    expect(nextSnippetField).toHaveBeenCalledOnce();
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it("waits for pending completion before advancing a snippet field", async () => {
    vi.useFakeTimers();
    let status: "active" | "pending" | null = "pending";
    const acceptCompletion = vi.fn(() => true);
    const nextSnippetField = vi.fn(() => true);
    const indentMore = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => status, acceptCompletion, nextSnippetField, indentMore });
    const view = createView();

    expect(harness.acceptCompletionOrNextSnippetField(view)).toBe(true);
    expect(nextSnippetField).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    status = "active";
    await vi.advanceTimersByTimeAsync(16);

    expect(acceptCompletion).toHaveBeenCalledWith(view);
    expect(nextSnippetField).not.toHaveBeenCalled();
    expect(indentMore).not.toHaveBeenCalled();
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it("accepts an already-open completion popup", () => {
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", acceptCompletion });
    const view = createView();

    expect(harness.acceptCompletionOrNextSnippetField(view)).toBe(true);
    expect(acceptCompletion).toHaveBeenCalledWith(view);
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it("waits for an immediate Tab completion that is still pending", async () => {
    vi.useFakeTimers();
    let status: "active" | "pending" | null = "pending";
    const acceptCompletion = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const harness = createHarness({ completionStatus: () => status, acceptCompletion });
    const view = createView();

    expect(harness.acceptCompletionOrNextSnippetField(view)).toBe(true);
    status = "active";
    await vi.advanceTimersByTimeAsync(32);

    expect(acceptCompletion).toHaveBeenCalledTimes(2);
    expect(acceptCompletion).toHaveBeenLastCalledWith(view);
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it("does not accept an open completion popup on Tab when the configured accept-completion shortcut is Enter (dbx#6236)", () => {
    const acceptCompletion = vi.fn(() => true);
    const nextSnippetField = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", acceptCompletion, nextSnippetField, acceptCompletionShortcut: "Enter" });
    const view = createView();

    expect(harness.handleTab(view)).toBe(true);
    expect(acceptCompletion).not.toHaveBeenCalled();
    expect(nextSnippetField).not.toHaveBeenCalled();
    expect(view.state.replaceSelection).toHaveBeenCalledWith("  ");
  });

  it("still accepts an open completion popup on Tab when the configured shortcut is left at its Tab default", () => {
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", acceptCompletion, acceptCompletionShortcut: "Tab" });
    const view = createView();

    expect(harness.handleTab(view)).toBe(true);
    expect(acceptCompletion).toHaveBeenCalledWith(view);
  });

  it("keeps indenting a multi-line selection instead of letting a completion popup hijack Tab (#5419)", () => {
    const acceptCompletion = vi.fn(() => true);
    const indentMore = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", acceptCompletion, indentMore });
    const view = createMultiLineSelectionView();

    expect(harness.handleTab(view)).toBe(true);
    expect(indentMore).toHaveBeenCalledWith(view);
    expect(acceptCompletion).not.toHaveBeenCalled();
  });

  it("does not let a pending completion hijack a second Tab press while indenting a selection (#5419)", async () => {
    vi.useFakeTimers();
    let status: "active" | "pending" | null = "pending";
    const acceptCompletion = vi.fn(() => true);
    const indentMore = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => status, acceptCompletion, indentMore });
    const view = createMultiLineSelectionView();

    expect(harness.handleTab(view)).toBe(true);
    status = "active";
    await vi.advanceTimersByTimeAsync(32);

    expect(indentMore).toHaveBeenCalledWith(view);
    expect(acceptCompletion).not.toHaveBeenCalled();
  });

  it("indents mixed multi-range selections instead of accepting an active completion", () => {
    const completionStatus = vi.fn(() => "active" as const);
    const acceptCompletion = vi.fn(() => true);
    const nextSnippetField = vi.fn(() => false);
    const indentMore = vi.fn(() => true);
    const harness = createHarness({ completionStatus, acceptCompletion, nextSnippetField, indentMore });
    const view = createMixedMultiRangeView();

    expect(harness.handleTab(view)).toBe(true);
    expect(indentMore).toHaveBeenCalledWith(view);
    expect(completionStatus).not.toHaveBeenCalled();
    expect(acceptCompletion).not.toHaveBeenCalled();
    expect(nextSnippetField).toHaveBeenCalledWith(view);
    expect(view.state.replaceSelection).not.toHaveBeenCalled();
  });

  it("navigates a selected snippet field even when completion acceptance is remapped", () => {
    const nextSnippetField = vi.fn(() => true);
    const indentMore = vi.fn(() => true);
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", nextSnippetField, indentMore, acceptCompletion, acceptCompletionShortcut: "Enter" });
    const view = createMultiLineSelectionView();

    expect(harness.handleTab(view)).toBe(true);
    expect(nextSnippetField).toHaveBeenCalledWith(view);
    expect(indentMore).not.toHaveBeenCalled();
    expect(acceptCompletion).not.toHaveBeenCalled();
  });

  it("does not navigate or indent a selected field during IME composition", () => {
    const nextSnippetField = vi.fn(() => true);
    const indentMore = vi.fn(() => true);
    const harness = createHarness({ completionStatus: () => "active", nextSnippetField, indentMore, imeComposing: () => true });

    expect(harness.handleTab(createMultiLineSelectionView())).toBe(false);
    expect(nextSnippetField).not.toHaveBeenCalled();
    expect(indentMore).not.toHaveBeenCalled();
  });

  it("does not accept or wait for completion when a mixed multi-range selection is active", async () => {
    vi.useFakeTimers();
    let status: "active" | "pending" | null = "pending";
    const completionStatus = vi.fn(() => status);
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({ completionStatus, acceptCompletion });
    const view = createMixedMultiRangeView();

    expect(harness.acceptCompletionOrNextSnippetField(view)).toBe(false);
    status = "active";
    await vi.advanceTimersByTimeAsync(32);

    expect(completionStatus).not.toHaveBeenCalled();
    expect(acceptCompletion).not.toHaveBeenCalled();
    expect(view.dispatch).not.toHaveBeenCalled();
    expect(view.state.replaceSelection).not.toHaveBeenCalled();
  });

  it("falls back to normal Tab when pending completion has no candidate", async () => {
    vi.useFakeTimers();
    let status: "active" | "pending" | null = "pending";
    const harness = createHarness({ completionStatus: () => status });
    const view = createView();

    expect(harness.acceptCompletionOrNextSnippetField(view)).toBe(true);
    status = null;
    await vi.advanceTimersByTimeAsync(16);

    expect(view.state.replaceSelection).toHaveBeenCalledWith("  ");
    expect(view.dispatch).toHaveBeenCalledOnce();
  });
});

describe("QueryEditor SQL Server completion Space keymap", () => {
  it.each(["keyword", "table", "column"])("accepts an active %s completion", (type) => {
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({
      databaseType: "sqlserver",
      completionStatus: () => "active",
      selectedCompletion: () => ({ type }),
      acceptCompletion,
    });
    const view = createView("FXXX ");

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(true);
    expect(acceptCompletion).toHaveBeenCalledWith(view);
    expect(view.dispatch).not.toHaveBeenCalled();
  });

  it("inserts the typed space when automatic completion spacing is disabled", () => {
    const harness = createHarness({ databaseType: "sqlserver", completionStatus: () => "active", acceptCompletion: () => true });
    const view = createView("FXXX");

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(true);
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 4, insert: " " },
      selection: { anchor: 5 },
      scrollIntoView: true,
    });
  });

  it("moves over an existing following space instead of duplicating it", () => {
    const harness = createHarness({ databaseType: "sqlserver", completionStatus: () => "active", acceptCompletion: () => true });
    const view = createView("FXXX ", 4);

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(true);
    expect(view.dispatch).toHaveBeenCalledWith({ selection: { anchor: 5 }, scrollIntoView: true });
  });

  it("still moves over an existing tab instead of duplicating it", () => {
    const harness = createHarness({ databaseType: "sqlserver", completionStatus: () => "active", acceptCompletion: () => true });
    const view = createView("FROM\tSELECT 1", 4);

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(true);
    expect(view.dispatch).toHaveBeenCalledWith({ selection: { anchor: 5 }, scrollIntoView: true });
  });

  it.each(["\n", "\r"])("inserts the typed space before a newline/return instead of jumping past it (#15241)", (nextCharacter) => {
    const harness = createHarness({ databaseType: "sqlserver", completionStatus: () => "active", selectedCompletion: () => ({ type: "keyword", label: "INSERT" }), acceptCompletion: () => true });
    const view = createView(`INSERT${nextCharacter}SELECT 1`, 6);

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(true);
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 6, insert: " " },
      selection: { anchor: 7 },
      scrollIntoView: true,
    });
    expect(view.dispatch).not.toHaveBeenCalledWith({ selection: { anchor: 7 }, scrollIntoView: true });
  });

  it.each([
    { databaseType: "postgresql", status: "active", completionType: "column" },
    { databaseType: "sqlserver", status: "pending", completionType: "column" },
    { databaseType: "sqlserver", status: "active", completionType: "function" },
    { databaseType: "sqlserver", status: "active", completionType: "snippet" },
  ])("keeps ordinary Space input for $databaseType/$status/$completionType", ({ databaseType, status, completionType }) => {
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({
      databaseType,
      completionStatus: () => status as "active" | "pending",
      selectedCompletion: () => ({ type: completionType }),
      acceptCompletion,
    });

    expect(harness.acceptSqlServerCompletionOnSpace(createView())).toBe(false);
    expect(acceptCompletion).not.toHaveBeenCalled();
  });

  it("keeps ordinary Space input when CodeMirror cannot accept the selected completion", () => {
    const harness = createHarness({ databaseType: "sqlserver", completionStatus: () => "active", acceptCompletion: () => false });

    expect(harness.acceptSqlServerCompletionOnSpace(createView())).toBe(false);
  });

  it("keeps ordinary Space input while the SQL Server space-confirm setting is disabled", () => {
    const acceptCompletion = vi.fn(() => true);
    const harness = createHarness({
      databaseType: "sqlserver",
      completionStatus: () => "active",
      acceptCompletion,
      sqlServerSpaceConfirmsCompletion: false,
    });

    expect(harness.acceptSqlServerCompletionOnSpace(createView())).toBe(false);
    expect(acceptCompletion).not.toHaveBeenCalled();
  });

  it("accepts the first unselected keyword completion on Space", () => {
    const acceptCompletion = vi.fn(() => true);
    const selectFirstCompletion = vi.fn(() => true);
    const harness = createHarness({
      databaseType: "sqlserver",
      completionStatus: () => "active",
      selectedCompletion: () => null,
      currentCompletions: () => [{ type: "keyword" }],
      selectedCompletionIndex: () => null,
      selectFirstCompletion,
      acceptCompletion,
    });
    const view = createView("select");

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(true);
    expect(selectFirstCompletion).toHaveBeenCalledWith(view);
    expect(acceptCompletion).toHaveBeenCalledWith(view);
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 6, insert: " " },
      selection: { anchor: 7 },
      scrollIntoView: true,
    });
  });

  it("does not accept on Space when the first unselected completion is not a keyword/table/column", () => {
    const acceptCompletion = vi.fn(() => true);
    const selectFirstCompletion = vi.fn(() => true);
    const harness = createHarness({
      databaseType: "sqlserver",
      completionStatus: () => "active",
      selectedCompletion: () => null,
      currentCompletions: () => [{ type: "function" }],
      selectedCompletionIndex: () => null,
      selectFirstCompletion,
      acceptCompletion,
    });
    const view = createView("count");

    expect(harness.acceptSqlServerCompletionOnSpace(view)).toBe(false);
    expect(selectFirstCompletion).not.toHaveBeenCalled();
    expect(acceptCompletion).not.toHaveBeenCalled();
  });
});

describe("Caps Lock shortcut dispatch", () => {
  it("registers modified single-stroke letters and leaves other bindings to CodeMirror", () => {
    expect(["Ctrl+Alt+L", "Shift+Ctrl+F", "L", "Ctrl+Enter", "Ctrl+K Ctrl+L"].map(needsCapsLockGuard)).toEqual([true, true, false, false, false]);
  });

  it.each([
    { label: "Caps Lock with format shortcut", capsLock: true, key: "L", shiftKey: false, accepts: true, runs: true, handled: true },
    { label: "Caps Lock with rejected command", capsLock: true, key: "L", shiftKey: false, accepts: false, runs: true, handled: true },
    { label: "Caps Lock off", capsLock: false, key: "l", shiftKey: false, accepts: true, runs: false, handled: false },
    { label: "different Shift binding", capsLock: true, key: "l", shiftKey: true, accepts: true, runs: false, handled: false },
  ])("handles $label", ({ capsLock, key, shiftKey, accepts, runs, handled }) => {
    const run = vi.fn(() => accepts);
    const preventDefault = vi.fn();
    const event = {
      key,
      code: "KeyL",
      ctrlKey: true,
      altKey: true,
      shiftKey,
      preventDefault,
      getModifierState: (modifier: string) => modifier === "CapsLock" && capsLock,
    } as unknown as KeyboardEvent;
    const view = {} as EditorView;
    const handle = createCapsLockShiftShortcutHandler([{ shortcut: "Ctrl+Alt+L", run, preventDefault: true }], "Win32");

    expect(handle(event, view)).toBe(handled);
    expect(run).toHaveBeenCalledTimes(runs ? 1 : 0);
    expect(preventDefault).toHaveBeenCalledTimes(handled ? 1 : 0);
  });
});
