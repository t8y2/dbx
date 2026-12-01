/**
 * Result-column → base-column lineage for display-only metadata (comments and
 * type labels).
 *
 * DBX resolves column comments from the tables a query reads. That works for
 * `SELECT ... FROM t` and for simple joins, but the display parsers bail out on
 * `WITH` queries, derived tables and Hive tail clauses, so a wide report loses
 * every comment. This module walks the SQL text instead:
 *
 * - CTEs and derived tables are expanded recursively to their own select list;
 * - only plain column references (optionally qualified) map to a base column;
 * - anything computed (functions, arithmetic, CASE, literals, `*`) maps to
 *   nothing, so a comment is never attached to a value that no longer means
 *   the base column.
 *
 * The parser is deliberately conservative: when it cannot prove a projection
 * is a plain reference it returns `null` for that column.
 */

import type { DatabaseType } from "@/types/database";

export interface LineageTableRef {
  catalog?: string;
  schema?: string;
  tableName: string;
  tableQuoted?: boolean;
  schemaQuoted?: boolean;
  catalogQuoted?: boolean;
}

export interface ResultColumnLineage {
  /** Column name the result exposes (alias when present). */
  resultName: string;
  /** Base column this result column reads. */
  column: string;
  table: LineageTableRef;
}

interface Identifier {
  value: string;
  quoted: boolean;
  end: number;
}

interface SourceRef {
  alias?: string;
  table?: LineageTableRef;
  /** CTE name this source refers to. */
  cte?: string;
  /** Inline derived table. */
  derivedSql?: string;
  /** Column list declared on the source, e.g. `(a, b)` after a CTE name. */
  declaredColumns?: string[];
}

interface CteDef {
  name: string;
  sql: string;
  declaredColumns?: string[];
}

interface SelectItem {
  resultName: string;
  parts?: Array<{ value: string; quoted: boolean }>;
  qualifier?: string;
}

const CLAUSE_KEYWORDS = ["WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "FETCH", "FOR", "WINDOW", "DISTRIBUTE", "SORT", "CLUSTER", "QUALIFY", "UNION", "INTERSECT", "EXCEPT", "MINUS"];

function stripSqlComments(sql: string): string {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]!;
    if (char === "'" || char === '"' || char === "`") {
      const close = findQuoteEnd(sql, i, char);
      out += sql.slice(i, close);
      i = close - 1;
      continue;
    }
    if (char === "[") {
      const close = sql.indexOf("]", i + 1);
      if (close < 0) return out + sql.slice(i);
      out += sql.slice(i, close + 1);
      i = close;
      continue;
    }
    if (char === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i);
      if (newline < 0) break;
      out += " ";
      i = newline - 1;
      continue;
    }
    if (char === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      out += " ";
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    out += char;
  }
  return out;
}

function findQuoteEnd(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === quote) {
      if (text[i + 1] === quote) {
        i++;
        continue;
      }
      return i + 1;
    }
  }
  return text.length;
}

function skipWhitespace(text: string, start: number): number {
  let pos = start;
  while (pos < text.length && /\s/.test(text[pos]!)) pos++;
  return pos;
}

function isIdentifierStart(char: string | undefined): boolean {
  return !!char && /[A-Za-z_$\u0080-\uFFFF]/.test(char);
}

function isIdentifierPart(char: string | undefined): boolean {
  return !!char && /[\w$\u0080-\uFFFF]/.test(char);
}

function readIdentifier(text: string, start: number): Identifier | null {
  const pos = skipWhitespace(text, start);
  const char = text[pos];
  if (!char) return null;
  if (char === '"' || char === "`" || char === "[") {
    const close = char === "[" ? "]" : char;
    let i = pos + 1;
    let value = "";
    while (i < text.length) {
      if (text[i] === close) {
        if (char !== "[" && text[i + 1] === close) {
          value += close;
          i += 2;
          continue;
        }
        return { value, quoted: true, end: i + 1 };
      }
      value += text[i];
      i++;
    }
    return null;
  }
  if (!isIdentifierStart(char)) return null;
  let end = pos + 1;
  while (end < text.length && isIdentifierPart(text[end])) end++;
  return { value: text.slice(pos, end), quoted: false, end };
}

function matchParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const char = text[i]!;
    if (char === "'" || char === '"' || char === "`") {
      i = findQuoteEnd(text, i, char) - 1;
      continue;
    }
    if (char === "[") {
      const close = text.indexOf("]", i + 1);
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isWordAt(text: string, index: number, word: string): boolean {
  if (index < 0 || index + word.length > text.length) return false;
  if (text.slice(index, index + word.length).toUpperCase() !== word) return false;
  const before = text[index - 1];
  const after = text[index + word.length];
  return !isIdentifierPart(before) && !isIdentifierPart(after);
}

function findTopLevelKeyword(text: string, keywords: readonly string[], start = 0): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const char = text[i]!;
    if (char === "'" || char === '"' || char === "`") {
      i = findQuoteEnd(text, i, char) - 1;
      continue;
    }
    if (char === "[") {
      const close = text.indexOf("]", i + 1);
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (char === "(") {
      depth++;
      continue;
    }
    if (char === ")") {
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    for (const keyword of keywords) {
      if (isWordAt(text, i, keyword)) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "'" || char === '"' || char === "`") {
      i = findQuoteEnd(text, i, char) - 1;
      continue;
    }
    if (char === "[") {
      const close = text.indexOf("]", i + 1);
      if (close < 0) break;
      i = close;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (depth === 0 && char === delimiter) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseIdentifierChain(text: string): Array<{ value: string; quoted: boolean }> | null {
  const parts: Array<{ value: string; quoted: boolean }> = [];
  let pos = 0;
  while (true) {
    const id = readIdentifier(text, pos);
    if (!id) return null;
    parts.push({ value: id.value, quoted: id.quoted });
    pos = skipWhitespace(text, id.end);
    if (pos >= text.length) break;
    if (text[pos] !== ".") return null;
    pos = skipWhitespace(text, pos + 1);
  }
  return parts.length > 0 ? parts : null;
}

function tableRefFromParts(parts: Array<{ value: string; quoted: boolean }>): LineageTableRef {
  if (parts.length >= 3) {
    return { catalog: parts[parts.length - 3]!.value, catalogQuoted: parts[parts.length - 3]!.quoted, schema: parts[parts.length - 2]!.value, schemaQuoted: parts[parts.length - 2]!.quoted, tableName: parts[parts.length - 1]!.value, tableQuoted: parts[parts.length - 1]!.quoted };
  }
  if (parts.length === 2) {
    return { schema: parts[0]!.value, schemaQuoted: parts[0]!.quoted, tableName: parts[1]!.value, tableQuoted: parts[1]!.quoted };
  }
  return { tableName: parts[0]!.value, tableQuoted: parts[0]!.quoted };
}

function parseWithClause(sql: string): { ctes: CteDef[]; rest: string } | null {
  const normalized = sql.trim();
  if (!isWordAt(normalized, 0, "WITH")) return { ctes: [], rest: normalized };
  let pos = skipWhitespace(normalized, 4);
  if (isWordAt(normalized, pos, "RECURSIVE")) pos = skipWhitespace(normalized, pos + "RECURSIVE".length);
  const ctes: CteDef[] = [];
  while (pos < normalized.length) {
    const name = readIdentifier(normalized, pos);
    if (!name) return null;
    pos = skipWhitespace(normalized, name.end);
    let declaredColumns: string[] | undefined;
    if (normalized[pos] === "(") {
      const close = matchParen(normalized, pos);
      if (close < 0) return null;
      const inner = normalized.slice(pos + 1, close);
      const names = splitTopLevel(inner, ",").map((part) => readIdentifier(part, 0)?.value);
      if (names.some((column) => !column)) return null;
      declaredColumns = names as string[];
      pos = skipWhitespace(normalized, close + 1);
    }
    if (!isWordAt(normalized, pos, "AS")) return null;
    pos = skipWhitespace(normalized, pos + 2);
    if (isWordAt(normalized, pos, "NOT")) pos = skipWhitespace(normalized, pos + 3);
    if (isWordAt(normalized, pos, "MATERIALIZED")) pos = skipWhitespace(normalized, pos + "MATERIALIZED".length);
    if (normalized[pos] !== "(") return null;
    const close = matchParen(normalized, pos);
    if (close < 0) return null;
    ctes.push({ name: name.value, sql: normalized.slice(pos + 1, close), ...(declaredColumns ? { declaredColumns } : {}) });
    pos = skipWhitespace(normalized, close + 1);
    if (normalized[pos] === ",") {
      pos = skipWhitespace(normalized, pos + 1);
      continue;
    }
    break;
  }
  return { ctes, rest: normalized.slice(pos) };
}

function parseSelectItem(itemText: string): SelectItem | null {
  let text = itemText.trim();
  if (!text) return null;
  // `SELECT DISTINCT` on the first item.
  if (isWordAt(text, 0, "DISTINCT")) text = text.slice("DISTINCT".length).trim();
  let resultName: string | undefined;
  let core = text;
  const asIndex = findTopLevelKeyword(text, ["AS"]);
  if (asIndex >= 0) {
    const alias = readIdentifier(text, asIndex + 2);
    if (!alias) return null;
    resultName = alias.value;
    core = text.slice(0, asIndex).trim();
  } else {
    const trailing = /^(.*\S)\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_$\u0080-\uFFFF][\w$\u0080-\uFFFF]*))$/s.exec(text);
    if (trailing) {
      const candidate = trailing[2]!;
      const id = readIdentifier(candidate, 0);
      const bare = id ? candidate.slice(0, id.end) === candidate : false;
      const looksLikeExpressionAlias = core.includes("(") || /[+\-*/%]/.test(core) || core.includes(".");
      if (bare && id && looksLikeExpressionAlias && !CLAUSE_KEYWORD_GUARD.has(id.value.toUpperCase())) {
        resultName = id.value;
        core = trailing[1]!.trim();
      }
    }
  }
  if (core === "*" || /\*$/.test(core)) return { resultName: resultName ?? "*" };
  const parts = parseIdentifierChain(core);
  if (!parts) {
    const fallback = core.split(".").pop() ?? core;
    return { resultName: resultName ?? (fallback || core) };
  }
  const last = parts[parts.length - 1]!;
  if (!resultName) resultName = last.value;
  const qualifier = parts.length > 1 ? parts.slice(0, -1).map((part) => part.value).join(".") : undefined;
  return { resultName, parts, ...(qualifier ? { qualifier } : {}) };
}

const CLAUSE_KEYWORD_GUARD = new Set(["FROM", "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "JOIN", "ON", "USING", "UNION", "AND", "OR", "AS", "ASC", "DESC", "NULLS"]);

function parseSelectList(sql: string): SelectItem[] | null {
  const normalized = sql.trim();
  const selectIndex = findTopLevelKeyword(normalized, ["SELECT"]);
  if (selectIndex < 0) return null;
  const listStart = skipWhitespace(normalized, selectIndex + "SELECT".length);
  const fromIndex = findTopLevelKeyword(normalized, ["FROM"], listStart);
  const listText = normalized.slice(listStart, fromIndex < 0 ? normalized.length : fromIndex);
  if (!listText.trim()) return null;
  const items = splitTopLevel(listText, ",").map(parseSelectItem);
  return items.every((item): item is SelectItem => !!item) ? items : null;
}

function parseSources(sql: string): SourceRef[] {
  const normalized = sql.trim();
  const fromIndex = findTopLevelKeyword(normalized, ["FROM"]);
  if (fromIndex < 0) return [];
  const bodyStart = skipWhitespace(normalized, fromIndex + "FROM".length);
  const end = findTopLevelKeyword(normalized, CLAUSE_KEYWORDS, bodyStart);
  const body = normalized.slice(bodyStart, end < 0 ? normalized.length : end);
  const sources: SourceRef[] = [];
  let pos = 0;
  let expectSource = true;
  while (pos < body.length) {
    pos = skipWhitespace(body, pos);
    if (pos >= body.length) break;
    if (body[pos] === ",") {
      pos = skipWhitespace(body, pos + 1);
      expectSource = true;
      continue;
    }
    if (isWordAt(body, pos, "JOIN")) {
      pos = skipWhitespace(body, pos + "JOIN".length);
      expectSource = true;
      continue;
    }
    if (isWordAt(body, pos, "ON") || isWordAt(body, pos, "USING")) {
      // Skip the join condition up to the next source separator.
      const next = nextSourceBoundary(body, pos);
      pos = next < 0 ? body.length : next;
      continue;
    }
    // Join prefixes such as LEFT / RIGHT / FULL / INNER / CROSS / NATURAL.
    const joinWord = /^(LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|OUTER|SEMI|ANTI)\b/i.exec(body.slice(pos));
    if (joinWord && !expectSource) {
      pos += joinWord[0].length;
      continue;
    }
    const parsed = parseSourceAt(body, pos);
    if (!parsed) {
      pos++;
      continue;
    }
    sources.push(parsed.source);
    pos = parsed.end;
    expectSource = false;
  }
  return sources;
}

function nextSourceBoundary(body: string, start: number): number {
  let depth = 0;
  for (let i = start; i < body.length; i++) {
    const char = body[i]!;
    if (char === "'" || char === '"' || char === "`") {
      i = findQuoteEnd(body, i, char) - 1;
      continue;
    }
    if (char === "[") {
      const close = body.indexOf("]", i + 1);
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (depth === 0 && (char === "," || isWordAt(body, i, "JOIN"))) return i;
  }
  return -1;
}

function parseSourceAt(body: string, start: number): { source: SourceRef; end: number } | null {
  let pos = skipWhitespace(body, start);
  if (body[pos] === "(") {
    const close = matchParen(body, pos);
    if (close < 0) return null;
    const inner = body.slice(pos + 1, close);
    pos = skipWhitespace(body, close + 1);
    const alias = readAlias(body, pos);
    return {
      source: { derivedSql: inner, ...(alias ? { alias: alias.value } : {}) },
      end: alias ? alias.end : close + 1,
    };
  }
  const chain: Array<{ value: string; quoted: boolean }> = [];
  let chainEnd = pos;
  while (true) {
    const id = readIdentifier(body, chainEnd);
    if (!id) break;
    chain.push({ value: id.value, quoted: id.quoted });
    const after = skipWhitespace(body, id.end);
    if (body[after] === ".") {
      chainEnd = skipWhitespace(body, after + 1);
      continue;
    }
    chainEnd = id.end;
    break;
  }
  if (chain.length === 0) return null;
  const alias = readAlias(body, chainEnd);
  return {
    source: { table: tableRefFromParts(chain), ...(alias ? { alias: alias.value } : {}) },
    end: alias ? alias.end : chainEnd,
  };
}

function readAlias(body: string, start: number): Identifier | null {
  let pos = skipWhitespace(body, start);
  if (isWordAt(body, pos, "AS")) pos = skipWhitespace(body, pos + 2);
  const id = readIdentifier(body, pos);
  if (!id) return null;
  const upper = id.value.toUpperCase();
  if (CLAUSE_KEYWORD_GUARD.has(upper) || ["LEFT", "RIGHT", "FULL", "INNER", "CROSS", "NATURAL", "OUTER", "ON", "USING", "JOIN"].includes(upper)) return null;
  return id;
}

function lower(value: string): string {
  return value.toLowerCase();
}

interface ResolutionContext {
  ctes: Map<string, CteDef>;
  cteOutputs: Map<string, Array<{ name: string; lineage: ResultColumnLineage | null }>>;
  depth: number;
}

function resolveQuery(sql: string, context: ResolutionContext): Array<ResultColumnLineage | null> | null {
  if (context.depth > 8) return null;
  const parsed = parseWithClause(sql);
  if (!parsed) return null;
  const localCtes = new Map(context.ctes);
  for (const cte of parsed.ctes) localCtes.set(lower(cte.name), cte);
  const rest = parsed.rest;
  if (findTopLevelKeyword(rest, ["UNION", "INTERSECT", "EXCEPT", "MINUS"]) >= 0) return null;
  const items = parseSelectList(rest);
  if (!items) return null;
  const sources = parseSources(rest);
  if (sources.length === 0) return null;
  const childContext: ResolutionContext = { ...context, ctes: localCtes, depth: context.depth + 1 };
  // A CTE name parses as a table source; turn a bare matching name into a CTE
  // reference so its projected columns can be traced back to their origin.
  const resolvedSources: SourceRef[] = sources.map((source) => {
    if (source.table && !source.table.schema && !source.table.catalog && localCtes.has(lower(source.table.tableName))) {
      return { ...source, cte: source.table.tableName, table: undefined };
    }
    return source;
  });

  return items.map((item) => {
    if (!item.parts) return null;
    const column = item.parts[item.parts.length - 1]!.value;
    const qualifier = item.qualifier;
    const source = resolveSource(resolvedSources, qualifier, item.parts.length - 1);
    if (!source) return null;
    const resolved = resolveSourceColumn(source, column, childContext);
    return resolved ? { resultName: item.resultName, column: resolved.column, table: resolved.table } : null;
  });
}

function resolveSource(sources: SourceRef[], qualifier: string | undefined, prefixParts: number): SourceRef | null {
  if (qualifier) {
    const wanted = lower(qualifier);
    const byAlias = sources.find((source) => source.alias && lower(source.alias) === wanted);
    if (byAlias) return byAlias;
    const byName = sources.find((source) => {
      if (source.table) {
        const full = [source.table.catalog, source.table.schema, source.table.tableName].filter(Boolean).join(".");
        return lower(full) === wanted || lower(source.table.tableName) === wanted;
      }
      return !!source.cte && lower(source.cte) === wanted;
    });
    return byName ?? null;
  }
  // Unqualified columns are only unambiguous with a single source.
  return sources.length === 1 && prefixParts === 0 ? sources[0]! : null;
}

function resolveSourceColumn(source: SourceRef, column: string, context: ResolutionContext): { column: string; table: LineageTableRef } | null {
  if (source.table) {
    return { column, table: source.table };
  }
  if (source.derivedSql) {
    const outputs = derivedOutputs(source.derivedSql, context);
    const match = outputs?.find((output) => lower(output.name) === lower(column));
    return match?.lineage ?? null;
  }
  if (source.cte) {
    const outputs = cteOutputs(source.cte, context);
    const match = outputs?.find((output) => lower(output.name) === lower(column));
    return match?.lineage ?? null;
  }
  return null;
}

function cteOutputs(name: string, context: ResolutionContext): Array<{ name: string; lineage: ResultColumnLineage | null }> | null {
  const key = lower(name);
  const cached = context.cteOutputs.get(key);
  if (cached) return cached;
  const cte = context.ctes.get(key);
  if (!cte) return null;
  const outputs = selectOutputs(cte.sql, context, cte.declaredColumns);
  if (outputs) context.cteOutputs.set(key, outputs);
  return outputs;
}

function derivedOutputs(sql: string, context: ResolutionContext): Array<{ name: string; lineage: ResultColumnLineage | null }> | null {
  return selectOutputs(sql, context);
}

function selectOutputs(sql: string, context: ResolutionContext, declaredColumns?: string[]): Array<{ name: string; lineage: ResultColumnLineage | null }> | null {
  const lineage = resolveQuery(sql, context);
  if (!lineage) return null;
  const items = parseWithClause(sql);
  if (!items) return null;
  const list = parseSelectList(items.rest);
  if (!list || list.length !== lineage.length) return null;
  return list.map((item, index) => {
    const declared = declaredColumns?.[index];
    return { name: declared ?? item.resultName, lineage: lineage[index] ?? null };
  });
}

/**
 * Resolve each projected column to the physical base column it reads.
 * The returned array is aligned with the query's select list.
 */
export function resolveResultColumnLineage(sql: string, _databaseType?: DatabaseType): Array<ResultColumnLineage | null> {
  const normalized = stripSqlComments(sql)
    .replace(/;+\s*$/, "")
    .trim();
  if (!normalized) return [];
  if (findTopLevelKeyword(normalized, ["UNION", "INTERSECT", "EXCEPT", "MINUS"]) >= 0) return [];
  const context: ResolutionContext = { ctes: new Map(), cteOutputs: new Map(), depth: 0 };
  return resolveQuery(normalized, context) ?? [];
}
