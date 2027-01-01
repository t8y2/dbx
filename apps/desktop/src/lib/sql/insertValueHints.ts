import type { SqlRegionDialectSpec } from "@/lib/editor/sqlRegionDialectPolicy";
import { findActiveSqlStatementSpan, matchDollarQuoteTag, tokenizeSqlSemantic, tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticSpan, SqlSemanticToken } from "@/lib/sql/semantic/types";
import { MYBATIS_BRACED_PARAMETER_OPTIONS, readSqlBracedParameterAt } from "@/lib/sql/sqlBracedParameter";

export interface InsertValueHint {
  /** Document offset where the inlay widget is inserted (before the value expression). */
  from: number;
  column: string;
}

export interface InsertValuesClause {
  table: string;
  schema?: string;
  /** Catalog/database qualifier for three-part names like OtherDb.dbo.Users. */
  database?: string;
  /** Explicit column list, or null when `INSERT INTO t VALUES` has no column list. */
  columns: string[] | null;
  /** Ranges of explicit targets in INSERT ... VALUES. */
  targets?: TextRange[];
  /** For each VALUES row or SELECT projection list, the top-level source expressions. */
  rows: InsertValueSource[][];
  span: SqlSemanticSpan;
}

/** One source expression of an INSERT, positioned for its inlay hint. */
export interface InsertValueSource {
  /** Document offset where the inlay widget is inserted (before the value expression). */
  from: number;
  /** End of a complete VALUES expression, excluding the row separator. */
  to?: number;
  /**
   * Explicit alias of a SELECT projection item (`expr AS alias`, `expr alias`), unquoted.
   *
   * The positional hint maps a source expression to its target column; when the projection
   * already names that same column itself, the hint would only duplicate the alias the user
   * typed, so `buildInsertValueHints` drops it.
   */
  alias?: string;
}

export interface ParseInsertValueHintsOptions {
  /** Resolve table columns when the INSERT has no explicit column list. */
  resolveTableColumns?: (table: string, schema?: string, database?: string) => string[] | undefined;
}

export interface TextRange {
  from: number;
  to: number;
}

function significantTokens(tokens: readonly SqlSemanticToken[]): SqlSemanticToken[] {
  return tokens.filter((item) => item.kind !== "comment");
}

function statementTokenGroups(sql: string, tokens: readonly SqlSemanticToken[]): Array<{ span: SqlSemanticSpan; tokens: SqlSemanticToken[] }> {
  const groups: Array<{ span: SqlSemanticSpan; tokens: SqlSemanticToken[] }> = [];
  let start = 0;
  let tokenStart = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index]!;
    if (item.kind !== "punctuation" || item.text !== ";" || item.depth !== 0) continue;
    const span = trimSpan(sql, start, item.span.start);
    if (span.end > span.start) groups.push({ span, tokens: significantTokens(tokens.slice(tokenStart, index)) });
    start = item.span.end;
    tokenStart = index + 1;
  }
  const last = trimSpan(sql, start, sql.length);
  if (last.end > last.start) groups.push({ span: last, tokens: significantTokens(tokens.slice(tokenStart)) });
  return groups;
}

function trimSpan(sql: string, start: number, end: number): SqlSemanticSpan {
  let from = start;
  let to = end;
  while (from < to && /\s/.test(sql[from] ?? "")) from += 1;
  while (to > from && /\s/.test(sql[to - 1] ?? "")) to -= 1;
  return { start: from, end: to };
}

function tokensInSpan(tokens: readonly SqlSemanticToken[], span: SqlSemanticSpan): SqlSemanticToken[] {
  return tokens.filter((item) => item.span.end > span.start && item.span.start < span.end);
}

function findWordIndex(tokens: readonly SqlSemanticToken[], word: string, from = 0): number {
  const needle = word.toLowerCase();
  for (let index = from; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (item?.kind === "word" && item.normalized === needle) return index;
  }
  return -1;
}

export function readQualifiedName(tokens: readonly SqlSemanticToken[], startIndex: number): { name: string; schema?: string; database?: string; nextIndex: number } | null {
  const first = tokens[startIndex];
  if (!tokenIsIdentifier(first)) return null;
  const parts = [unquoteSqlSemanticIdentifier(first)];
  let index = startIndex + 1;
  while (tokens[index]?.text === "." && tokenIsIdentifier(tokens[index + 1])) {
    parts.push(unquoteSqlSemanticIdentifier(tokens[index + 1]!));
    index += 2;
  }
  if (parts.length >= 3) {
    return {
      database: parts[parts.length - 3],
      schema: parts[parts.length - 2],
      name: parts[parts.length - 1]!,
      nextIndex: index,
    };
  }
  if (parts.length === 2) {
    return { schema: parts[0], name: parts[1]!, nextIndex: index };
  }
  return { name: parts[0]!, nextIndex: index };
}

function parseColumnList(tokens: readonly SqlSemanticToken[], openIndex: number): { columns: string[]; targets?: TextRange[]; nextIndex: number } | null {
  const open = tokens[openIndex];
  if (!open || open.text !== "(") return null;
  const columns: string[] = [];
  const targets: TextRange[] = [];
  let valid = true;
  let index = openIndex + 1;
  while (index < tokens.length) {
    const item = tokens[index];
    if (!item) break;
    if (item.text === ")" && item.depth === open.depth) {
      return { columns, targets: valid ? targets : undefined, nextIndex: index + 1 };
    }
    // A qualified target like orders.id occupies one position in each row.
    const column = item.depth === open.depth + 1 ? readQualifiedName(tokens, index) : null;
    if (column) {
      columns.push(column.name);
      targets.push({ from: item.span.start, to: tokens[column.nextIndex - 1]!.span.end });
      if (index !== openIndex + 1 && tokens[index - 1]?.text !== ",") valid = false;
    } else if (item.text !== "," || tokens[index - 1]?.text === "," || index === openIndex + 1) {
      valid = false;
    }
    index = column?.nextIndex ?? index + 1;
  }
  return { columns, nextIndex: index };
}

