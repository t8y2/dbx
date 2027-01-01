import { MAX_ALIAS_HIGHLIGHT_SQL_LENGTH } from "@/lib/sql/semantic/aliasHighlights";
import { sqlSemanticDialectFor, type SqlSemanticDialectAdapter } from "@/lib/sql/semantic/dialect";
import { sqlSemanticQueryBlockSources, type SqlSemanticGroupedSourceScope } from "@/lib/sql/semantic/model";
import { tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticBuildOptions, SqlSemanticRowSource, SqlSemanticSpan, SqlSemanticToken } from "@/lib/sql/semantic/types";

export const MAX_ALIAS_RENAME_SQL_LENGTH = MAX_ALIAS_HIGHLIGHT_SQL_LENGTH;
const MAX_ALIAS_RENAME_TOKENS = 20_000;
const MAX_ALIAS_RENAME_BLOCKS = 256;

const SET_OPERATORS = new Set(["union", "intersect", "except"]);
const CASE_INSENSITIVE_ALIAS_DIALECTS = new Set(["mysql", "sqlserver", "sqlite"]);
const STATEMENT_BLOCK_BOUNDARIES = new Set(["select", "update", "delete", "merge", "insert", "with"]);
const TOP_LEVEL_STATEMENT_WORDS = new Set(["select", "insert", "delete", "merge", "create", "alter", "drop", "truncate", "call", "exec", "execute", "grant", "revoke"]);
const SQLSERVER_UPDATE_STATISTICS_SCOPES = new Set(["all", "index", "table"]);
const DELETE_TARGET_MODIFIERS = new Set(["low_priority", "quick", "ignore"]);

// Unquoted SQL keywords that cannot serve safely as bare table/CTE aliases across dialects.
// Users who intentionally want a keyword alias can still enter a dialect-quoted identifier
// (e.g. `order` in MySQL, "order" in PostgreSQL/Oracle, [order] in SQL Server).
const SQL_RESERVED_ALIAS_KEYWORDS = new Set([
  "all",
  "alter",
  "and",
  "anti",
  "apply",
  "as",
  "asc",
  "between",
  "by",
  "case",
  "connect",
  "create",
  "cross",
  "default",
  "delete",
  "desc",
  "distinct",
  "drop",
  "else",
  "end",
  "except",
  "exists",
  "false",
  "fetch",
  "for",
  "from",
  "full",
  "group",
  "having",
  "ilike",
  "in",
  "inner",
  "insert",
  "intersect",
  "into",
  "is",
  "join",
  "lateral",
  "left",
  "like",
  "limit",
  "merge",
  "model",
  "natural",
  "not",
  "null",
  "offset",
  "on",
  "or",
  "order",
  "outer",
  "over",
  "pivot",
  "qualify",
  "recursive",
  "returning",
  "right",
  "select",
  "semi",
  "set",
  "start",
  "straight_join",
  "table",
  "tablesample",
  "then",
  "true",
  "union",
  "unpivot",
  "update",
  "using",
  "values",
  "when",
  "where",
  "window",
  "with",
]);

const UNQUOTED_ALIAS_IDENTIFIER = /^[A-Za-z_\p{ID_Start}][A-Za-z0-9_$\p{ID_Continue}]*$/u;

export type SqlAliasRenameTargetKind = "table_alias" | "cte";

export interface SqlAliasRenameSelection {
  from: number;
  to: number;
}

export interface SqlAliasRenameTarget {
  kind: SqlAliasRenameTargetKind;
  /** Raw token text of the declaration (e.g. `u` or `` `u` ``). */
  currentName: string;
  /** Dialect-normalized comparison key of the current symbol. */
  normalizedKey: string;
  /** Declaration span relative to the analyzed statement string. */
  declaration: SqlSemanticSpan;
  /** All occurrences (declaration + references) sorted ascending and non-overlapping. */
  occurrences: SqlSemanticSpan[];
  /** Occurrence containing the cursor or selection. */
  activeOccurrence: SqlSemanticSpan;
  /** Normalized keys of symbols in scope that would conflict or shadow if chosen as the new name. */
  conflictingKeys: ReadonlySet<string>;
}

export interface SqlAliasRenameEdit {
  start: number;
  end: number;
  newText: string;
}

export type SqlAliasRenameErrorReason = "empty" | "invalid" | "reserved" | "conflict";

