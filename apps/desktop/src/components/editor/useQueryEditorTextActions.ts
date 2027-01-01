import { sqlRegionDialect } from "@/lib/editor/sqlRegionFoldRanges";
import { hasExplicitMyBatisParameterSyntax } from "@/lib/sql/sqlBracedParameter";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { inListPasteStatementWindow } from "@/lib/sql/insertValueHints";
import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { ref, computed, type ShallowRef, type Ref } from "vue";
import { useI18n } from "vue-i18n";
import { language, StreamLanguage, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SqlWindowTree } from "@/lib/editor/codemirrorSqlWindowTree";
import type { EditorView as EditorViewType } from "@codemirror/view";
import { useToast } from "@/composables/useToast";
import type { useSettingsStore } from "@/stores/settingsStore";
import type { CodeSnapshotSource } from "@/lib/codeSnapshot/codeSnapshot";
import type { ClipboardCompareSnapshot } from "./ClipboardCompareDialog.vue";
import { copyToClipboard, readTextFromClipboard } from "@/lib/common/clipboard";
import { blankLineDeletionChanges, replaceSelectedEditorText } from "@/lib/editor/queryEditorTextEdits";
import { queryEditorClipboardPasteChange } from "@/lib/editor/queryEditorClipboardPaste";
import { buildSqlInConditionFromPasteSource, insertTextForSqlInCondition, sqlInConditionNeedsListOnly, SQL_IN_LIST_PASTE_MAX_SOURCE_LENGTH } from "@/lib/sql/sqlInListPaste";
import { restoreMyBatisFragment } from "@/lib/sql/sqlParameters";
import { restoreSqlFromSourcePaste, SQL_SOURCE_PASTE_MAX_LENGTH } from "@/lib/sql/sqlSourcePaste";
import { convertSqlSelectionCase, type SqlSelectionCaseMode } from "@/lib/sql/sqlSelectionCase";
import { convertToNextNamingStyle } from "@/lib/naming/namingStyleConverter";
import { copySqlAsRichText } from "@/lib/sql/sqlRichText";
import { supportsQueryEditorBlockComments, supportsSqlInListPaste } from "@/lib/database/databaseFeatureSupport";
import type { QueryEditorProps } from "./queryEditorTypes";

interface QueryEditorTextActionsOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  selectedSql: Ref<string>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  sqlBehaviorDialect: () => QueryEditorProps["dialect"];
  focusEditor: () => void;
  sqlStatementParameterOptions?: () => SqlParameterOptions;
  parseSqlWindowTree?: (text: string) => SqlWindowTree | undefined;
  getEditorSelection: () => typeof import("@codemirror/state").EditorSelection | null;
  toggleLineComment: (view: EditorViewType) => void;
  toggleBlockComment: (view: EditorViewType) => void;
}

// MySQL's grammar emits an operator for an empty line comment. Only
// skip it after the newline, never while the cursor is still on that line.
function isInListComment(doc: Text, token: ReturnType<SqlWindowTree["resolveInner"]>, before = doc.length) {
  return /comment/i.test(token.name) || (token.name === "Operator" && token.to < before && token.to - token.from === 2 && doc.sliceString(token.from, token.to + 1) === "--\n");
}

// Skip comments without treating quoted text or unparsed input as SQL.
function previousContent(doc: Text, tree: SqlWindowTree, before: number) {
  let end = before;
  while (end > 0) {
    const line = doc.lineAt(end);
    const text = doc.sliceString(line.from, end).trimEnd();
    if (!text) {
      end = line.from - 1;
      continue;
    }
    end = line.from + text.length;
    const token = tree.resolveInner(end, -1);
    if (!isInListComment(doc, token, before)) return /string|quotedidentifier/i.test(token.name) ? null : text;
    end = token.from;
  }
  return null;
}

// CodeMirror's MySQL grammar only recognizes a literal space after "--".
// Use a normalized analysis copy for other horizontal whitespace.
const dashWhitespace = /--[^\S \r\n]/g;

function needsDashNormalization(doc: Text) {
  const lines = doc.iterLines();
  while (!lines.next().done) {
    if (lines.value.search(dashWhitespace) >= 0) return true;
  }
  return false;
}