function valueStartsInRow(tokens: readonly SqlSemanticToken[], openIndex: number): { starts: InsertValueSource[]; nextIndex: number } | null {
  const open = tokens[openIndex];
  if (!open || open.text !== "(") return null;
  const contentDepth = open.depth + 1;
  const starts: InsertValueSource[] = [];
  let expectValue = true;
  let valid = true;
  let index = openIndex + 1;

  while (index < tokens.length) {
    const item = tokens[index];
    if (!item) break;
    if (item.text === ")" && item.depth === open.depth) {
      if (expectValue) valid = false;
      if (valid) starts[starts.length - 1]!.to = tokens[index - 1]!.span.end;
      else for (const source of starts) delete source.to;
      return { starts, nextIndex: index + 1 };
    }
    if (item.text === "," && item.depth === contentDepth) {
      if (expectValue) valid = false;
      else starts[starts.length - 1]!.to = tokens[index - 1]!.span.end;
      expectValue = true;
    } else if (expectValue && item.depth === contentDepth) {
      starts.push({ from: item.span.start });
      expectValue = false;
    }
    index += 1;
  }
  // Preserve inlay hints while typing, but don't pair an unfinished row.
  for (const source of starts) delete source.to;
  return { starts, nextIndex: index };
}

function parseValuesRows(tokens: readonly SqlSemanticToken[], valuesIndex: number): InsertValueSource[][] {
  const rows: InsertValueSource[][] = [];
  let index = valuesIndex + 1;
  while (index < tokens.length) {
    const item = tokens[index];
    if (!item) break;
    if (item.kind === "word" && (item.normalized === "returning" || item.normalized === "on" || item.normalized === "select")) break;
    if (item.text === "(") {
      const row = valueStartsInRow(tokens, index);
      if (!row) break;
      if (row.starts.length > 0) rows.push(row.starts);
      index = row.nextIndex;
      continue;
    }
    if (item.text === ",") {
      index += 1;
      continue;
    }
    break;
  }
  return rows;
}

function findWordIndexAtDepth(tokens: readonly SqlSemanticToken[], word: string, from: number, depth: number): number {
  const needle = word.toLowerCase();
  for (let index = from; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (item?.depth === depth && item.kind === "word" && item.normalized === needle) return index;
  }
  return -1;
}

/** INSERT ... (SELECT ...) wraps the source query in an extra paren pair at sourceDepth. */
function findInsertSourceSelectIndex(tokens: readonly SqlSemanticToken[], from: number, sourceDepth: number): number {
  if (tokens[from]?.text === "(" && tokens[from + 1]?.depth === sourceDepth + 1 && tokens[from + 1]?.kind === "word" && tokens[from + 1]?.normalized === "select") {
    return from + 1;
  }
  return findWordIndexAtDepth(tokens, "select", from, sourceDepth);
}

function findClosingParenIndex(tokens: readonly SqlSemanticToken[], openIndex: number): number {
  const open = tokens[openIndex];
  if (!open || open.text !== "(") return -1;
  for (let index = openIndex + 1; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (item?.text === ")" && item.depth === open.depth) return index;
  }
  return -1;
}

const SELECT_CLAUSE_BOUNDARIES = new Set(["from", "into", "where", "group", "having", "order", "offset", "fetch", "for", "option", "union", "except", "intersect", "limit", "qualify", "window"]);

function isSelectClauseBoundary(item: SqlSemanticToken | undefined, depth: number): boolean {
  if (!item || item.depth !== depth || item.kind !== "word") return false;
  return SELECT_CLAUSE_BOUNDARIES.has(item.normalized);
}

function isWildcardProjection(tokens: readonly SqlSemanticToken[], from: number, to: number, depth: number): boolean {
  const topLevel = tokens.slice(from, to).filter((item) => item.depth === depth);
  if (topLevel[topLevel.length - 1]?.text !== "*") return false;
  if (topLevel.length === 1) return true;
  return topLevel.length % 2 === 1 && topLevel.every((item, index) => (index % 2 === 0 ? (index === topLevel.length - 1 ? item.text === "*" : tokenIsIdentifier(item)) : item.text === "."));
}

function selectProjectionStarts(tokens: readonly SqlSemanticToken[], selectIndex: number): InsertValueSource[] {
  const select = tokens[selectIndex];
  if (!select) return [];
  const depth = select.depth;
  let index = selectIndex + 1;

  if (tokens[index]?.depth === depth && tokens[index]?.kind === "word" && tokens[index]?.normalized === "all") {
    index += 1;
  } else if (tokens[index]?.depth === depth && tokens[index]?.kind === "word" && tokens[index]?.normalized === "distinct") {
    index += 1;
    // PostgreSQL DISTINCT ON (cols) — skip the ON (...) clause before splitting projections.
    if (tokens[index]?.depth === depth && tokens[index]?.kind === "word" && tokens[index]?.normalized === "on" && tokens[index + 1]?.text === "(") {
      const closeIndex = findClosingParenIndex(tokens, index + 1);
      if (closeIndex < 0) return [];
      index = closeIndex + 1;
    }
  }

  const maybeTop = tokens[index];
  const topValue = tokens[index + 1];
  const hasTopModifier = maybeTop?.depth === depth && maybeTop.kind === "word" && maybeTop.normalized === "top" && topValue?.depth === depth && (topValue.text === "(" || topValue.kind === "number" || topValue.kind === "parameter" || (topValue.kind === "word" && topValue.text.startsWith("@")));
  if (hasTopModifier) {
    index += 1;
    if (tokens[index]?.text === "(") {
      const closeIndex = findClosingParenIndex(tokens, index);
      if (closeIndex < 0) return [];
      index = closeIndex + 1;
    } else {
      index += 1;
    }
    if (tokens[index]?.depth === depth && tokens[index]?.normalized === "percent") index += 1;
    if (tokens[index]?.depth === depth && tokens[index]?.normalized === "with" && tokens[index + 1]?.depth === depth && tokens[index + 1]?.normalized === "ties") index += 2;
  }

  const starts: InsertValueSource[] = [];
  let expressionStart = index;
  for (; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (!item) break;
    if (isSelectClauseBoundary(item, depth)) break;
    if (item.text !== "," || item.depth !== depth) continue;
    if (index <= expressionStart || isWildcardProjection(tokens, expressionStart, index, depth)) return [];
    starts.push(selectProjectionSource(tokens, expressionStart, index, depth));
    expressionStart = index + 1;
  }

  if (index <= expressionStart || isWildcardProjection(tokens, expressionStart, index, depth)) return [];
  starts.push(selectProjectionSource(tokens, expressionStart, index, depth));
  return starts;
}

