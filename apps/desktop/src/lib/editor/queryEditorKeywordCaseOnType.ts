import type { ChangeSet, EditorState, Transaction, TransactionSpec } from "@codemirror/state";
import { StreamLanguage, language, syntaxTree } from "@codemirror/language";
import { casedKeywordBefore, keywordNeedsTokenContext, type SqlKeywordCaseMode } from "@/lib/sql/sqlKeywordCase";
import { loadedSqlFormatterEngine, loadEngine } from "@/lib/sql/layout/internals";
import { isSqlCommentContext, isSqlStringLiteralContext } from "@/lib/sql/sqlCompletion";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { resolveLexicalLeafFromSyntaxTree, resolveStatementWindowFromSyntaxTree } from "@/lib/sql/sqlSyntaxTreeWindow";
import { expandToSqlStatementWindow, type TextRange } from "@/lib/sql/insertValueHints";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import type { SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import type { DatabaseType } from "@/types/database";

/**
 * Re-casing the keyword just typed, the way DBeaver's
 * `SQL_FORMAT_KEYWORD_CASE_AUTO` does: when a space, punctuation character or
 * line break is entered, the word right before it is rewritten to
 * `sqlFormatter.keywordCase` — in the same update as the typed character, so one
 * keystroke stays one undo step.
 *
 * A transaction filter (rather than a Space keymap branch or an input handler)
 * because the three trigger kinds reach the document through different paths —
 * Space through the completion keymap or the browser input event, Enter through
 * `insertQueryEditorNewline` or CodeMirror's newline command — and the filter is
 * the one hook that sees all of them. `keepQueryEditorPasteCaretOnLastContentLine`
 * already establishes the `[transaction, { ...sequential: true }]` shape used
 * here for the follow-up edit.
 */

/** Statement windows past this size are left alone: tokenizing them per keypress is not free. */
const KEYWORD_CASE_WINDOW_MAX_CHARS = 16 * 1024;

/**
 * Documents past this size are also left alone when the syntax tree cannot
 * provide the statement window; the scanner fallback needs the whole text.
 */
const KEYWORD_CASE_FULL_DOC_MAX_CHARS = 200_000;

const IDENTIFIER_CHARACTER = /[\p{L}\p{N}_$#]/u;

/** The word the trigger character is terminating, at the end of the text before it. */
const TRAILING_WORD = /[\p{L}_][\p{L}\p{N}_$#]*$/u;

/** Characters that open a quoted identifier/literal or a qualifier segment. */
const NON_KEYWORD_PRECEDING_CHARACTERS = new Set(['"', "`", "'", "[", "."]);

/**
 * How far past the word the lookahead for a qualifier dot scans. The gap is
 * normally one space or a line break plus indent; the bound only protects the
 * keystroke cost on large statements. Callers report a clipped lookahead to
 * {@link isQualifierSegment}, which fails closed instead of guessing.
 */
const QUALIFIER_LOOKAHEAD_MAX_CHARS = 4 * 1024;

/**
 * How far before the word the bounded scan looks for comment syntax that could
 * hide its qualifier dot.
 *
 * Only trivia directly attached to the word can do that — a comment further up
 * the statement cannot change the token that ends right before the word — so
 * the gate below looks no further than this. Everything the scan cannot see
 * (a block comment longer than the bound, a long line comment whose marker
 * sits outside it) makes the answer *unknown*, not "unqualified": the lexed
 * view of the statement window decides instead (see
 * {@link trailingTriviaNeedsLexing}).
 */
const QUALIFIER_TRIVIA_MAX_CHARS = 4 * 1024;

/**
 * How much text past the caret is passed to the classifier as right-hand
 * context. Only the immediately following token can flip a dialect's keyword
 * classification (MySQL's `set` is a data type only directly before `(`), so a
 * short bound suffices; the tokens that decide are single characters, which
 * truncation cannot turn into a different type.
 */
const KEYWORD_CASE_FOLLOWING_MAX_CHARS = 256;

function hasLezerSqlGrammar(state: EditorState): boolean {
  const mounted = state.facet(language);
  return !!mounted && !(mounted instanceof StreamLanguage);
}

export interface QueryEditorKeywordCaseOnTypeOptions {
  /** The user's `autoKeywordCase` preference; read per transaction so toggling it applies immediately. */
  enabled: () => boolean;
  /** The formatter's keyword case; `preserve` disables conversion. */
  keywordCase: () => SqlKeywordCaseMode | "preserve";
  dialect: () => SqlFormatDialect;
  databaseType: () => DatabaseType | undefined;
  /**
   * Called when a trigger cannot be classified yet (engine import still pending
   * and no usable syntax tree). The caller should enqueue it with
   * {@link createDeferredKeywordCaseQueue}.
   */
  onPending?: (pending: PendingKeywordCase) => void;
}

/** A trigger captured for later classification (see {@link deferredKeywordReplacement}). */
export interface PendingKeywordCase {
  word: string;
  wordFrom: number;
  wordEnd: number;
  /** The character(s) the trigger inserted right after the word (space, punctuation, line break + indent). */
  trigger: string;
  dialect: SqlFormatDialect;
  databaseType: DatabaseType | undefined;
  mode: SqlKeywordCaseMode;
}

/**
 * Whether `text` is a character whose entry should convert the word before it.
 *
 * Mirrors DBeaver: a line break, or exactly one character that cannot continue
 * an identifier. A dot is excluded on purpose — `t.select` is a qualified
 * identifier, and recasing the segment before the dot would rewrite a column
 * name (the one deliberate difference from DBeaver).
 */
function isKeywordCaseTrigger(text: string): boolean {
  if (text === "\n" || text === "\r" || text === "\r\n") return true;
  // Indented newline commands insert the line break plus the indent in one edit.
  if (/^\r?\n/.test(text)) return true;
  if (text.length !== 1) return false;
  if (IDENTIFIER_CHARACTER.test(text)) return false;
  return text !== ".";
}

/**
 * Whether the word is one segment of a qualified identifier, judged from the
 * statement text on both sides of it.
 *
 * The single-character check in the filter catches `t.select` and quoted
 * segments, but SQL allows whitespace around the qualifier dot (`t . select`,
 * `t. select`, `t .\n  select`) and sql-formatter's lexer still classifies the
 * segment after such a dot as a keyword (`RESERVED_SELECT`), so the raw text
 * has to decide. A dot after the word matters too: typing a space inside an
 * existing `end.col` must not turn the qualifier into `END`.
 *
 * `after` starts at the word's end and includes the typed trigger. A dot
 * directly followed by a digit is a decimal literal (`select .5`), not a
 * qualifier, so that case keeps converting.
 *
 * SQL comments are whitespace as far as the grammar is concerned, so a block
 * comment between the dot and the segment (`t.` + comment + `select`) is the
 * same qualified segment as `t. select` while the lexer still calls the segment
 * a keyword (verified against sql-formatter's bundled dialects). The raw-text
 * checks above cannot see the dot behind a comment, and prose such as
 * `-- see t.col.` can satisfy them without any qualifier, so when a comment
 * attaches to the word it is the lexed view — not the regexes — that decides.
 *
 * `afterTruncated` says whether `after` was clipped at
 * {@link QUALIFIER_LOOKAHEAD_MAX_CHARS} instead of at the statement end. A
 * clipped side that shows only trivia leaves the dot undecided past the bound,
 * so both sides fail closed there instead of claiming "not qualified".
 *
 * Nested block comments are a second source of disagreement: for some
 * databases the real lexer nests them (see
 * {@link NESTED_BLOCK_COMMENT_DIALECTS}) while the guard's tokenizer ends a
 * comment at the first closer, so its token stream would read the text after
 * the inner closer as code and convert a qualified segment whose dot sits
 * behind the outer comment. When a nested block comment is found, that
 * dialect's conversions fail closed rather than trust either lexer.
 */
function isQualifierSegment(before: string, after: string, afterTruncated: boolean, databaseType: DatabaseType | undefined, formatDialect: SqlFormatDialect): boolean {
  const dialectId = resolveSqlDialectId({ databaseType });
  // Each side must decide independently: a comment on one side cannot hide a qualifier on the other.
  const nestedCommentsPossible = NESTED_BLOCK_COMMENT_DIALECTS.has(formatDialect);
  if (beforeSideQualified(before, dialectId, nestedCommentsPossible)) return true;
  return afterSideQualified(after, afterTruncated, dialectId, nestedCommentsPossible);
}

/**
 * Formatter-dialect keys of the databases whose own SQL lexer nests block
 * comments, so a nested comment there can hide a qualifier dot while
 * `tokenizeSqlSemantic` (which ends a comment at the first closer) reads the
 * text after the inner closer as code.
 *
 * `postgres` → postgresql and `sqlserver` → transactsql nest in sql-formatter
 * itself (15.9.0 `nestedBlockComments`). DuckDB also nests in the database
 * itself, but DBX classifies duckdb with sql-formatter's generic `sql` grammar
 * (see formatterLanguage), which does not — so without this entry the
 * classifier and the guard would agree on a token stream that the real DuckDB
 * lexer contradicts.
 */
const NESTED_BLOCK_COMMENT_DIALECTS: ReadonlySet<SqlFormatDialect> = new Set<SqlFormatDialect>(["postgres", "sqlserver", "duckdb"]);

/**
 * `#` only starts a comment in the MySQL family; in the other dialects it can
 * be an identifier character, so it must not be read as a comment there. This
 * mirrors `tokenizeSqlSemantic`'s own `#` branch — that tokenizer is the single
 * source of truth; keep the two in step.
 */
const HASH_COMMENT_DIALECTS = new Set(["mysql", "doris"]);

const SHARED_COMMENT_MARKER = /\/\*|--/;
const MYSQL_FAMILY_COMMENT_MARKER = /\/\*|--|#/;

function hasCommentMarker(text: string, dialectId: string): boolean {
  return (HASH_COMMENT_DIALECTS.has(dialectId) ? MYSQL_FAMILY_COMMENT_MARKER : SHARED_COMMENT_MARKER).test(text);
}

/**
 * Whether the text before the word may hide its qualifier dot behind a comment,
 * i.e. whether the raw dot regex alone is trustworthy for this side.
 *
 * The comment scan is bounded to {@link QUALIFIER_TRIVIA_MAX_CHARS}, and the
 * unseen remainder is *unknown*, not empty: `t.` + a 5 KiB comment + `select`
 * leaves only comment text and the comment's closing marker in the bounded
 * tail, without the opening marker, and a
 * long line comment leaves its marker outside the tail while the word sits on
 * the next line. In those cases the raw regexes read "not qualified"; the
 * lexed view of the full statement window is the only sound answer, so this
 * returns true — fail closed — whenever the bound leaves the trivia undecided.
 */
function trailingTriviaNeedsLexing(before: string, dialectId: string): boolean {
  const window = before.slice(Math.max(0, before.length - QUALIFIER_TRIVIA_MAX_CHARS));
  // Any comment syntax attached to the word: the dot may sit behind the comment.
  if (hasCommentMarker(window, dialectId)) return true;
  // A block comment may end inside the bound while its `/*` sits outside it.
  if (window.includes("*/")) return true;
  // The whole prefix was examined; nothing else can attach to the word.
  if (before.length <= QUALIFIER_TRIVIA_MAX_CHARS) return false;
  // The prefix is clipped, so a comment or qualifier dot may sit just past the
  // bound. Stay on the regexes only when the clipped tail is ordinary code.
  if (!/\S/u.test(window)) return true;
  const content = window.replace(/\s+$/u, "");
  const lastLineBreak = Math.max(content.lastIndexOf("\n"), content.lastIndexOf("\r"));
  // The nearest content line starts past the bound and the word is on a later
  // line: the content may be the tail of a line comment longer than the bound.
  if (lastLineBreak < 0 && /[\r\n]/u.test(window.slice(content.length))) return true;
  return false;
}

/** Whether the word is a qualified segment judged from the text before it. */
function beforeSideQualified(before: string, dialectId: string, nestedCommentsPossible: boolean): boolean {
  if (!trailingTriviaNeedsLexing(before, dialectId)) return /\.\s*$/u.test(before);
  const tokens = sqlSemanticTokens(before, dialectId);
  // The tokenizer cannot nest block comments: its verdict is exactly what a
  // nesting dialect's lexer would contradict, so stop instead of guessing.
  if (nestedCommentsPossible && hasNestedBlockComment(tokens)) return true;
  return lastSignificantTokenIsDot(tokens);
}

/** Tokens of `text` under the guard's dialect options; comments included. */
function sqlSemanticTokens(text: string, dialectId: string): SqlSemanticToken[] {
  const mysqlLike = HASH_COMMENT_DIALECTS.has(dialectId);
  return tokenizeSqlSemantic(text, dialectId, {
    mysqlDashCommentRequiresWhitespace: mysqlLike,
    mysqlBackslashEscape: mysqlLike,
  });
}

/** `tokens` end with a qualifier dot once their comments are ignored. */
function lastSignificantTokenIsDot(tokens: readonly SqlSemanticToken[]): boolean {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]!;
    if (token.kind === "comment") continue;
    return token.kind === "punctuation" && token.text === ".";
  }
  return false;
}

/** Whether a block comment token carries a nested block-comment opener in its body. */
function hasNestedBlockComment(tokens: readonly SqlSemanticToken[]): boolean {
  return tokens.some((token) => token.kind === "comment" && token.text.startsWith("/*") && token.text.indexOf("/*", 2) >= 0);
}

/**
 * Whether the text after the word starts with a qualifier dot, judged with
 * comments ignored.
 *
 * `afterTruncated` marks the lookahead bound: when the clipped text is only
 * trivia (comment/whitespace), a dot may follow it past the bound, so the
 * answer is "qualified" (fail closed) rather than "unqualified". The bound can
 * also split a comment opener itself — a block opener and a line opener each
 * need two characters — which leaves the regexes and {@link hasCommentMarker}
 * seeing a lone `/` or `-`; if that character leads the text, it may still
 * become a comment hiding a dot past the bound. A dot directly followed by a
 * digit is a decimal literal (`select .5`), not a qualifier. Nested block
 * comments fail closed too (see {@link isQualifierSegment}).
 */
function afterSideQualified(after: string, afterTruncated: boolean, dialectId: string, nestedCommentsPossible: boolean): boolean {
  if (/^\s*\.(?!\d)/u.test(after)) return true;
  // A comment opener cut in half at the bound is invisible to the regexes and to
  // hasCommentMarker; the token stream below decides whether it leads the text.
  const splitOpenerPossible = afterTruncated && (after.endsWith("/") || after.endsWith("-"));
  if (!hasCommentMarker(after, dialectId) && !after.includes("*/") && !splitOpenerPossible) {
    // No comment syntax was examined: the raw check above already saw the first
    // significant character. Only a whitespace-only clipped text is undecided.
    return afterTruncated && !/\S/u.test(after);
  }
  const tokens = sqlSemanticTokens(after, dialectId);
  // Same nesting disagreement as the before side: the token stream is unusable.
  if (nestedCommentsPossible && hasNestedBlockComment(tokens)) return true;
  const first = tokens.find((token) => token.kind !== "comment");
  // Everything examined is trivia; the dot may be just past the bound.
  if (!first) return afterTruncated;
  if (first.kind === "punctuation" && first.text === ".") return !/\d/u.test(after[first.span.end] ?? "");
  // The leading significant character may be the visible half of a comment
  // opener whose other half sits past the bound.
  return afterTruncated && first.span.end === after.length && (first.text === "/" || first.text === "-");
}

/**
 * The statement window around `cursor`, or `null` when it cannot be resolved
 * cheaply or the cursor sits in a comment / string literal.
 *
 * The window's start bounds the text classified as keywords; its end bounds the
 * lookahead for a qualifier dot after the word, so a dot in a later statement
 * is never mistaken for a qualifier. The syntax tree is preferred — it is
 * already parsed, needs no document string and gives the lexical context in the
 * same call. When the document is too large for the grammar (StreamLanguage
 * fallback) or has not been parsed up to the cursor yet, the bounded scanner
 * runs on the full text, which is only affordable for ordinary-sized documents.
 */
function resolveKeywordCaseWindow(state: EditorState, cursor: number, options: { databaseType: () => DatabaseType | undefined }): TextRange | null {
  // The node names the tree helpers read belong to the Lezer SQL grammar; with no
  // language mounted, or the StreamLanguage fallback used for oversized documents,
  // their answers describe a different tree (see sqlSyntaxTreeWindow.ts).
  const tree = hasLezerSqlGrammar(state) ? resolveStatementWindowFromSyntaxTree(state, cursor) : null;
  if (tree) {
    const leaf = resolveLexicalLeafFromSyntaxTree(state, cursor);
    if (!leaf) return null;
    if (leaf.inLineComment || leaf.inBlockComment || leaf.inStringLiteral) return null;
    return tree;
  }

  if (state.doc.length > KEYWORD_CASE_FULL_DOC_MAX_CHARS) return null;
  const sql = state.doc.toString();
  const databaseType = options.databaseType();
  const contextOptions = { databaseType, editorState: state };
  if (isSqlStringLiteralContext(sql, cursor, contextOptions) || isSqlCommentContext(sql, cursor, contextOptions)) return null;
  return expandToSqlStatementWindow(sql, cursor, cursor, resolveSqlDialectId({ databaseType }));
}

interface TypedInsert {
  text: string;
  /** Old-document offset the text was inserted at. */
  from: number;
}

/** A keyword rewrite in document offsets. */
export interface KeywordReplacement {
  from: number;
  to: number;
  insert: string;
}

/**
 * Provisional classifier for the window before the formatter engine's lazy
 * import has resolved — synchronously, from the editor's own Lezer SQL tree.
 *
 * The sql-formatter keyword lists remain the authority once the engine is
 * loaded (that is what keeps typing, the toolbar `a`/`A` and a later format
 * consistent). Without this fallback the very first keyword typed after a cold
 * start would silently stay uncased, because the import cannot be awaited
 * inside a synchronous transaction filter.
 */
export function casedKeywordFromSyntaxTree(state: EditorState, wordFrom: number, wordEnd: number, mode: SqlKeywordCaseMode): KeywordReplacement | null {
  if (!hasLezerSqlGrammar(state)) return null;
  const token = syntaxTree(state).resolveInner(wordEnd, -1);
  if (token.name !== "Keyword" || token.to !== wordEnd) return null;
  // `t.select` is a qualified segment, not a keyword position.
  if (token.parent?.name === "CompositeIdentifier") return null;
  const word = state.sliceDoc(wordFrom, wordEnd);
  // The resolved leaf must be exactly the word being finished (`select` in
  // `select(1)` is the same leaf; a neighbouring keyword must not be recased).
  if (!word || state.sliceDoc(token.from, token.to).toLowerCase() !== word.toLowerCase()) return null;
  // Every END is a Keyword node, but END is non-reserved in the MySQL family;
  // only the engine-backed classifier can tell a CASE closer from a table name
  // (see casedKeywordBefore's closesCase). Declining here parks the word in the
  // pending queue, which re-runs it once the engine is loaded.
  if (word.toLowerCase() === "end") return null;
  const cased = mode === "upper" ? word.toUpperCase() : word.toLowerCase();
  if (cased === word) return null;
  return { from: wordFrom, to: wordEnd, insert: cased };
}

/** The typed text when the transaction is exactly one pure insertion, otherwise `null`. */
function singleTypedInsert(changes: ChangeSet): TypedInsert | null {
  let result: TypedInsert | null = null;
  let count = 0;
  changes.iterChanges((from, to, _insertedFrom, _insertedTo, inserted) => {
    count += 1;
    if (count > 1) return;
    // Only a pure insertion qualifies; a replacement is not typing a character.
    if (from !== to) return;
    result = { text: inserted.toString(), from };
  });
  return count === 1 ? result : null;
}

export function createQueryEditorKeywordCaseOnTypeFilter(options: QueryEditorKeywordCaseOnTypeOptions): (transaction: Transaction) => TransactionSpec | readonly TransactionSpec[] {
  // Warm the formatter engine up front when the feature is on: classification
  // then uses the same keyword lists as the formatter from the first keystroke.
  // (The syntax-tree fallback below only covers documents the Lezer grammar can
  // parse; large documents use the StreamLanguage tokenizer, whose tree the
  // fallback cannot read.)
  if (options.enabled()) void loadEngine();
  return (transaction: Transaction): TransactionSpec | readonly TransactionSpec[] => {
    if (!transaction.docChanged || transaction.startState.readOnly) return transaction;
    if (!transaction.isUserEvent("input")) return transaction;
    // Paste/drop/replace/IME-composition inserts must not rewrite surrounding text.
    if (transaction.isUserEvent("input.paste") || transaction.isUserEvent("input.drop") || transaction.isUserEvent("input.replace") || transaction.isUserEvent("input.type.compose")) return transaction;
    if (!options.enabled()) return transaction;
    const mode = options.keywordCase();
    if (mode !== "upper" && mode !== "lower") return transaction;

    const state = transaction.startState;
    // Multi-cursor and non-empty selections belong to block editing, not typing.
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return transaction;

    const insert = singleTypedInsert(transaction.changes);
    if (!insert || insert.from <= 0) return transaction;
    if (!isKeywordCaseTrigger(insert.text)) return transaction;

    const typed = insert.text;
    const wordEnd = insert.from;
    const lineFrom = state.doc.lineAt(wordEnd).from;
    const word = TRAILING_WORD.exec(state.sliceDoc(lineFrom, wordEnd))?.[0];
    if (!word) return transaction;
    const wordFrom = wordEnd - word.length;
    const preceding = wordFrom > 0 ? state.sliceDoc(wordFrom - 1, wordFrom) : "";
    // Quoted (`"select"`, `` `select` ``, `[select]`) or qualified (`t.select`) segments are identifiers.
    if (NON_KEYWORD_PRECEDING_CHARACTERS.has(preceding)) return transaction;

    const window = resolveKeywordCaseWindow(state, wordEnd, options);
    if (window === null) return transaction;
    const windowText = state.sliceDoc(window.from, wordEnd);
    if (windowText.length > KEYWORD_CASE_WINDOW_MAX_CHARS) return transaction;
    // A qualifier dot may be separated from the word by whitespace (and may
    // already sit after it, when the user space-separates an existing
    // `end.col`); see isQualifierSegment.
    const beforeWord = state.sliceDoc(window.from, wordFrom);
    // The statement end shifts by the typed character; a clipped lookahead is
    // reported so the guard can fail closed instead of trusting the regexes.
    const afterLimit = Math.min(transaction.newDoc.length, window.to + typed.length);
    const afterWordTo = Math.min(afterLimit, wordEnd + QUALIFIER_LOOKAHEAD_MAX_CHARS);
    const afterWord = transaction.newDoc.sliceString(wordEnd, afterWordTo);
    if (isQualifierSegment(beforeWord, afterWord, afterWordTo < afterLimit, options.databaseType(), options.dialect())) return transaction;

    // The formatter's own keyword lists are authoritative, including the token
    // after the caret: `afterWord` starts with the typed character and carries
    // the text already to its right, so a space inserted inside `set(...)` is
    // classified as MySQL's data type rather than the SET keyword.
    const engineReplacement = casedKeywordBefore(windowText, options.dialect(), mode, afterWord.slice(0, KEYWORD_CASE_FOLLOWING_MAX_CHARS));
    let replacement: KeywordReplacement | null = engineReplacement && { from: window.from + engineReplacement.from, to: window.from + engineReplacement.to, insert: engineReplacement.insert };
    if (!replacement && loadedSqlFormatterEngine() === null) {
      // END and the non-reserved clause words need the statement's token stream
      // (CASE pairing, keyword position); the tree cannot answer, so park them
      // for the deferred queue instead of converting from the tree alone.
      replacement = keywordNeedsTokenContext(word, options.dialect()) ? null : casedKeywordFromSyntaxTree(state, wordFrom, wordEnd, mode);
      // Neither classifier can answer yet: remember the word and let the caller
      // apply the authoritative conversion once the import resolves.
      if (!replacement) options.onPending?.({ word, wordFrom, wordEnd, trigger: typed, dialect: options.dialect(), databaseType: options.databaseType(), mode });
    }
    if (!replacement) return transaction;

    return [
      transaction,
      {
        changes: replacement,
        // A transaction without its own selection (programmatic inserts) would
        // otherwise keep the pre-typing caret, which never advances past the
        // character just inserted; real typing carries its own selection and is
        // mapped through the change below.
        ...(transaction.selection ? {} : { selection: { anchor: insert.from + typed.length } }),
        userEvent: "input.type",
        sequential: true,
      },
    ];
  };
}

/**
 * The authoritative conversion for a trigger captured via
 * {@link QueryEditorKeywordCaseOnTypeOptions.onPending}, against the document as
 * it is *now*.
 *
 * Returns `null` — leave the text alone — when the document moved on:
 * the word was edited or became part of a longer identifier, the position
 * no longer exists, or the word is (still) not a keyword. The word-boundary
 * check matters: `select` captured at [0,6) must not turn `selectx` into
 * `SELECTx` if the user kept typing.
 */
export function deferredKeywordReplacement(state: EditorState, pending: PendingKeywordCase): KeywordReplacement | null {
  if (state.readOnly || pending.wordEnd > state.doc.length) return null;
  if (state.sliceDoc(pending.wordFrom, pending.wordEnd) !== pending.word) return null;
  // The trigger the user typed must still be there: an undo or backspace that
  // removed it means the queued conversion was abandoned mid-type. It also
  // re-proves the word boundary, since every trigger is a non-identifier
  // character (`selectx` can never match a captured `select` + space).
  if (state.sliceDoc(pending.wordEnd, pending.wordEnd + pending.trigger.length) !== pending.trigger) return null;

  const window = resolveKeywordCaseWindow(state, pending.wordEnd, { databaseType: () => pending.databaseType });
  if (window === null) return null;
  const windowText = state.sliceDoc(window.from, pending.wordEnd);
  if (windowText.length > KEYWORD_CASE_WINDOW_MAX_CHARS) return null;
  // Same guard as the typing path: the document may have gained whitespace or a
  // comment around a qualifier dot since the trigger was captured.
  const afterWordTo = Math.min(window.to, pending.wordEnd + QUALIFIER_LOOKAHEAD_MAX_CHARS);
  if (isQualifierSegment(state.sliceDoc(window.from, pending.wordFrom), state.sliceDoc(pending.wordEnd, afterWordTo), afterWordTo < window.to, pending.databaseType, pending.dialect)) return null;

  // Classify with the same right-hand context the typing path passes: the
  // typed trigger plus the text already after it (a `(` that was present when
  // the space was inserted still makes `set` the data type).
  const followingTo = Math.min(window.to, pending.wordEnd + KEYWORD_CASE_FOLLOWING_MAX_CHARS);
  const replacement = casedKeywordBefore(windowText, pending.dialect, pending.mode, state.sliceDoc(pending.wordEnd, followingTo));
  return replacement && { from: window.from + replacement.from, to: window.from + replacement.to, insert: replacement.insert };
}

export interface DeferredKeywordCaseQueueOptions {
  /** Re-checked when the import resolves: the user may have disabled the feature meanwhile. */
  isEnabled: () => boolean;
  /**
   * The live keyword case and dialect, re-read when the import resolves: the
   * queued trigger captured them when it was typed, and a preference changed
   * while the import was pending must not apply the stale conversion.
   */
  keywordCase: () => SqlKeywordCaseMode | "preserve";
  dialect: () => SqlFormatDialect;
  /** The live document, or `null` when that editor is gone. */
  getState: () => EditorState | null;
  dispatch: (replacement: KeywordReplacement) => void;
}

export interface DeferredKeywordCaseQueue {
  enqueue(pending: PendingKeywordCase): void;
  /** Invalidate every queued conversion (the typed boundary no longer exists). */
  cancelAll(): void;
}

/**
 * Queues triggers captured while the formatter engine was loading, then applies
 * the authoritative conversion once `loadEngine()` resolves.
 *
 * History's undo/redo transactions are dispatched with `filter: false`, so a
 * transaction filter never sees them; the caller must wire `cancelAll()` from
 * an `EditorView.updateListener`. `deferredKeywordReplacement` re-validates the
 * word and the typed trigger anyway, so a stale entry cannot corrupt the text
 * even if the cancel is missed.
 */
export function createDeferredKeywordCaseQueue(options: DeferredKeywordCaseQueueOptions): DeferredKeywordCaseQueue {
  let generation = 0;
  return {
    enqueue(pending) {
      const expected = generation;
      void loadEngine().then((engine) => {
        if (!engine || expected !== generation || !options.isEnabled()) return;
        // Dropped, not re-cased: the keystroke was typed under the captured
        // setting, so switching case or dialect mid-import abandons the entry.
        const mode = options.keywordCase();
        if ((mode !== "upper" && mode !== "lower") || mode !== pending.mode || options.dialect() !== pending.dialect) return;
        const state = options.getState();
        if (!state) return;
        const replacement = deferredKeywordReplacement(state, pending);
        if (replacement) options.dispatch(replacement);
      });
    },
    cancelAll() {
      generation += 1;
    },
  };
}