export type SqlAliasRenamePlanResult =
  | {
      ok: true;
      changed: boolean;
      newName: string;
      edits: SqlAliasRenameEdit[];
      nextCursor: number;
    }
  | {
      ok: false;
      reason: SqlAliasRenameErrorReason;
      detail?: string;
    };

interface AliasSymbolGroup {
  kind: SqlAliasRenameTargetKind;
  key: string;
  declaration: SqlSemanticSpan;
  references: SqlSemanticSpan[];
  ownerBlock?: QueryBlock;
  /** Blocks where a qualifier referencing this symbol appears (for correlated shadowing checks). */
  referenceBlocks: Set<QueryBlock>;
  /** CTE-only: blocks where this CTE is referenced without an explicit table alias. */
  unaliasedCteBlocks?: Set<QueryBlock>;
  /** CTE-only: sibling CTE keys defined in the same WITH clause. */
  siblingCteKeys?: Set<string>;
}

interface QueryBlock {
  start: number;
  end: number;
  depth: number;
  starter: string;
  parent?: QueryBlock;
  sources: SqlSemanticRowSource[];
  /** Explicit table aliases declared in this block (`null` means ambiguous duplicate or unaliased-table shadow). */
  aliases: Map<string, AliasSymbolGroup | null>;
  /** Unaliased CTE references in this block (when not shadowed by an explicit table alias). */
  unaliasedCteRefs: Map<string, AliasSymbolGroup>;
  /** All local table/alias keys declared in this block (for conflict checks). */
  localNames: Set<string>;
  /** Outer alias/CTE keys captured inside this block via correlated references. */
  capturedOuterKeys: Set<string>;
}

interface CteScope {
  start: number;
  end: number;
  depth: number;
  recursive: boolean;
  definitions: Map<string, CteDefinition | null>;
  allKeys: Set<string>;
}

interface CteDefinition {
  key: string;
  nameSpan: SqlSemanticSpan;
  visibleStart: number;
  visibleEnd: number;
  group: AliasSymbolGroup;
}

function aliasKey(token: SqlSemanticToken, dialect: SqlSemanticDialectAdapter): string {
  const name = dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(token), token.kind === "quoted_identifier");
  return CASE_INSENSITIVE_ALIAS_DIALECTS.has(dialect.id) ? name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : name;
}