/**
 * Projection source expression start, plus the alias that ends the projection when it has one.
 * Only the *trailing name* of a projection is an alias, so the token in front of it decides:
 * `AS` or another identifier (`x total`, `f(x) total`) introduces an alias, while a dotted name
 * (`t.col`), an operator (`x::text`) or an open expression does not.
 */
function selectProjectionSource(tokens: readonly SqlSemanticToken[], from: number, to: number, depth: number): InsertValueSource {
  const source: InsertValueSource = { from: tokens[from]!.span.start };
  const alias = selectProjectionAlias(tokens, to, depth);
  if (alias !== undefined) source.alias = alias;
  return source;
}

function selectProjectionAlias(tokens: readonly SqlSemanticToken[], to: number, depth: number): string | undefined {
  const last = tokens[to - 1];
  if (!tokenIsIdentifier(last) || last.depth !== depth) return undefined;
  const previous = tokens[to - 2];
  if (!previous) return undefined;
  const introducesAlias = previous.kind === "word" || previous.kind === "quoted_identifier" || previous.text === ")";
  return introducesAlias ? unquoteSqlSemanticIdentifier(last) : undefined;
}

/** Retokenize only the INSERT's value expressions, never its relation/column names. */
function insertHintExpressionTokens(sql: string, tokens: readonly SqlSemanticToken[], sourceIndex: number, selectSource: boolean, dialectId: string): SqlSemanticToken[] {
  const first = tokens[sourceIndex]!;
  let endIndex = sourceIndex + 1;
  for (; endIndex < tokens.length; endIndex += 1) {
    const item = tokens[endIndex]!;
    if (item.depth < first.depth) break;
    if (selectSource ? isSelectClauseBoundary(item, first.depth) : item.depth === first.depth && item.kind === "word" && ["returning", "on", "select"].includes(item.normalized)) break;
  }
  const last = tokens[endIndex - 1]!;
  return significantTokens(tokenizeSqlSemantic(sql.slice(first.span.start, last.span.end), dialectId, { fullwidthParenthesesAsDelimiters: true })).map((item) => ({
    ...item,
    span: { start: item.span.start + first.span.start, end: item.span.end + first.span.start },
    depth: item.depth + first.depth,
  }));
}

function parseInsertClause(sql: string, tokens: readonly SqlSemanticToken[], span: SqlSemanticSpan, dialectId: string): InsertValuesClause | null {
  const insertIndex = findWordIndex(tokens, "insert");
  if (insertIndex < 0) return null;
  const intoIndex = findWordIndex(tokens, "into", insertIndex + 1);
  if (intoIndex < 0) return null;

  const tableInfo = readQualifiedName(tokens, intoIndex + 1);
  if (!tableInfo) return null;

  let index = tableInfo.nextIndex;
  let columns: string[] | null = null;
  let targets: TextRange[] | undefined;

  // SQL Server table hints appear between the target table and INSERT column list.
  if (tokens[index]?.normalized === "with" && tokens[index + 1]?.text === "(") {
    const hintList = parseColumnList(tokens, index + 1);
    if (!hintList) return null;
    index = hintList.nextIndex;
  }

  // A partition spec sits between the target table and its column list:
  // Hive `PARTITION (dt = '...')` static partitions and MySQL partition selection.
  if (tokens[index]?.normalized === "partition" && tokens[index + 1]?.text === "(") {
    const closeIndex = findClosingParenIndex(tokens, index + 1);
    if (closeIndex < 0) return null;
    index = closeIndex + 1;
  }

  // Optional alias between table and column list / VALUES / SELECT
  if (tokenIsIdentifier(tokens[index]) && tokens[index]?.normalized !== "values" && tokens[index]?.normalized !== "select" && tokens[index]?.normalized !== "default") {
    const maybeAs = tokens[index];
    if (maybeAs?.normalized === "as" && tokenIsIdentifier(tokens[index + 1])) {
      index += 2;
    } else if (tokens[index]?.text !== "(") {
      index += 1;
    }
  }

  if (tokens[index]?.text === "(") {
    const columnList = parseColumnList(tokens, index);
    if (!columnList) return null;
    columns = columnList.columns;
    targets = columnList.targets;
    index = columnList.nextIndex;
  }

  const sourceDepth = tokens[insertIndex]?.depth ?? 0;
  const valuesIndex = findWordIndexAtDepth(tokens, "values", index, sourceDepth);
  const selectIndex = findInsertSourceSelectIndex(tokens, index, sourceDepth);
  if (valuesIndex < 0 && selectIndex < 0) return null;

  const selectSource = selectIndex >= 0 && (valuesIndex < 0 || selectIndex < valuesIndex);
  let rows = selectSource ? [selectProjectionStarts(tokens, selectIndex)] : parseValuesRows(tokens, valuesIndex);
  // Preserve #10104's IME tolerance without changing MySQL identifier parsing.
  // A valid INSERT already has matching counts, so its names remain untouched.
  // Only adopt the local retry when it restores every explicit target column.
  if (dialectId === "mysql" && columns?.length && rows.some((row) => row.length !== columns.length) && /[（）]/u.test(sql.slice(span.start, span.end))) {
    const hintTokens = insertHintExpressionTokens(sql, tokens, selectSource ? selectIndex : valuesIndex, selectSource, dialectId);
    const hintRows = selectSource ? [selectProjectionStarts(hintTokens, 0)] : parseValuesRows(hintTokens, 0);
    if (hintRows.length === rows.length && hintRows.every((row) => row.length === columns.length)) rows = hintRows;
  }
  if (rows.length === 0) return null;
  if (rows[0]?.length === 0) return null;

  return {
    table: tableInfo.name,
    schema: tableInfo.schema,
    database: tableInfo.database,
    columns,
    targets: selectSource ? undefined : targets,
    rows,
    span,
  };
}

