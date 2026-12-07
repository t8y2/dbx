import { loadEngine, loadedSqlFormatterEngine } from "@/lib/sql/layout/internals";
import { formatterLanguageForDialect, type SqlFormatDialect } from "@/lib/sql/sqlFormatter";

/**
 * Re-casing SQL keywords in place, without touching identifiers.
 *
 * The toolbar's `a`/`A` button used to only flip the formatter preference, so
 * clicking it changed nothing on screen (issue #11828). It now converts the
 * text immediately *and* updates the preference, which means it needs a
 * keyword-only case conversion.
 *
 * `convertSqlSelectionCase` (the context menu's 转为大写/小写) cannot serve
 * here: it re-cases every non-protected word, so it also rewrites unquoted
 * identifiers — a semantic change on case-sensitive engines (PostgreSQL, MySQL
 * on Linux). "Keywords only" needs to know which words are keywords, and for a
 * multi-word clause the words are not independently classified: in
 * `select by from t group by by` the first `by` is a column while `group by`
 * is one keyword phrase.
 *
 * So classification comes from sql-formatter's own lexer, reached through the
 * `sql-formatter/dist/` alias in {@link loadEngine}. That is also what keeps
 * this in sync with the formatter: the token types below are exactly the ones
 * whose text `keywordCase` rewrites, so a click and a later 格式化 agree.
 */

/**
 * sql-formatter token types that follow `keywordCase`.
 *
 * `RESERVED_FUNCTION_NAME` and `RESERVED_DATA_TYPE` are deliberately absent:
 * the formatter re-cases those under `functionCase` / `dataTypeCase`, and the
 * toolbar button promises "keywords".
 */
const KEYWORD_TOKEN_TYPES = new Set(["RESERVED_SELECT", "RESERVED_CLAUSE", "RESERVED_SET_OPERATION", "RESERVED_JOIN", "RESERVED_KEYWORD", "RESERVED_KEYWORD_PHRASE", "ARRAY_KEYWORD", "CASE", "WHEN", "THEN", "ELSE", "END", "BETWEEN", "AND", "OR", "XOR", "LIMIT"]);

export interface SqlKeywordSpan {
  from: number;
  to: number;
}

export type SqlKeywordCaseMode = "upper" | "lower";

/**
 * PostgreSQL has no backtick identifiers, but users paste MySQL-style SQL into
 * a PostgreSQL editor. DBX's formatter options already treat complete backtick
 * spans as opaque so formatting survives that; the tokenizer needs the same
 * allowance or one pasted identifier would abort the whole scan.
 */
const POSTGRES_BACKTICK_PARAM_TYPES = { custom: [{ regex: "`(?:``|[^`])*`" }] };

/**
 * The keyword spans of `sql`, as offsets into that exact string, in order.
 *
 * Returns `null` — never a partial list — when this input cannot be classified:
 * a non-SQL dialect (Cypher), sql-formatter internals unavailable, or an input
 * the lexer rejects (an unclosed string, i.e. mid-typing). Callers leave the
 * text alone on `null`; guessing is what could rewrite an identifier.
 */
export async function loadSqlKeywordSpans(sql: string, dialect: SqlFormatDialect): Promise<SqlKeywordSpan[] | null> {
  if (!sql.trim()) return [];
  const language = formatterLanguageForDialect(dialect);
  if (!language) return null;

  const engine = await loadEngine();
  if (!engine) return null;

  const dialectOptions = engine.dialects[language] ?? engine.dialects.sql;
  if (!dialectOptions) return null;

  const paramTypes = language === "postgresql" ? POSTGRES_BACKTICK_PARAM_TYPES : {};
  let tokens;
  try {
    tokens = engine.createDialect(dialectOptions).tokenizer.tokenize(sql, paramTypes);
  } catch {
    return null;
  }

  const spans: SqlKeywordSpan[] = [];
  for (const token of tokens) {
    if (!KEYWORD_TOKEN_TYPES.has(token.type as string)) continue;
    // `raw` is verbatim source, so a phrase that spans a line break still
    // slices back to exactly those characters.
    spans.push({ from: token.start, to: token.start + token.raw.length });
  }
  return spans;
}

/**
 * Re-cases the keyword `spans` intersecting `[from, to)`, copying every other
 * byte through untouched.
 *
 * `spans` come from {@link loadSqlKeywordSpans} for the same document text, so
 * this stays a pure slice-and-join with no re-tokenizing. Returns the converted
 * slice, or that slice unchanged when no keyword actually differs in case.
 */