function inListPasteContext(state: EditorState, parseWindow: QueryEditorTextActionsOptions["parseSqlWindowTree"], dialect: QueryEditorProps["dialect"], parameters?: SqlParameterOptions) {
  const region = state.facet(sqlRegionDialect);
  const mysql = (dialect ?? "mysql") === "mysql";
  const myBatis = mysql && hasExplicitMyBatisParameterSyntax(parameters);
  const { from, to } = state.selection.main;
  const tree = syntaxTree(state);
  const fullTree = syntaxTreeAvailable(state, to) && !(state.facet(language) instanceof StreamLanguage);
  const leaf = tree.resolveInner(from, -1);
  const opaqueLeaf = !myBatis && leaf.to > from && /comment|string|quotedidentifier/i.test(leaf.name);
  // A quote inside an unrecognized dash comment can also invalidate the next line's leaf.
  const normalizeDashes = (fullTree || opaqueLeaf) && mysql && parseWindow && needsDashNormalization(state.doc);
  if (fullTree && !normalizeDashes) {
    const range = parsedInListContext(state.doc, tree, from, to);
    // Parsing up to the selection does not imply the closing ")" is available.
    // A MyBatis overlay can split the opening and closing parentheses
    // between separate trees, even when parsing has finished.
    if (range || (!myBatis && syntaxTreeAvailable(state, state.doc.length))) return range;
  }

  // Stream highlighting has no Parens nodes. Use the statement scanner to
  // avoid starting midway through a comment or dropping distant list items.
  if (opaqueLeaf && !normalizeDashes) return null;
  if (parseWindow && to - from <= SQL_IN_LIST_PASTE_MAX_SOURCE_LENGTH) {
    const statement = inListPasteStatementWindow(state.doc, from, to, SQL_IN_LIST_PASTE_MAX_SOURCE_LENGTH, dialect, myBatis, region.regionDollarQuotes);
    if (!statement || statement === "unresolved") return statement;
    let offset = statement.from;
    const prefix = state.doc.sliceString(offset, from);
    const firstIn = prefix.search(/\bin\b/i);
    if (firstIn < 0) return null;
    // A long plain column list cannot open a quoted token, comment or
    // parenthesis. Avoid building syntax nodes for it on the UI thread.
    if (firstIn > 4096 && /^[\w,.\s]+$/.test(prefix.slice(0, firstIn))) offset += firstIn;
    const doc = state.doc.slice(offset, statement.to);
    const sql = doc.toString();
    // Keep document offsets and newlines intact while parsing a single
    // balanced list across MyBatis parameter boundaries.
    let cursor = 0;
    const parts: string[] = [];
    for (const binding of statement.bindings) {
      const start = binding.from - offset;
      const end = binding.to - offset;
      parts.push(sql.slice(cursor, start), "0", sql.slice(start + 1, end).replace(/[^\r\n]/g, " "));
      cursor = end;
    }
    const analysis = cursor ? parts.join("") + sql.slice(cursor) : sql;
    const parsed = parseWindow(mysql ? analysis.replace(dashWhitespace, "-- ") : analysis);
    if (parsed) {
      const range = parsedInListContext(doc, parsed, from - offset, to - offset);
      return range && { ...range, from: offset + range.from, to: offset + range.to };
    }
  }
  const line = state.sliceDoc(state.doc.lineAt(from).from, from);
  if (sqlInConditionNeedsListOnly(line) && !/--|\/\*|#/.test(line)) return { from, to, prefix: line, wrapped: false, partial: false };
  return null;
}

function parsedInListContext(doc: Text, tree: SqlWindowTree, from: number, to: number) {
  const before = previousContent(doc, tree, from);
  if (before && sqlInConditionNeedsListOnly(before)) return { from, to, prefix: before, wrapped: false, partial: false };
  if (!before || !/[,(]$/.test(before)) return null;

  // Only the nearest parentheses can own the current item. A subquery
  // or a nested function's arguments are not a list of literal values.
  let group = tree.resolveInner(from, -1);
  while (group.name !== "Parens" && group.parent) group = group.parent;
  if (group.name !== "Parens" || group.lastChild?.name !== ")" || to > group.lastChild.from) return null;
  const keyword = previousContent(doc, tree, group.from);
  if (!keyword || !sqlInConditionNeedsListOnly(keyword)) return null;
  let first = group.firstChild?.nextSibling;
  while (first && isInListComment(doc, first)) first = first.nextSibling;
  if (first && /^(?:select|with|values)$/i.test(doc.sliceString(first.from, first.to))) return null;

  const start = group.from + 1;
  const end = group.lastChild.from;
  const whole = !doc.sliceString(start, from).trim() && !doc.sliceString(to, end).trim();
  return { from: whole ? start : from, to: whole ? end : to, prefix: keyword, wrapped: true, partial: !whole };
}

export function useQueryEditorTextActions(options: QueryEditorTextActionsOptions) {
  const { props, view, selectedSql, settingsStore, sqlBehaviorDialect, focusEditor, getEditorSelection, toggleLineComment, toggleBlockComment } = options;
  const { t } = useI18n();
  const { toast } = useToast();
  const canCopySelectedSql = computed(() => selectedSql.value.length > 0);

  // Delimited list dialog state
  const delimitedListOpen = ref(false);

  const delimitedListSelectedText = ref("");

  const codeSnapshotOpen = ref(false);

  const codeSnapshotSource = ref<CodeSnapshotSource | null>(null);

  // Compare with Clipboard dialog state
  const clipboardCompareOpen = ref(false);

  const clipboardCompareSnapshot = ref<ClipboardCompareSnapshot | null>(null);

  function openDelimitedListDialog() {
    if (props.readOnly) return;
    if (!selectedSql.value.trim()) {
      toast(t("editor.delimitedList.selectFirst"), 3000);
      return;
    }
    delimitedListSelectedText.value = selectedSql.value;
    delimitedListOpen.value = true;
    focusEditor();
  }

  function applyDelimitedListResult(result: string) {
    const currentView = view.value;
    if (!currentView || props.readOnly) return;
    if (!replaceSelectedEditorText(currentView, result)) return;
    focusEditor();
  }

  async function copySelectedSqlFromContextMenu() {
    if (!canCopySelectedSql.value) return;
    try {
      await copyToClipboard(selectedSql.value);
      toast(t("grid.copied"));
      focusEditor();
    } catch (e: any) {
      toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
    }
  }

  // 富文本复制：写入 text/html + text/plain，粘贴到邮件/Word/IM 时保留语法高亮。
  async function copySelectedSqlAsRichTextFromContextMenu() {
    if (!canCopySelectedSql.value) return;
    try {
      await copySqlAsRichText(selectedSql.value);
      toast(t("grid.copied"));
      focusEditor();
    } catch (e: any) {
      toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
    }
  }

  async function cutSelectedSqlFromContextMenu() {
    if (!canCopySelectedSql.value) return;
    const currentView = view.value;
    if (!currentView) return;
    try {
      await copyToClipboard(selectedSql.value);
      // 剪切：复制后删除选中内容
      const selection = currentView.state.selection.main;
      if (!selection.empty) {
        currentView.dispatch({
          changes: { from: selection.from, to: selection.to },
          selection: { anchor: selection.from, head: selection.from },
          scrollIntoView: true,
          userEvent: "input.cut",
        });
      }
      toast(t("grid.cut"));
      focusEditor();
    } catch (e: any) {
      toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
    }
  }

  async function pasteClipboardSqlFromContextMenu() {
    if (props.readOnly) return;
    const currentView = view.value;
    if (!currentView) return;
    try {
      const text = await readTextFromClipboard();
      if (!text) return;
      const selection = currentView.state.selection.main;
      // 粘贴：替换选中内容或在光标处插入
      currentView.dispatch({
        ...queryEditorClipboardPasteChange(text, selection.from, selection.to),
        scrollIntoView: true,
        userEvent: "input.paste",
      });
      focusEditor();
    } catch (e: any) {
      toast(t("editor.contextMenu.pasteClipboardReadFailed", { message: e?.message || String(e) }), 5000);
    }
  }

  // 粘贴并还原源码 SQL：显式入口，即使「粘贴时自动还原」开关关闭也可以使用
  async function pasteClipboardSqlRestoringSource() {
    if (props.readOnly) return;
    const currentView = view.value;
    if (!currentView) return;
    try {
      const text = await readTextFromClipboard();
      if (!text) return;
      const restored = restoreSqlFromSourcePaste(text);
      const sql = text.length > SQL_SOURCE_PASTE_MAX_LENGTH ? restored.sql : restoreMyBatisFragment(restored.sql, props.databaseType);
      const result = { sql, changed: sql !== text };
      const selection = currentView.state.selection.main;
      currentView.dispatch({
        ...queryEditorClipboardPasteChange(result.sql, selection.from, selection.to),
        scrollIntoView: true,
        userEvent: "input.paste",
      });
      // 未识别时也照常插入原文，但要提示用户没有发生还原
      toast(result.changed ? t("editor.sqlSourcePasteRestored") : t("editor.sqlSourcePasteNotDetected"), result.changed ? 2000 : 3000);
      focusEditor();
    } catch (e: any) {
      toast(t("editor.contextMenu.pasteClipboardReadFailed", { message: e?.message || String(e) }), 5000);
    }
  }

  function toggleCommentFromContextMenu() {
    const currentView = view.value;
    if (!currentView || props.readOnly) return;
    toggleLineComment(currentView);
    focusEditor();
  }

  function toggleBlockCommentFromContextMenu() {
    const currentView = view.value;
    if (!currentView || props.readOnly || !supportsQueryEditorBlockComments(props.databaseType)) return;
    toggleBlockComment(currentView);
    focusEditor();
  }

  function selectAllSqlFromContextMenu() {
    const currentView = view.value;
    if (!currentView) return;
    currentView.dispatch({
      selection: { anchor: 0, head: currentView.state.doc.length },
      scrollIntoView: true,
    });
    focusEditor();
  }

  function convertSelectedSqlCase(mode: SqlSelectionCaseMode): boolean {
    const currentView = view.value;
    const EditorSelection = getEditorSelection();
    if (!currentView || !EditorSelection) return false;

    const state = currentView.state;
    const documentText = sqlDocumentText(state.doc);
    const transaction = state.changeByRange((range) => {
      if (range.empty) return { range };

      const convertedText = convertSqlSelectionCase(documentText, { from: range.from, to: range.to }, mode, sqlBehaviorDialect());
      return {
        changes: { from: range.from, to: range.to, insert: convertedText },
        range: EditorSelection.range(range.from, range.from + convertedText.length),
      };
    });

    if (!transaction.changes.empty) {
      currentView.dispatch({
        ...transaction,
        scrollIntoView: true,
        userEvent: "input",
      });
      focusEditor();
      return true;
    }
    return false;
  }

  function convertSelectedNamingStyle(): boolean {
    const currentView = view.value;
    const EditorSelection = getEditorSelection();
    if (!currentView || !EditorSelection) return false;

    const state = currentView.state;
    const transaction = state.changeByRange((range) => {
      if (range.empty) return { range };

      const selectedText = state.doc.sliceString(range.from, range.to);
      const result = convertToNextNamingStyle(selectedText);
      return {
        changes: { from: range.from, to: range.to, insert: result.text },
        range: EditorSelection.range(range.from, range.from + result.text.length),
      };
    });

    if (!transaction.changes.empty) {
      currentView.dispatch({
        ...transaction,
        scrollIntoView: true,
        userEvent: "input",
      });
      focusEditor();
      return true;
    }
    return false;
  }

  async function pasteClipboardAsSqlInCondition(): Promise<boolean> {
    if (!supportsSqlInListPaste(props.databaseType)) return false;
    if (props.readOnly) return false;
    const currentView = view.value;
    if (!currentView) return false;

    const originalDoc = currentView.state.doc;
    const selection = currentView.state.selection.main;
    const selectedSource = selection.empty ? "" : currentView.state.sliceDoc(selection.from, selection.to);
    let source = selectedSource;
    if (!source) {
      try {
        source = await readTextFromClipboard();
      } catch (e: any) {
        toast(
          t("editor.exPasteClipboardReadFailed", {
            message: e?.message || String(e),
          }),
          5000,
        );
        focusEditor();
        return false;
      }
    }

    if (view.value !== currentView || props.readOnly) return false;
    const state = currentView.state;
    if (state.doc !== originalDoc || !state.selection.main.eq(selection)) return false;
    const context = inListPasteContext(state, options.parseSqlWindowTree, sqlBehaviorDialect(), options.sqlStatementParameterOptions?.());
    // A clipped statement could already own both the IN and the parentheses.
    // Leave the document untouched rather than guessing a replacement.
    if (context === "unresolved") return false;
    const { from, to } = context ?? selection;
    const line = state.doc.lineAt(from);
    const prefix = state.sliceDoc(line.from, from);
    const { sqlFormatter, multilineInListPaste } = settingsStore.editorSettings;
    const layout = multilineInListPaste
      ? {
          baseIndent: /^[ \t]*/.exec(prefix)?.[0] ?? "",
          indentUnit: context?.partial && !prefix.trim() ? "" : sqlFormatter.useTabs ? "\t" : " ".repeat(sqlFormatter.tabWidth),
        }
      : undefined;
    const result = buildSqlInConditionFromPasteSource(source, sqlFormatter.keywordCase, layout);
    if (!result.ok) {
      const key = result.reason === "too-large" ? "editor.exPasteTooLarge" : result.reason === "too-many-values" ? "editor.exPasteTooManyValues" : result.reason === "not-list" ? "editor.exPasteNotList" : "editor.exPasteNoValues";
      toast(t(key, { limit: result.limit ?? 0 }), 5000);
      focusEditor();
      return false;
    }

    // Without a confirmed IN token only the spacing before the insertion matters.
    const values = insertTextForSqlInCondition(result.sql, context?.prefix ?? prefix.slice(-1), context?.wrapped);
    const insertText = state.toText(context?.partial && layout ? values.trim() : values);

    currentView.dispatch({
      changes: { from, to, insert: insertText },
      selection: { anchor: from + insertText.length },
      scrollIntoView: true,
      userEvent: "input.paste",
    });
    currentView.focus();
    toast(t("editor.exPastePasted", { count: result.valueCount }), 2000);
    return true;
  }

  function deleteEmptyLines() {
    const currentView = view.value;
    if (!currentView || props.readOnly) return;

    const state = currentView.state;
    const selection = state.selection.main;
    const changes = blankLineDeletionChanges(state.doc, selection);
    if (changes.length === 0) return;

    currentView.dispatch({
      changes,
      scrollIntoView: true,
    });
    focusEditor();
  }

  // Compares the selection (or the whole document when nothing is selected) with the clipboard text.
  async function openClipboardCompare() {
    const currentView = view.value;
    if (!currentView) return;
    const selection = currentView.state.selection.main;
    const selectionOnly = !selection.empty;
    const editorText = selectionOnly ? currentView.state.sliceDoc(selection.from, selection.to) : sqlDocumentText(currentView.state.doc);
    let clipboardText: string;
    try {
      clipboardText = await readTextFromClipboard();
    } catch (e: any) {
      toast(t("editor.contextMenu.pasteClipboardReadFailed", { message: e?.message || String(e) }), 5000);
      return;
    }
    if (!clipboardText) {
      toast(t("editor.clipboardCompare.clipboardEmpty"), 3000);
      return;
    }
    clipboardCompareSnapshot.value = { editorText, clipboardText, selectionOnly };
    clipboardCompareOpen.value = true;
  }

  function openCodeSnapshot() {
    if (selectedSql.value.trim()) {
      codeSnapshotSource.value = { code: selectedSql.value, lang: "sql" };
      codeSnapshotOpen.value = true;
    }
  }

  return {
    delimitedListOpen,
    delimitedListSelectedText,
    codeSnapshotOpen,
    codeSnapshotSource,
    clipboardCompareOpen,
    clipboardCompareSnapshot,
    openClipboardCompare,
    openCodeSnapshot,
    openDelimitedListDialog,
    applyDelimitedListResult,
    copySelectedSqlFromContextMenu,
    copySelectedSqlAsRichTextFromContextMenu,
    cutSelectedSqlFromContextMenu,
    pasteClipboardSqlFromContextMenu,
    pasteClipboardSqlRestoringSource,
    toggleCommentFromContextMenu,
    toggleBlockCommentFromContextMenu,
    selectAllSqlFromContextMenu,
    convertSelectedSqlCase,
    convertSelectedNamingStyle,
    pasteClipboardAsSqlInCondition,
    deleteEmptyLines,
  };
}
