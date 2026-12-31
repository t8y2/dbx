import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { buildSqlAliasRenamePlan, MAX_ALIAS_RENAME_SQL_LENGTH, resolveSqlAliasRenameTarget, type SqlAliasRenamePlanResult, type SqlAliasRenameSelection, type SqlAliasRenameTarget } from "@/lib/sql/semantic/aliasRename";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import { resolveSqlStatementWindow, resolveStatementWindowFromSyntaxTree } from "@/lib/sql/sqlSyntaxTreeWindow";
import type { SqlSemanticBuildOptions, SqlSemanticSpan } from "@/lib/sql/semantic/types";

export interface SqlAliasRenameSession {
  statementOffset: number;
  statementSql: string;
  target: SqlAliasRenameTarget;
  documentOccurrences: SqlSemanticSpan[];
  documentActiveSpan: SqlSemanticSpan;
}

export interface SqlAliasRenameHighlightState {
  occurrences: readonly SqlSemanticSpan[];
  active: SqlSemanticSpan;
}

export const setSqlAliasRenameHighlightsEffect = StateEffect.define<SqlAliasRenameHighlightState | null>();

const renameTargetMark = Decoration.mark({ class: "cm-sql-rename-target" });
const renameActiveMark = Decoration.mark({ class: "cm-sql-rename-target cm-sql-rename-target-active" });

const sqlAliasRenameHighlightTheme = EditorView.baseTheme({
  ".cm-sql-rename-target": {
    backgroundColor: "rgb(59 130 246 / 0.16)",
    boxShadow: "inset 0 0 0 1px rgb(59 130 246 / 0.45)",
    borderRadius: "2px",
  },
  ".cm-sql-rename-target-active": {
    backgroundColor: "rgb(59 130 246 / 0.26)",
    boxShadow: "inset 0 0 0 1.5px rgb(59 130 246 / 0.8)",
  },
  "&dark .cm-sql-rename-target": {
    backgroundColor: "rgb(96 165 250 / 0.2)",
    boxShadow: "inset 0 0 0 1px rgb(96 165 250 / 0.5)",
  },
  "&dark .cm-sql-rename-target-active": {
    backgroundColor: "rgb(96 165 250 / 0.32)",
    boxShadow: "inset 0 0 0 1.5px rgb(147 197 253 / 0.85)",
  },
});

const sqlAliasRenameHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setSqlAliasRenameHighlightsEffect)) {
        const value = effect.value;
        if (!value || value.occurrences.length === 0) return Decoration.none;
        const docLength = transaction.state.doc.length;
        const marks = value.occurrences
          .filter((span) => span.start >= 0 && span.end > span.start && span.end <= docLength)
          .map((span) => {
            const isActive = span.start === value.active.start && span.end === value.active.end;
            return (isActive ? renameActiveMark : renameTargetMark).range(span.start, span.end);
          });
        return Decoration.set(marks, true);
      }
    }
    if (transaction.docChanged) return Decoration.none;
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function createSqlAliasRenameHighlightExtension(): Extension {
  return [sqlAliasRenameHighlightField, sqlAliasRenameHighlightTheme];
}

export function resolveSqlAliasRenameSession(state: EditorState, selectionOrPosition?: number | SqlAliasRenameSelection, options: SqlSemanticBuildOptions = {}): SqlAliasRenameSession | null {
  const main = state.selection.main;
  const selection: SqlAliasRenameSelection =
    selectionOrPosition === undefined
      ? { from: main.from, to: main.to }
      : typeof selectionOrPosition === "number"
        ? { from: selectionOrPosition, to: selectionOrPosition }
        : {
            from: Math.min(selectionOrPosition.from, selectionOrPosition.to),
            to: Math.max(selectionOrPosition.from, selectionOrPosition.to),
          };

  const anchor = selection.from;
  let window = resolveStatementWindowFromSyntaxTree(state, anchor);
  if (!window) {
    if (state.doc.length > MAX_ALIAS_RENAME_SQL_LENGTH) return null;
    window = resolveSqlStatementWindow(state.doc.toString(), anchor, state, resolveSqlDialectId(options), options.parameterOptions);
  }
  if (!window || window.to - window.from > MAX_ALIAS_RENAME_SQL_LENGTH) return null;
  if (selection.from < window.from || selection.to > window.to) return null;

  const statementSql = state.doc.sliceString(window.from, window.to);
  const target = resolveSqlAliasRenameTarget(statementSql, { from: selection.from - window.from, to: selection.to - window.from }, options);
  if (!target) return null;

  return {
    statementOffset: window.from,
    statementSql,
    target,
    documentOccurrences: target.occurrences.map((span) => ({
      start: window.from + span.start,
      end: window.from + span.end,
    })),
    documentActiveSpan: {
      start: window.from + target.activeOccurrence.start,
      end: window.from + target.activeOccurrence.end,
    },
  };
}

export function applySqlAliasRenameSession(view: EditorView, session: SqlAliasRenameSession, rawNewName: string, options: SqlSemanticBuildOptions = {}): SqlAliasRenamePlanResult | null {
  const endOffset = session.statementOffset + session.statementSql.length;
  if (endOffset > view.state.doc.length) return null;
  if (view.state.doc.sliceString(session.statementOffset, endOffset) !== session.statementSql) return null;

  const plan = buildSqlAliasRenamePlan(session.statementSql, session.target, rawNewName, {
    ...options,
    statementOffset: session.statementOffset,
  });
  if (!plan.ok) return plan;

  if (plan.changed) {
    view.dispatch({
      changes: plan.edits.map((edit) => ({ from: edit.start, to: edit.end, insert: edit.newText })),
      selection: { anchor: plan.nextCursor },
      effects: setSqlAliasRenameHighlightsEffect.of(null),
      scrollIntoView: true,
      // Use a non-`input.*` userEvent so CodeMirror's `activateOnTyping` autocompletion
      // does not pop up over the editor right after an alias rename commits.
      userEvent: "refactor.renameAlias",
    });
  } else {
    view.dispatch({
      effects: setSqlAliasRenameHighlightsEffect.of(null),
    });
  }

  return plan;
}
