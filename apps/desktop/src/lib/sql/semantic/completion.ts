import { normalizeUpdateReferencedTables, removeActiveTableCompletionReference, type SqlCompletionColumn, type SqlCompletionContext, type SqlCompletionReferencedTable, type SqlCompletionStarSource } from "@/lib/sql/sqlCompletion";
import { SQL_SEMANTIC_DIALECTS } from "@/lib/sql/semantic/dialect";
import type { SqlSemanticModel, SqlSemanticRowSource, SqlSemanticSpan, SqlSemanticToken } from "@/lib/sql/semantic/types";

export type SqlSemanticCompletionScopeKind = "keyword" | "table" | "schema" | "catalog" | "routine" | "columns" | "local";

export interface SqlSemanticCompletionScope {
  kind: SqlSemanticCompletionScopeKind;
  prefix: string;
  qualifierParts: string[];
  targetSource?: SqlSemanticRowSource;
  useRemoteMetadata: boolean;
  fallbackReason?: string;
}

function isSemanticIdentifier(token: SqlSemanticToken | undefined): boolean {
  return token?.kind === "word" || token?.kind === "quoted_identifier";
}

function selectStarToken(model: SqlSemanticModel): SqlSemanticToken | undefined {
  const range = model.cursorIntent.replacementRange;
  if (model.cursorIntent.kind !== "star") return undefined;
  return model.tokens.find((token) => token.text === "*" && token.span.start === range.start && token.span.end === range.end);
}

export function sqlSemanticSelectStarTableSources(model: SqlSemanticModel): SqlSemanticRowSource[] {
  const star = selectStarToken(model);
  if (!star) return [];

  if (model.cursorIntent.targetSourceId) {
    const target = model.rowSources.find((source) => source.id === model.cursorIntent.targetSourceId);
    return target?.kind === "table" ? [target] : [];
  }
  if (model.cursorIntent.qualifierParts.length > 0) return [];

  let selectStart = -1;
  for (let index = model.tokens.length - 1; index >= 0; index -= 1) {
    const token = model.tokens[index];
    if (!token || token.span.end > star.span.start || token.depth !== star.depth) continue;
    if (token.kind === "word" && token.normalized === "select") {
      selectStart = token.span.start;
      break;
    }
  }
  if (selectStart < 0) return [];

  const blockSources = model.rowSources.filter((source) => {
    if (source.sourceSpan.start < selectStart) return false;
    const sourceToken = model.tokens.find((token) => token.span.start === source.sourceSpan.start);
    return sourceToken?.depth === star.depth;
  });
  return blockSources.every((source) => source.kind === "table") ? blockSources : [];
}

export function sqlSemanticSelectStarTableSource(model: SqlSemanticModel): SqlSemanticRowSource | undefined {
  const sources = sqlSemanticSelectStarTableSources(model);
  return sources.length === 1 ? sources[0] : undefined;
}

export function sqlSemanticSelectStarQualifierSql(model: SqlSemanticModel): string | undefined {
  const star = selectStarToken(model);
  if (!star) return undefined;
  const starIndex = model.tokens.indexOf(star);
  let index = starIndex - 1;
  if (model.tokens[index]?.text !== ".") return undefined;
  const qualifierEnd = model.tokens[index]!.span.start;
  index -= 1;
  if (!isSemanticIdentifier(model.tokens[index])) return undefined;
  let qualifierStart = model.tokens[index]!.span.start;
  while (index >= 2 && model.tokens[index - 1]?.text === "." && isSemanticIdentifier(model.tokens[index - 2])) {
    index -= 2;
    qualifierStart = model.tokens[index]!.span.start;
  }
  return model.sql.slice(qualifierStart, qualifierEnd).trim() || undefined;
}