export function shiftInsertClause(clause: InsertValuesClause, offset: number): InsertValuesClause {
  if (offset === 0) return clause;
  return {
    ...clause,
    span: { start: clause.span.start + offset, end: clause.span.end + offset },
    targets: clause.targets?.map(({ from, to }) => ({ from: from + offset, to: to + offset })),
    rows: clause.rows.map((row) => row.map((source) => ({ ...source, from: source.from + offset, to: source.to === undefined ? undefined : source.to + offset }))),
  };
}

/**
 * Expand [from, to) to the nearest top-level statement window (quote/comment/dollar-quote aware).
 * Scans at most LOOKBACK bytes before `from` and LOOKAHEAD after `to` so large scripts do not pay
 * O(document) on every keystroke in the common case (many statements, none of them huge).
 *
 * This is a bounded, best-effort heuristic operating on a plain string -- it has no notion of a
 * live document or incremental parse state. It's the correct (only) choice for this module's
 * pure-string callers (parseInsertValuesClauses* and their tests), which have no live editor to
 * consult. Callers that *do* have a live CodeMirror `EditorState` should prefer
 * `sqlSyntaxTreeWindow.ts`'s `resolveStatementWindowFromSyntaxTree`, which resolves the same
 * question against CodeMirror's own incrementally-parsed SQL syntax tree instead of re-deriving
 * lexical state locally -- see that module's doc comment for why it's provably correct for every
 * boundary class below except one narrow, disclosed gap (dollar-quoted bodies). sqlCompletion.ts's
 * `getSqlLexicalContext`/`activeSqlCompletionStatementSpan` already do this, falling back to the
 * scanner below only when there's no live state to consult.
 *
 * The backward scan starts at an arbitrary document offset, so its lexical state (in a string? in
 * a comment? inside a dollar-quoted body? how deep in nested parens?) cannot simply be assumed
 * clean -- if the cursor sits more than LOOKBACK bytes into such a construct, that assumption is
 * wrong and the scan can find a bogus statement boundary (e.g. a ';' inside an unclosed string or
 * a dollar-quoted function body). `resolveStatementStart` mitigates this with a best-effort check
 * instead of blind trust: it widens the backward window until two consecutive scans agree on the
 * same boundary, or until it reaches the true start of the document (index 0), where the
 * clean-state assumption is always correct.
 *
 * IMPORTANT: "two scans agree" is a heuristic, not a proof, and it has a known false-positive.
 * When the content between the two scan-start points is lexically inert (no quote/comment/paren/
 * dollar-quote characters -- e.g. a long run of uniform "SELECT n;" statements), both scans
 * converge on the identical answer regardless of whether the true state entering that content is
 * actually clean or is deep inside some unclosed construct opened much earlier. Confirmed
 * reproduction: an unterminated string containing many repeated ';' characters, or a large run of
 * "SELECT n;" statements inside a PostgreSQL `$$ ... $$` function body, both fool the check. This
 * is not fixable with a smarter local heuristic -- the two situations are byte-for-byte
 * indistinguishable from a purely local scan; making the check stricter (e.g. requiring a
 * lexically-significant character in the widened margin) would also reject the common, entirely
 * legitimate case of many small statements with no punctuation, which is the primary case this
 * windowing scheme exists to keep fast. This is a deliberate, documented tradeoff of the
 * pure-string fallback, not an oversight -- see `packages/app-tests/insertValueHints.test.ts`'s
 * test documenting it, and `sqlSyntaxTreeWindow.ts` for the provably-correct path used whenever a
 * live `EditorState` is available (i.e. for every real user keystroke in the editor).
 *
 * `dialectId` defaults to "mysql" (matching semantic/tokens.ts's tokenizeSqlSemantic default) and
 * controls comments and fullwidth identifier characters -- see stepLexState. Callers that know
 * the active SQL dialect should pass it through so window boundaries agree with the tokenizer.
 */
const STATEMENT_LOOKBACK = 32 * 1024;
const STATEMENT_LOOKAHEAD = 32 * 1024;
const MAX_STATEMENT_START_WIDENINGS = 12; // 32KB * 2^12 = 128MB before we give up widening

interface LexState {
  depth: number;
  inLineComment: boolean;
  inBlockComment: boolean;
  quote: string | null;
  dollarTag: string | null;
}

function isLexStateClean(state: LexState): boolean {
  return state.depth === 0 && !state.inLineComment && !state.inBlockComment && !state.quote && !state.dollarTag;
}

/**
 * Advances `state` past the token starting at `sql[index]` and returns the next index.
 * `dialectId` controls `#`: MySQL-family dialects treat it as a line-comment starter, but
 * PostgreSQL (and dialects that don't special-case it) use `#`/`#>`/`#>>`/`#-` as operators --
 * see the matching dialect check in semantic/tokens.ts's tokenizeSqlSemantic.
 */
