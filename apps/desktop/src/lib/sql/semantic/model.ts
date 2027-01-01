import { SQL_SEMANTIC_DIALECTS, sqlSemanticDialectFor, sqlSemanticSourceNamesEqual, type SqlSemanticDialectAdapter } from "@/lib/sql/semantic/dialect";
import { findActiveSqlStatementSpan, isSuppressedSqlSemanticContext, tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import { resolveSqlStatementWindow } from "@/lib/sql/sqlStatementWindow";
import type {
  SqlSemanticBuildOptions,
  SqlSemanticClauseSpans,
  SqlSemanticCteOutputColumn,
  SqlSemanticCteStar,
  SqlSemanticCursorIntent,
  SqlSemanticHighlightSpan,
  SqlSemanticIdentifierPart,
  SqlSemanticModel,
  SqlSemanticProjection,
  SqlSemanticQualifiedName,
  SqlSemanticRowSource,
  SqlSemanticScope,
  SqlSemanticSpan,
  SqlSemanticStatement,
  SqlSemanticStatementKind,
  SqlSemanticToken,
} from "@/lib/sql/semantic/types";

const TABLE_INTRODUCERS = new Set(["from", "join", "straight_join", "update", "into", "using", "apply"]);
const TABLE_FUNCTION_NAMES = new Set(["table", "xmltable", "json_table", "the", "read_csv", "read_parquet", "read_json", "unnest"]);
const JOIN_MODIFIERS = new Set(["left", "right", "inner", "outer", "cross", "full", "natural"]);
const CLAUSE_BOUNDARIES = new Set(["where", "group", "having", "order", "limit", "offset", "union", "intersect", "except", "on", "set", "values", "returning"]);
const FROM_CLAUSE_BOUNDARIES = new Set([...CLAUSE_BOUNDARIES, "window", "qualify", "fetch", "for", "connect", "start", "model"].filter((item) => item !== "on"));
const ALIAS_BLACKLIST = new Set([
  ...FROM_CLAUSE_BOUNDARIES,
  "on",
  "join",
  "straight_join",
  "left",
  "right",
  "inner",
  "outer",
  "cross",
  "full",
  "natural",
  "as",
  "select",
  "from",
  "with",
  "using",
  "when",
  "into",
  "lateral",
  "tablesample",
  "pivot",
  "unpivot",
  "apply",
  "semi",
  "anti",
  "default",
  "then",
  "else",
  "end",
  "and",
  "or",
  "not",
]);
const MYSQL_INDEX_HINT_VERBS = new Set(["use", "force", "ignore"]);
const MYSQL_INDEX_HINT_TARGETS = new Set(["index", "key"]);
const SET_OPERATORS = new Set(["union", "intersect", "except"]);
const CASE_INSENSITIVE_ALIAS_DIALECTS = new Set(["mysql", "sqlserver", "sqlite"]);
const STATEMENT_BLOCK_BOUNDARIES = new Set(["select", "update", "delete", "merge", "insert", "with"]);
const MAX_HIGHLIGHT_BLOCKS_PER_STATEMENT = 256;
const BARE_SQL_VALUES = new Set(["null", "true", "false", "unknown", "current_date", "current_time", "current_timestamp", "localtime", "localtimestamp", "sysdate", "systimestamp", "current_user", "session_user", "system_user", "user"]);
const TABLE_TARGET_MODIFIERS = new Set(["lateral", "only"]);
const TABLE_FUNCTION_INTRODUCERS = new Set(["from", "join", "straight_join", "apply"]);
const TOP_LEVEL_STATEMENT_WORDS = new Set(["select", "insert", "delete", "merge", "create", "alter", "drop", "truncate", "call", "exec", "execute", "grant", "revoke"]);
const SQLSERVER_DEFAULT_SCHEMA = "dbo";
const SQLSERVER_UPDATE_STATISTICS_SCOPES = new Set(["all", "index", "table"]);
const UPDATE_LEADING_MODIFIERS = new Set(["low_priority", "ignore", "only"]);
const SQLITE_UPDATE_CONFLICT_ACTIONS = new Set(["abort", "fail", "ignore", "replace", "rollback"]);
// CTE navigation enrichment (body projection origins + body row sources) is best-effort; on very
// large statements it is skipped entirely so click/hover parsing stays cheap.
const CTE_ENRICHMENT_STATEMENT_TOKEN_LIMIT = 20_000;
const CTE_ENRICHMENT_BODY_TOKEN_LIMIT = 5_000;

interface ParseState {
  databaseType?: SqlSemanticBuildOptions["databaseType"];
  dialect: SqlSemanticDialectAdapter;
  tokens: SqlSemanticToken[];
  statement: SqlSemanticStatement;
  cteSources: SqlSemanticRowSource[];
  expandGroupedSources?: boolean;
  groupedSourceScopes?: SqlSemanticGroupedSourceScope[];
  /** Enrich derived-table row sources parsed from this state (one level, CTE bodies only). */
  enrichDerivedTables?: boolean;
}

export interface SqlSemanticGroupedSourceScope {
  span: SqlSemanticSpan;
  depth: number;
  sources: SqlSemanticRowSource[];
}

interface QuerySourceRange {
  depth: number;
  startIndex: number;
  endIndex: number;
}

interface TrailingIdentifier {
  prefix: string;
  replacementRange: SqlSemanticSpan;
  qualifierParts: string[];
}

function significantTokens(tokens: readonly SqlSemanticToken[]): SqlSemanticToken[] {
  return tokens.filter((item) => item.kind !== "comment");
}

function tokenTextAt(sql: string, span: SqlSemanticSpan): string {
  return sql.slice(span.start, span.end);
}

function firstWord(tokens: readonly SqlSemanticToken[]): string {
  return tokens.find((item) => item.kind === "word")?.normalized ?? "";
}

function statementKind(tokens: readonly SqlSemanticToken[]): SqlSemanticStatementKind {
  const word = firstWord(tokens);
  if (word === "with" || word === "select") return "select";
  if (word === "insert") return "insert";
  if (word === "update") return "update";
  if (word === "delete") return "delete";
  if (word === "call" || word === "exec" || word === "execute") return "call";
  return "unknown";
}

function identifierPart(tokenValue: SqlSemanticToken, dialect: SqlSemanticDialectAdapter): SqlSemanticIdentifierPart {
  const quoted = tokenValue.kind === "quoted_identifier";
  const raw = unquoteSqlSemanticIdentifier(tokenValue);
  return {
    raw: tokenValue.text,
    name: dialect.normalizeIdentifier(raw, quoted),
    span: tokenValue.span,
    quote: tokenValue.quote,
  };
}

function readQualifiedName(tokens: readonly SqlSemanticToken[], startIndex: number, dialect: SqlSemanticDialectAdapter): { name: SqlSemanticQualifiedName; nextIndex: number } | null {
  const parts: SqlSemanticIdentifierPart[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const current = tokens[index];
    if (!tokenIsIdentifier(current)) break;
    parts.push(identifierPart(current, dialect));
    if (tokens[index + 1]?.text !== ".") {
      index += 1;
      break;
    }
    index += 2;
    if (dialect.id === "sqlserver" && tokens[index]?.text === ".") {
      const omittedSchema = tokens[index];
      parts.push({ raw: "", name: SQLSERVER_DEFAULT_SCHEMA, span: omittedSchema.span });
      while (tokens[index]?.text === ".") index += 1;
    }
    if (!tokenIsIdentifier(tokens[index])) return null;
  }
  if (parts.length === 0) return null;
  return {
    name: {
      parts,
      span: { start: parts[0]?.span.start ?? tokens[startIndex]?.span.start ?? 0, end: parts[parts.length - 1]?.span.end ?? tokens[startIndex]?.span.end ?? 0 },
    },
    nextIndex: index,
  };
}

function sqlServerMaintenanceTableTarget(tokens: readonly SqlSemanticToken[], target: number, introducer: string, dialect: SqlSemanticDialectAdapter): number {
  if (dialect.id !== "sqlserver" || introducer !== "update") return target;
  if (tokens[target]?.normalized === "statistics") return target + 1;
  // ASE accepts UPDATE {ALL | INDEX | TABLE} STATISTICS; these scope words
  // describe the maintenance operation and must never become table targets.
  if (SQLSERVER_UPDATE_STATISTICS_SCOPES.has(tokens[target]?.normalized ?? "") && tokens[target + 1]?.normalized === "statistics") return target + 2;
  return target;
}

function skipUpdateTargetModifiers(tokens: readonly SqlSemanticToken[], target: number, introducer: string, dialect: SqlSemanticDialectAdapter): number {
  let cursor = sqlServerMaintenanceTableTarget(tokens, target, introducer, dialect);
  if (introducer !== "update" || cursor !== target) return cursor;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (!token || token.kind !== "word") break;
    const next = tokens[cursor + 1];
    if (UPDATE_LEADING_MODIFIERS.has(token.normalized) && next && !(next.kind === "word" && CLAUSE_BOUNDARIES.has(next.normalized))) {
      cursor += 1;
      continue;
    }
    if (token.normalized === "or" && next?.kind === "word" && SQLITE_UPDATE_CONFLICT_ACTIONS.has(next.normalized) && tokens[cursor + 2] && !(tokens[cursor + 2]?.kind === "word" && CLAUSE_BOUNDARIES.has(tokens[cursor + 2]!.normalized))) {
      cursor += 2;
      continue;
    }
    if (dialect.id === "sqlserver" && token.normalized === "top") {
      let afterTop = cursor;
      if (next?.text === "(") {
        const close = findMatchingParenToken(tokens, cursor + 1);
        if (close > cursor + 1) afterTop = close + 1;
      } else if (next?.kind === "number") {
        afterTop = cursor + 2;
      }
      if (afterTop > cursor) {
        if (tokens[afterTop]?.kind === "word" && tokens[afterTop]?.normalized === "percent") afterTop += 1;
        cursor = afterTop;
        continue;
      }
    }
    break;
  }
  return cursor;
}

function updateIntroducesMutationTarget(tokens: readonly SqlSemanticToken[], updateIndex: number): boolean {
  const update = tokens[updateIndex];
  if (update?.kind !== "word" || update.normalized !== "update") return false;
  for (let index = updateIndex - 1; index >= 0; index -= 1) {
    const item = tokens[index];
    if (!item || item.depth !== update.depth) continue;
    if (item.text === ";") break;
    if (item.kind === "word" && (item.normalized === "update" || TOP_LEVEL_STATEMENT_WORDS.has(item.normalized))) return false;
  }
  return true;
}

interface SemanticHighlightAliasBlock {
  start: number;
  end: number;
  depth: number;
  parent?: SemanticHighlightAliasBlock;
  aliases: Map<string, SqlSemanticSpan | null>;
}