export function sqlSemanticSelectStarIsOnlyProjection(model: SqlSemanticModel): boolean {
  const star = selectStarToken(model);
  if (!star) return false;
  let selectIndex = -1;
  for (let index = model.tokens.length - 1; index >= 0; index -= 1) {
    const token = model.tokens[index];
    if (!token || token.span.end > star.span.start || token.depth !== star.depth) continue;
    if (token.kind === "word" && token.normalized === "select") {
      selectIndex = index;
      break;
    }
  }
  if (selectIndex < 0) return false;
  const fromIndex = model.tokens.findIndex((token, index) => index > selectIndex && token.span.start >= star.span.end && token.depth === star.depth && token.kind === "word" && token.normalized === "from");
  const projectionEnd = fromIndex >= 0 ? model.tokens[fromIndex]!.span.start : model.statement.span.end;
  const projectionTokens = model.tokens.filter((token) => token.span.start >= model.tokens[selectIndex]!.span.end && token.span.end <= projectionEnd && token.kind !== "comment");
  if (projectionTokens[0]?.kind === "word" && (projectionTokens[0].normalized === "all" || projectionTokens[0].normalized === "distinct")) projectionTokens.shift();
  if (projectionTokens.pop() !== star) return false;
  if (projectionTokens.length === 0) return true;
  return projectionTokens.length % 2 === 0 && projectionTokens.every((token, index) => (index % 2 === 0 ? isSemanticIdentifier(token) : token.text === "."));
}

const MAX_CTE_STAR_EXPANSION_DEPTH = 8;

function cteDefinitionForName(model: SqlSemanticModel, name: string): SqlSemanticRowSource | undefined {
  const lower = name.toLowerCase();
  for (let index = model.rowSources.length - 1; index >= 0; index -= 1) {
    const candidate = model.rowSources[index];
    if (candidate?.kind === "cte" && candidate.id.startsWith("cte:") && candidate.name.toLowerCase() === lower) {
      return candidate;
    }
  }
  return undefined;
}

function starMatchesBodySource(source: SqlSemanticRowSource, qualifierParts: readonly string[]): boolean {
  const qualifier = qualifierParts[qualifierParts.length - 1]?.toLowerCase();
  if (!qualifier) return true;
  return source.alias?.toLowerCase() === qualifier || source.name.toLowerCase() === qualifier;
}

function collectCteStarExpansion(model: SqlSemanticModel, definition: SqlSemanticRowSource, visited: Set<string>, depth: number, inheritedColumns: string[], seenColumns: Set<string>, starSources: SqlCompletionStarSource[], seenStarSources: Set<string>): void {
  if (depth > MAX_CTE_STAR_EXPANSION_DEPTH || visited.has(definition.id)) return;
  visited.add(definition.id);
  const stars = definition.cteStars ?? [];
  const bodySources = definition.bodySources ?? [];
  if (stars.length === 0 || bodySources.length === 0) return;

  const pushColumn = (name: string) => {
    const key = name.toLowerCase();
    if (seenColumns.has(key)) return;
    seenColumns.add(key);
    inheritedColumns.push(name);
  };

  for (const star of stars) {
    const matched = bodySources.filter((candidate) => candidate.name.toLowerCase() !== definition.name.toLowerCase() && starMatchesBodySource(candidate, star.qualifierParts));
    for (const bodySource of matched) {
      if (bodySource.kind === "cte") {
        const upstream = cteDefinitionForName(model, bodySource.name);
        if (!upstream) continue;
        for (const col of upstream.columns ?? []) pushColumn(col);
        collectCteStarExpansion(model, upstream, visited, depth + 1, inheritedColumns, seenColumns, starSources, seenStarSources);
      } else if (bodySource.kind === "subquery") {
        for (const col of bodySource.columns ?? []) pushColumn(col);
        if (bodySource.cteStars?.length && bodySource.bodySources?.length) {
          collectCteStarExpansion(model, bodySource, visited, depth + 1, inheritedColumns, seenColumns, starSources, seenStarSources);
        }
      } else if (bodySource.kind === "table" || bodySource.kind === "table_function" || bodySource.kind === "mutation_target") {
        const schema = bodySource.qualifierParts[bodySource.qualifierParts.length - 1];
        const database = bodySource.metadataTarget?.database;
        const key = `${(database ?? "").toLowerCase()}.${(schema ?? "").toLowerCase()}.${bodySource.name.toLowerCase()}`;
        if (seenStarSources.has(key)) continue;
        seenStarSources.add(key);
        starSources.push({
          name: bodySource.name,
          ...(database ? { database } : {}),
          ...(schema ? { schema } : {}),
          ...(bodySource.columns?.length ? { columns: bodySource.columns } : {}),
        });
      }
    }
  }
}