function stepLexState(sql: string, index: number, state: LexState, dialectId: string, allowMyBatisPlaceholders: boolean): number {
  const ch = sql[index] ?? "";
  const next = sql[index + 1] ?? "";

  if (state.inLineComment) {
    if (ch === "\n" || ch === "\r") state.inLineComment = false;
    return index + 1;
  }
  if (state.inBlockComment) {
    if (ch === "*" && next === "/") {
      state.inBlockComment = false;
      return index + 2;
    }
    return index + 1;
  }
  if (state.dollarTag) {
    if (sql.startsWith(state.dollarTag, index)) {
      const tagLength = state.dollarTag.length;
      state.dollarTag = null;
      return index + tagLength;
    }
    return index + 1;
  }
  if (state.quote) {
    // Backslash-escaping only applies to '...' and "...", matching getSqlLexicalContext's
    // scanner in sqlCompletion.ts -- backtick/bracket identifiers don't use it.
    if ((state.quote === "'" || state.quote === '"') && ch === "\\" && next) return index + 2;
    const closeCh = state.quote === "]" ? "]" : state.quote;
    if (ch === closeCh) {
      if (next === closeCh) return index + 2;
      state.quote = null;
    }
    return index + 1;
  }

  if (ch === "-" && next === "-") {
    state.inLineComment = true;
    return index + 2;
  }
  if (ch === "#" && (dialectId === "mysql" || dialectId === "doris")) {
    if (allowMyBatisPlaceholders && next === "{") {
      const parameter = readSqlBracedParameterAt(sql, index, MYBATIS_BRACED_PARAMETER_OPTIONS);
      if (parameter) return parameter.end;
    }
    state.inLineComment = true;
    return index + 1;
  }
  if (ch === "/" && next === "*") {
    state.inBlockComment = true;
    return index + 2;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    state.quote = ch;
    return index + 1;
  }
  if (ch === "[") {
    state.quote = "]";
    return index + 1;
  }
  if (ch === "$") {
    const marker = matchDollarQuoteTag(sql, index);
    if (marker) {
      state.dollarTag = marker;
      return index + marker.length;
    }
    return index + 1;
  }
  // MySQL's （） are identifier characters, including when unpaired (#14111).
  // Match the semantic tokenizer; INSERT expression hint tolerance stays local.
  if (ch === "(" || (dialectId !== "mysql" && ch === "\uFF08")) {
    state.depth += 1;
    return index + ch.length;
  }
  if (ch === ")" || (dialectId !== "mysql" && ch === "\uFF09")) {
    state.depth = Math.max(0, state.depth - 1);
    return index + ch.length;
  }
  return index + 1;
}

/**
 * Scans sql[from, hardStop) tracking the last top-level ';' strictly before `searchEndFrom` (when
 * `trackStart` is set) and the first top-level ';' at or after `searchEndFrom`. Starts from a copy
 * of `initialState` when given (for resuming a previous scan without re-walking the prefix it
 * already covered), otherwise from a known-clean state.
 */
function scanStatementBoundaries(sql: string, from: number, searchEndFrom: number, hardStop: number, trackStart: boolean, dialectId: string, allowMyBatisPlaceholders: boolean, initialState?: LexState): { start: number; startFound: boolean; end: number; endFound: boolean; finalState: LexState } {
  const state: LexState = initialState ? { ...initialState } : { depth: 0, inLineComment: false, inBlockComment: false, quote: null, dollarTag: null };
  let start = from;
  let startFound = false;
  let end = hardStop;
  let endFound = false;
  let index = from;

  while (index < hardStop) {
    if (sql[index] === ";" && isLexStateClean(state)) {
      if (index >= searchEndFrom) {
        end = index;
        endFound = true;
        break;
      }
      if (trackStart) {
        start = index + 1;
        startFound = true;
      }
    }
    index = stepLexState(sql, index, state, dialectId, allowMyBatisPlaceholders);
  }

  return { start, startFound, end, endFound, finalState: state };
}

/**
 * Finds the nearest top-level statement boundary at or before `pos`. Best-effort, not a proof --
 * see the "IMPORTANT" note in the module comment above for the known false-positive case.
 */
function resolveStatementStart(sql: string, pos: number, dialectId: string, allowMyBatisPlaceholders: boolean): number {
  let lookback = STATEMENT_LOOKBACK;
  let previousCandidate: number | null = null;

  for (let attempt = 0; attempt < MAX_STATEMENT_START_WIDENINGS; attempt += 1) {
    const scanFrom = Math.max(0, pos - lookback);
    const result = scanStatementBoundaries(sql, scanFrom, pos, pos, true, dialectId, allowMyBatisPlaceholders);
    if (scanFrom === 0) return result.start;
    if (result.startFound && result.start === previousCandidate) return result.start;
    previousCandidate = result.startFound ? result.start : null;
    lookback *= 2;
  }
  // Widening did not converge; ground at the true document start, where clean state is guaranteed.
  return scanStatementBoundaries(sql, 0, pos, pos, true, dialectId, allowMyBatisPlaceholders).start;
}

function computeSqlStatementWindow(sql: string, from: number, to: number, dialectId: string, allowMyBatisPlaceholders: boolean): TextRange {
  const safeFrom = Math.max(0, Math.min(from, sql.length));
  const safeTo = Math.max(safeFrom, Math.min(to, sql.length));
  const start = resolveStatementStart(sql, safeFrom, dialectId, allowMyBatisPlaceholders);

  // The forward end-search has no "unproven starting state" problem like resolveStatementStart --
  // it scans continuously from `start`, which is already verified clean, so it never needs to
  // second-guess itself. It just needs enough room: a single statement larger than one
  // STATEMENT_LOOKAHEAD (e.g. a huge multi-row INSERT) would otherwise be silently truncated at
  // an arbitrary hardStop instead of found. So on a miss, keep widening the lookahead and resume
  // scanning from where the previous pass stopped (carrying its LexState forward) rather than
  // rescanning from `start` -- common statements still cost one bounded scan; only a statement
  // that's actually larger than the lookahead pays for (and gets) a correct, wider one.
  let lookahead = STATEMENT_LOOKAHEAD;
  let hardStop = Math.min(sql.length, safeTo + lookahead);
  let result = scanStatementBoundaries(sql, start, safeTo, hardStop, false, dialectId, allowMyBatisPlaceholders);
  while (!result.endFound && hardStop < sql.length) {
    const resumeFrom = hardStop;
    lookahead *= 2;
    hardStop = Math.min(sql.length, safeTo + lookahead);
    result = scanStatementBoundaries(sql, resumeFrom, safeTo, hardStop, false, dialectId, allowMyBatisPlaceholders, result.finalState);
  }

  // result.end is always <= hardStop by construction (scanStatementBoundaries only reports an
  // index it actually visited, or defaults to hardStop itself).
  const trimmed = trimSpan(sql, start, result.end);
  return { from: trimmed.start, to: trimmed.end };
}