function sqlServerMaintenanceTableTarget(tokens: readonly SqlSemanticToken[], target: number, introducer: string, dialect: SqlSemanticDialectAdapter): number {
  if (dialect.id !== "sqlserver" || introducer !== "update") return target;
  if (tokens[target]?.normalized === "statistics") return target + 1;
  if (SQLSERVER_UPDATE_STATISTICS_SCOPES.has(tokens[target]?.normalized ?? "") && tokens[target + 1]?.normalized === "statistics") return target + 2;
  return target;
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

function findMatchingParen(tokens: readonly SqlSemanticToken[], openIndex: number): number {
  const open = tokens[openIndex];
  if (!open || open.text !== "(") return -1;
  for (let index = openIndex + 1; index < tokens.length; index += 1) {
    const item = tokens[index]!;
    if (item.text === ")" && item.depth === open.depth) return index;
  }
  return -1;
}

function findBlockEnd(tokens: readonly SqlSemanticToken[], startIndex: number, starter: string): number {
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

function sliceStatementTokensAt(tokens: readonly SqlSemanticToken[], selection: SqlAliasRenameSelection): SqlSemanticToken[] {
  let start = 0;
  let end = tokens.length;
  for (let index = 0; index < tokens.length; index += 1) {
    const item = tokens[index]!;
    if (item.kind !== "punctuation" || item.text !== ";" || item.depth !== 0) continue;
    if (item.span.end <= selection.from) {
      start = index + 1;
      continue;
    }
    if (item.span.start >= selection.to) {
      end = index;
      break;
    }
    // Selection crosses a top-level statement delimiter.
    return [];
  }
  return tokens.slice(start, end);
}

function parseCteScopes(stmtTokens: readonly SqlSemanticToken[], dialect: SqlSemanticDialectAdapter): CteScope[] {
  const scopes: CteScope[] = [];
  for (let index = 0; index < stmtTokens.length; index += 1) {
    const token = stmtTokens[index]!;
    if (token.kind !== "word" || token.normalized !== "with") continue;
    const withDepth = token.depth;

    let scopeEnd = index + 1;
    while (scopeEnd < stmtTokens.length && stmtTokens[scopeEnd]!.depth >= withDepth) scopeEnd += 1;

    let cursor = index + 1;
    let recursive = false;
    if (stmtTokens[cursor]?.kind === "word" && stmtTokens[cursor]!.normalized === "recursive" && stmtTokens[cursor]!.depth === withDepth) {
      recursive = true;
      cursor += 1;
    }

    const definitions = new Map<string, CteDefinition | null>();
    const allKeys = new Set<string>();
    const parsedEntries: CteDefinition[] = [];

    while (cursor < scopeEnd) {
      const nameToken = stmtTokens[cursor];
      if (!tokenIsIdentifier(nameToken) || nameToken.depth !== withDepth) break;
      let next = cursor + 1;

      // Optional CTE column list: `WITH cte (a, b) AS (...)`
      if (stmtTokens[next]?.text === "(" && stmtTokens[next]!.depth === withDepth) {
        const colClose = findMatchingParen(stmtTokens, next);
        if (colClose < 0 || colClose >= scopeEnd) break;
        next = colClose + 1;
      }

      if (stmtTokens[next]?.kind !== "word" || stmtTokens[next]!.normalized !== "as" || stmtTokens[next]!.depth !== withDepth) break;
      next += 1;

      // PostgreSQL / SQLite materialization hints: `AS [NOT] MATERIALIZED (...)`
      if (stmtTokens[next]?.kind === "word" && stmtTokens[next]!.normalized === "not" && stmtTokens[next + 1]?.kind === "word" && stmtTokens[next + 1]!.normalized === "materialized") {
        next += 2;
      } else if (stmtTokens[next]?.kind === "word" && stmtTokens[next]!.normalized === "materialized") {
        next += 1;
      }

      if (stmtTokens[next]?.text !== "(" || stmtTokens[next]!.depth !== withDepth) break;
      const bodyOpen = next;
      const bodyClose = findMatchingParen(stmtTokens, bodyOpen);
      if (bodyClose < 0 || bodyClose >= scopeEnd) break;

      const key = aliasKey(nameToken, dialect);
      allKeys.add(key);
      if (definitions.has(key)) {
        definitions.set(key, null);
      } else {
        const group: AliasSymbolGroup = {
          kind: "cte",
          key,
          declaration: nameToken.span,
          references: [],
          referenceBlocks: new Set(),
          unaliasedCteBlocks: new Set(),
          siblingCteKeys: allKeys,
        };
        const def: CteDefinition = {
          key,
          nameSpan: nameToken.span,
          visibleStart: recursive ? bodyOpen : bodyClose + 1,
          visibleEnd: scopeEnd,
          group,
        };
        definitions.set(key, def);
        parsedEntries.push(def);
      }

      cursor = bodyClose + 1;
      if (stmtTokens[cursor]?.text === "," && stmtTokens[cursor]!.depth === withDepth) {
        cursor += 1;
        continue;
      }
      break;
    }

    if (parsedEntries.length > 0) {
      scopes.push({
        start: index,
        end: scopeEnd,
        depth: withDepth,
        recursive,
        definitions,
        allKeys,
      });
    }
  }
  return scopes;
}

function resolveVisibleCte(cteScopes: readonly CteScope[], key: string, tokenIndex: number): CteDefinition | null {
  // Choose the innermost enclosing WITH scope that defines `key` before (or around, if recursive) `tokenIndex`.
  let matched: CteScope | null = null;
  for (const scope of cteScopes) {
    if (tokenIndex < scope.start || tokenIndex >= scope.end) continue;
    if (!scope.definitions.has(key)) continue;
    if (!matched || scope.depth > matched.depth || (scope.depth === matched.depth && scope.start > matched.start)) {
      matched = scope;
    }
  }
  const definition = matched?.definitions.get(key);
  if (!definition) return null;
  return tokenIndex >= definition.visibleStart && tokenIndex < definition.visibleEnd ? definition : null;
}

function spanMatchesSelection(span: SqlSemanticSpan, selection: SqlAliasRenameSelection): boolean {
  if (selection.from === selection.to) {
    return span.start <= selection.from && selection.from <= span.end;
  }
  return span.start <= selection.from && selection.to <= span.end;
}

function dedupeAndSortSpans(spans: readonly SqlSemanticSpan[]): SqlSemanticSpan[] {
  const sorted = [...spans].sort((left, right) => left.start - right.start || left.end - right.end);
  const unique: SqlSemanticSpan[] = [];
  for (const span of sorted) {
    const previous = unique[unique.length - 1];
    if (previous) {
      if (previous.start === span.start && previous.end === span.end) continue;
      if (span.start < previous.end) return [];
    }
    unique.push(span);
  }
  return unique;
}

function collectConflictingKeys(group: AliasSymbolGroup): Set<string> {
  const conflicts = new Set<string>();
  const addExceptSelf = (keys: Iterable<string> | undefined) => {
    if (!keys) return;
    for (const key of keys) {
      if (key !== group.key) conflicts.add(key);
    }
  };

  if (group.kind === "table_alias" && group.ownerBlock) {
    const owner = group.ownerBlock;
    addExceptSelf(owner.localNames);
    addExceptSelf(owner.capturedOuterKeys);
    // If this alias is referenced inside a correlated inner subquery, renaming it to any
    // local table/alias declared in an intermediate or referencing block would shadow it.
    for (const refBlock of group.referenceBlocks) {
      let current: QueryBlock | undefined = refBlock;
      while (current && current !== owner) {
        addExceptSelf(current.localNames);
        current = current.parent;
      }
    }
    return conflicts;
  }

  // CTE rename: cannot collide with sibling CTEs in the same WITH clause, nor with other
  // tables/aliases in blocks where this CTE is referenced unaliased (or captured by subqueries).
  addExceptSelf(group.siblingCteKeys);
  if (group.unaliasedCteBlocks) {
    for (const block of group.unaliasedCteBlocks) {
      addExceptSelf(block.localNames);
      addExceptSelf(block.capturedOuterKeys);
    }
    for (const refBlock of group.referenceBlocks) {
      let current: QueryBlock | undefined = refBlock;
      while (current && !group.unaliasedCteBlocks.has(current)) {
        addExceptSelf(current.localNames);
        current = current.parent;
      }
    }
  }
  return conflicts;
}

function tokenizeOptionsFor(dialect: SqlSemanticDialectAdapter, options: SqlSemanticBuildOptions) {
  return {
    mysqlDashCommentRequiresWhitespace: dialect.id === "mysql",
    mysqlBackslashEscape: dialect.id === "mysql",
    mysqlDoubleQuoteIsString: dialect.id === "mysql",
    parameterOptions: options.parameterOptions,
  };
}

/**
 * Resolves a renameable SQL table alias or CTE symbol at the given cursor/selection
 * within a single statement (or statement window). Returns `null` when the cursor is
 * not on a renameable symbol, or when the statement has unclosed literals/comments or
 * unbalanced parentheses that could make automated edits unsafe.
 */
export function resolveSqlAliasRenameTarget(statementSql: string, cursorOrSelection: number | SqlAliasRenameSelection, options: SqlSemanticBuildOptions = {}): SqlAliasRenameTarget | null {
  if (!statementSql || statementSql.length > MAX_ALIAS_RENAME_SQL_LENGTH) return null;
  const dialect = sqlSemanticDialectFor(options);
  if (dialect.id === "soql") return null;

  const selection: SqlAliasRenameSelection =
    typeof cursorOrSelection === "number"
      ? { from: cursorOrSelection, to: cursorOrSelection }
      : {
          from: Math.min(cursorOrSelection.from, cursorOrSelection.to),
          to: Math.max(cursorOrSelection.from, cursorOrSelection.to),
        };
  if (selection.from < 0 || selection.to > statementSql.length) return null;

  const allTokens = tokenizeSqlSemantic(statementSql, dialect.id, tokenizeOptionsFor(dialect, options));
  if (allTokens.some((token) => token.closed === false)) return null;
  if (allTokens.some((token) => token.kind === "comment" && token.text.startsWith("/*") && (token.text.length < 4 || !token.text.endsWith("*/")))) {
    return null;
  }

  const tokens = allTokens.filter((token) => token.kind !== "comment");
  if (tokens.length === 0 || tokens.length > MAX_ALIAS_RENAME_TOKENS) return null;

  const stmtTokens = sliceStatementTokensAt(tokens, selection);
  if (stmtTokens.length === 0) return null;

  let parenDepth = 0;
  for (const token of stmtTokens) {
    if (token.text === "(") parenDepth += 1;
    else if (token.text === ")" && --parenDepth < 0) return null;
  }
  if (parenDepth !== 0) return null;

  const tokensByStart = new Map<number, { token: SqlSemanticToken; index: number }>();
  for (let index = 0; index < stmtTokens.length; index += 1) {
    tokensByStart.set(stmtTokens[index]!.span.start, { token: stmtTokens[index]!, index });
  }

  const cteScopes = parseCteScopes(stmtTokens, dialect);
  const unqualifiedTables = new Map<number, string>();
  const blocks: QueryBlock[] = [];
  const sourceTokenStarts = new Set<number>();
  const allGroups: AliasSymbolGroup[] = [];

  for (const scope of cteScopes) {
    for (const def of scope.definitions.values()) {
      if (def) allGroups.push(def.group);
    }
  }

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
    if (blocks.length >= MAX_ALIAS_RENAME_BLOCKS) return null;

    const end = findBlockEnd(stmtTokens, index, word);
    const groupedScopes: SqlSemanticGroupedSourceScope[] = [];
    const sources = sqlSemanticQueryBlockSources(stmtTokens.slice(index, end), options, groupedScopes);
    const scopes = [
      { start: index, end, depth: token.depth, starter: word, sources },
      ...groupedScopes.map((scope) => {
        let groupStart = index;
        while (groupStart < end && stmtTokens[groupStart]!.span.start < scope.span.start) groupStart += 1;
        let groupEnd = groupStart;
        while (groupEnd < end && stmtTokens[groupEnd]!.span.start < scope.span.end) groupEnd += 1;
        return { start: groupStart, end: groupEnd, depth: scope.depth, starter: "group", sources: scope.sources };
      }),
    ];

    for (const scope of scopes) {
      if (scope.start < 0 || scope.end <= scope.start) continue;
      if (blocks.length >= MAX_ALIAS_RENAME_BLOCKS) return null;
      const block: QueryBlock = {
        start: scope.start,
        end: scope.end,
        depth: scope.depth,
        starter: scope.starter,
        sources: scope.sources,
        aliases: new Map(),
        unaliasedCteRefs: new Map(),
        localNames: new Set(),
        capturedOuterKeys: new Set(),
      };

      // Pass 1: explicit table alias declarations.
      for (const source of scope.sources) {
        if (source.qualifiedName) {
          for (const part of source.qualifiedName.parts) {
            if (part.raw) sourceTokenStarts.add(part.span.start);
          }
        }
        if (!source.aliasSpan) continue;
        const declarationEntry = tokensByStart.get(source.aliasSpan.start);
        if (!declarationEntry) continue;
        const key = aliasKey(declarationEntry.token, dialect);
        block.localNames.add(key);
        if (block.aliases.has(key)) {
          block.aliases.set(key, null);
        } else {
          const group: AliasSymbolGroup = {
            kind: "table_alias",
            key,
            declaration: source.aliasSpan,
            references: [],
            ownerBlock: block,
            referenceBlocks: new Set(),
          };
          block.aliases.set(key, group);
        }
      }

      // Pass 2: unaliased table sources (shadow outer aliases, link T-SQL `UPDATE alias SET ... FROM table alias`,
      // and link CTE table references).
      for (const source of scope.sources) {
        const parts = source.qualifiedName?.parts;
        const singlePart = parts?.length === 1 ? parts[0] : undefined;
        const singleEntry = singlePart ? tokensByStart.get(singlePart.span.start) : undefined;

        // CTE reference in FROM/JOIN/USING (both aliased `FROM cte c` and unaliased `FROM cte`).
        if (singleEntry && source.kind !== "subquery" && source.kind !== "table_function") {
          const refKey = aliasKey(singleEntry.token, dialect);
          const cteDef = resolveVisibleCte(cteScopes, refKey, singleEntry.index);
          if (cteDef) {
            cteDef.group.references.push(singleEntry.token.span);
            if (!source.aliasSpan) {
              block.localNames.add(refKey);
              if (block.aliases.has(refKey)) {
                // Both an unaliased CTE and an explicit alias claim the same name in this block.
                block.aliases.set(refKey, null);
              } else {
                block.unaliasedCteRefs.set(refKey, cteDef.group);
                cteDef.group.unaliasedCteBlocks?.add(block);
              }
            }
            continue;
          }
          // FROM orders AS o still resolves "orders" before introducing "o".
          unqualifiedTables.set(singleEntry.index, refKey);
        }

        if (source.aliasSpan) continue;
        const localPart = parts?.[parts.length - 1];
        const localEntry = localPart ? tokensByStart.get(localPart.span.start) : undefined;
        if (!localEntry) continue;
        const key = aliasKey(localEntry.token, dialect);

        // T-SQL `UPDATE u SET u.x = 1 FROM users u`: the mutation target before SET references
        // the alias `u` declared later in this same UPDATE block's FROM/JOIN clause.
        const existingAlias = block.aliases.get(key);
        if (block.starter === "update" && source.kind === "mutation_target" && parts?.length === 1 && existingAlias && localEntry.token.span.end < existingAlias.declaration.start) {
          existingAlias.references.push(localEntry.token.span);
          existingAlias.referenceBlocks.add(block);
          continue;
        }

        block.localNames.add(key);
        block.aliases.set(key, null);
      }

      // Pass 3: MySQL multi-table `DELETE u, o FROM users u JOIN orders o ...` bare target aliases.
      if (block.starter === "delete") {
        let cursor = block.start + 1;
        while (cursor < block.end && stmtTokens[cursor]!.depth === block.depth && stmtTokens[cursor]!.kind === "word" && DELETE_TARGET_MODIFIERS.has(stmtTokens[cursor]!.normalized)) {
          cursor += 1;
        }
        while (cursor < block.end) {
          const item = stmtTokens[cursor]!;
          if (item.depth === block.depth && item.kind === "word" && (item.normalized === "from" || item.normalized === "using")) break;
          if (item.depth === block.depth && tokenIsIdentifier(item) && stmtTokens[cursor - 1]?.text !== "." && stmtTokens[cursor + 1]?.text !== ".") {
            const targetGroup = block.aliases.get(aliasKey(item, dialect));
            if (targetGroup) {
              targetGroup.references.push(item.span);
              targetGroup.referenceBlocks.add(block);
            }
          }
          cursor += 1;
        }
      }

      blocks.push(block);
    }
  }

  if (blocks.length === 0 && allGroups.length === 0) return null;

  blocks.sort((left, right) => left.start - right.start || right.end - left.end);
  const parentStack: QueryBlock[] = [];
  for (const block of blocks) {
    while (parentStack.length > 0) {
      const top = parentStack[parentStack.length - 1]!;
      if (top.end >= block.end && top.depth < block.depth) break;
      parentStack.pop();
    }
    block.parent = parentStack[parentStack.length - 1];
    parentStack.push(block);
    for (const group of block.aliases.values()) {
      if (group) allGroups.push(group);
    }
  }

  // Scan all `qualifier.column` and `qualifier.*` references in active blocks.
  let nextBlockIndex = 0;
  const activeBlocks: QueryBlock[] = [];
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
    if (stmtTokens[index - 1]?.text === "." || stmtTokens[index + 3]?.text === "." || stmtTokens[index + 3]?.text === "(") continue;
    if (sourceTokenStarts.has(qualifier.span.start)) continue;

    let block: QueryBlock | undefined;
    for (let cursor = activeBlocks.length - 1; cursor >= 0; cursor -= 1) {
      if (index < activeBlocks[cursor]!.end) {
        block = activeBlocks[cursor];
        break;
      }
    }
    if (!block) continue;

    const key = aliasKey(qualifier, dialect);
    let owner: QueryBlock | undefined = block;
    let resolvedGroup: AliasSymbolGroup | null | undefined;
    while (owner) {
      if (owner.aliases.has(key)) {
        resolvedGroup = owner.aliases.get(key);
        break;
      }
      if (owner.unaliasedCteRefs.has(key)) {
        resolvedGroup = owner.unaliasedCteRefs.get(key);
        break;
      }
      owner = owner.parent;
    }
    if (!resolvedGroup) continue;

    resolvedGroup.references.push(qualifier.span);
    resolvedGroup.referenceBlocks.add(block);
    // Track correlated outer captures so renaming an inner alias cannot shadow this reference.
    if (owner && owner !== block) {
      let current: QueryBlock | undefined = block;
      while (current && current !== owner) {
        current.capturedOuterKeys.add(key);
        current = current.parent;
      }
    }
  }

  for (const group of allGroups) {
    const occurrences = dedupeAndSortSpans([group.declaration, ...group.references]);
    if (occurrences.length === 0) continue;
    const activeOccurrence = occurrences.find((span) => spanMatchesSelection(span, selection));
    if (!activeOccurrence) continue;

    const conflictingKeys = collectConflictingKeys(group);
    if (group.kind === "cte") {
      // The new CTE name can capture a physical table even in a different
      // branch that never referenced this CTE. Respect its visibility range.
      for (const scope of cteScopes) {
        const definition = scope.definitions.get(group.key);
        if (definition?.group !== group) continue;
        for (const [index, key] of unqualifiedTables) {
          if (index >= definition.visibleStart && index < definition.visibleEnd) conflictingKeys.add(key);
        }
        break;
      }
    }

    return {
      kind: group.kind,
      currentName: statementSql.slice(group.declaration.start, group.declaration.end),
      normalizedKey: group.key,
      declaration: group.declaration,
      occurrences,
      activeOccurrence,
      conflictingKeys,
    };
  }

  return null;
}

