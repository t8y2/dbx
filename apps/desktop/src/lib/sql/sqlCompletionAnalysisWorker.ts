import type { EditorState } from "@codemirror/state";
import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { shouldAnalyzeSqlInBackground } from "@/lib/editor/queryEditorLargeDocument";
import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { BOUNDED_STATEMENT_WINDOW_PADDING } from "./insertValueHints";
import { resolveLexicalLeafFromSyntaxTree, resolveStatementWindowFromSyntaxTree } from "./sqlSyntaxTreeWindow";
import { analyzeSqlCompletion, type SqlCompletionAnalysisRequest } from "./sqlCompletionAnalysis";
import { createSqlAnalysisWorker } from "./sqlAnalysisWorker";

export function completionCursorSyntax({ sql, cursor }: SqlCompletionAnalysisRequest, state?: EditorState): SqlCompletionAnalysisRequest["cursorSyntax"] {
  // Whitespace triggers also consult the preceding token and sometimes the
  // preceding statement. Never substitute a single cursor window for those.
  if (!state || !shouldAnalyzeSqlInBackground(state.doc.length, state.doc.lines) || /\s/.test(sql[cursor - 1] ?? "")) return;
  if (cursor < 0 || cursor > sql.length || sqlDocumentText(state.doc) !== sql || !syntaxTreeAvailable(state)) return;
  const tree = syntaxTree(state);
  if (tree.length !== sql.length || tree.topNode.name !== "Script") return;
  const lexical = resolveLexicalLeafFromSyntaxTree(state, cursor);
  const window = resolveStatementWindowFromSyntaxTree(state, cursor, BOUNDED_STATEMENT_WINDOW_PADDING);
  if (lexical && window) return { cursor, lexical, window };
}

export function createSqlCompletionAnalysisWorker() {
  const worker = createSqlAnalysisWorker(() => new Worker(new URL("./sqlCompletionAnalysis.worker.ts", import.meta.url), { type: "module" }), analyzeSqlCompletion);
  return {
    ...worker,
    analyze: (input: SqlCompletionAnalysisRequest, editorState?: EditorState) => worker.analyze({ ...input, cursorSyntax: completionCursorSyntax(input, editorState) }, () => analyzeSqlCompletion(input, editorState), editorState?.doc),
  };
}