export function sqlSemanticReferencedTables(model: SqlSemanticModel): SqlCompletionReferencedTable[] {
  // When a CTE is already referenced in FROM/JOIN, drop its bare `cte:` definition
  // entry so the same CTE isn't duplicated (which makes `SELECT cte.|` think every
  // column is ambiguous and double-qualifies labels as `cte.col`). Keep bare `cte:`
  // definitions when no FROM reference exists yet so `WITH c AS (...) SELECT |` still
  // suggests the CTE's columns (#17428).
  const referencedCteNames = new Set(model.rowSources.filter((source) => source.kind === "cte" && !source.id.startsWith("cte:")).map((source) => source.name.toLowerCase()));
  return model.rowSources
    .filter((source) => source.kind !== "unknown" && !(source.kind === "cte" && source.id.startsWith("cte:") && referencedCteNames.has(source.name.toLowerCase())))
    .map((source) => {
      const identifierParts = source.qualifiedName?.parts ?? [];
      let columns = source.columns;
      let starSources: SqlCompletionStarSource[] | undefined;
      if (source.kind === "cte") {
        const definition = source.id.startsWith("cte:") ? source : cteDefinitionForName(model, source.name);
        if (definition?.cteStars?.length) {
          const baseColumns = columns ?? [];
          const inheritedColumns: string[] = [];
          const seenColumns = new Set(baseColumns.map((col) => col.toLowerCase()));
          const collectedStarSources: SqlCompletionStarSource[] = [];
          collectCteStarExpansion(model, definition, new Set(), 0, inheritedColumns, seenColumns, collectedStarSources, new Set());
          if (inheritedColumns.length > 0) {
            columns = [...baseColumns, ...inheritedColumns];
          }
          if (collectedStarSources.length > 0) {
            starSources = collectedStarSources;
          }
        }
      }
      return {
        name: source.name,
        nameQuoted: !!identifierParts[identifierParts.length - 1]?.quote,
        database: source.metadataTarget?.database,
        schema: source.qualifierParts[source.qualifierParts.length - 1],
        schemaQuoted: source.qualifierParts.length > 0 ? !!identifierParts[identifierParts.length - 2]?.quote : undefined,
        kind: source.kind === "cte" ? ("cte" as const) : undefined,
        alias: source.alias,
        aliasSql: source.aliasSpan ? model.sql.slice(source.aliasSpan.start, source.aliasSpan.end) : source.alias,
        columns,
        columnAliases: source.columnAliases,
        ...(starSources ? { starSources } : {}),
      };
    });
}

export function sqlSemanticLocalColumnsByTable(model: SqlSemanticModel): Map<string, SqlCompletionColumn[]> {
  const columnsByTable = new Map<string, SqlCompletionColumn[]>();
  for (const source of model.rowSources) {
    if (!source.columns?.length) continue;
    columnsByTable.set(
      source.name,
      source.columns.map((name) => ({
        name,
        table: source.name,
        schema: source.qualifierParts[source.qualifierParts.length - 1],
      })),
    );
  }
  return columnsByTable;
}

function activeProjectionAliasClause(model: SqlSemanticModel): "where" | "groupBy" | "having" | "orderBy" | null {
  const words = model.tokens.filter((token) => token.span.end <= model.cursor && token.kind === "word").map((token) => token.normalized);
  for (let index = words.length - 1; index >= 0; index -= 1) {
    const word = words[index];
    const previous = words[index - 1];
    if (word === "by" && previous === "order") return "orderBy";
    if (word === "by" && previous === "group") return "groupBy";
    if (word === "having") return "having";
    if (word === "where") return "where";
    if (word === "from" || word === "join" || word === "select") return null;
  }
  return null;
}

export function sqlSemanticProjectionAliasColumns(model: SqlSemanticModel): SqlCompletionColumn[] {
  const clause = activeProjectionAliasClause(model);
  if (!clause) return [];
  const adapter = SQL_SEMANTIC_DIALECTS[model.dialectId] ?? SQL_SEMANTIC_DIALECTS.generic;
  if (!adapter.projectionAliasVisibility[clause]) return [];
  return model.projections
    .filter((projection) => projection.name)
    .map((projection) => ({
      name: projection.name,
      table: "__projection__",
      comment: "Projection alias",
    }));
}