interface StatementWindowMemo {
  sql: string;
  from: number;
  to: number;
  dialectId: string;
  allowMyBatisPlaceholders: boolean;
  result: TextRange;
}

// Single-entry cache: within one keystroke, several completion helpers (suppressed-context check,
// active-statement-span lookup, ...) call this with the exact same (sql, from, to, dialectId).
// String equality here is content equality (JS `===` on strings), so this is safe for a pure
// function -- a cache hit is guaranteed to be the same answer, not a staleness risk.
let statementWindowMemo: StatementWindowMemo | null = null;

export interface SqlTextSlice {
  readonly length: number;
  sliceString(from: number, to: number): string;
}

/**
 * Explicit IN-list paste edits the document, so the two-agreeing-lookbacks
 * heuristic used by completion is unsafe. Carry lexical state from offset
 * zero without flattening the entire document or building a full syntax tree.
 * A null result means the selection starts inside a literal or comment.
 */
export function inListPasteStatementWindow(
  doc: SqlTextSlice,
  from: number,
  to: number,
  budget: number,
  dialectId = "mysql",
  allowMyBatisPlaceholders = false,
  dollarQuotes: SqlRegionDialectSpec["regionDollarQuotes"] = dialectId === "postgres" ? "tagged" : "none",
): (TextRange & { bindings: TextRange[] }) | null | "unresolved" {
  // Match the PostgreSQL tag and identifier rules used by sqlConnectionDirectives.
  const taggedMarker = /\$(?:[A-Za-z_\x80-\uFFFF][\w\x80-\uFFFF]*)?\$/y;
  const partialTag = /^\$[A-Za-z_\x80-\uFFFF][\w\x80-\uFFFF]*$/;
  const bindings: TextRange[] = [];
  const state: LexState = { depth: 0, inLineComment: false, inBlockComment: false, quote: null, dollarTag: null };
  let start = 0;
  let offset = 0;
  while (offset < doc.length) {
    let chunk = doc.sliceString(offset, Math.min(doc.length, offset + 64 * 1024));
    let stop = chunk.length;
    if (offset + stop < doc.length) {
      // Leave one lookahead character for escapes, doubled quotes and comment delimiters.
      stop--;
      if (dialectId === "mysql" && chunk.endsWith("--")) stop--;
    }
    const splitDollar = dollarQuotes === "tagged" && offset + chunk.length < doc.length ? chunk.lastIndexOf("$") : -1;
    const splitCandidate = allowMyBatisPlaceholders && offset + chunk.length < doc.length ? chunk.lastIndexOf("#{") : -1;
    let index = 0;
    while (index < stop) {
      const pos = offset + index;
      const opaque = state.inBlockComment || state.inLineComment || state.quote || state.dollarTag;
      if (pos === from && opaque) return null;
      // A dollar sign can be part of an identifier, including at a chunk
      // boundary. This guard only applies to opening tags, never closing ones.
      if (!opaque && chunk[index] === "$") {
        const previous = index ? chunk[index - 1] : doc.sliceString(Math.max(0, pos - 1), pos);
        const inIdentifier = dollarQuotes === "tagged" ? /[\w$\x80-\uFFFF]/.test(previous) : /[\w$\p{ID_Continue}]/u.test(previous);
        if (dollarQuotes === "none" || inIdentifier || (dollarQuotes !== "tagged" && chunk[index + 1] !== "$") || (dollarQuotes === "whitespace-bare" && previous && !/\s/.test(previous))) {
          index++;
          continue;
        }
      }
      // Only rewind for a possible opener or a prefix of the current closing tag.
      // A dollar in an identifier, comment or quoted string needs no lookahead.
      if (index === splitDollar && (state.dollarTag ? state.dollarTag.startsWith(chunk.slice(index)) : !opaque && partialTag.test(chunk.slice(index)))) {
        if (index > 0) break;
        // The marker itself spans an entire chunk. Read it once within the
        // statement budget instead of rewinding to the same position.
        const end = Math.min(doc.length, pos + (state.dollarTag?.length ?? budget));
        chunk = doc.sliceString(pos, end);
        if (!state.dollarTag && end < doc.length && partialTag.test(chunk)) return "unresolved";
      }
      if (!opaque && chunk[index] === "$" && dollarQuotes === "tagged") {
        taggedMarker.lastIndex = index;
        state.dollarTag = taggedMarker.exec(chunk)?.[0] ?? null;
        index += state.dollarTag?.length ?? 1;
        continue;
      }
      // A dash pair in MySQL needs following whitespace to open a comment.
      if (!opaque && dialectId === "mysql" && chunk.startsWith("--", index) && index + 2 < chunk.length && !/\s/.test(chunk[index + 2])) {
        index++;
        continue;
      }
      // Track only live bindings. The same spans also let the bounded
      // parser see one list instead of a separate subtree per parameter.
      if (!opaque && allowMyBatisPlaceholders && chunk.startsWith("#{", index)) {
        const split = index === splitCandidate && !chunk.includes("}", index);
        const input = split ? doc.sliceString(pos, Math.min(doc.length, pos + budget)) : chunk;
        const parameter = readSqlBracedParameterAt(input, split ? 0 : index, MYBATIS_BRACED_PARAMETER_OPTIONS);
        if (parameter) {
          index += parameter.end - parameter.start;
          if (pos - start <= budget) bindings.push({ from: pos, to: offset + index });
          continue;
        }
      }
      if (pos >= to && pos - start > budget) return "unresolved";
      if (chunk[index] === ";" && isLexStateClean(state)) {
        if (pos >= to) return { from: start, to: pos, bindings };
        if (pos < from) {
          start = pos + 1;
          bindings.length = 0;
        }
      }
      index = stepLexState(chunk, index, state, dialectId, allowMyBatisPlaceholders);
    }
    offset += index;
  }
  return doc.length - start > budget ? "unresolved" : { from: start, to: doc.length, bindings };
}

