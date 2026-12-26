import type { EditorView as EditorViewType } from "@codemirror/view";
import type { Completion } from "@codemirror/autocomplete";
import { Annotation } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { type QueryCompletionOption } from "./useQueryEditorBatchSelection";
import { insertQueryEditorNewline } from "@/lib/editor/queryEditorNewline";
import { isBatchColumnSelectionCompletionActive } from "@/lib/editor/batchColumnSelection";
import { normalizeShortcutSettings, shortcutToCodeMirrorKey } from "@/lib/editor/shortcutRegistry";
import { acceptSelectedCompletionWithRetry, acceptSelectedOrFirstCompletion } from "@/lib/editor/queryEditorCompletionAcceptance";
import type { QueryEditorProps } from "./queryEditorTypes";
import type { QueryEditorCodeMirrorRuntime } from "./queryEditorCodeMirrorRuntime";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { useQueryEditorCompletion } from "./useQueryEditorCompletion";
import type { useQueryEditorBatchSelection } from "./useQueryEditorBatchSelection";

export const keywordRecasedOnSpace = Annotation.define<boolean>();

// Only unambiguous clause and DDL words can be recased before suggestions arrive.
// The editor's syntax vocabulary also contains words that can be identifiers
// (`user`, `name`, `value`), so a Keyword node alone is not enough.
const SPACE_CASE_KEYWORDS = new Set(
  "SELECT FROM WHERE JOIN INNER OUTER LEFT RIGHT FULL CROSS ON GROUP ORDER BY ASC DESC HAVING INSERT INTO VALUES UPDATE SET DELETE AS AND OR NOT DISTINCT TOP WITH UNION ALL EXISTS IN IS LIKE BETWEEN CASE WHEN THEN ELSE END LIMIT OFFSET FETCH EXCEPT INTERSECT CREATE ALTER DROP TRUNCATE TABLE INDEX VIEW PRIMARY FOREIGN REFERENCES".split(
    " ",
  ),
);
const PROTECTED_SPACE_CASE_NODES = new Set(["String", "LineComment", "BlockComment", "QuotedIdentifier", "CompositeIdentifier"]);

interface QueryEditorCompletionKeysOptions {
  props: Readonly<QueryEditorProps>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  runtime: QueryEditorCodeMirrorRuntime;
  completion: Pick<ReturnType<typeof useQueryEditorCompletion>, "suppressAutoStartUntil" | "exactSqlSnippet">;
  batchSelection: Pick<ReturnType<typeof useQueryEditorBatchSelection>, "applySelectedBatchColumnSelection">;
  isEditorComposing: (view: EditorViewType) => boolean;
  retryDelayMs: number;
  tabMaxWaitMs: number;
  enterMaxWaitMs: number;
}

