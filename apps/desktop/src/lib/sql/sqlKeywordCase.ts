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

/**
 * MySQL words the server accepts as unquoted identifiers but sql-formatter's
 * MySQL grammar still types as `RESERVED_CLAUSE`.
 *
 * Derived from MySQL 8.0's keyword list (entries not marked `(R)`) intersected
 * with the words sql-formatter 15.9.0 classifies into a token type
 * {@link KEYWORD_TOKEN_TYPES} rewrites: the only words this feature could
 * rewrite while a case-sensitive server (`lower_case_table_names=0`) would
 * then resolve a different object. Every other non-reserved keyword never
 * reaches the conversion set, and on the non-MySQL dialects (PostgreSQL,
 * Oracle, SQL Server, SQLite) unquoted identifiers fold to one case or the
 * default collation ignores case, so recasing cannot change which object is
 * referenced there.
 *
 * A word in this set only converts when {@link keywordPositionConfirmed} finds
 * it in a keyword position; `select * from commit` names a table. Re-derive the
 * intersection when upgrading sql-formatter — a new version that starts typing
 * another non-reserved keyword would silently widen the rewrite surface.
 */
const MYSQL_NON_RESERVED_KEYWORDS: ReadonlySet<string> = new Set(["binlog", "clone", "commit", "execute", "flush", "handler", "help", "modify", "offset", "prepare", "reset", "restart", "rollback", "savepoint", "shutdown", "truncate", "xa"]);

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
 * `followingText` is the text after the caret: the character(s) just typed plus
 * whatever already stood to their right. Dialect post-processing reads the
 * token *after* the word — MySQL's `set` is the data type only in front of `(`,
 * and the formatter reclassifies it there — so the classification must see that
 * character (typed now, or already present when a space is inserted inside
 * `set(...)`) or it would rewrite a data type the formatter leaves alone. Only
 * single-character tokens can flip those dialect rules, so a caller-bounded and
 * possibly truncated tail cannot misclassify the caret token.
 *
 * Two words can be keywords lexically yet identifiers in the statement, and a
 * rewrite would then name a different object on a case-sensitive server:
 * `END` (non-reserved in the MySQL family — only a CASE closer converts, see
 * {@link closesCase}) and the {@link MYSQL_NON_RESERVED_KEYWORDS} clause words
 * (`select * from commit` — only a keyword position converts, see
 * {@link keywordPositionConfirmed}). A stored-routine `BEGIN … END` block is a
 * deliberate, harmless miss rather than a wrong rewrite of the block's closer.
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

  const word = /[\p{L}\p{N}_$#]+$/u.exec(caretToken.raw)?.[0];
  if (!word) return null;
  if (caretToken.type === "END" && !closesCase(tokens, caretIndex)) return null;
  if (language === "mysql" && MYSQL_NON_RESERVED_KEYWORDS.has(word.toLowerCase()) && !keywordPositionConfirmed(tokens, caretIndex, caretToken)) return null;

  const cased = mode === "upper" ? word.toUpperCase() : word.toLowerCase();
  if (cased === word) return null;
  return { from: text.length - word.length, to: text.length, insert: cased };
}

/**
 * Whether the word needs the statement's token stream to classify — the
 * syntax-tree fallback cannot answer, so the caller must postpone it to the
 * deferred queue instead of converting from the tree alone.
 */
export function keywordNeedsTokenContext(word: string, dialect: SqlFormatDialect): boolean {
  if (word.toLowerCase() === "end") return true;
  return formatterLanguageForDialect(dialect) === "mysql" && MYSQL_NON_RESERVED_KEYWORDS.has(word.toLowerCase());
}

/** The tokenizer fields the keyword decision reads. */
interface KeywordCaseToken {
  readonly type: string;
  readonly raw: string;
  readonly start: number;
}

/** Token types that complete a value expression, so a CASE closer may follow. */
const VALUE_END_TOKEN_TYPES = new Set(["IDENTIFIER", "NUMBER", "STRING", "CLOSE_PAREN"]);