/**
 * When `position` sits inside an unclosed PostgreSQL dollar-quoted body (`$tag$ ...`), return the
 * opening tag offset; otherwise `null`. Scans from document start so callers can advance a bounded
 * editor slice to start just past the opening delimiter (not include it) before statement-window
 * heuristics run.
 */
export function findEnclosingDollarQuoteStart(sql: string, position: number): number | null {
  return findEnclosingDollarQuoteStartInText({ length: sql.length, sliceString: (from, to) => sql.slice(from, to) }, position);
}

const DOLLAR_QUOTE_SLICE_SCAN_CHUNK = 64 * 1024;
/** When a chunk ends on `$`, extend the read so a `$tag$` marker split across chunks is still visible. */
const DOLLAR_QUOTE_CHUNK_TAIL_EXTENSION = 128;

export function findEnclosingDollarQuoteStartInText(doc: SqlTextSlice, position: number): number | null {
  let openTag: string | null = null;
  let openPos = -1;
  const end = Math.max(0, Math.min(position, doc.length));
  let scanned = 0;
  while (scanned < end) {
    let chunkEnd = Math.min(scanned + DOLLAR_QUOTE_SLICE_SCAN_CHUNK, end);
    if (chunkEnd < end && chunkEnd > scanned && doc.sliceString(chunkEnd - 1, chunkEnd) === "$") {
      chunkEnd = Math.min(chunkEnd + DOLLAR_QUOTE_CHUNK_TAIL_EXTENSION, end);
    }
    const chunk = doc.sliceString(scanned, chunkEnd);
    for (let local = 0; local < chunk.length;) {
      const index = scanned + local;
      if (index >= end) break;
      if (chunk[local] === "$") {
        const marker = matchDollarQuoteTag(chunk, local);
        if (marker) {
          if (openTag === null) {
            openTag = marker;
            openPos = index;
          } else if (marker === openTag) {
            openTag = null;
            openPos = -1;
          }
          local += marker.length;
          continue;
        }
      }
      local += 1;
    }
    scanned = chunkEnd;
  }
  return openTag !== null ? openPos : null;
}

export function expandToSqlStatementWindow(sql: string, from: number, to: number, dialectId = "mysql", allowMyBatisPlaceholders = false): TextRange {
  if (statementWindowMemo && statementWindowMemo.sql === sql && statementWindowMemo.from === from && statementWindowMemo.to === to && statementWindowMemo.dialectId === dialectId && statementWindowMemo.allowMyBatisPlaceholders === allowMyBatisPlaceholders) {
    return statementWindowMemo.result;
  }
  const result = computeSqlStatementWindow(sql, from, to, dialectId, allowMyBatisPlaceholders);
  statementWindowMemo = { sql, from, to, dialectId, allowMyBatisPlaceholders, result };
  return result;
}

/** How far past the requested range `expandToBoundedSqlStatementWindow` is willing to look. */
export const BOUNDED_STATEMENT_WINDOW_PADDING = 32 * 1024;

/**
 * `expandToSqlStatementWindow` for presentation-only callers (viewport colouring).
 *
 * The exact window grows until the statement really ends, so one huge statement (a
 * 100k-value `IN (...)` list, a multi-million-character `INSERT ... VALUES`) makes every
 * pass cost the whole statement. Here the lexer only sees `padding` characters on each side
 * of the requested range; a statement that is longer than that is cut at the slice edge.
 * Callers that decide behaviour from the window (execution, completion) must keep using
 * `expandToSqlStatementWindow`.
 */
export function expandToBoundedSqlStatementWindow(sql: string, from: number, to: number, dialectId = "mysql", padding = BOUNDED_STATEMENT_WINDOW_PADDING, allowMyBatisPlaceholders = false): TextRange {
  const safeFrom = Math.max(0, Math.min(from, sql.length));
  const safeTo = Math.max(safeFrom, Math.min(to, sql.length));
  let sliceFrom = Math.max(0, safeFrom - padding);
  const sliceTo = Math.min(sql.length, safeTo + padding);
  if (sliceFrom === 0 && sliceTo === sql.length) return expandToSqlStatementWindow(sql, from, to, dialectId, allowMyBatisPlaceholders);

  if (sliceFrom > 0) {
    // Start on a line boundary so the slice does not open in the middle of a token.
    const lineStart = sql.indexOf("\n", sliceFrom);
    if (lineStart !== -1 && lineStart + 1 <= safeFrom) sliceFrom = lineStart + 1;
    // Inside a PostgreSQL `$tag$ ... $tag$` body, a slice that still contains the opening tag would
    // make the whole body one opaque literal; start just past the tag instead.
    if (sql.slice(sliceFrom, sliceTo).includes("$")) {
      const dollarQuoteStart = findEnclosingDollarQuoteStart(sql, safeFrom);
      const openingTag = dollarQuoteStart === null ? null : matchDollarQuoteTag(sql, dollarQuoteStart);
      if (dollarQuoteStart !== null && openingTag) sliceFrom = Math.max(sliceFrom, dollarQuoteStart + openingTag.length);
    }
  }

  const window = expandToSqlStatementWindow(sql.slice(sliceFrom, sliceTo), safeFrom - sliceFrom, safeTo - sliceFrom, dialectId, allowMyBatisPlaceholders);
  return { from: window.from + sliceFrom, to: window.to + sliceFrom };
}

function mergeTextRanges(ranges: readonly TextRange[]): TextRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: TextRange[] = [{ ...sorted[0]! }];
  for (let index = 1; index < sorted.length; index += 1) {
    const current = sorted[index]!;
    const last = merged[merged.length - 1]!;
    if (current.from <= last.to) {
      last.to = Math.max(last.to, current.to);
    } else {
      merged.push({ ...current });
    }
  }
  return merged;
}