function isBracedPlaceholderStart(tokens: readonly SqlSemanticToken[], index: number): boolean {
  const token = tokens[index];
  return (token?.text === "$" || token?.text === "#") && tokens[index + 1]?.text === "{";
}

function aliasHighlightKey(token: SqlSemanticToken, dialect: SqlSemanticDialectAdapter): string {
  const name = dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(token), token.kind === "quoted_identifier");
  return CASE_INSENSITIVE_ALIAS_DIALECTS.has(dialect.id) ? name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : name;
}

function collectTableAndSchemaSpans(tokens: readonly SqlSemanticToken[], dialect: SqlSemanticDialectAdapter): { spans: SqlSemanticHighlightSpan[]; sourceTokenStarts: Set<number> } {
  const spans: SqlSemanticHighlightSpan[] = [];
  const seen = new Set<string>();
  const sourceTokenStarts = new Set<number>();
  const commaContinuesTableListByDepth = new Map<number, boolean>();

  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (!item) continue;
    if (item.text === ";") {
      commaContinuesTableListByDepth.clear();
      continue;
    }
    const commaContinuesTableList = item.text === "," && commaContinuesTableListByDepth.get(item.depth) === true;
    const isUpdateMutation = item.kind === "word" && item.normalized === "update" && updateIntroducesMutationTarget(tokens, index);
    if (item.kind === "word") {
      if (item.normalized === "from" || isUpdateMutation) commaContinuesTableListByDepth.set(item.depth, true);
      else if (item.normalized === "select" || item.normalized === "join" || TABLE_INTRODUCERS.has(item.normalized) || CLAUSE_BOUNDARIES.has(item.normalized)) commaContinuesTableListByDepth.set(item.depth, false);
    }
    const introduced = item?.kind === "word" && TABLE_INTRODUCERS.has(item.normalized) && (item.normalized !== "update" || isUpdateMutation);
    if (!introduced && !commaContinuesTableList) continue;

    let target = index + 1;
    while (TABLE_TARGET_MODIFIERS.has(tokens[target]?.normalized ?? "")) target += 1;
    target = skipUpdateTargetModifiers(tokens, target, item?.normalized ?? "", dialect);
    if (tokens[target]?.text === "(" || isBracedPlaceholderStart(tokens, target)) continue;

    const qualified = readQualifiedName(tokens, target, dialect);
    if (!qualified || tokens[target]?.depth !== item?.depth) continue;
    const followedByParenthesis = tokens[qualified.nextIndex]?.text === "(";
    const isTableFunctionCall = followedByParenthesis && (!introduced || TABLE_FUNCTION_INTRODUCERS.has(item.normalized));

    for (let partIndex = 0; partIndex < qualified.name.parts.length; partIndex += 1) {
      const part = qualified.name.parts[partIndex];
      if (!part || !part.raw) continue;
      sourceTokenStarts.add(part.span.start);
      const isLastPart = partIndex === qualified.name.parts.length - 1;
      if (isLastPart && isTableFunctionCall) continue;
      const key = `${part.span.start}:${part.span.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      spans.push({ start: part.span.start, end: part.span.end, kind: isLastPart ? "table" : "schema" });
    }
  }

  return { spans, sourceTokenStarts };
}

function splitTopLevelStatementTokenRanges(tokens: readonly SqlSemanticToken[]): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (item?.kind === "punctuation" && item.text === ";" && item.depth === 0) {
      if (index > start) ranges.push({ start, end: index });
      start = index + 1;
    }
  }
  if (start < tokens.length) ranges.push({ start, end: tokens.length });
  return ranges;
}

function findSemanticHighlightBlockEnd(tokens: readonly SqlSemanticToken[], startIndex: number, starter: string): number {
  const startDepth = tokens[startIndex]?.depth ?? 0;
  let end = startIndex + 1;
  while (end < tokens.length) {
    const next = tokens[end]!;
    if (next.depth < startDepth) break;
    if (next.depth === startDepth && next.kind === "word") {
      if (starter === "select") {
        if (SET_OPERATORS.has(next.normalized) || (STATEMENT_BLOCK_BOUNDARIES.has(next.normalized) && next.normalized !== "select")) break;
      } else if (starter === "insert") {
        if (STATEMENT_BLOCK_BOUNDARIES.has(next.normalized) && (next.normalized !== "update" || updateIntroducesMutationTarget(tokens, end))) break;
      } else if (starter === "merge") {
        if (next.normalized === "select" || next.normalized === "merge" || next.normalized === "with") break;
      } else if (STATEMENT_BLOCK_BOUNDARIES.has(next.normalized)) {
        break;
      }
    }
    end += 1;
  }
  return end;
}

// Only infer unused names for an unambiguous outer SELECT. All outer clauses
// count as references, including filters, grouping, window expressions and sort keys.
function unusedOutputSpans(tokens: readonly SqlSemanticToken[], outer: number, source: SqlSemanticRowSource, dialect: SqlSemanticDialectAdapter): SqlSemanticHighlightSpan[] {
  if (tokens.length > CTE_ENRICHMENT_STATEMENT_TOKEN_LIMIT || source.columnAliases?.length || tokens[outer + 1]?.normalized === "from") return [];
  let open: number;
  if (outer === 0 && source.kind === "subquery") {
    open = tokens.findIndex((token) => token.span.start === source.sourceSpan.start);
  } else if (source.kind === "table" && tokens[0]?.normalized === "with" && tokens[2]?.normalized === "as" && source.qualifiedName?.parts.length === 1) {
    const name = tokens[1];
    if (!tokenIsIdentifier(name) || identifierPart(name, dialect).name !== source.name) return [];
    open = 3;
  } else {
    return [];
  }
  const close = findMatchingParenToken(tokens, open);
  if (close < 0 || close - open > CTE_ENRICHMENT_BODY_TOKEN_LIMIT || tokens[open + 1]?.normalized !== "select") return [];
  // Skip chained CTEs and derived-table column lists, which can rename outputs.
  if (outer !== 0 && close + 1 !== outer) return [];
  if (outer === 0 && source.aliasSpan?.end !== source.sourceSpan.end) return [];
  const body = tokens.slice(open + 1, close);
  if (body.some((token) => token.depth === 1 && SET_OPERATORS.has(token.normalized))) return [];

  const used = new Set<string>();
  const qualifier = (source.alias ?? source.name).toLowerCase();
  for (let i = outer; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.span.start >= source.sourceSpan.start && token.span.end <= source.sourceSpan.end) continue;
    if (token.text === "*" || token.kind === "parameter" || token.closed === false || (token.normalized === "select" && i !== outer)) return [];
    if (!tokenIsIdentifier(token)) continue;
    const name = identifierPart(token, dialect).name.toLowerCase();
    // A whole-row reference such as to_json(r) consumes every output.
    if (name === qualifier && tokens[i + 1]?.text !== ".") return [];
    used.add(name);
  }

  const from = body.findIndex((token) => token.depth === 1 && token.normalized === "from");
  const columns = body.slice(1, from < 0 ? body.length : from);
  const spans: SqlSemanticHighlightSpan[] = [];
  for (const group of splitTopLevelByComma(columns)) {
    const output = cteBodyProjectionShape(dialect, group)?.output;
    const last = group[group.length - 1];
    // An expression without an explicit alias has a dialect-dependent output name.
    if (!output || !last || last.depth !== 1 || last.span.start !== output.jumpSpan.start || (!output.origin && group[group.length - 2]?.normalized !== "as")) continue;
    if (last.kind === "word" && BARE_SQL_VALUES.has(last.normalized) && output.origin?.qualifierParts.length === 0) continue;
    if (!used.has(output.name.toLowerCase())) spans.push({ ...output.jumpSpan, kind: "unusedOutput" });
  }
  return spans;
}

function collectStatementHighlightSpans(stmtTokens: readonly SqlSemanticToken[], dialect: SqlSemanticDialectAdapter, options: SqlSemanticBuildOptions, sourceTokenStarts: Set<number>): SqlSemanticHighlightSpan[] {
  if (dialect.id === "soql" || stmtTokens.length === 0) return [];
  const tokensByStart = new Map(stmtTokens.map((item) => [item.span.start, item]));
  const blocks: SemanticHighlightAliasBlock[] = [];
  const spans: SqlSemanticHighlightSpan[] = [];

  for (let index = 0; index < stmtTokens.length; index += 1) {
    const token = stmtTokens[index]!;
    if (token.kind !== "word") continue;
    const word = token.normalized;
    const prevWord = stmtTokens[index - 1]?.kind === "word" ? stmtTokens[index - 1]!.normalized : "";
    let isBlockStarter = false;
    if (word === "select" || word === "merge") {
      isBlockStarter = true;
    } else if (word === "update") {
      isBlockStarter = updateIntroducesMutationTarget(stmtTokens, index) && sqlServerMaintenanceTableTarget(stmtTokens, index + 1, "update", dialect) === index + 1;
    } else if (word === "delete") {
      isBlockStarter = prevWord !== "on" && prevWord !== "then";
    } else if (word === "insert") {
      isBlockStarter = prevWord !== "then";
    }
    if (!isBlockStarter) continue;
    if (blocks.length >= MAX_HIGHLIGHT_BLOCKS_PER_STATEMENT) break;

    const end = findSemanticHighlightBlockEnd(stmtTokens, index, word);
    const groupedScopes: SqlSemanticGroupedSourceScope[] = [];
    const sources = sqlSemanticQueryBlockSources(stmtTokens.slice(index, end), options, groupedScopes);
    if (word === "select" && token.depth === 0 && end === stmtTokens.length && sources.length === 1 && groupedScopes.length === 0) {
      spans.push(...unusedOutputSpans(stmtTokens, index, sources[0]!, dialect));
    }
    const scopes = [
      { start: index, end, depth: token.depth, sources },
      ...groupedScopes.map((scope) => {
        let groupStart = index;
        while (groupStart < end && stmtTokens[groupStart]!.span.start < scope.span.start) groupStart += 1;
        let groupEnd = groupStart;
        while (groupEnd < end && stmtTokens[groupEnd]!.span.start < scope.span.end) groupEnd += 1;
        return { start: groupStart, end: groupEnd, depth: scope.depth, sources: scope.sources };
      }),
    ];

    for (const scope of scopes) {
      if (scope.start < 0 || scope.end <= scope.start) continue;
      if (blocks.length >= MAX_HIGHLIGHT_BLOCKS_PER_STATEMENT) break;
      const block: SemanticHighlightAliasBlock = { start: scope.start, end: scope.end, depth: scope.depth, aliases: new Map() };
      for (const source of scope.sources) {
        if (source.qualifiedName) {
          for (const part of source.qualifiedName.parts) {
            if (part.raw) sourceTokenStarts.add(part.span.start);
          }
        }
        if (!source.aliasSpan) continue;
        const declaration = tokensByStart.get(source.aliasSpan.start);
        if (!declaration) continue;
        const key = aliasHighlightKey(declaration, dialect);
        if (block.aliases.has(key)) block.aliases.set(key, null);
        else block.aliases.set(key, source.aliasSpan);
      }
      // Unaliased local tables shadow outer aliases with the same name without
      // clobbering a local FROM/JOIN alias in the same block (e.g. `UPDATE u SET ... FROM users u`).
      for (const source of scope.sources) {
        if (source.aliasSpan) continue;
        const parts = source.qualifiedName?.parts;
        const localName = parts?.[parts.length - 1];
        const localToken = localName && tokensByStart.get(localName.span.start);
        if (!localToken) continue;
        const key = aliasHighlightKey(localToken, dialect);
        if (!block.aliases.has(key)) block.aliases.set(key, null);
      }
      blocks.push(block);
    }
  }

  if (blocks.length === 0) return [];

  blocks.sort((left, right) => left.start - right.start || right.end - left.end);
  const parentStack: SemanticHighlightAliasBlock[] = [];
  for (const block of blocks) {
    while (parentStack.length > 0) {
      const top = parentStack[parentStack.length - 1]!;
      if (top.end >= block.end && top.depth < block.depth) break;
      parentStack.pop();
    }
    block.parent = parentStack[parentStack.length - 1];
    parentStack.push(block);
  }

  for (const block of blocks) {
    for (const declaration of block.aliases.values()) {
      if (declaration) spans.push({ start: declaration.start, end: declaration.end, kind: "alias" });
    }
  }

  let nextBlockIndex = 0;
  const activeBlocks: SemanticHighlightAliasBlock[] = [];
  let inBracedPlaceholder = false;

  for (let index = 0; index < stmtTokens.length; index += 1) {
    const token = stmtTokens[index]!;
    if (token.text === "{" && (stmtTokens[index - 1]?.text === "$" || stmtTokens[index - 1]?.text === "#")) {
      inBracedPlaceholder = true;
      continue;
    }
    if (inBracedPlaceholder) {
      if (token.text === "}") inBracedPlaceholder = false;
      continue;
    }

    while (nextBlockIndex < blocks.length && blocks[nextBlockIndex]!.start <= index) {
      activeBlocks.push(blocks[nextBlockIndex]!);
      nextBlockIndex += 1;
    }
    while (activeBlocks.length > 0 && activeBlocks[activeBlocks.length - 1]!.end <= index) {
      activeBlocks.pop();
    }

    if (index + 2 >= stmtTokens.length) continue;
    const qualifier = token;
    const dot = stmtTokens[index + 1];
    const column = stmtTokens[index + 2];
    if (!tokenIsIdentifier(qualifier) || dot?.text !== "." || !column || (column.text !== "*" && !tokenIsIdentifier(column))) continue;
    // Do not mistake schema.table.column or a qualified function call for alias.column.
    if (stmtTokens[index - 1]?.text === "." || stmtTokens[index + 3]?.text === "." || stmtTokens[index + 3]?.text === "(") continue;
    if (sourceTokenStarts.has(qualifier.span.start)) continue;

    let block: SemanticHighlightAliasBlock | undefined;
    for (let cursor = activeBlocks.length - 1; cursor >= 0; cursor -= 1) {
      if (index < activeBlocks[cursor]!.end) {
        block = activeBlocks[cursor];
        break;
      }
    }
    if (!block) continue;

    const key = aliasHighlightKey(qualifier, dialect);
    let owner: SemanticHighlightAliasBlock | undefined = block;
    while (owner && !owner.aliases.has(key)) owner = owner.parent;
    if (!owner?.aliases.get(key)) continue;

    spans.push({ start: qualifier.span.start, end: qualifier.span.end, kind: "alias" });
  }

  return spans;
}

/**
 * Finds concrete table-name tokens for visual highlighting without consulting
 * metadata. Only the final identifier in a qualified name is returned, so
 * schemas/catalogs and aliases keep the regular identifier color.
 */
export function sqlSemanticTableNameSpans(sql: string, options: SqlSemanticBuildOptions = {}): SqlSemanticSpan[] {
  const dialect = sqlSemanticDialectFor(options);
  const tokens = significantTokens(tokenizeSqlSemantic(sql, dialect.id));
  return collectTableAndSchemaSpans(tokens, dialect)
    .spans.filter((span) => span.kind === "table")
    .map(({ start, end }) => ({ start, end }));
}

/**
 * Finds semantic highlight spans for table names, schema/catalog qualifiers,
 * table aliases and unused output names of simple CTEs and derived tables
 * without consulting database metadata. Each statement is scoped independently
 * so aliases never leak across `;` boundaries.
 */
export function sqlSemanticHighlightSpans(sql: string, options: SqlSemanticBuildOptions = {}): SqlSemanticHighlightSpan[] {
  const dialect = sqlSemanticDialectFor(options);
  const tokens = significantTokens(
    tokenizeSqlSemantic(sql, dialect.id, {
      mysqlDashCommentRequiresWhitespace: dialect.id === "mysql",
      mysqlBackslashEscape: dialect.id === "mysql",
      mysqlDoubleQuoteIsString: dialect.id === "mysql",
    }),
  );
  const { spans, sourceTokenStarts } = collectTableAndSchemaSpans(tokens, dialect);
  const seen = new Set(spans.map((span) => `${span.start}:${span.end}`));

  for (const statementRange of splitTopLevelStatementTokenRanges(tokens)) {
    const stmtTokens = tokens.slice(statementRange.start, statementRange.end);
    for (const span of collectStatementHighlightSpans(stmtTokens, dialect, options, sourceTokenStarts)) {
      const key = `${span.start}:${span.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      spans.push(span);
    }
  }

  spans.sort((left, right) => left.start - right.start || left.end - right.end);
  return spans;
}

