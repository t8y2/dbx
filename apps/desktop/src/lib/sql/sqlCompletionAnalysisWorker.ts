import type { EditorState } from "@codemirror/state";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { shouldAnalyzeSqlInBackground } from "@/lib/editor/queryEditorLargeDocument";
import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { BOUNDED_STATEMENT_WINDOW_PADDING } from "./insertValueHints";
import { resolveLexicalLeafFromSyntaxTree, resolveStatementWindowFromSyntaxTree } from "./sqlSyntaxTreeWindow";
import { analyzeSqlCompletion, type SqlCompletionAnalysisRequest } from "./sqlCompletionAnalysis";
import { createSqlAnalysisWorker } from "./sqlAnalysisWorker";

export function completionCursorSyntax({ sql, cursor }: SqlCompletionAnalysisRequest, state?: EditorState): SqlCompletionAnalysisRequest["cursorSyntax"] {
  if (!state || !shouldAnalyzeSqlInBackground(state.doc.length, state.doc.lines)) return;
  if (cursor < 0 || cursor > sql.length || sqlDocumentText(state.doc) !== sql || !syntaxTreeAvailable(state)) return;
  const tree = syntaxTree(state);
  if (tree.length !== sql.length || tree.topNode.name !== "Script") return;
  const lexical = resolveLexicalLeafFromSyntaxTree(state, cursor);
  const window = resolveStatementWindowFromSyntaxTree(state, cursor, BOUNDED_STATEMENT_WINDOW_PADDING);
  if (!lexical || !window) return;
  if (/\s/.test(sql[cursor - 1] ?? "")) {
    // Whitespace also consults cursor - 1. Only share the window if both
    // positions agree. UPDATE suggestions can inspect a third, earlier statement.
    const previous = resolveStatementWindowFromSyntaxTree(state, cursor - 1, BOUNDED_STATEMENT_WINDOW_PADDING);
    if (!previous || previous.from !== window.from || previous.to !== window.to || /update/i.test(sql.slice(window.from, window.to))) return;
    return { cursor, lexical, window, whitespaceWindow: previous };
  }
  return { cursor, lexical, window };
}

export function createSqlCompletionAnalysisWorker() {
  const worker = createSqlAnalysisWorker(() => new Worker(new URL("./sqlCompletionAnalysis.worker.ts", import.meta.url), { type: "module" }), analyzeSqlCompletion);
  return {
    ...worker,
    analyze: (input: SqlCompletionAnalysisRequest, editorState?: EditorState) => worker.analyze({ ...input, cursorSyntax: completionCursorSyntax(input, editorState) }, () => analyzeSqlCompletion(input, editorState), editorState?.doc),
  };
}