export function sqlSemanticCompletionScope(model: SqlSemanticModel): SqlSemanticCompletionScope {
  const intent = model.cursorIntent;
  const targetSource = intent.targetSourceId ? model.rowSources.find((source) => source.id === intent.targetSourceId) : undefined;
  switch (intent.kind) {
    case "table":
    case "delete_target":
      return {
        kind: "table",
        prefix: intent.prefix,
        qualifierParts: intent.qualifierParts,
        useRemoteMetadata: intent.confidence !== "low",
        fallbackReason: intent.fallbackReason,
      };
    case "schema":
      return {
        kind: "schema",
        prefix: intent.prefix,
        qualifierParts: intent.qualifierParts,
        useRemoteMetadata: intent.confidence !== "low",
        fallbackReason: intent.fallbackReason,
      };
    case "catalog":
      return {
        kind: "catalog",
        prefix: intent.prefix,
        qualifierParts: intent.qualifierParts,
        useRemoteMetadata: intent.confidence !== "low",
        fallbackReason: intent.fallbackReason,
      };
    case "routine":
      return {
        kind: "routine",
        prefix: intent.prefix,
        qualifierParts: intent.qualifierParts,
        useRemoteMetadata: intent.confidence !== "low",
        fallbackReason: intent.fallbackReason,
      };
    case "column":
    case "alias_column":
    case "insert_column":
    case "update_column":
    case "join_condition":
    case "star":
      return {
        kind: "columns",
        prefix: intent.prefix,
        qualifierParts: intent.qualifierParts,
        targetSource,
        useRemoteMetadata: intent.confidence !== "low" && (!!targetSource || model.rowSources.length > 0),
        fallbackReason: intent.fallbackReason,
      };
    case "suppressed":
      return {
        kind: "local",
        prefix: intent.prefix,
        qualifierParts: [],
        useRemoteMetadata: false,
        fallbackReason: intent.fallbackReason ?? "suppressed",
      };
    case "keyword":
      return {
        kind: "keyword",
        prefix: intent.prefix,
        qualifierParts: intent.qualifierParts,
        useRemoteMetadata: false,
        fallbackReason: intent.fallbackReason,
      };
  }
}

function semanticContextKind(model: SqlSemanticModel): SqlCompletionContext["contextKind"] {
  switch (model.cursorIntent.kind) {
    case "table":
    case "schema":
    case "catalog":
    case "delete_target":
      return "table";
    case "routine":
      return "routine";
    case "alias_column":
      return "alias_column";
    case "insert_column":
    case "update_column":
    case "column":
    case "star":
      return "column";
    case "join_condition":
      return "join";
    case "keyword":
    case "suppressed":
      return "keyword";
  }
}

function semanticMutationTarget(model: SqlSemanticModel): SqlSemanticRowSource | undefined {
  const targetId = model.cursorIntent.targetSourceId;
  return targetId ? model.rowSources.find((source) => source.id === targetId) : model.rowSources.find((source) => source.kind === "mutation_target");
}

/**
 * A generated alias is usually a syntax error on a mutation target: an INSERT
 * target carries no alias at all, and a DELETE or UPDATE target only accepts
 * one in the multi-table dialects that re-list it elsewhere (issue #9186:
 * SQL Server rejects `DELETE FROM t AS a`). The typed case matches the
 * replacement range against the parsed mutation-target span; the empty-prefix
 * case cannot produce that source yet, so the mutation slot is recognized from
 * the statement verb and the introducer right before the qualified name being
 * completed. JOIN/USING/APPLY sources and SELECT FROM sources stay aliasable.
 */