function sourceNameFromQualifiedName(name: SqlSemanticQualifiedName): { name: string; qualifierParts: string[] } {
  const parts = name.parts.map((part) => part.name);
  return {
    name: parts[parts.length - 1] ?? "",
    qualifierParts: parts.slice(0, -1),
  };
}

function findMatchingParenToken(tokens: readonly SqlSemanticToken[], openIndex: number): number {
  if (tokens[openIndex]?.text !== "(") return -1;
  const startDepth = tokens[openIndex]?.depth ?? 0;
  for (let index = openIndex + 1; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (item?.text === ")" && item.depth === startDepth) return index;
  }
  return -1;
}

function splitTopLevelByComma(tokens: readonly SqlSemanticToken[]): SqlSemanticToken[][] {
  const groups: SqlSemanticToken[][] = [];
  let current: SqlSemanticToken[] = [];
  const baseDepth = tokens.reduce((min, item) => Math.min(min, item.depth), Number.POSITIVE_INFINITY);
  for (const item of tokens) {
    if (item.text === "," && item.depth === baseDepth) {
      groups.push(current);
      current = [];
    } else {
      current.push(item);
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function stripLeadingSelectModifiers(tokens: readonly SqlSemanticToken[]): readonly SqlSemanticToken[] {
  let start = 0;
  while (start < tokens.length && tokens[start]?.kind === "word" && (tokens[start]!.normalized === "distinct" || tokens[start]!.normalized === "all")) {
    start += 1;
  }
  return start > 0 ? tokens.slice(start) : tokens;
}

function isStarProjectionTokens(useful: readonly SqlSemanticToken[]): boolean {
  if (useful.length === 0) return false;
  const last = useful[useful.length - 1];
  if (last?.text !== "*") return false;
  if (useful.length === 1) return true;
  if (useful[useful.length - 2]?.text !== ".") return false;
  // Every pair before `.*` must be `<identifier> .`
  let index = useful.length - 3;
  if (index < 0) return false;
  while (index >= 0) {
    if (!tokenIsIdentifier(useful[index])) return false;
    index -= 1;
    if (index < 0) return true;
    if (useful[index]?.text !== ".") return false;
    index -= 1;
  }
  return false;
}

function projectionNameFromTokens(tokens: readonly SqlSemanticToken[], dialect: SqlSemanticDialectAdapter): SqlSemanticProjection | null {
  const useful = stripLeadingSelectModifiers(tokens.filter((item) => item.kind !== "comment"));
  if (useful.length === 0 || isStarProjectionTokens(useful)) return null;
  let asIndex = -1;
  for (let index = useful.length - 1; index >= 0; index -= 1) {
    if (useful[index]?.kind === "word" && useful[index]?.normalized === "as") {
      asIndex = index;
      break;
    }
  }
  const aliasToken = asIndex >= 0 ? useful[asIndex + 1] : undefined;
  if (tokenIsIdentifier(aliasToken)) {
    const name = identifierPart(aliasToken, dialect).name;
    return {
      name,
      alias: name,
      aliasSpan: aliasToken.span,
      sourceExpression: useful.map((item) => item.text).join(" "),
      span: { start: useful[0]?.span.start ?? 0, end: useful[useful.length - 1]?.span.end ?? 0 },
    };
  }
  const lastIdentifier = [...useful].reverse().find(tokenIsIdentifier);
  if (!lastIdentifier) return null;
  const name = identifierPart(lastIdentifier, dialect).name;
  return {
    name,
    sourceExpression: useful.map((item) => item.text).join(" "),
    span: { start: useful[0]?.span.start ?? 0, end: useful[useful.length - 1]?.span.end ?? 0 },
  };
}

function parseSelectProjections(tokens: readonly SqlSemanticToken[], dialect: SqlSemanticDialectAdapter): SqlSemanticProjection[] {
  const baseDepth = tokens.reduce((min, item) => Math.min(min, item.depth), Number.POSITIVE_INFINITY);
  const selectDepth = Number.isFinite(baseDepth) ? baseDepth : 0;
  const selectIndex = tokens.findIndex((item) => item.depth === selectDepth && item.kind === "word" && item.normalized === "select");
  if (selectIndex < 0) return [];
  let fromIndex = tokens.findIndex((item, index) => index > selectIndex && item.depth === selectDepth && item.kind === "word" && item.normalized === "from");
  if (fromIndex < 0) fromIndex = tokens.length;
  const projectionTokens = tokens.slice(selectIndex + 1, fromIndex);
  return splitTopLevelByComma(projectionTokens)
    .map((group) => projectionNameFromTokens(group, dialect))
    .filter((projection): projection is SqlSemanticProjection => projection != null && projection.name !== "*");
}

/**
 * Analyzes one comma-separated CTE body SELECT projection for navigation metadata:
 * a bare/qualified star or a named output with an optional plain-column origin.
 */
function cteBodyProjectionShape(dialect: SqlSemanticDialectAdapter, group: readonly SqlSemanticToken[]): { output?: SqlSemanticCteOutputColumn; star?: SqlSemanticCteStar } | null {
  const useful = stripLeadingSelectModifiers(group.filter((item) => item.kind !== "comment"));
  if (useful.length === 0) return null;

  // Bare `*`
  if (useful.length === 1 && useful[0]?.text === "*") {
    return { star: { starSpan: useful[0].span, qualifierParts: [] } };
  }

  // Qualified `q.*` (possibly a multi-part `a.b.*`) — the whole group must be the star chain.
  const last = useful[useful.length - 1];
  if (last?.text === "*" && useful[useful.length - 2]?.text === ".") {
    const qualifierParts: string[] = [];
    let cursor = useful.length - 3;
    let valid = cursor >= 0;
    while (valid && cursor >= 0) {
      const identifier = useful[cursor];
      if (!identifier || !tokenIsIdentifier(identifier)) {
        valid = false;
        break;
      }
      qualifierParts.unshift(identifierPart(identifier, dialect).name);
      cursor -= 1;
      if (cursor < 0) break;
      if (useful[cursor]?.text !== ".") {
        valid = false;
        break;
      }
      cursor -= 1;
    }
    if (valid && qualifierParts.length > 0) {
      return { star: { starSpan: last.span, qualifierParts } };
    }
  }

  const projection = projectionNameFromTokens(useful, dialect);
  if (!projection || projection.name === "*") return null;

  // `expression AS alias` — navigate to the alias token; the expression itself is not traceable.
  if (projection.aliasSpan) {
    return { output: { name: projection.name, jumpSpan: projection.aliasSpan } };
  }

  // Plain `col` / `q.col` chain (identifiers separated only by dots) — traceable to a body source.
  let isIdentifierChain = useful.length % 2 === 1;
  for (let index = 0; isIdentifierChain && index < useful.length; index += 1) {
    const token = useful[index];
    if (!token) {
      isIdentifierChain = false;
      break;
    }
    if (index % 2 === 0) {
      if (!tokenIsIdentifier(token)) isIdentifierChain = false;
    } else if (token.text !== ".") {
      isIdentifierChain = false;
    }
  }
  if (isIdentifierChain) {
    const identifiers = useful.filter((_, index) => index % 2 === 0);
    const columnToken = identifiers[identifiers.length - 1];
    if (columnToken) {
      return {
        output: {
          name: identifierPart(columnToken, dialect).name,
          jumpSpan: columnToken.span,
          origin: {
            qualifierParts: identifiers.slice(0, -1).map((token) => identifierPart(token, dialect).name),
            column: identifierPart(columnToken, dialect).name,
          },
        },
      };
    }
  }

  // Any other expression without an alias — select the whole projection span, no origin.
  return { output: { name: projection.name, jumpSpan: projection.span } };
}

/**
 * CTE-body counterpart of parseSelectProjections that keeps stars and per-projection spans
 * instead of flattening everything to bare column names.
 */
function parseCteBodyProjectionShapes(dialect: SqlSemanticDialectAdapter, bodyTokens: readonly SqlSemanticToken[]) {
  const outputs: SqlSemanticCteOutputColumn[] = [];
  const stars: SqlSemanticCteStar[] = [];
  const parts: Array<string | SqlSemanticCteStar | undefined> = [];
  const baseDepth = bodyTokens.reduce((min, item) => Math.min(min, item.depth), Number.POSITIVE_INFINITY);
  if (!Number.isFinite(baseDepth)) return { outputs, stars, parts };
  const selectDepth = baseDepth;
  const selectIndex = bodyTokens.findIndex((item) => item.depth === selectDepth && item.kind === "word" && item.normalized === "select");
  if (selectIndex < 0) return { outputs, stars, parts };
  let fromIndex = bodyTokens.findIndex((item, index) => index > selectIndex && item.depth === selectDepth && item.kind === "word" && item.normalized === "from");
  if (fromIndex < 0) fromIndex = bodyTokens.length;
  const projectionTokens = bodyTokens.slice(selectIndex + 1, fromIndex);
  for (const group of splitTopLevelByComma(projectionTokens)) {
    const shape = cteBodyProjectionShape(dialect, group);
    parts.push(shape?.star ?? shape?.output?.name);
    if (shape?.output) outputs.push(shape.output);
    if (shape?.star) stars.push(shape.star);
  }
  // Navigation needs all set operands for lineage, while each projected star
  // inherits its output names from the sources of the first operand only.
  const branchEnd = stars.length ? bodyTokens.find((token) => token.depth === selectDepth && token.kind === "word" && SET_OPERATORS.has(token.normalized))?.span.start : undefined;
  return { outputs, stars, parts, branchEnd };
}

/** Parses row sources visible inside one CTE body; preceding CTEs are in scope for chaining. */
function parseCteBodySources(state: ParseState, bodyTokens: readonly SqlSemanticToken[], precedingCtes: readonly SqlSemanticRowSource[]): SqlSemanticRowSource[] {
  if (bodyTokens.length === 0) return [];
  let bodyDepth = Number.POSITIVE_INFINITY;
  for (const token of bodyTokens) bodyDepth = Math.min(bodyDepth, token.depth);
  if (!Number.isFinite(bodyDepth)) return [];
  const first = bodyTokens.find((token) => token.depth === bodyDepth);
  const last = bodyTokens[bodyTokens.length - 1];
  if (!first || !last) return [];
  const bodyState: ParseState = {
    ...state,
    tokens: bodyTokens as SqlSemanticToken[],
    statement: {
      kind: "select",
      span: { start: first.span.start, end: last.span.end },
      text: state.statement.text,
    },
    cteSources: precedingCtes as SqlSemanticRowSource[],
    // Body parsing must not leak grouped-join scopes into the outer statement parse.
    groupedSourceScopes: state.groupedSourceScopes ? [] : undefined,
  };
  return parseRowSourcesAtDepth(bodyState, bodyDepth);
}

function parseCteSources(state: ParseState): SqlSemanticRowSource[] {
  const tokens = state.tokens;
  const first = tokens.findIndex((item) => item.kind === "word" && item.normalized === "with");
  if (first < 0) return [];
  const sources: SqlSemanticRowSource[] = [];
  let index = first + 1;
  if (tokens[index]?.normalized === "recursive") index += 1;
  const enrich = tokens.length <= CTE_ENRICHMENT_STATEMENT_TOKEN_LIMIT;

  while (index < tokens.length) {
    while (tokens[index]?.text === ",") index += 1;
    const nameToken = tokens[index];
    if (!tokenIsIdentifier(nameToken)) break;
    const namePart = identifierPart(nameToken, state.dialect);
    index += 1;

    const explicitColumns: Array<{ name: string; span: SqlSemanticSpan }> = [];
    if (tokens[index]?.text === "(") {
      const close = findMatchingParenToken(tokens, index);
      if (close > index) {
        for (const part of splitTopLevelByComma(tokens.slice(index + 1, close))) {
          const identifier = part.find(tokenIsIdentifier);
          if (identifier) explicitColumns.push({ name: identifierPart(identifier, state.dialect).name, span: identifier.span });
        }
        index = close + 1;
      }
    }

    if (tokens[index]?.normalized === "as") index += 1;
    if (tokens[index]?.text !== "(") break;
    const bodyOpen = index;
    const bodyClose = findMatchingParenToken(tokens, bodyOpen);
    const safeBodyClose = bodyClose < 0 ? tokens.length - 1 : bodyClose;
    const bodyTokens = tokens.slice(bodyOpen + 1, safeBodyClose);

    // columns: unchanged flat name list consumed by completion/intention logic.
    const bodyColumns = explicitColumns.length > 0 ? explicitColumns.map((column) => column.name) : parseSelectProjections(bodyTokens, state.dialect).map((projection) => projection.name);

    let cteOutputs: SqlSemanticCteOutputColumn[] | undefined;
    let cteStars: SqlSemanticCteStar[] | undefined;
    let cteProjection: SqlSemanticRowSource["cteProjection"];
    let bodySources: SqlSemanticRowSource[] | undefined;
    if (enrich && bodyTokens.length <= CTE_ENRICHMENT_BODY_TOKEN_LIMIT) {
      const shapes = parseCteBodyProjectionShapes(state.dialect, bodyTokens);
      cteStars = shapes.stars;
      if (cteStars.length) cteProjection = { parts: shapes.parts, aliases: explicitColumns.length ? bodyColumns : undefined, branchEnd: shapes.branchEnd };
      if (explicitColumns.length > 0) {
        // Explicit `WITH c(a,b)` names win; body projection origins are inherited positionally
        // so hover comments can still trace through the list, while navigation lands on list items.
        cteOutputs = explicitColumns.map((column, columnIndex) => ({
          name: column.name,
          jumpSpan: column.span,
          ...(shapes.outputs[columnIndex]?.origin ? { origin: shapes.outputs[columnIndex]!.origin } : {}),
        }));
      } else {
        cteOutputs = shapes.outputs;
      }
      // Derived tables in the body (12-branch `FROM (SELECT ...) X` bodies and friends) receive one
      // level of enrichment so CTE lineage can keep tracing down to the physical tables inside them.
      bodySources = parseCteBodySources({ ...state, enrichDerivedTables: true }, bodyTokens, sources);
    }

    sources.push({
      id: `cte:${namePart.name}:${sources.length}`,
      kind: "cte",
      name: namePart.name,
      qualifierParts: [],
      sourceSpan: { start: nameToken.span.start, end: tokens[safeBodyClose]?.span.end ?? nameToken.span.end },
      columns: bodyColumns,
      nameSpan: nameToken.span,
      bodySpan: { start: tokens[bodyOpen]?.span.start ?? nameToken.span.start, end: tokens[safeBodyClose]?.span.end ?? nameToken.span.end },
      ...(cteOutputs ? { cteOutputs } : {}),
      ...(cteStars ? { cteStars } : {}),
      ...(cteProjection ? { cteProjection } : {}),
      ...(bodySources ? { bodySources } : {}),
    });
    index = safeBodyClose + 1;

    if (tokens[index]?.text !== ",") break;
    index += 1;
  }
  return sources;
}

function correlationColumnsAfter(tokens: readonly SqlSemanticToken[], index: number, dialect: SqlSemanticDialectAdapter): { columns: string[]; nextIndex: number } | null {
  if (tokens[index]?.text !== "(") return null;
  const close = findMatchingParenToken(tokens, index);
  if (close < 0) return null;
  const columns = splitTopLevelByComma(tokens.slice(index + 1, close))
    .map((group) => group.find(tokenIsIdentifier))
    .filter((item): item is SqlSemanticToken => item != null)
    .map((item) => identifierPart(item, dialect).name);
  return { columns, nextIndex: close + 1 };
}

function aliasAfter(tokens: readonly SqlSemanticToken[], index: number, dialect: SqlSemanticDialectAdapter, options: { allowCorrelationColumns?: boolean } = {}): { alias?: string; aliasSpan?: SqlSemanticSpan; columns?: string[]; nextIndex: number } {
  let cursor = index;
  if (tokens[cursor]?.kind === "word" && tokens[cursor]?.normalized === "as") cursor += 1;
  const aliasToken = tokens[cursor];
  if (tokenIsIdentifier(aliasToken)) {
    const alias = identifierPart(aliasToken, dialect).name;
    const isQuoted = aliasToken.kind === "quoted_identifier";
    const isIndexHint = !isQuoted && MYSQL_INDEX_HINT_VERBS.has(aliasToken.normalized) && tokens[cursor + 1]?.kind === "word" && MYSQL_INDEX_HINT_TARGETS.has(tokens[cursor + 1]!.normalized);
    if (!isIndexHint && (isQuoted || !ALIAS_BLACKLIST.has(alias.toLowerCase()))) {
      const columns = options.allowCorrelationColumns === false ? null : correlationColumnsAfter(tokens, cursor + 1, dialect);
      return { alias, aliasSpan: aliasToken.span, columns: columns?.columns, nextIndex: columns?.nextIndex ?? cursor + 1 };
    }
  }
  return { nextIndex: index };
}

function mergeColumnAliases(columns: readonly string[], aliases: readonly string[] | undefined): string[] {
  if (!aliases?.length) return [...columns];
  if (columns.length === 0) return [...aliases];
  return columns.map((column, index) => aliases[index] ?? column);
}

/**
 * Derived tables can rename the inline-view outputs (`FROM (SELECT id FROM t) x(a)`): the outer
 * query sees `x.a` while the body still projects `id`. The rename list is positional, so it can
 * only be applied when the body projects names one-for-one — no stars and equal lengths. Otherwise
 * the outputs are returned untouched, because a positional rename against a star or a shorter list
 * would point `x.a` at an unrelated column. `origin` / `jumpSpan` are intentionally kept: both
 * still describe the body side, which is where tracing and Ctrl+click must continue.
 */
function applyDerivedTableColumnAliases(outputs: SqlSemanticCteOutputColumn[], stars: readonly SqlSemanticCteStar[], aliases: readonly string[] | undefined): SqlSemanticCteOutputColumn[] {
  if (!aliases?.length || stars.length > 0 || aliases.length !== outputs.length) return outputs;
  return outputs.map((output, index) => ({ ...output, name: aliases[index] ?? output.name }));
}

function oracleTableClauseArgumentsEnd(tokens: readonly SqlSemanticToken[], openIndex: number): number | undefined {
  if (tokens[openIndex]?.text !== "(") return undefined;
  const close = findMatchingParenToken(tokens, openIndex);
  return close < 0 ? tokens.length : close + 1;
}

export function skipOracleTableClauses(tokens: readonly SqlSemanticToken[], start: number): number {
  let index = start;
  const keyword = tokens[index]?.normalized;
  if (keyword === "partition" || keyword === "subpartition") {
    const open = tokens[index + 1]?.normalized === "for" ? index + 2 : index + 1;
    const end = oracleTableClauseArgumentsEnd(tokens, open);
    if (end === undefined) return index;
    index = end;
  }
  if (tokens[index]?.normalized !== "sample") return index;
  const open = tokens[index + 1]?.normalized === "block" ? index + 2 : index + 1;
  const end = oracleTableClauseArgumentsEnd(tokens, open);
  if (end === undefined) return index;
  return tokens[end]?.normalized === "seed" ? (oracleTableClauseArgumentsEnd(tokens, end + 1) ?? end) : end;
}

function consumeSqlServerTableHint(tokens: readonly SqlSemanticToken[], index: number, dialect: SqlSemanticDialectAdapter): number {
  if (dialect.id !== "sqlserver") return index;
  const openIndex = tokens[index]?.normalized === "with" && tokens[index + 1]?.text === "(" ? index + 1 : index;
  if (tokens[openIndex]?.text !== "(") return index;
  const close = findMatchingParenToken(tokens, openIndex);
  return close < 0 ? index : close + 1;
}

function parseSubquerySource(state: ParseState, openIndex: number, introducer: string, sourceIndex: number): { source: SqlSemanticRowSource; nextIndex: number } | null {
  const close = findMatchingParenToken(state.tokens, openIndex);
  if (close < 0) return null;
  const alias = aliasAfter(state.tokens, close + 1, state.dialect);
  if (!alias.alias) return null;
  const bodyTokens = state.tokens.slice(openIndex + 1, close);
  const columns = mergeColumnAliases(
    parseSelectProjections(bodyTokens, state.dialect).map((projection) => projection.name),
    alias.columns,
  );
  // A derived table reached from a CTE body carries the same body metadata a CTE definition does,
  // so `followBodySource` can resolve its projections/stars and trace one level into the inline
  // view. Derived tables outside CTE bodies stay metadata-free (the common path stays cheap).
  let body: Pick<SqlSemanticRowSource, "cteOutputs" | "cteStars" | "cteProjection" | "bodySources"> = {};
  if (state.enrichDerivedTables && bodyTokens.length <= CTE_ENRICHMENT_BODY_TOKEN_LIMIT) {
    const shapes = parseCteBodyProjectionShapes(state.dialect, bodyTokens);
    body = {
      // Outer column aliases rename the outputs so `x.a` resolves; tracing stays on the body side.
      cteOutputs: applyDerivedTableColumnAliases(shapes.outputs, shapes.stars, alias.columns),
      cteStars: shapes.stars,
      ...(shapes.stars.length ? { cteProjection: { parts: shapes.parts, aliases: alias.columns, branchEnd: shapes.branchEnd } } : {}),
      // Enrichment stops here: derived tables nested inside this inline view are not parsed again,
      // so depth can never re-parse arbitrarily nested views on every model build.
      bodySources: parseCteBodySources({ ...state, enrichDerivedTables: false }, bodyTokens, state.cteSources),
    };
  }
  return {
    source: {
      id: `${introducer}:subquery:${sourceIndex}`,
      kind: "subquery",
      name: alias.alias,
      qualifierParts: [],
      alias: alias.alias,
      aliasSpan: alias.aliasSpan,
      sourceSpan: { start: state.tokens[openIndex]?.span.start ?? 0, end: state.tokens[alias.nextIndex - 1]?.span.end ?? alias.aliasSpan?.end ?? state.tokens[close]?.span.end ?? 0 },
      columns,
      ...body,
    },
    nextIndex: alias.nextIndex,
  };
}

function parseTableFunctionSource(state: ParseState, nameIndex: number, introducer: string, sourceIndex: number): { source: SqlSemanticRowSource; nextIndex: number } | null {
  const isMutationTarget = introducer === "update" || introducer === "into" || (state.statement.kind === "delete" && introducer === "from");
  if (isMutationTarget) return null;
  const qualified = readQualifiedName(state.tokens, nameIndex, state.dialect);
  if (!qualified || state.tokens[qualified.nextIndex]?.text !== "(") return null;
  const { name, qualifierParts } = sourceNameFromQualifiedName(qualified.name);
  if (state.dialect.id !== "postgres" && !TABLE_FUNCTION_NAMES.has(name.toLowerCase())) return null;
  const close = findMatchingParenToken(state.tokens, qualified.nextIndex);
  const safeClose = close < 0 ? qualified.nextIndex : close;
  let aliasIndex = safeClose + 1;
  if (state.dialect.id === "postgres" && state.tokens[aliasIndex]?.normalized === "with" && state.tokens[aliasIndex + 1]?.normalized === "ordinality") aliasIndex += 2;
  const alias = aliasAfter(state.tokens, aliasIndex, state.dialect);
  const sourceName = alias.alias ?? name;
  return {
    source: {
      id: `${introducer}:table_function:${sourceIndex}`,
      kind: "table_function",
      name: sourceName,
      qualifiedName: qualified.name,
      qualifierParts,
      alias: alias.alias,
      aliasSpan: alias.aliasSpan,
      sourceSpan: { start: qualified.name.span.start, end: state.tokens[alias.nextIndex - 1]?.span.end ?? alias.aliasSpan?.end ?? state.tokens[safeClose]?.span.end ?? qualified.name.span.end },
      columns: alias.columns,
      unresolved: close < 0,
    },
    nextIndex: alias.nextIndex,
  };
}

function parseTableSource(state: ParseState, nameIndex: number, introducer: string, sourceIndex: number): { source: SqlSemanticRowSource; nextIndex: number } | null {
  const qualified = readQualifiedName(state.tokens, nameIndex, state.dialect);
  if (!qualified) return null;
  const { name, qualifierParts } = sourceNameFromQualifiedName(qualified.name);
  const aliasIndex = state.databaseType === "oracle" ? skipOracleTableClauses(state.tokens, qualified.nextIndex) : qualified.nextIndex;
  const alias = aliasAfter(state.tokens, aliasIndex, state.dialect, { allowCorrelationColumns: state.dialect.id !== "sqlserver" });
  const nextIndex = consumeSqlServerTableHint(state.tokens, alias.nextIndex, state.dialect);
  const cte = qualifierParts.length ? undefined : state.cteSources.find((source) => sqlSemanticSourceNamesEqual(state.dialect.id, source.name, name));
  const kind = cte ? "cte" : introducer === "update" || introducer === "into" || (state.statement.kind === "delete" && introducer === "from") ? "mutation_target" : "table";
  const source: SqlSemanticRowSource = {
    id: `${introducer}:${name}:${sourceIndex}`,
    kind,
    name,
    qualifiedName: qualified.name,
    qualifierParts,
    alias: alias.alias,
    aliasSpan: alias.aliasSpan,
    sourceSpan: { start: qualified.name.span.start, end: state.tokens[nextIndex - 1]?.span.end ?? alias.aliasSpan?.end ?? qualified.name.span.end },
    cteDefinitionId: cte?.id,
    columns: cte?.columns ? mergeColumnAliases(cte.columns, alias.columns) : undefined,
    columnAliases: alias.columns,
    metadataTarget: {
      database: qualifierParts.length >= 2 ? qualifierParts[qualifierParts.length - 2] : undefined,
      schema: qualifierParts[qualifierParts.length - 1],
      table: name,
    },
  };
  return { source, nextIndex };
}

function isPostgresLateralSource(state: ParseState, target: number, introducer: string): boolean {
  if (state.dialect.id !== "postgres" || state.tokens[target]?.normalized !== "lateral" || (introducer !== "from" && introducer !== "join")) return false;
  const sourceIndex = target + 1;
  if (state.tokens[sourceIndex]?.text === "(") return true;
  const qualified = readQualifiedName(state.tokens, sourceIndex, state.dialect);
  return !!qualified && state.tokens[qualified.nextIndex]?.text === "(";
}

function parseRowSource(state: ParseState, target: number, introducer: string, sourceIndex: number): { source: SqlSemanticRowSource; nextIndex: number } | null {
  if (isPostgresLateralSource(state, target, introducer)) target += 1;
  if (state.tokens[target]?.kind === "word" && state.tokens[target]?.normalized === "only" && tokenIsIdentifier(state.tokens[target + 1]) && !ALIAS_BLACKLIST.has(state.tokens[target + 1]!.normalized)) target += 1;
  if (isBracedPlaceholderStart(state.tokens, target)) return null;
  if (state.tokens[target]?.text === "(") return parseSubquerySource(state, target, introducer, sourceIndex);
  return parseTableFunctionSource(state, target, introducer, sourceIndex) ?? parseTableSource(state, target, introducer, sourceIndex);
}

function parseRowSourceList(state: ParseState, target: number, introducer: string, sourceIndex: number): { sources: SqlSemanticRowSource[]; nextIndex: number } | null {
  const open = state.tokens[target];
  if (state.expandGroupedSources && open?.text === "(" && open.depth < 128) {
    const close = findMatchingParenToken(state.tokens, target);
    const first = state.tokens[target + 1];
    const isQuery = first?.kind === "word" && (first.normalized === "select" || first.normalized === "with");
    if (close >= 0 && !isQuery) {
      // An unaliased parenthesized join is transparent to the surrounding query scope.
      // A SELECT body or an explicitly aliased group must retain its own boundary.
      const from: SqlSemanticToken = { ...open, kind: "word", text: "from", normalized: "from", depth: open.depth + 1 };
      const sources = parseRowSourcesAtDepth({ ...state, tokens: [from, ...state.tokens.slice(target + 1, close)] }, from.depth, sourceIndex);
      if (!aliasAfter(state.tokens, close + 1, state.dialect).alias) return { sources, nextIndex: close + 1 };
      state.groupedSourceScopes?.push({ span: { start: open.span.end, end: state.tokens[close].span.start }, depth: from.depth, sources });
    }
  }
  const parsed = parseRowSource(state, target, introducer, sourceIndex);
  return parsed ? { sources: [parsed.source], nextIndex: parsed.nextIndex } : null;
}

function parseDorisLateralView(state: ParseState, index: number, sourceIndex: number): { source: SqlSemanticRowSource; nextIndex: number } | null {
  if (state.dialect.id !== "doris" || state.tokens[index]?.normalized !== "lateral" || state.tokens[index + 1]?.normalized !== "view") return null;
  // Doris's `LATERAL VIEW [OUTER] fn(...) alias AS col` -- skip the optional OUTER marker so the
  // OUTER form models the same function columns as the plain form.
  let functionIndex = index + 2;
  if (state.tokens[functionIndex]?.normalized === "outer") functionIndex += 1;
  const functionName = readQualifiedName(state.tokens, functionIndex, state.dialect);
  if (!functionName || state.tokens[functionName.nextIndex]?.text !== "(") return null;
  const close = findMatchingParenToken(state.tokens, functionName.nextIndex);
  if (close < 0) return null;
  let aliasIndex = close + 1;
  if (state.tokens[aliasIndex]?.normalized === "as") aliasIndex += 1;
  const alias = state.tokens[aliasIndex];
  if (!alias || alias.kind !== "word") return null;
  let columnIndex = aliasIndex + 1;
  if (state.tokens[columnIndex]?.normalized === "as") columnIndex += 1;
  const columns: string[] = [];
  while (state.tokens[columnIndex]?.kind === "word") {
    columns.push(state.tokens[columnIndex].text);
    columnIndex += 1;
    if (state.tokens[columnIndex]?.text !== ",") break;
    columnIndex += 1;
  }
  const endToken = state.tokens[Math.max(aliasIndex, columnIndex - 1)] ?? alias;
  const name = alias.text;
  return {
    source: {
      id: `table-function:${sourceIndex}:${name}`,
      kind: "table_function",
      name,
      alias: name,
      qualifierParts: [name],
      qualifiedName: functionName.name,
      sourceSpan: { start: state.tokens[index].span.start, end: endToken.span.end },
      columns: columns.length ? columns : undefined,
    },
    nextIndex: columnIndex,
  };
}

function parseRowSourcesAtDepth(state: ParseState, sourceDepth: number, sourceIndexOffset = 0): SqlSemanticRowSource[] {
  const sources: SqlSemanticRowSource[] = [];
  let inCommaTableClause = false;
  for (let index = 0; index < state.tokens.length; index += 1) {
    const item = state.tokens[index];
    if (!item) continue;
    if (item.depth !== sourceDepth) continue;
    // MySQL SELECT INTO ends a FROM list and introduces destinations rather than a row source.
    if (state.databaseType === "mysql" && state.statement.kind === "select" && item.kind === "word" && item.normalized === "into") {
      inCommaTableClause = false;
      continue;
    }
    const isUpdateMutation = item.kind === "word" && item.normalized === "update" && updateIntroducesMutationTarget(state.tokens, index);
    if (item.kind === "word") {
      if (((state.statement.kind === "select" || state.statement.kind === "update" || state.statement.kind === "delete") && item.normalized === "from") || isUpdateMutation) {
        inCommaTableClause = true;
      } else if (inCommaTableClause && FROM_CLAUSE_BOUNDARIES.has(item.normalized)) {
        inCommaTableClause = false;
      }
    }
    if (inCommaTableClause && item.text === ",") {
      const parsed = parseRowSourceList(state, index + 1, "from", sourceIndexOffset + sources.length);
      if (parsed) {
        sources.push(...parsed.sources);
        index = parsed.nextIndex - 1;
      }
      continue;
    }
    if (item.kind !== "word") continue;
    const normalized = item.normalized;
    if (!TABLE_INTRODUCERS.has(normalized)) continue;
    if (normalized === "update" && !isUpdateMutation) continue;
    if (JOIN_MODIFIERS.has(normalized)) continue;
    let target = index + 1;
    while (JOIN_MODIFIERS.has(state.tokens[target]?.normalized ?? "")) target += 1;
    target = skipUpdateTargetModifiers(state.tokens, target, normalized, state.dialect);
    // Only the first table directly after UPDATE is the mutation target; subsequent
    // comma-joined tables in MySQL multi-table UPDATE behave as aliasable joined sources.
    let sourceIntroducer = normalized;
    for (;;) {
      const parsed = parseRowSourceList(state, target, sourceIntroducer, sourceIndexOffset + sources.length);
      if (!parsed) break;
      sources.push(...parsed.sources);
      index = parsed.nextIndex - 1;

      // Track the position past any LATERAL VIEW clauses so the FROM-list separator check sees
      // the real comma after them (parsed.nextIndex points at the first "lateral" token itself).
      let afterSources = parsed.nextIndex;
      let lateral = parseDorisLateralView(state, afterSources, sourceIndexOffset + sources.length);
      while (lateral) {
        sources.push(lateral.source);
        index = lateral.nextIndex - 1;
        afterSources = lateral.nextIndex;
        lateral = parseDorisLateralView(state, afterSources, sourceIndexOffset + sources.length);
      }

      const separator = state.tokens[afterSources];
      if ((normalized !== "from" && normalized !== "update" && normalized !== "using") || separator?.text !== "," || separator.depth !== sourceDepth) break;
      if (sourceIntroducer === "update") sourceIntroducer = "from";
      target = afterSources + 1;
    }
  }
  return dedupeSources(sources);
}

/** Parse declarations in one query block without merging outer or sibling sources. */
export function sqlSemanticQueryBlockSources(tokens: SqlSemanticToken[], options: SqlSemanticBuildOptions = {}, groupedSourceScopes?: SqlSemanticGroupedSourceScope[]): SqlSemanticRowSource[] {
  if (!tokens.length) return [];
  const statement: SqlSemanticStatement = {
    kind: statementKind(tokens),
    span: { start: tokens[0].span.start, end: tokens[tokens.length - 1].span.end },
    text: "",
  };
  return parseRowSourcesAtDepth({ databaseType: options.databaseType, dialect: sqlSemanticDialectFor(options), tokens, statement, cteSources: [], expandGroupedSources: true, groupedSourceScopes }, tokens[0].depth);
}

function querySourceRanges(tokens: readonly SqlSemanticToken[], cursor: number): QuerySourceRange[] {
  const rootDepth = tokens.reduce((min, item) => Math.min(min, item.depth), Number.POSITIVE_INFINITY);
  const fallbackDepth = Number.isFinite(rootDepth) ? rootDepth : 0;
  const cursorDepth = [...tokens].reverse().find((item) => item.span.start < cursor)?.depth ?? fallbackDepth;
  const starts = new Map<number, number>();

  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (!item || item.span.start >= cursor) break;
    if (item.kind === "word" && item.normalized === "select" && item.depth <= cursorDepth) {
      starts.set(item.depth, index);
    }
  }
  if (!starts.has(fallbackDepth)) starts.set(fallbackDepth, 0);

  return [...starts.entries()]
    .sort(([left], [right]) => right - left)
    .map(([depth, startIndex]) => {
      let endIndex = tokens.length;
      if (depth > fallbackDepth) {
        for (let index = startIndex + 1; index < tokens.length; index += 1) {
          if ((tokens[index]?.depth ?? depth) < depth) {
            endIndex = index;
            break;
          }
        }
      }
      return { depth, startIndex, endIndex };
    });
}

function parseRowSources(state: ParseState, cursor: number): SqlSemanticRowSource[] {
  // Inside a CTE body only that body's query blocks and the CTEs declared before it
  // are in scope. The CTE being defined is only a source where the body references
  // it (recursive CTEs), and the outer query's sources are not visible (#14109).
  const enclosingCteIndex = state.cteSources.findIndex((source) => !!source.bodySpan && cursor > source.bodySpan.start && cursor < source.bodySpan.end);
  const enclosingBody = enclosingCteIndex >= 0 ? state.cteSources[enclosingCteIndex]?.bodySpan : undefined;
  const ranges = querySourceRanges(state.tokens, cursor).filter((range) => !enclosingBody || (state.tokens[range.startIndex]?.span.start ?? -1) > enclosingBody.start);
  const visibleCteSources = enclosingCteIndex >= 0 ? state.cteSources.slice(0, enclosingCteIndex) : state.cteSources;
  const sources: SqlSemanticRowSource[] = [];
  for (const range of ranges) {
    const scopedState = {
      ...state,
      tokens: state.tokens.slice(range.startIndex, range.endIndex),
    };
    sources.push(...parseRowSourcesAtDepth(scopedState, range.depth, sources.length));
  }
  return dedupeSources([...sources, ...visibleCteSources]);
}

function dedupeSources(sources: SqlSemanticRowSource[]): SqlSemanticRowSource[] {
  const seen = new Set<string>();
  const result: SqlSemanticRowSource[] = [];
  for (const source of sources) {
    const key = `${source.kind}:${source.name}:${source.alias ?? ""}:${source.sourceSpan.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(source);
  }
  return result;
}

function clauseSpans(tokens: readonly SqlSemanticToken[]): SqlSemanticClauseSpans {
  const spans: SqlSemanticClauseSpans = {};
  const depth = tokens[0]?.depth ?? 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index];
    if (!item || item.depth !== depth || item.kind !== "word") continue;
    const next = tokens[index + 1];
    const start = item.span.start;
    const end = next?.span.start ?? tokens[tokens.length - 1]?.span.end ?? item.span.end;
    if (item.normalized === "select") spans.select = { start, end };
    if (item.normalized === "from") spans.from = { start, end };
    if (item.normalized === "where") spans.where = { start, end };
    if (item.normalized === "having") spans.having = { start, end };
    if (item.normalized === "limit") spans.limit = { start, end };
    if (item.normalized === "group" && next?.normalized === "by") spans.groupBy = { start, end: next.span.end };
    if (item.normalized === "order" && next?.normalized === "by") spans.orderBy = { start, end: next.span.end };
    if (item.normalized === "set") spans.updateSet = { start, end };
  }
  return spans;
}

function trailingIdentifier(tokens: readonly SqlSemanticToken[], cursor: number, dialect: SqlSemanticDialectAdapter): TrailingIdentifier {
  const before = tokens.filter((item) => item.span.start < cursor && item.kind !== "comment" && item.kind !== "string");
  const last = before[before.length - 1];
  if (!last) return { prefix: "", replacementRange: { start: cursor, end: cursor }, qualifierParts: [] };
  if (last.span.end < cursor && last.text !== ".") {
    return { prefix: "", replacementRange: { start: cursor, end: cursor }, qualifierParts: [] };
  }

  let prefix = "";
  let replacementRange: SqlSemanticSpan = { start: cursor, end: cursor };
  let index = before.length - 1;
  let hasQualifier = false;
  if (tokenIsIdentifier(last) && cursor <= last.span.end) {
    const rawPrefix = tokenTextAt(last.text, { start: 0, end: Math.max(0, cursor - last.span.start) });
    prefix = last.kind === "quoted_identifier" ? unquoteSqlSemanticIdentifier({ ...last, text: rawPrefix.endsWith(last.quote ?? "") ? rawPrefix : rawPrefix + (last.quote === "[" ? "]" : (last.quote ?? "")) }) : rawPrefix;
    replacementRange = { start: last.span.start, end: cursor };
    index -= 1;
    if (before[index]?.text === ".") {
      hasQualifier = true;
      index -= 1;
    }
  } else if (last.text === ".") {
    hasQualifier = true;
    index -= 1;
  }

  const qualifierParts: string[] = [];
  if (hasQualifier) {
    while (index >= 0) {
      const identifier = before[index];
      if (!tokenIsIdentifier(identifier)) break;
      qualifierParts.unshift(identifierPart(identifier, dialect).name);
      if (before[index - 1]?.text !== ".") break;
      index -= 2;
    }
  }

  return { prefix, replacementRange, qualifierParts };
}

function previousWord(tokens: readonly SqlSemanticToken[], cursor: number): string {
  const before = tokens.filter((item) => item.span.end <= cursor && item.kind !== "comment");
  return nearestPreviousSyntaxWord(before);
}

function wordBeforePosition(tokens: readonly SqlSemanticToken[], position: number): string {
  const before = tokens.filter((item) => item.span.end <= position && item.kind !== "comment");
  return nearestPreviousSyntaxWord(before);
}

function wordBeforeTrailingIdentifier(tokens: readonly SqlSemanticToken[], cursor: number, trailing: TrailingIdentifier): string {
  const before = tokens.filter((item) => item.span.end <= cursor && item.kind !== "comment");
  let index = before.length - 1;
  let identifiersToSkip = trailing.qualifierParts.length + (trailing.prefix ? 1 : 0);
  while (index >= 0 && identifiersToSkip > 0) {
    if (before[index]?.text === ".") {
      index -= 1;
      continue;
    }
    if (!tokenIsIdentifier(before[index])) break;
    identifiersToSkip -= 1;
    index -= 1;
  }
  return nearestPreviousSyntaxWord(before.slice(0, index + 1));
}

/**
 * Scans backward from the end of `before` for the nearest unquoted syntax word.
 * A quoted identifier is a barrier: its object name must not participate in
 * keyword comparisons even when it is named `from`, `join`, or `update`.
 */
function nearestPreviousSyntaxWord(tokens: readonly SqlSemanticToken[]): string {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const item = tokens[index];
    if (!item) continue;
    if (item.kind === "word") return item.normalized;
    if (item.kind === "quoted_identifier") return "";
    if (item.text === "." || item.kind === "comment") continue;
    break;
  }
  return "";
}

function isTableListContinuation(tokens: readonly SqlSemanticToken[], position: number): boolean {
  const before = tokens.filter((item) => item.span.end <= position && item.kind !== "comment");
  let commaIndex = before.length - 1;
  while (commaIndex >= 0 && (tokenIsIdentifier(before[commaIndex]) || before[commaIndex]?.text === ".")) {
    // A clause keyword after the comma-separated sources (`FROM a, b WHERE`) closes the
    // table slot: the cursor sits in the new clause even though a comma precedes it.
    // Without this guard `WHERE`/`GROUP`… are skipped as identifiers and the implicit
    // join keeps reporting a table context, so the WHERE clause never offers columns.
    const token = before[commaIndex];
    if (token?.kind === "word" && (CLAUSE_BOUNDARIES.has(token.normalized) || token.normalized === "select")) return false;
    commaIndex -= 1;
  }
  const comma = before[commaIndex];
  if (comma?.text !== ",") return false;
  const depth = comma.depth;
  for (let index = commaIndex - 1; index >= 0; index -= 1) {
    const token = before[index];
    if (!token || token.depth !== depth || token.kind !== "word") continue;
    if (TABLE_INTRODUCERS.has(token.normalized) || token.normalized === "from" || token.normalized === "join") return true;
    if (CLAUSE_BOUNDARIES.has(token.normalized) || token.normalized === "select") return false;
  }
  return false;
}

function hasWordBefore(tokens: readonly SqlSemanticToken[], cursor: number, word: string): boolean {
  return tokens.some((item) => item.span.end <= cursor && item.kind === "word" && item.normalized === word);
}

function isBeforeWord(tokens: readonly SqlSemanticToken[], cursor: number, word: string): boolean {
  const target = tokens.find((item) => item.span.start >= cursor && item.kind === "word" && item.normalized === word);
  return !!target;
}

function sourceForQualifier(sources: readonly SqlSemanticRowSource[], qualifierParts: readonly string[]): SqlSemanticRowSource | undefined {
  const qualifier = qualifierParts[qualifierParts.length - 1]?.toLowerCase();
  if (!qualifier) return undefined;
  return sources.find((source) => source.alias?.toLowerCase() === qualifier || source.name.toLowerCase() === qualifier);
}

function starQualifierParts(before: readonly SqlSemanticToken[], starIndex: number, dialect: SqlSemanticDialectAdapter): string[] {
  let index = starIndex - 1;
  if (before[index]?.text !== ".") return [];
  index -= 1;
  const qualifierParts: string[] = [];
  while (index >= 0) {
    const identifier = before[index];
    if (!tokenIsIdentifier(identifier)) break;
    qualifierParts.unshift(identifierPart(identifier, dialect).name);
    if (before[index - 1]?.text !== ".") break;
    index -= 2;
  }
  return qualifierParts;
}

function buildCursorIntent(tokens: readonly SqlSemanticToken[], cursor: number, sources: readonly SqlSemanticRowSource[], dialect: SqlSemanticDialectAdapter, suppressed: boolean, kind: SqlSemanticStatementKind): SqlSemanticCursorIntent {
  if (suppressed) {
    return { kind: "suppressed", prefix: "", replacementRange: { start: cursor, end: cursor }, qualifierParts: [], expectedObjectKinds: [], confidence: "high", fallbackReason: "comment_or_string" };
  }
  const trailing = trailingIdentifier(tokens, cursor, dialect);
  const previous = previousWord(tokens, cursor);
  const targetSource = sourceForQualifier(sources, trailing.qualifierParts);
  const before = tokens.filter((item) => item.span.end <= cursor);
  const last = before[before.length - 1];
  const wordBeforeReplacement = wordBeforePosition(tokens, trailing.replacementRange.start);
  const wordBeforeTrailing = wordBeforeTrailingIdentifier(tokens, cursor, trailing);
  const tableListContinuation = isTableListContinuation(tokens, trailing.replacementRange.start);

  if (last?.text === "*" || trailing.prefix === "*") {
    const starIndex = last?.text === "*" ? before.length - 1 : -1;
    const qualifierParts = starIndex >= 0 ? starQualifierParts(before, starIndex, dialect) : trailing.qualifierParts;
    const starTarget = sourceForQualifier(sources, qualifierParts);
    const replacementRange = last?.text === "*" ? { start: last.span.start, end: Math.min(cursor, last.span.end) } : trailing.replacementRange;
    return { kind: "star", prefix: "*", replacementRange, qualifierParts, targetSourceId: starTarget?.id, expectedObjectKinds: ["column"], confidence: "high" };
  }

  if (kind === "call") {
    return { kind: "routine", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: ["routine", "procedure", "function"], confidence: "high" };
  }

  if (kind === "insert" && hasWordBefore(tokens, cursor, "into") && !hasWordBefore(tokens, cursor, "values")) {
    const mutationTarget = sources.find((source) => source.kind === "mutation_target");
    const targetEnd = mutationTarget?.qualifiedName?.span.end;
    if (targetEnd != null && trailing.replacementRange.start < targetEnd) {
      return { kind: "table", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: ["table", "view"], confidence: "low", fallbackReason: "incomplete_insert_target" };
    }
    const openIndex = targetEnd == null ? -1 : tokens.findIndex((token) => token.span.start >= targetEnd);
    const open = tokens[openIndex];
    if (open?.text === "(" && open.span.end <= cursor) {
      const closeIndex = findMatchingParenToken(tokens, openIndex);
      if (closeIndex < 0 || tokens[closeIndex]!.span.start >= cursor) {
        return {
          kind: "insert_column",
          prefix: trailing.prefix,
          replacementRange: trailing.replacementRange,
          qualifierParts: trailing.qualifierParts,
          targetSourceId: mutationTarget?.id,
          expectedObjectKinds: ["column"],
          confidence: "medium",
        };
      }
    }
  }

  // Same rule as the unqualified table slot below: the introducer is the word before the
  // identifier being completed, never the identifier itself (issue #10415).
  if (
    trailing.qualifierParts.length > 0 &&
    (TABLE_INTRODUCERS.has(wordBeforeReplacement) ||
      TABLE_INTRODUCERS.has(wordBeforeTrailing) ||
      (!!targetSource && !targetSource.alias && trailing.replacementRange.start >= targetSource.sourceSpan.start && trailing.replacementRange.start <= targetSource.sourceSpan.end + 1 && TABLE_INTRODUCERS.has(wordBeforePosition(tokens, targetSource.sourceSpan.start))))
  ) {
    const role = dialect.qualifierRole(trailing.qualifierParts, "table");
    return { kind: role === "catalog" ? "catalog" : "table", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: ["table", "view"], confidence: "medium" };
  }

  if (trailing.qualifierParts.length > 0 && targetSource) {
    return { kind: "alias_column", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, targetSourceId: targetSource.id, expectedObjectKinds: ["column"], confidence: "high" };
  }

  if (TABLE_INTRODUCERS.has(wordBeforeReplacement) || TABLE_INTRODUCERS.has(wordBeforeTrailing) || tableListContinuation) {
    return { kind: "table", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: ["table", "view"], confidence: "high" };
  }

  const routineIntroducer = wordBeforeTrailing || wordBeforeReplacement;
  if (routineIntroducer === "call" || routineIntroducer === "exec" || routineIntroducer === "execute") {
    return { kind: "routine", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: ["routine", "procedure", "function"], confidence: "high" };
  }

  const updateColumnIntroducer = wordBeforeTrailing || wordBeforeReplacement;
  if (updateColumnIntroducer === "set") {
    return {
      kind: "update_column",
      prefix: trailing.prefix,
      replacementRange: trailing.replacementRange,
      qualifierParts: trailing.qualifierParts,
      expectedObjectKinds: ["column"],
      confidence: sources.length > 0 ? "medium" : "low",
      fallbackReason: sources.length > 0 ? undefined : "unresolved_update_target",
    };
  }

  if (["where", "on", "and", "or", "having", "by", "select"].includes(previous) && sources.length > 0 && !isBeforeWord(tokens, cursor, "from")) {
    return { kind: previous === "on" ? "join_condition" : "column", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: ["column"], confidence: "medium" };
  }

  return { kind: "keyword", prefix: trailing.prefix, replacementRange: trailing.replacementRange, qualifierParts: trailing.qualifierParts, expectedObjectKinds: [], confidence: "low", fallbackReason: "keyword_context" };
}

function buildScope(statement: SqlSemanticStatement, rowSources: SqlSemanticRowSource[], projections: SqlSemanticProjection[], tokens: SqlSemanticToken[]): SqlSemanticScope {
  return {
    id: "root",
    kind: statement.kind,
    span: statement.span,
    rowSources,
    projections,
    clauseSpans: clauseSpans(tokens),
  };
}

function projectionAliasesVisibleAt(tokens: readonly SqlSemanticToken[], cursor: number, depth: number, dialect: SqlSemanticDialectAdapter): boolean {
  const clauses = clauseSpans(tokens.filter((token) => token.depth === depth && token.span.end <= cursor));
  const lastStart = Math.max(...Object.values(clauses).map((span) => span.start));
  const activeClause = (["where", "groupBy", "having", "orderBy"] as const).find((clause) => clauses[clause]?.start === lastStart);
  return activeClause !== undefined && dialect.projectionAliasVisibility[activeClause];
}

function columnNavigationContext(model: SqlSemanticModel, qualified: boolean) {
  const tokens = significantTokens(model.tokens).filter((token) => token.span.start >= model.statement.span.start && token.span.end <= model.statement.span.end);
  const ranges = querySourceRanges(tokens, model.cursor);
  const block = ranges.find(({ endIndex }) => !tokens[endIndex] || model.cursor < tokens[endIndex].span.start);
  if (!block) return { tokens, ranges, branchTokens: [], source: undefined };
  const blockTokens = tokens.slice(block.startIndex, block.endIndex);
  const nextBranch = blockTokens.findIndex((token) => token.depth === block.depth && token.kind === "word" && SET_OPERATORS.has(token.normalized));
  const branchTokens = nextBranch < 0 ? blockTokens : blockTokens.slice(0, nextBranch);
  let visibleSources = model.rowSources.filter((source) => !source.id.startsWith("cte:"));
  if (!qualified) {
    // The model includes enclosing blocks and may include later set branches. Only sources
    // declared in the cursor's own branch count toward an unqualified column's uniqueness.
    const declarationStarts = new Set(branchTokens.filter((token) => token.depth === block.depth).map((token) => token.span.start));
    visibleSources = visibleSources.filter((source) => declarationStarts.has(source.sourceSpan.start));
  }
  const source = qualified ? visibleSources.find((item) => item.id === model.cursorIntent.targetSourceId) : visibleSources.length === 1 ? visibleSources[0] : undefined;
  return { tokens, ranges, branchTokens, source };
}

export function physicalColumnNavigationSource(model: SqlSemanticModel, qualified: boolean): SqlSemanticRowSource | undefined {
  const {
    cursor,
    cursorIntent: { kind },
  } = model;
  if (model.statement.kind !== "select" || kind === "suppressed") return;
  const { branchTokens, source } = columnNavigationContext(model, qualified);
  if (source?.kind !== "table" || source.columnAliases?.length) return;
  if (model.rowSources.some(({ sourceSpan }) => cursor >= sourceSpan.start && cursor < sourceSpan.end)) return;

  const dialect = SQL_SEMANTIC_DIALECTS[model.dialectId] ?? sqlSemanticDialectFor({ databaseType: model.databaseType });
  const projection = parseSelectProjections(branchTokens, dialect).find(({ span }) => cursor >= span.start && cursor < span.end);
  if (projection?.aliasSpan && cursor >= projection.aliasSpan.start && cursor < projection.aliasSpan.end) return;
  if (!projection && kind !== "column" && kind !== "alias_column") return;
  return source;
}

/** Resolve a named derived-table projection on demand for Ctrl/Cmd+click. */
export function findDerivedTableColumnNavigation(model: SqlSemanticModel, name: string, quoted: boolean): { target: SqlSemanticSpan; source: SqlSemanticSpan } | null {
  const { qualifierParts, kind } = model.cursorIntent;
  if (kind === "suppressed" || qualifierParts.length > 1) return null;
  const { tokens, ranges, source } = columnNavigationContext(model, qualifierParts.length > 0);
  if (source?.kind !== "subquery") return null;
  if (model.cursor >= source.sourceSpan.start && model.cursor <= source.sourceSpan.end) return null;

  const openIndex = tokens.findIndex((token) => token.span.start === source.sourceSpan.start);
  const closeIndex = findMatchingParenToken(tokens, openIndex);
  if (closeIndex < 0) return null;
  const sourceDepth = tokens[openIndex]!.depth;
  const range = ranges.find((item) => item.depth === sourceDepth && item.startIndex < openIndex && item.endIndex > openIndex);
  if (!range || tokens.slice(range.startIndex, openIndex).some((token) => token.depth === sourceDepth && token.kind === "word" && SET_OPERATORS.has(token.normalized))) return null;

  const dialect = SQL_SEMANTIC_DIALECTS[model.dialectId] ?? sqlSemanticDialectFor({ databaseType: model.databaseType });
  // These dialects keep identifier spelling for metadata lookup, but unquoted
  // column labels can be referenced with a different case in this SQL block.
  const columnDialect = dialect.id === "mysql" || dialect.id === "sqlserver" || dialect.id === "sqlite" ? { ...dialect, normalizeIdentifier: (identifier: string, quoted?: boolean) => (quoted ? identifier : identifier.toLowerCase()) } : dialect;
  const columnName = columnDialect.normalizeIdentifier(name, quoted);
  if (!qualifierParts.length) {
    const aliasesVisible = projectionAliasesVisibleAt(tokens.slice(range.startIndex, range.endIndex), model.cursor, range.depth, dialect);
    const isProjectionAlias = parseSelectProjections(tokens.slice(range.startIndex, openIndex), columnDialect).some((projection) => {
      const alias = projection.aliasSpan;
      return projection.alias === columnName && alias !== undefined && (aliasesVisible || (model.cursor >= alias.start && model.cursor <= alias.end));
    });
    if (isProjectionAlias) return null;
  }

  const aliases = aliasAfter(tokens, closeIndex + 1, columnDialect).columns;
  const body = tokens.slice(openIndex + 1, closeIndex);
  // A set expression exposes the output names of its first SELECT.
  const firstSetOperator = body.findIndex((token) => token.depth === sourceDepth + 1 && token.kind === "word" && SET_OPERATORS.has(token.normalized));
  const projection = parseCteBodyProjectionShapes(columnDialect, firstSetOperator < 0 ? body : body.slice(0, firstSetOperator));
  if (aliases?.length && (projection.stars.length || aliases.length !== projection.outputs.length)) return null;
  const columns = applyDerivedTableColumnAliases(projection.outputs, projection.stars, aliases);
  const matches = columns.filter((column) => column.name === columnName);
  return matches.length === 1 ? { target: matches[0]!.jumpSpan, source: source.sourceSpan } : null;
}

export function buildSqlSemanticModel(sql: string, cursor: number, options: SqlSemanticBuildOptions = {}): SqlSemanticModel {
  const safeCursor = Math.max(0, Math.min(cursor, sql.length));
  const dialect = sqlSemanticDialectFor(options);
  const window = options.cursorSyntax?.cursor === safeCursor ? options.cursorSyntax.window : resolveSqlStatementWindow(sql, safeCursor, options.editorState, dialect.id, options.parameterOptions);
  const windowSql = sql.slice(window.from, window.to);
  const windowCursor = safeCursor - window.from;
  const localTokens = tokenizeSqlSemantic(windowSql, dialect.id, { parameterOptions: options.parameterOptions });
  const localStatementSpan = findActiveSqlStatementSpan(windowSql, localTokens, windowCursor);
  const allTokens = localTokens.map((token) => ({
    ...token,
    span: { start: token.span.start + window.from, end: token.span.end + window.from },
  }));
  const statementSpan = { start: localStatementSpan.start + window.from, end: localStatementSpan.end + window.from };
  const tokens = significantTokens(allTokens.filter((item) => item.span.end > statementSpan.start && item.span.start < statementSpan.end));
  const kind = statementKind(tokens);
  const statement: SqlSemanticStatement = {
    kind,
    span: statementSpan,
    text: sql.slice(statementSpan.start, statementSpan.end),
  };
  const suppressed = isSuppressedSqlSemanticContext(allTokens, safeCursor);
  const parseState: ParseState = { databaseType: options.databaseType, dialect, tokens, statement, cteSources: [] };
  parseState.cteSources = parseCteSources(parseState);
  const rowSources = parseRowSources(parseState, safeCursor);
  const projections = parseSelectProjections(tokens, dialect);
  const cursorIntent = buildCursorIntent(tokens, safeCursor, rowSources, dialect, suppressed, kind);
  const scopes = [buildScope(statement, rowSources, projections, tokens)];
  return {
    databaseType: options.databaseType,
    dialectId: dialect.id,
    sql,
    cursor: safeCursor,
    statement,
    tokens: allTokens,
    scopes,
    rowSources,
    projections,
    cursorIntent,
    diagnostics: [],
  };
}