/** Parse INSERT ... VALUES/SELECT clauses only inside the given document ranges (expanded to statement windows). */
export function parseInsertValuesClausesInRanges(sql: string, ranges: readonly TextRange[]): InsertValuesClause[] {
  if (!sql.trim() || ranges.length === 0) return [];
  const windows = mergeTextRanges(ranges.map((range) => expandToSqlStatementWindow(sql, range.from, range.to)));
  const clauses: InsertValuesClause[] = [];
  for (const window of windows) {
    if (window.to <= window.from) continue;
    const slice = sql.slice(window.from, window.to);
    for (const clause of parseInsertValuesClauses(slice)) {
      clauses.push(shiftInsertClause(clause, window.from));
    }
  }
  return clauses;
}

/**
 * Split one statement group into its individual INSERT statements.
 *
 * Semicolons are optional in several dialects (T-SQL in particular), so a single top-level group
 * can hold more than one INSERT statement -- `BEGIN TRANSACTION ... INSERT ... INSERT ... COMMIT`
 * typed in one query window is the everyday case. `parseInsertClause` only ever reads the first
 * INSERT of the token list it is handed, so passing it the whole group left every later INSERT
 * without its VALUES/SELECT-to-column mapping (#9966). Splitting at each INSERT keyword keeps the
 * per-statement parse working for semicolon-less scripts; scripts that do terminate their
 * statements with `;` still yield one group (and therefore one segment) per statement.
 *
 * An `insert` word is only a statement start when the next token is `into`: MySQL/MariaDB also
 * expose the INSERT(str, pos, len, newstr) string function, and splitting at that call would
 * truncate its host statement mid-expression (parseInsertClause requires INTO anyway).
 */
function splitInsertStatements(tokens: readonly SqlSemanticToken[]): Array<{ span: SqlSemanticSpan; tokens: SqlSemanticToken[] }> {
  const starts: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index];
    const next = tokens[index + 1];
    if (item?.kind === "word" && item.normalized === "insert" && next?.kind === "word" && next.normalized === "into") {
      starts.push(index);
    }
  }
  const statements: Array<{ span: SqlSemanticSpan; tokens: SqlSemanticToken[] }> = [];
  for (let position = 0; position < starts.length; position += 1) {
    const from = starts[position]!;
    const to = position + 1 < starts.length ? starts[position + 1]! : tokens.length;
    const statementTokens = tokens.slice(from, to);
    const first = statementTokens[0]!;
    const last = statementTokens[statementTokens.length - 1]!;
    statements.push({ span: { start: first.span.start, end: last.span.end }, tokens: statementTokens });
  }
  return statements;
}

/** Parse all INSERT ... VALUES/SELECT clauses in `sql` (multi-statement aware). Prefer ranged parsing for editors. */
export function parseInsertValuesClauses(sql: string, dialectId = "mysql"): InsertValuesClause[] {
  if (!sql.trim()) return [];
  const allTokens = tokenizeSqlSemantic(sql, dialectId);
  const clauses: InsertValuesClause[] = [];
  for (const { tokens } of statementTokenGroups(sql, allTokens)) {
    for (const statement of splitInsertStatements(tokens)) {
      const clause = parseInsertClause(sql, statement.tokens, statement.span, dialectId);
      if (clause) clauses.push(clause);
    }
  }
  return clauses;
}

/** Build inlay hint positions from parsed clauses and optional table-column resolver. */
export function buildInsertValueHints(clauses: readonly InsertValuesClause[], options: ParseInsertValueHintsOptions = {}): InsertValueHint[] {
  const hints: InsertValueHint[] = [];
  for (const clause of clauses) {
    const columns = clause.columns ?? options.resolveTableColumns?.(clause.table, clause.schema, clause.database);
    if (!columns || columns.length === 0) continue;
    for (const row of clause.rows) {
      const count = Math.min(row.length, columns.length);
      for (let index = 0; index < count; index += 1) {
        const source = row[index];
        const column = columns[index];
        if (source === undefined || !column) continue;
        // A projection that already ends with the target column name states the mapping by
        // itself; repeating it as an inlay pill only duplicates the alias the user typed.
        if (source.alias !== undefined && sameSqlIdentifier(source.alias, column)) continue;
        hints.push({ from: source.from, column });
      }
    }
  }
  return hints;
}

function sameSqlIdentifier(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** Parse SQL and return insert-value inlay hints. */
export function parseInsertValueHints(sql: string, options: ParseInsertValueHintsOptions = {}): InsertValueHint[] {
  return buildInsertValueHints(parseInsertValuesClauses(sql), options);
}

/** Parse only the statements covering `ranges` and return insert-value inlay hints. */
export function parseInsertValueHintsInRanges(sql: string, ranges: readonly TextRange[], options: ParseInsertValueHintsOptions = {}): InsertValueHint[] {
  return buildInsertValueHints(parseInsertValuesClausesInRanges(sql, ranges), options);
}

/** True when the document still needs table metadata for at least one INSERT without a column list. */
export function insertValueHintsNeedTableColumns(sql: string): InsertValuesClause[] {
  return parseInsertValuesClauses(sql).filter((clause) => clause.columns === null);
}

/** Convenience: hints for the statement containing `cursor` only. */
export function parseInsertValueHintsAtCursor(sql: string, cursor: number, options: ParseInsertValueHintsOptions = {}): InsertValueHint[] {
  const tokens = tokenizeSqlSemantic(sql);
  const span = findActiveSqlStatementSpan(sql, tokens, cursor);
  const statementTokens = significantTokens(tokensInSpan(tokens, span));
  const clause = parseInsertClause(sql, statementTokens, span, "mysql");
  if (!clause) return [];
  return buildInsertValueHints([clause], options);
}

/**
 * Whether a database type runs SQL-family statements, where INSERT column
 * hints (and their SELECT extension) apply. NoSQL/document stores are excluded;
 * keep this list in sync instead of re-inlining it at call sites.
 */
export function supportsInsertValueHints(databaseType: string | undefined | null): boolean {
  return databaseType !== "redis" && databaseType !== "mongodb" && databaseType !== "elasticsearch" && databaseType !== "easysearch" && databaseType !== "meilisearch" && databaseType !== "solr" && databaseType !== "couchdb" && databaseType !== "victoriametrics" && databaseType !== "salesforce";
}