function tableCompletionTargetIsAliasUnsafe(model: SqlSemanticModel): boolean {
  if (model.cursorIntent.kind !== "table" && model.cursorIntent.kind !== "delete_target") return false;
  const replacement = model.cursorIntent.replacementRange;
  if (model.rowSources.some((source) => source.kind === "mutation_target" && !source.alias && replacement.start <= source.sourceSpan.end && replacement.end >= source.sourceSpan.start)) {
    return true;
  }
  const introducer = mutationTargetIntroducer(model);
  if (model.statement.kind === "delete") {
    if (introducer.normalized === "delete") return true;
    if (introducer.normalized !== "from") return false;
    // Only the simple `DELETE FROM t` form targets the source being completed;
    // once a target list sits between the verb and FROM (`DELETE t FROM ...`),
    // the FROM clause introduces aliasable row sources.
    const verbSide = introducer.index > 0 ? introducer.tokens[introducer.index - 1] : undefined;
    return verbSide?.kind === "word" && verbSide.normalized === "delete";
  }
  if (model.statement.kind === "update") return introducer.normalized === "update";
  if (model.statement.kind === "insert") return introducer.normalized === "into" || introducer.normalized === "insert";
  return false;
}

/**
 * The last syntax word before the table name being completed, skipping that
 * name's qualifier parts and typed prefix, so `DELETE FROM dh.|` still reports
 * `from` instead of the qualifier itself.
 */
function mutationTargetIntroducer(model: SqlSemanticModel): { normalized: string; index: number; tokens: readonly SqlSemanticToken[] } {
  const before = model.tokens.filter((token) => token.span.end <= model.cursorIntent.replacementRange.start && token.kind !== "comment");
  let index = before.length - 1;
  let identifiersToSkip = model.cursorIntent.qualifierParts.length + (model.cursorIntent.prefix.length > 0 ? 1 : 0);
  while (index >= 0 && identifiersToSkip > 0) {
    if (before[index]?.text === ".") {
      index -= 1;
      continue;
    }
    if (!isSemanticIdentifier(before[index])) break;
    identifiersToSkip -= 1;
    index -= 1;
  }
  for (; index >= 0; index -= 1) {
    const token = before[index];
    if (!token) continue;
    if (token.kind === "word") return { normalized: token.normalized, index, tokens: before };
    if (token.kind === "quoted_identifier") return { normalized: "", index, tokens: before };
    if (token.text === "." || token.kind === "comment") continue;
    break;
  }
  return { normalized: "", index: -1, tokens: before };
}

/**
 * When the semantic scanner misses the trailing identifier that the legacy
 * scanner still reports (semantic prefix empty with a replacement range
 * collapsed at the cursor) while the merged context keeps a non-empty prefix
 * from the base context, align the replacement range with that prefix.
 * prepareSqlCompletionReplacement prefers the range over
 * `cursor - prefix.length`, so a range collapsed at the cursor would make the
 * accepted candidate append after the typed prefix instead of replacing it
 * (issue #7757).
 */
function replacementRangeAlignedWithPrefix(model: SqlSemanticModel, keptPrefix: string, semanticRange: SqlSemanticSpan): SqlSemanticSpan {
  if (keptPrefix.length === 0 || model.cursorIntent.prefix.length > 0) return semanticRange;
  if (semanticRange.start !== semanticRange.end || semanticRange.end !== model.cursor) return semanticRange;
  return { start: model.cursor - keptPrefix.length, end: model.cursor };
}