/** Words typed as keywords whose case change never alters an identifier. */
const VALUE_END_KEYWORDS = new Set(["null", "true", "false"]);

/** Trivia the position scans skip (sql-formatter does not emit whitespace). */
const INSIGNIFICANT_TOKEN_TYPES = new Set(["WHITESPACE", "COMMENT", "BLOCK_COMMENT", "LINE_COMMENT", "DELIMITER"]);

/** Whether the token before `index` completes a value expression. */
function endsValueExpression(tokens: readonly KeywordCaseToken[], index: number): boolean {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const token = tokens[cursor]!;
    if (INSIGNIFICANT_TOKEN_TYPES.has(token.type as string)) continue;
    return VALUE_END_TOKEN_TYPES.has(token.type as string) || VALUE_END_KEYWORDS.has(token.raw.toLowerCase());
  }
  return false;
}

/**
 * Whether the END token at `index` closes a CASE expression.
 *
 * The lexer is context-free and types every END as a keyword, but END is a
 * non-reserved word in the MySQL family — `select * from end` names a table
 * that would break on a case-sensitive `lower_case_table_names=0` server. The
 * token stream cannot prove the pairing the way a parser could, so three
 * independent facts must line up, which is what a CASE closer satisfies and an
 * identifier does not:
 *
 * - scanning back, the END sits in the same parenthesis nesting as an
 *   unmatched CASE (`case when exists (select 1 from end)` puts the table name
 *   inside an unclosed subquery, so the CASE outside it cannot be its closer);
 * - the END is immediately preceded by a completed value expression (an END
 *   right after WHEN, an operator or a comma is a name, not a closer);
 * - the CASE/END balance stays open once ENDs without a value before them are
 *   ignored (identifiers named end inside the CASE do not consume the CASE).
 *
 * An END with no open CASE (a routine block's closer) is a deliberate,
 * harmless miss rather than a wrong rewrite.
 */
function closesCase(tokens: readonly KeywordCaseToken[], index: number): boolean {
  if (!endsValueExpression(tokens, index)) return false;
  let parenDepth = 0;
  let openCases = 0;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const type = tokens[cursor]!.type as string;
    if (type === "CLOSE_PAREN") {
      parenDepth += 1;
    } else if (type === "OPEN_PAREN") {
      if (parenDepth > 0) {
        parenDepth -= 1;
      } else {
        // Crossing the group's opener: a CASE found inside this group still
        // encloses the END (`f(case … end)`), one beyond it cannot close it
        // (`case when … (select … from end` puts the END in another group).
        return openCases > 0;
      }
    } else if (parenDepth > 0) {
      continue;
    } else if (type === "END") {
      // Only a value-ending END can have closed a CASE; `when end` is a name.
      if (endsValueExpression(tokens, cursor)) openCases -= 1;
    } else if (type === "CASE") {
      openCases += 1;
    }
  }
  return openCases > 0;
}

/**
 * Whether a non-reserved MySQL clause word (`commit`, `offset`, `truncate`, …)
 * stands where the grammar can only read it as a keyword.
 *
 * These words start a statement (`COMMIT`, `SAVEPOINT s`, `FLUSH TABLES`) or
 * follow a completed value (`LIMIT 1 OFFSET 5`, `ALTER TABLE t MODIFY`). In a
 * name position — after `FROM`, a comma, `(`, an operator or another clause
 * keyword — an unquoted occurrence is an identifier: `select * from commit`
 * names a table. A multi-word phrase (`GROUP BY`, `START TRANSACTION`) is
 * matched by the lexer as one token, which is itself the context confirmation.
 */
function keywordPositionConfirmed(tokens: readonly KeywordCaseToken[], index: number, token: KeywordCaseToken): boolean {
  if (/\s/u.test(token.raw)) return true;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const previous = tokens[cursor]!;
    if (INSIGNIFICANT_TOKEN_TYPES.has(previous.type as string)) continue;
    return VALUE_END_TOKEN_TYPES.has(previous.type as string) || VALUE_END_KEYWORDS.has(previous.raw.toLowerCase());
  }
  // Start of the statement window: the position these statement keywords take.
  return true;
}