/**
 * Validates a proposed new alias/CTE identifier for the current dialect and builds
 * an atomic, non-overlapping list of edits for all occurrences of `target`.
 */
export function buildSqlAliasRenamePlan(statementSql: string, target: SqlAliasRenameTarget, rawNewName: string, options: SqlSemanticBuildOptions & { statementOffset?: number } = {}): SqlAliasRenamePlanResult {
  const trimmed = rawNewName.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty" };
  }

  const dialect = sqlSemanticDialectFor(options);
  if (dialect.id === "soql") {
    return { ok: false, reason: "invalid" };
  }

  const candidateTokens = tokenizeSqlSemantic(trimmed, dialect.id, tokenizeOptionsFor(dialect, options));
  if (candidateTokens.length !== 1) {
    return { ok: false, reason: "invalid" };
  }

  const token = candidateTokens[0]!;
  if (token.span.start !== 0 || token.span.end !== trimmed.length || token.closed === false) {
    return { ok: false, reason: "invalid" };
  }

  if (token.kind === "quoted_identifier") {
    const allowedQuote = dialect.identifierQuotes.some((quote) => quote.open === token.quote);
    if (!allowedQuote) {
      return { ok: false, reason: "invalid" };
    }
    const unquoted = unquoteSqlSemanticIdentifier(token);
    if (unquoted.length === 0) {
      return { ok: false, reason: "invalid" };
    }
  } else if (token.kind === "word") {
    if (!UNQUOTED_ALIAS_IDENTIFIER.test(trimmed)) {
      return { ok: false, reason: "invalid" };
    }
    if (SQL_RESERVED_ALIAS_KEYWORDS.has(token.normalized)) {
      return { ok: false, reason: "reserved", detail: trimmed };
    }
  } else {
    return { ok: false, reason: "invalid" };
  }

  const nextKey = aliasKey(token, dialect);
  if (nextKey !== target.normalizedKey && target.conflictingKeys.has(nextKey)) {
    return { ok: false, reason: "conflict", detail: trimmed };
  }

  const offset = options.statementOffset ?? 0;
  const changed = target.occurrences.some((span) => statementSql.slice(span.start, span.end) !== trimmed);
  const edits: SqlAliasRenameEdit[] = changed
    ? target.occurrences.map((span) => ({
        start: offset + span.start,
        end: offset + span.end,
        newText: trimmed,
      }))
    : [];

  let deltaBeforeActive = 0;
  if (changed) {
    for (const span of target.occurrences) {
      if (span.end <= target.activeOccurrence.start) {
        deltaBeforeActive += trimmed.length - (span.end - span.start);
      }
    }
  }
  const nextCursor = offset + target.activeOccurrence.start + deltaBeforeActive + trimmed.length;

  return {
    ok: true,
    changed,
    newName: trimmed,
    edits,
    nextCursor,
  };
}

/** Pure string helper that applies a validated rename plan to a SQL string (useful in tests and non-CM callers). */
export function applySqlAliasRenameEdits(sql: string, edits: readonly SqlAliasRenameEdit[]): string {
  if (edits.length === 0) return sql;
  let result = "";
  let cursor = 0;
  for (const edit of edits) {
    result += sql.slice(cursor, edit.start) + edit.newText;
    cursor = edit.end;
  }
  return result + sql.slice(cursor);
}