export function sqlCompletionContextFromSemantic(model: SqlSemanticModel, base: SqlCompletionContext): SqlCompletionContext {
  if (model.cursorIntent.kind === "suppressed") {
    return base;
  }
  const replacementRange = model.cursorIntent.replacementRange;
  if (model.cursorIntent.confidence === "low") {
    const semanticRefs = !base.referencedTablesScoped ? sqlSemanticReferencedTables(model) : [];
    const hasCteStarExpansion = semanticRefs.some((ref) => ref.kind === "cte" && (ref.starSources?.length ?? 0) > 0);
    return {
      ...base,
      replacementRange: replacementRangeAlignedWithPrefix(model, base.prefix, replacementRange),
      ...(hasCteStarExpansion ? { referencedTables: semanticRefs } : {}),
    };
  }
  if ((base.suggestTables || base.exclusiveTableSuggestions) && model.cursorIntent.kind !== "table" && model.cursorIntent.kind !== "schema" && model.cursorIntent.kind !== "catalog" && model.cursorIntent.kind !== "delete_target") {
    return { ...base, replacementRange: replacementRangeAlignedWithPrefix(model, base.prefix, replacementRange) };
  }

  const scope = sqlSemanticCompletionScope(model);
  const contextKind = semanticContextKind(model);
  const basePrefixHasNonAscii = Array.from(base.prefix).some((character) => (character.codePointAt(0) ?? 0) > 0x7f);
  const useBaseTrailingIdentifier = basePrefixHasNonAscii && model.cursorIntent.prefix.length === 0 && model.cursorIntent.replacementRange.start === model.cursorIntent.replacementRange.end && base.contextKind === contextKind;
  const prefix = useBaseTrailingIdentifier ? base.prefix : model.cursorIntent.prefix;
  const qualifierParts = model.cursorIntent.qualifierParts.length > 0 ? [...model.cursorIntent.qualifierParts] : useBaseTrailingIdentifier ? base.qualifierParts : undefined;
  const qualifier = qualifierParts?.join(".");
  let referencedTables = sqlSemanticReferencedTables(model);
  if (model.statement.kind === "update" || base.statementKind === "update" || base.updateTarget) {
    referencedTables = normalizeUpdateReferencedTables(referencedTables, model.dialectId === "sqlserver");
  }
  const suggestTables = scope.kind === "table" || scope.kind === "schema" || scope.kind === "catalog";
  const activePrefixIsCte = model.rowSources.some((source) => source.kind === "cte" && source.name.toLowerCase() === prefix.toLowerCase());
  if (suggestTables && prefix && referencedTables.length > 1 && !activePrefixIsCte) {
    referencedTables = removeActiveTableCompletionReference(referencedTables, prefix, qualifier);
  }
  const mutationTarget = semanticMutationTarget(model);
  const mutationDatabase = mutationTarget?.metadataTarget?.database;
  const mutationSchema = mutationTarget?.qualifierParts[mutationTarget.qualifierParts.length - 1];
  const suggestColumns = scope.kind === "columns";
  const suggestRoutines = scope.kind === "routine" || (suggestColumns && base.suggestRoutines && !base.exclusiveColumnSuggestions);
  const projectionAliases = sqlSemanticProjectionAliasColumns(model).map((column) => column.name);

  return {
    ...base,
    replacementRange: replacementRangeAlignedWithPrefix(model, prefix, replacementRange),
    prefix,
    qualifier,
    qualifierParts,
    suggestTables,
    suggestColumns,
    suggestKeywords: scope.kind === "keyword" || (!suggestTables && !suggestColumns && !suggestRoutines),
    suggestRoutines,
    suggestJoinConditions: !!base.joinContinuation || model.cursorIntent.kind === "join_condition",
    exclusiveTableSuggestions: suggestTables,
    exclusiveColumnSuggestions: model.cursorIntent.kind === "alias_column" || model.cursorIntent.kind === "insert_column" || model.cursorIntent.kind === "update_column",
    exclusiveRoutineSuggestions: scope.kind === "routine",
    prioritizeSelectAliases: base.prioritizeSelectAliases || projectionAliases.length > 0,
    selectAliases: projectionAliases.length > 0 ? projectionAliases : base.selectAliases,
    referencedTables: base.referencedTablesScoped ? base.referencedTables : referencedTables.length > 0 ? referencedTables : base.referencedTables,
    insertTable: model.cursorIntent.kind === "insert_column" ? mutationTarget?.name : base.insertTable,
    insertDatabase: model.cursorIntent.kind === "insert_column" ? mutationDatabase : base.insertDatabase,
    insertSchema: model.cursorIntent.kind === "insert_column" ? mutationSchema : base.insertSchema,
    updateTarget: model.cursorIntent.kind === "update_column" && mutationTarget ? { table: mutationTarget.name, schema: mutationSchema } : base.updateTarget,
    deleteTarget: model.cursorIntent.kind === "delete_target" && mutationTarget ? { table: mutationTarget.name, schema: mutationSchema } : base.deleteTarget,
    tableCompletionTargetAliasUnsafe: tableCompletionTargetIsAliasUnsafe(model),
    onStar: model.cursorIntent.kind === "star" || base.onStar,
    contextKind,
  };
}
