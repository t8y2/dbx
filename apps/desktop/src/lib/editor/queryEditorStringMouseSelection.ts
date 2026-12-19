import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";
import { EditorSelection, findClusterBreak, type EditorState, type SelectionRange } from "@codemirror/state";
import type { EditorView, MouseSelectionStyle, ViewUpdate } from "@codemirror/view";
import { analyzeSqlSemanticSelectionRanges, sqlStringContentRangeAt, trimSqlStringWildcardBoundaries, type SqlSemanticSelectionAnalysis, type SqlSemanticSelectionOptions } from "@/lib/editor/sqlSemanticSelectionRanges";
import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

export interface QueryEditorStringMouseSelectionOptions extends SqlSemanticSelectionOptions {
  language?: "sql" | "text";
  composing?: boolean;
  /**
   * When false the double click keeps the platform default "select one word"
   * behaviour instead of selecting the whole string literal. Defaults to true
   * so callers that do not opt in keep the historical behaviour.
   */
  selectStringContent?: boolean;
}

interface PointerPosition {
  pos: number;
  assoc: -1 | 1;
}

function groupAt(state: EditorState, position: PointerPosition): SelectionRange {
  const line = state.doc.lineAt(position.pos);
  if (line.length === 0) return EditorSelection.cursor(position.pos);
  let bias = position.assoc;
  const linePosition = position.pos - line.from;
  if (linePosition === 0) bias = 1;
  else if (linePosition === line.length) bias = -1;

  let from = linePosition;
  let to = linePosition;
  if (bias < 0) from = findClusterBreak(line.text, linePosition, false);
  else to = findClusterBreak(line.text, linePosition);
  const categorize = state.charCategorizer(position.pos);
  const category = categorize(line.text.slice(from, to));
  while (from > 0) {
    const previous = findClusterBreak(line.text, from, false);
    if (categorize(line.text.slice(previous, from)) !== category) break;
    from = previous;
  }
  while (to < line.length) {
    const next = findClusterBreak(line.text, to);
    if (categorize(line.text.slice(to, next)) !== category) break;
    to = next;
  }
  return EditorSelection.range(from + line.from, to + line.from);
}

function semanticOrDefaultRange(state: EditorState, position: PointerPosition, options: SqlSemanticSelectionOptions, analysis: SqlSemanticSelectionAnalysis): SelectionRange {
  const semantic = sqlStringContentRangeAt(sqlDocumentText(state.doc), position.pos, position.assoc, options, analysis);
  if (!semantic) return groupAt(state, position);
  const trimmed = trimSqlStringWildcardBoundaries(sqlDocumentText(state.doc), semantic);
  return EditorSelection.range(trimmed.from, trimmed.to);
}

/**
 * True when the pointer is on or inside a single-line string literal.
 *
 * Double-clicking any word asks every registered mouse selection style for a
 * style, so the full-document string analysis must not run for an ordinary
 * table name. Tokenizing just the clicked line is enough: a string literal
 * that could be selected is always closed on one line (`stringContentRange`
 * rejects literals containing a newline). A line-local false positive only
 * costs the full analysis that would have run anyway.
 */
function lineMayContainStringAt(view: EditorView, position: number, assoc: -1 | 1, options: SqlSemanticSelectionOptions): boolean {
  const line = view.state.doc.lineAt(Math.min(position, view.state.doc.length));
  if (!line.text.includes("'") && !line.text.includes('"') && !line.text.includes("$")) return false;
  const dialect = sqlSemanticDialectFor(options);
  const bracketQuotedIdentifiers = dialect.identifierQuotes.some((quote) => quote.open === "[" && quote.close === "]");
  const tokens = tokenizeSqlSemantic(line.text, dialect.id, { squareBracketsAsDelimiters: !bracketQuotedIdentifiers });
  const character = position - line.from + (assoc < 0 ? -1 : 0);
  return tokens.some((token) => token.kind === "string" && token.closed !== false && token.span.start <= character && character < token.span.end);
}

export function createQueryEditorStringMouseSelection(view: EditorView, event: MouseEvent, options: QueryEditorStringMouseSelectionOptions = {}): MouseSelectionStyle | null {
  if (options.selectStringContent === false) return null;
  if (event.button !== 0 || event.detail !== 2 || event.altKey || options.composing || options.language === "text") return null;
  let start = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY }, false);
  if (!lineMayContainStringAt(view, start.pos, start.assoc, options)) return null;
  let analysis = analyzeSqlSemanticSelectionRanges(sqlDocumentText(view.state.doc), options);
  const semantic = sqlStringContentRangeAt(sqlDocumentText(view.state.doc), start.pos, start.assoc, options, analysis);
  if (!semantic) return null;

  const trimmed = trimSqlStringWildcardBoundaries(sqlDocumentText(view.state.doc), semantic);
  let startRange = EditorSelection.range(trimmed.from, trimmed.to);
  let startSelection = view.state.selection;
  return {
    update(update: ViewUpdate) {
      if (!update.docChanged) return;
      start = { pos: update.changes.mapPos(start.pos, start.assoc), assoc: start.assoc };
      startRange = startRange.map(update.changes);
      startSelection = startSelection.map(update.changes);
      analysis = analyzeSqlSemanticSelectionRanges(sqlDocumentText(update.state.doc), options);
    },
    get(currentEvent, extend, multiple) {
      const current = view.posAndSideAtCoords({ x: currentEvent.clientX, y: currentEvent.clientY }, false);
      let range = start.pos === current.pos ? startRange : semanticOrDefaultRange(view.state, current, options, analysis);
      if (start.pos !== current.pos && !extend) {
        const from = Math.min(startRange.from, range.from);
        const to = Math.max(startRange.to, range.to);
        range = from < range.from ? EditorSelection.range(from, to, undefined, undefined, range.assoc) : EditorSelection.range(to, from, undefined, undefined, range.assoc);
      }
      if (extend) return startSelection.replaceRange(startSelection.main.extend(range.from, range.to, range.assoc));
      if (multiple) return startSelection.addRange(range);
      return EditorSelection.create([range]);
    },
  };
}