export function applySqlKeywordCase(sql: string, range: { from: number; to: number }, mode: SqlKeywordCaseMode, spans: readonly SqlKeywordSpan[]): string {
  const from = Math.max(0, Math.min(range.from, sql.length));
  const to = Math.max(from, Math.min(range.to, sql.length));

  let converted = "";
  let cursor = from;
  let changed = false;
  for (const span of spans) {
    const start = Math.max(from, span.from);
    const end = Math.min(to, span.to);
    if (end <= start) continue;
    converted += sql.slice(cursor, start);
    const text = sql.slice(start, end);
    const replacement = mode === "upper" ? text.toUpperCase() : text.toLowerCase();
    if (replacement !== text) changed = true;
    converted += replacement;
    cursor = end;
  }

  if (!changed) return sql.slice(from, to);
  converted += sql.slice(cursor, to);
  return converted;
}

export interface SqlKeywordWordReplacement {
  /** Offset of the word inside the text passed to {@link casedKeywordBefore}. */
  from: number;
  to: number;
  insert: string;
}

/**
 * Replacement for the keyword word that ends `text`, or `null` when the token
 * ending at the caret is not a keyword or already has the requested case.
 *
 * Same lexer and token-type set as {@link loadSqlKeywordSpans}, so a keyword
 * re-cased while typing always agrees with what a later format would produce.
 * Callers pass a window that ends exactly at the caret (bounded by the current
 * statement); only the token's last word is re-cased, because a multi-word
 * phrase such as `GROUP BY` has already had its earlier words converted at
 * their own boundaries while the user typed them.
 *
 * `followingText` is the character(s) just typed after the caret. Dialect
 * post-processing reads the token *after* the word — MySQL's `SET` is a
 * data type only in front of `(`, and the formatter reclassifies it there — so
 * the classification must see the trigger the user typed or it would rewrite
 * a data type the formatter leaves alone.
 *
 * `END` is a non-reserved word in the MySQL family (`select * from end` names a
 * table) while the lexer marks every END as a keyword, so it only converts when
 * it closes a `CASE`; a stored-routine `BEGIN … END` block is a deliberate,
 * harmless miss rather than a wrong rewrite of the block's closer.
 *
 * Synchronous by design (typing path). When the formatter engine has not been
 * imported yet this warms the cache and returns `null`; the typing-path caller
 * then classifies that one keystroke from the editor's syntax tree instead of
 * waiting on the import (see queryEditorKeywordCaseOnType.ts).
 */
export function casedKeywordBefore(text: string, dialect: SqlFormatDialect, mode: SqlKeywordCaseMode, followingText = ""): SqlKeywordWordReplacement | null {
  if (!text) return null;
  const language = formatterLanguageForDialect(dialect);
  if (!language) return null;

  const engine = loadedSqlFormatterEngine();
  if (!engine) {
    void loadEngine();
    return null;
  }

  const dialectOptions = engine.dialects[language] ?? engine.dialects.sql;
  if (!dialectOptions) return null;

  const paramTypes = language === "postgresql" ? POSTGRES_BACKTICK_PARAM_TYPES : {};
  let tokens;
  try {
    tokens = engine.createDialect(dialectOptions).tokenizer.tokenize(text + followingText, paramTypes);
  } catch {
    return null;
  }

  // The token the typed character terminates — not necessarily the last token,
  // because `followingText` adds the character(s) after it as context.
  const caretIndex = tokens.findIndex((token) => token.start + token.raw.length === text.length);
  if (caretIndex < 0) return null;
  const caretToken = tokens[caretIndex]!;
  if (!KEYWORD_TOKEN_TYPES.has(caretToken.type as string)) return null;
  if (caretToken.type === "END" && !closesCase(tokens, caretIndex)) return null;

  const word = /[\p{L}\p{N}_$#]+$/u.exec(caretToken.raw)?.[0];
  if (!word) return null;
  const cased = mode === "upper" ? word.toUpperCase() : word.toLowerCase();
  if (cased === word) return null;
  return { from: text.length - word.length, to: text.length, insert: cased };
}

/** The tokenizer fields the keyword decision reads. */
interface KeywordCaseToken {
  readonly type: string;
  readonly raw: string;
  readonly start: number;
}

/**
 * Whether the END token at `index` closes a CASE expression.
 *
 * The lexer is context-free and types every END as a keyword, but END is a
 * non-reserved word in the MySQL family — `select * from end` names a table
 * that would break on a case-sensitive `lower_case_table_names=0` server.
 * Counting the CASE/END balance backwards is the one grammar fact the token
 * stream can answer; an END with no open CASE (a routine block's closer) is a
 * deliberate, harmless miss rather than a wrong rewrite.
 */
function closesCase(tokens: readonly KeywordCaseToken[], index: number): boolean {
  let openCases = 0;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const type = tokens[cursor]!.type as string;
    if (type === "END") {
      openCases += 1;
    } else if (type === "CASE") {
      if (openCases === 0) return true;
      openCases -= 1;
    }
  }
  return false;
}