export function useQueryEditorCompletionKeys(options: QueryEditorCompletionKeysOptions) {
  const { props, settingsStore, runtime: codeMirrorRuntime, completion, isEditorComposing } = options;
  const { applySelectedBatchColumnSelection } = options.batchSelection;
  const COMPLETION_TAB_RETRY_DELAY_MS = options.retryDelayMs;
  const COMPLETION_TAB_MAX_WAIT_MS = options.tabMaxWaitMs;
  const COMPLETION_ENTER_MAX_WAIT_MS = options.enterMaxWaitMs;
  let pendingCompletionTabTimer: ReturnType<typeof setTimeout> | null = null;

  let cancelPendingCompletionEnter: (() => void) | null = null;
  let manualSelection: Completion | null = null;

  // A keyboard move can land back on the automatically highlighted first item.
  // Remember the candidate, not its index, until the popup or input changes.
  function moveCompletionSelection(forward: boolean, by?: "page") {
    return (view: EditorViewType) => {
      if (isEditorComposing(view) || !codeMirrorRuntime.codeMirrorMoveCompletionSelection?.(forward, by)(view)) return false;
      manualSelection = codeMirrorRuntime.codeMirrorSelectedCompletion?.(view.state) ?? null;
      return true;
    };
  }

  function invalidateCompletionSelection(view: EditorViewType, inputChanged: boolean) {
    if (manualSelection && (inputChanged || codeMirrorRuntime.codeMirrorSelectedCompletion?.(view.state) !== manualSelection)) manualSelection = null;
  }

  // Resolve the indent unit (one Tab worth) from the SQL formatter settings so
  // the Tab key, multi-line indent and auto-indent all honor the configured width.
  function editorIndentUnit(): string {
    const { useTabs, tabWidth } = settingsStore.editorSettings.sqlFormatter;
    return useTabs ? "\t" : " ".repeat(tabWidth);
  }

  function handleTab(view: EditorViewType): boolean {
    if (view.state.readOnly || isEditorComposing(view)) return false;
    if (view.state.selection.ranges.some((range) => !range.empty)) {
      // Snippet navigation selects the whole field, including after Shift+Tab.
      // Give that active session priority over ordinary selected-text indentation.
      return (codeMirrorRuntime.codeMirrorNextSnippetField?.(view) ?? false) || (codeMirrorRuntime.codeMirrorIndentMore?.(view) ?? false);
    }
    if (tabKeyAcceptsCompletion()) {
      return acceptCompletionOrNextSnippetField(view) || performNormalTab(view);
    }
    return handleTabWithoutAcceptingCompletion(view) || performNormalTab(view);
  }

  // The Tab key is always wired up for indentation and snippet-field navigation,
  // but it must only accept an open completion popup when the user's configured
  // "accept completion" shortcut is actually Tab — otherwise a user who remapped
  // that shortcut (e.g. to Enter) would find Tab silently accepting completions
  // anyway, ignoring their setting (dbx#6236).
  function tabKeyAcceptsCompletion(): boolean {
    const shortcuts = normalizeShortcutSettings(settingsStore.editorSettings.shortcuts);
    return shortcutToCodeMirrorKey(shortcuts.acceptCompletion) === "Tab";
  }

  function handleTabWithoutAcceptingCompletion(view: EditorViewType): boolean {
    if (codeMirrorRuntime.codeMirrorCompletionStatus?.(view.state)) return false;
    return codeMirrorRuntime.codeMirrorNextSnippetField?.(view) ?? false;
  }

  function performNormalTab(view: EditorViewType): boolean {
    const { state, dispatch } = view;
    if (state.selection.ranges.some((range) => !range.empty)) return codeMirrorRuntime.codeMirrorIndentMore?.(view) ?? false;
    const sel = state.selection.main;
    const line = state.doc.lineAt(sel.from);
    const before = line.text.slice(0, sel.from - line.from);
    if (/^\s*$/.test(before)) return codeMirrorRuntime.codeMirrorIndentMore?.(view) ?? false;
    dispatch(
      state.update(state.replaceSelection(editorIndentUnit()), {
        userEvent: "input.type",
      }),
    );
    return true;
  }

  function handleEnter(view: EditorViewType): boolean {
    // While an IME composition is active, Enter confirms the composition (the
    // candidate list); intercepting it here would accept a completion popup on
    // top of the composition instead of committing the typed text (issue #8029).
    if (isEditorComposing(view)) return false;
    clearPendingCompletionEnter();
    clearPendingCompletionTab();
    const mode = settingsStore.editorSettings.completionEnterMode;
    if (mode === "newline") return insertNewlineWithoutCompletion(view);
    if (isBatchColumnSelectionCompletionActive(codeMirrorRuntime.codeMirrorCompletionStatus?.(view.state) ?? null) && applySelectedBatchColumnSelection(view)) return true;
    if (mode !== "always") {
      const selected = manualSelection;
      manualSelection = null;
      const isActive = codeMirrorRuntime.codeMirrorCompletionStatus?.(view.state) === "active";
      if (selected && isActive && codeMirrorRuntime.codeMirrorSelectedCompletion?.(view.state) === selected) {
        if (codeMirrorRuntime.codeMirrorAcceptCompletion?.(view)) return true;
      }
      return insertNewlineWithoutCompletion(view);
    }
    // CodeMirror's default completion keymap is disabled so batch selection can
    // take precedence. Preserve its normal single-item acceptance here.
    if (codeMirrorRuntime.codeMirrorAcceptCompletion?.(view)) return true;
    if (settingsStore.editorSettings.selectFirstCompletionOnOpen && codeMirrorRuntime.codeMirrorCompletionStatus) {
      let cancelRetry: (() => void) | null = null;
      const result = acceptSelectedCompletionWithRetry(view, {
        completionStatus: codeMirrorRuntime.codeMirrorCompletionStatus,
        acceptCompletion: codeMirrorRuntime.codeMirrorAcceptCompletion,
        selectedCompletionIndex: codeMirrorRuntime.codeMirrorSelectedCompletionIndex,
        selectFirstCompletion: codeMirrorRuntime.codeMirrorSelectFirstCompletion,
        retryDelayMs: COMPLETION_TAB_RETRY_DELAY_MS,
        maxWaitMs: COMPLETION_ENTER_MAX_WAIT_MS,
        isComposing: () => isEditorComposing(view),
        onUnavailable: () => insertNewlineWithoutCompletion(view),
        onSettled: () => {
          if (cancelPendingCompletionEnter === cancelRetry) cancelPendingCompletionEnter = null;
        },
      });
      if (result.handled) {
        cancelRetry = result.cancel ?? null;
        cancelPendingCompletionEnter = cancelRetry;
        return true;
      }
    }
    return insertNewlineWithoutCompletion(view);
  }

  function clearPendingCompletionEnter() {
    cancelPendingCompletionEnter?.();
    cancelPendingCompletionEnter = null;
  }

  function insertNewlineWithoutCompletion(view: EditorViewType): boolean {
    codeMirrorRuntime.codeMirrorCloseCompletion?.(view);
    completion.suppressAutoStartUntil = Date.now() + 750;
    const handled = insertQueryEditorNewline(view, codeMirrorRuntime.codeMirrorInsertNewlineKeepIndent, props.databaseType);
    if (!handled) completion.suppressAutoStartUntil = 0;
    return handled;
  }

  function getTargetCompletion(view: EditorViewType): QueryCompletionOption | null {
    const selected = codeMirrorRuntime.codeMirrorSelectedCompletion?.(view.state) as QueryCompletionOption | null | undefined;
    if (selected) return selected;
    const current = codeMirrorRuntime.codeMirrorCurrentCompletions?.(view.state) as QueryCompletionOption[] | undefined;
    if (current && current.length > 0) {
      return current[0] ?? null;
    }
    return null;
  }

  function canAcceptCurrentCompletionOnTab(view: EditorViewType): boolean {
    if (settingsStore.editorSettings.snippetTriggerKey === "space") {
      const target = getTargetCompletion(view);
      if (target?.type === "snippet") return false;
    }
    return true;
  }

  function acceptCompletionOrNextSnippetField(view: EditorViewType, visibleCompletionOnly = false): boolean {
    // A non-empty selection belongs to snippet navigation or block indentation,
    // not word completion. A popup opened by an indent edit must not hijack Tab.
    if (isEditorComposing(view)) return false;
    if (view.state.selection.ranges.every((range) => range.empty)) {
      const completionStatus = codeMirrorRuntime.codeMirrorCompletionStatus?.(view.state) ?? null;
      if (visibleCompletionOnly && completionStatus !== "active") return false;
      if (isBatchColumnSelectionCompletionActive(completionStatus) && applySelectedBatchColumnSelection(view)) return true;
      if (completionStatus === "active" && canAcceptCurrentCompletionOnTab(view) && acceptSelectedOrFirstCompletion(view, codeMirrorRuntime.codeMirrorAcceptCompletion, codeMirrorRuntime.codeMirrorSelectedCompletionIndex, codeMirrorRuntime.codeMirrorSelectFirstCompletion)) return true;
      if (!visibleCompletionOnly && completionStatus && canAcceptCurrentCompletionOnTab(view)) return waitForCompletionTab(view);
    }
    return !visibleCompletionOnly && (codeMirrorRuntime.codeMirrorNextSnippetField?.(view) ?? false);
  }

  function acceptSnippetCompletionOnSpace(view: EditorViewType): boolean {
    if (isEditorComposing(view)) return false;
    const triggerKey = settingsStore.editorSettings.snippetTriggerKey;
    if (triggerKey !== "space" && triggerKey !== "both") return false;
    const { state } = view;
    const status = codeMirrorRuntime.codeMirrorCompletionStatus?.(state);
    if (!status || state.readOnly || !state.selection.main.empty) return false;
    const target = status === "active" ? getTargetCompletion(view) : null;
    if (status === "active") {
      if (target?.type !== "snippet" || target.dbxBatchColumnSelection || target.dbxBatchColumnSelectionAction) return false;
      if (acceptSelectedOrFirstCompletion(view, codeMirrorRuntime.codeMirrorAcceptCompletion, codeMirrorRuntime.codeMirrorSelectedCompletionIndex, codeMirrorRuntime.codeMirrorSelectFirstCompletion)) return true;
    }

    // Before the popup opens or its interaction delay expires, only expand a
    // complete, standalone trigger. Never defer a literal space to a later edit.
    if (state.selection.ranges.length !== 1) return false;
    const cursor = state.selection.main.head;
    const token = syntaxTree(state).resolveInner(cursor, -1);
    if (token.name !== "Identifier" || token.to !== cursor || token.parent?.name !== "Statement" || token.parent.from !== token.from || token.parent.to !== cursor) return false;
    const option = completion.exactSqlSnippet(state.sliceDoc(token.from, cursor), token.from);
    if (!option || typeof option.apply !== "function" || (target && target.label !== option.label)) return false;
    option.apply(view, option, token.from, cursor);
    return true;
  }

  function acceptSqlServerCompletionOnSpace(view: EditorViewType): boolean {
    if (isEditorComposing(view)) return false;
    if (props.databaseType !== "sqlserver" || !settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion) return false;
    if (codeMirrorRuntime.codeMirrorCompletionStatus?.(view.state) !== "active") return false;
    // A non-empty selection belongs to block editing, not word completion.
    if (!view.state.selection.main.empty) return false;
    const selected = codeMirrorRuntime.codeMirrorSelectedCompletion?.(view.state) as QueryCompletionOption | null | undefined;
    const target = selected ?? getTargetCompletion(view);
    const completionType = target?.type;
    if (completionType !== "keyword" && completionType !== "table" && completionType !== "column") return false;
    if (!target) return false;
    // Batch-selection rows own Space for checkbox toggling; this Prec.highest binding outranks their keymap.
    if (target?.dbxBatchColumnSelection || target?.dbxBatchColumnSelectionAction) return false;
    // Space confirms what the user is typing, not an unrelated fuzzy match the popup
    // happened to rank first (#14698): typing the JOIN keyword `on` opens the list with
    // fuzzy matches like `tbml.FMEMONICCODE`, and committing the first row silently
    // rewrites the statement. Only the segment after the last `.` is compared, so
    // qualified columns (`tbml.` + `f` → `tbml.FMEMONICCODE`), an empty segment right
    // after a dot, the original `select␣` → `SELECT` flow, and completions without a
    // textual label keep accepting.
    const typedLine = view.state.doc.lineAt(view.state.selection.main.head);
    const typedSegment = /[\p{L}\p{N}_$#]+$/u.exec(typedLine.text.slice(0, view.state.selection.main.head - typedLine.from))?.[0] ?? "";
    const completionText = typeof target.apply === "string" && target.apply ? target.apply : typeof target.label === "string" ? target.label : "";
    const completionSegment = completionText.split(".").pop() ?? "";
    const typedWordContinues = typedSegment === "" || completionSegment === "" || completionSegment.toLowerCase().startsWith(typedSegment.toLowerCase());
    if (!typedWordContinues) return false;
    const accepted = selected ? (codeMirrorRuntime.codeMirrorAcceptCompletion?.(view) ?? false) : acceptSelectedOrFirstCompletion(view, codeMirrorRuntime.codeMirrorAcceptCompletion, codeMirrorRuntime.codeMirrorSelectedCompletionIndex, codeMirrorRuntime.codeMirrorSelectFirstCompletion);
    if (!accepted) return false;

    const selection = view.state.selection.main;
    if (!selection.empty) return true;
    const cursor = selection.head;
    const previousCharacter = cursor > 0 ? view.state.sliceDoc(cursor - 1, cursor) : "";
    if (/\s/.test(previousCharacter)) return true;

    // Skipping an already-present space keeps the accepted keyword from doubling
    // the one the user just typed, but only horizontally: inserting a statement
    // above existing code puts the newline in front of the old statement directly
    // after the accepted keyword, and `/\s/` matched it — the typed space was
    // swallowed and the cursor dropped onto the next line (#15241). Mirror
    // appendSqlCompletionSpace, which treats only a space/tab as existing spacing
    // and still appends one before newlines and statement boundaries (#12948).
    const nextCharacter = view.state.sliceDoc(cursor, cursor + 1);
    if (/^[ \t]/.test(nextCharacter)) {
      view.dispatch({ selection: { anchor: cursor + 1 }, scrollIntoView: true });
    } else {
      view.dispatch({
        changes: { from: cursor, insert: " " },
        selection: { anchor: cursor + 1 },
        scrollIntoView: true,
      });
    }
    return true;
  }

  function inProtectedSpaceCaseNode(node: SyntaxNode | null): boolean {
    for (let current = node; current; current = current.parent) {
      if (PROTECTED_SPACE_CASE_NODES.has(current.name)) return true;
    }
    return false;
  }

  function keywordCaseOnSpace(): "upper" | "lower" | null {
    const keywordCase = settingsStore.editorSettings.sqlFormatter.keywordCase;
    if (keywordCase !== "upper" && keywordCase !== "lower") return null;
    const enabled = settingsStore.editorSettings.sqlFormatter.autoCaseKeywordsOnSpace === true || (props.databaseType === "sqlserver" && settingsStore.editorSettings.sqlServerSpaceConfirmsCompletion);
    return enabled ? keywordCase : null;
  }

  function applyKeywordCaseOnSpace(view: EditorViewType): boolean {
    const { state } = view;
    const keywordCase = keywordCaseOnSpace();
    if (!keywordCase || state.readOnly || state.selection.ranges.length !== 1) return false;

    const cursor = state.selection.main.head;
    const token = syntaxTree(state).resolveInner(cursor, -1);
    if (token.name !== "Keyword" || token.to !== cursor || inProtectedSpaceCaseNode(token)) return false;

    const lineStart = state.doc.lineAt(token.from).from;
    if (state.sliceDoc(lineStart, token.from).trimEnd().endsWith(".")) return false;
    const word = state.sliceDoc(token.from, token.to);
    const upper = word.toUpperCase();
    if (!SPACE_CASE_KEYWORDS.has(upper)) return false;

    const cased = keywordCase === "upper" ? upper : word.toLowerCase();
    if (word === cased) return false;
    view.dispatch({
      changes: { from: token.from, to: cursor, insert: cased + " " },
      selection: { anchor: token.from + cased.length + 1 },
      scrollIntoView: true,
      userEvent: "input.type",
      annotations: keywordRecasedOnSpace.of(true),
    });
    return true;
  }

  function handleSpace(view: EditorViewType): boolean {
    if (isEditorComposing(view)) return false;
    if (!view.state.selection.main.empty) return false;
    if (acceptSnippetCompletionOnSpace(view)) return true;
    return acceptSqlServerCompletionOnSpace(view) || applyKeywordCaseOnSpace(view);
  }

  function clearPendingCompletionTab() {
    if (pendingCompletionTabTimer === null) return;
    clearTimeout(pendingCompletionTabTimer);
    pendingCompletionTabTimer = null;
  }

  function waitForCompletionTab(view: EditorViewType): boolean {
    clearPendingCompletionTab();
    const initialDoc = view.state.doc;
    const initialSelectionRanges = view.state.selection.ranges.map((range) => ({ anchor: range.anchor, head: range.head }));
    const startedAt = Date.now();

    const retry = () => {
      pendingCompletionTabTimer = null;
      // The user started an IME composition while waiting for the pending
      // completion; Tab now belongs to the candidate list, so drop the queued
      // acceptance (and the normal-Tab fallback) instead of fighting the IME.
      if (isEditorComposing(view)) return;
      const selectionRanges = view.state.selection.ranges;
      if (view.state.doc !== initialDoc || selectionRanges.length !== initialSelectionRanges.length || selectionRanges.some((range, index) => !range.empty || range.anchor !== initialSelectionRanges[index]?.anchor || range.head !== initialSelectionRanges[index]?.head)) return;

      const completionStatus = codeMirrorRuntime.codeMirrorCompletionStatus?.(view.state) ?? null;
      if (completionStatus === "active" && canAcceptCurrentCompletionOnTab(view) && acceptSelectedOrFirstCompletion(view, codeMirrorRuntime.codeMirrorAcceptCompletion, codeMirrorRuntime.codeMirrorSelectedCompletionIndex, codeMirrorRuntime.codeMirrorSelectFirstCompletion)) return;
      if (completionStatus && Date.now() - startedAt < COMPLETION_TAB_MAX_WAIT_MS && canAcceptCurrentCompletionOnTab(view)) {
        pendingCompletionTabTimer = setTimeout(retry, COMPLETION_TAB_RETRY_DELAY_MS);
        return;
      }

      // A pending completion may resolve without any applicable option. Preserve
      // snippet navigation first, then fall back to the editor's normal Tab action.
      if (codeMirrorRuntime.codeMirrorNextSnippetField?.(view)) return;
      performNormalTab(view);
    };

    pendingCompletionTabTimer = setTimeout(retry, COMPLETION_TAB_RETRY_DELAY_MS);
    return true;
  }

  return { editorIndentUnit, handleTab, handleEnter, moveCompletionSelection, invalidateCompletionSelection, acceptCompletionOrNextSnippetField, acceptSqlServerCompletionOnSpace, acceptSnippetCompletionOnSpace, handleSpace, clearPendingCompletionEnter, clearPendingCompletionTab };
}
