import { containsHan, pinyinFirstLetters } from "@/lib/common/pinyin";

export type QuickSearchResultType = "connection" | "plugin_workbench" | "database" | "schema" | "table" | "view" | "materialized_view" | "column" | "procedure" | "function" | "sequence" | "package" | "package-body" | "sql_file" | "sql_library_file" | "content_match" | "setting" | "plugin_command";

export type QuickSearchCategory = "all" | "connections" | "databases" | "objects" | "fields" | "files" | "content" | "settings" | "commands";

export function quickSearchCategory(result: QuickSearchResult): Exclude<QuickSearchCategory, "all"> {
  if (result.type === "connection") return "connections";
  if (result.type === "database" || result.type === "schema") return "databases";
  if (result.type === "column") return "fields";
  if (result.type === "sql_file" || result.type === "sql_library_file") return "files";
  if (result.type === "content_match") return "content";
  if (result.type === "setting") return "settings";
  if (result.type === "plugin_command" || result.type === "plugin_workbench") return "commands";
  return "objects";
}

export type QuickSearchSource = "cache" | "remote" | "file" | "content" | "setting" | "plugin";

/** Shared result contract for every item shown by the global quick search. */
export interface QuickSearchResult {
  id: string;
  type: QuickSearchResultType;
  label: string;
  description?: string;
  connectionId: string;
  database?: string;
  catalog?: string;
  schema?: string;
  /** Search namespace when the engine's database is its schema; not a navigation target. */
  schemaNamespace?: string;
  objectName?: string;
  signature?: string;
  tableName?: string;
  columnName?: string;
  columnComment?: string;
  tableComment?: string;
  tableType?: string;
  connectionName?: string;
  searchText: string;
  source?: QuickSearchSource;
  searchScope?: "data" | "structure";
}

export interface QuickSearchFields {
  name: string;
  comment: string;
  context: string;
  path: string;
}

export interface QuickSearchNormalizedFields {
  name: string;
  comment: string;
  context: string;
  path: string;
  searchText: string;
  pinyinName: string;
}

export interface QuickSearchQuery {
  raw: string;
  text: string;
  terms: string[];
  filters: {
    kind?: string;
    database?: string;
    schema?: string;
    comment?: string;
    commentOnly?: boolean;
    file?: string;
    connection?: string;
    source?: QuickSearchSource;
    category?: "objects" | "files" | "settings" | "commands";
  };
}

const FILTER_RE = /(^|\s)([a-z][a-z-]*):("[^"]*"|'[^']*'|\S+)/gi;

const KIND_ALIASES: Record<string, string> = {
  package_body: "package-body",
  field: "column",
  fields: "column",
  col: "column",
  cols: "column",
  relation: "table",
  relations: "table",
  sql: "sql_file",
  setting: "setting",
  settings: "setting",
  command: "plugin_command",
  commands: "plugin_command",
  object: "object",
  file: "file",
};

function normalizeFilterValue(value: string): string {
  const unquoted = value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) ? value.slice(1, -1) : value;
  return unquoted.trim();
}

function normalizeKind(value: string): string {
  const normalized = value.trim().toLowerCase().replaceAll("-", "_");
  return KIND_ALIASES[normalized] || normalized;
}

/** Parse DataGrip-style filters while preserving ordinary words as free text. */
export function parseQuickSearchQuery(raw: string): QuickSearchQuery {
  const filters: QuickSearchQuery["filters"] = {};
  const consumed: Array<[number, number]> = [];
  let match: RegExpExecArray | null;
  FILTER_RE.lastIndex = 0;
  while ((match = FILTER_RE.exec(raw))) {
    const key = match[2]!.toLowerCase();
    const value = normalizeFilterValue(match[3]!);
    if (!value) continue;
    if (key === "kind" || key === "type") filters.kind = normalizeKind(value);
    else if (key === "db" || key === "database") filters.database = value;
    else if (key === "schema") filters.schema = value;
    else if (key === "comment") filters.comment = value;
    else if (key === "file" || key === "path") filters.file = value;
    else if (key === "conn" || key === "connection") filters.connection = value;
    else if (key === "source") filters.source = value.toLowerCase() as QuickSearchSource;
    else if (key === "category" || key === "group") filters.category = value.toLowerCase() as QuickSearchQuery["filters"]["category"];
    else continue;
    consumed.push([match.index, FILTER_RE.lastIndex]);
  }

  let text = raw;
  for (let index = consumed.length - 1; index >= 0; index--) {
    const [start, end] = consumed[index]!;
    text = `${text.slice(0, start)} ${text.slice(end)}`;
  }
  const terms = text.trim().split(/\s+/).filter(Boolean);
  return { raw, text: terms.join(" "), terms, filters };
}

export type QuickSearchInteractiveKind = "" | "table" | "view_all" | "column" | "routine" | "namespace" | "file" | "setting" | "command";

export interface QuickSearchStructuredFilters {
  kind?: QuickSearchInteractiveKind;
  remoteOnly?: boolean;
  commentOnly?: boolean;
}

export function hasQuickSearchStructuredFilters(filters?: QuickSearchStructuredFilters): boolean {
  return Boolean(filters?.kind || filters?.remoteOnly || filters?.commentOnly);
}

/** Merge interactive UI filters with parsed text query without mutating the user's input string. */
export function applyQuickSearchStructuredFilters(query: QuickSearchQuery, structured?: QuickSearchStructuredFilters): QuickSearchQuery {
  if (!hasQuickSearchStructuredFilters(structured)) return query;
  const filters: QuickSearchQuery["filters"] = { ...query.filters };
  if (structured?.kind && !filters.kind) filters.kind = structured.kind;
  if (structured?.remoteOnly && !filters.source) filters.source = "remote";
  let text = query.text;
  let terms = query.terms;
  if (structured?.commentOnly && !filters.comment) {
    if (text.trim()) {
      filters.comment = text.trim();
      text = "";
      terms = [];
    } else {
      filters.commentOnly = true;
    }
  }
  return {
    raw: query.raw,
    text,
    terms,
    filters,
  };
}

function includesValue(value: string | undefined, expected: string | undefined): boolean {
  return !expected || (value || "").toLowerCase().includes(expected.toLowerCase());
}

function normalizedQuickSearchFields(result: QuickSearchResult & { filePath?: string; fileName?: string }, fields = quickSearchFields(result)): QuickSearchNormalizedFields {
  return {
    name: fields.name.toLowerCase(),
    comment: fields.comment.toLowerCase(),
    context: fields.context.toLowerCase(),
    path: fields.path.toLowerCase(),
    searchText: result.searchText.toLowerCase(),
    pinyinName: containsHan(fields.name) ? pinyinFirstLetters(fields.name) : "",
  };
}

function joinNonEmpty(parts: Array<string | undefined>): string {
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    out = out ? `${out} ${part}` : part;
  }
  return out;
}

export function quickSearchFields(result: QuickSearchResult & { filePath?: string; fileName?: string }): QuickSearchFields {
  const comment = result.columnComment && result.tableComment ? `${result.columnComment} ${result.tableComment}` : result.columnComment || result.tableComment || "";
  const context = joinNonEmpty([result.connectionName, result.catalog, result.database, result.schema, result.tableName, result.objectName]);
  const path = result.filePath || result.fileName || result.type === "sql_file" || result.type === "sql_library_file" ? joinNonEmpty([result.filePath, result.fileName, result.type === "sql_file" || result.type === "sql_library_file" ? result.label : ""]) : "";
  return {
    name: result.label,
    comment,
    context,
    path,
  };
}

/** Narrow connection/database contexts before applying the remote request budget. */
export function matchesQuickSearchContext(context: Pick<QuickSearchResult, "connectionName" | "database">, query: QuickSearchQuery): boolean {
  return includesValue(context.connectionName, query.filters.connection) && includesValue(context.database, query.filters.database);
}

/** Apply all explicit filters before fuzzy ranking is attempted. */
export function matchesQuickSearchQuery(result: QuickSearchResult & { filePath?: string; fileName?: string }, query: QuickSearchQuery): boolean {
  return matchesQuickSearchQueryFields(result, query, normalizedQuickSearchFields(result));
}

function matchesQuickSearchQueryFields(result: QuickSearchResult, query: QuickSearchQuery, fields: QuickSearchNormalizedFields): boolean {
  const filters = query.filters;
  if (filters.kind) {
    const kindMatches =
      filters.kind === "file"
        ? ["sql_file", "sql_library_file", "content_match"].includes(result.type)
        : filters.kind === "object"
          ? !["sql_file", "sql_library_file", "content_match", "setting", "plugin_command", "plugin_workbench"].includes(result.type)
          : filters.kind === "view_all"
            ? result.type === "view" || result.type === "materialized_view"
            : filters.kind === "routine"
              ? ["procedure", "function", "sequence", "package", "package-body"].includes(result.type)
              : filters.kind === "namespace"
                ? result.type === "database" || result.type === "schema"
                : filters.kind === "command"
                  ? result.type === "plugin_command" || result.type === "plugin_workbench"
                  : result.type === filters.kind;
    if (!kindMatches) return false;
  }
  if (!matchesQuickSearchContext(result, query)) return false;
  if (filters.schema && !(result.schemaNamespace ?? result.schema ?? "").toLowerCase().includes(filters.schema.toLowerCase())) return false;
  if (filters.comment && !fields.comment.includes(filters.comment.toLowerCase())) return false;
  if (filters.commentOnly && !fields.comment) return false;
  if (filters.file && !fields.path.includes(filters.file.toLowerCase())) return false;
  if (filters.source && inferQuickSearchSource(result) !== filters.source) return false;
  if (filters.category) {
    const category = result.type === "sql_file" || result.type === "sql_library_file" || result.type === "content_match" ? "files" : result.type === "setting" ? "settings" : result.type === "plugin_command" || result.type === "plugin_workbench" ? "commands" : "objects";
    if (category !== filters.category) return false;
  }
  return true;
}

export interface QuickSearchIndexEntry<T extends QuickSearchResult = QuickSearchResult> {
  result: T;
  fields: QuickSearchFields;
  normalized: QuickSearchNormalizedFields;
  source: QuickSearchSource;
  dedupeKey?: string;
}

export interface QuickSearchIndex<T extends QuickSearchResult = QuickSearchResult> {
  entries: QuickSearchIndexEntry<T>[];
  byName: Map<string, QuickSearchIndexEntry<T>[]>;
  byComment: Map<string, QuickSearchIndexEntry<T>[]>;
  byCharacter: Map<string, Uint32Array>;
}

const ASCII_CHAR_STRINGS = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
let candidateMarksScratch = new Uint32Array(0);

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

export function createQuickSearchEntry<T extends QuickSearchResult & { filePath?: string; fileName?: string }>(result: T, dedupeKey?: string): QuickSearchIndexEntry<T> {
  const fields = quickSearchFields(result);
  return {
    result,
    fields,
    normalized: normalizedQuickSearchFields(result, fields),
    source: inferQuickSearchSource(result),
    dedupeKey,
  };
}

export function inferQuickSearchSource(result: QuickSearchResult): QuickSearchSource {
  if (result.source) return result.source;
  if (result.type === "setting") return "setting";
  if (result.type === "plugin_command" || result.type === "plugin_workbench") return "plugin";
  if (result.type === "sql_file" || result.type === "sql_library_file" || result.type === "content_match") return result.type === "content_match" ? "content" : "file";
  if (result.id.startsWith("structure-")) return "remote";
  return "cache";
}

/** Build the local metadata index once per reactive source snapshot. */
export function buildQuickSearchIndex<T extends QuickSearchResult & { filePath?: string; fileName?: string }>(results: T[]): QuickSearchIndex<T> {
  return updateQuickSearchIndex(undefined, results);
}

/** Reuse unchanged entries when a reactive source publishes a new snapshot. */
export function updateQuickSearchIndex<T extends QuickSearchResult & { filePath?: string; fileName?: string }>(previous: QuickSearchIndex<T> | undefined, results: T[], keyFn?: (result: T) => string): QuickSearchIndex<T> {
  const previousEntries = previous?.entries;
  const previousById = previousEntries && previousEntries.length > 0 ? new Map(previousEntries.map((entry) => [entry.result.id, entry])) : null;
  const entries: QuickSearchIndexEntry<T>[] = [];
  for (let index = 0; index < results.length; index++) {
    const result = results[index]!;
    const old = previousById?.get(result.id);
    if (old) {
      const fields = quickSearchFields(result);
      const source = inferQuickSearchSource(result);
      if (old.source === source && old.fields.name === fields.name && old.fields.comment === fields.comment && old.fields.context === fields.context && old.fields.path === fields.path && old.normalized.searchText === result.searchText.toLowerCase()) {
        old.result = result;
        if (keyFn && old.dedupeKey === undefined) old.dedupeKey = keyFn(result);
        entries.push(old);
        continue;
      }
      entries.push({ result, fields, normalized: normalizedQuickSearchFields(result, fields), source, dedupeKey: keyFn?.(result) });
      continue;
    }
    entries.push(createQuickSearchEntry(result, keyFn?.(result)));
  }

  const characterPostings = new Map<string, number[]>();
  const asciiPostings: Array<number[] | undefined> = Array.from({ length: 128 });
  const asciiSeen = new Uint32Array(128);
  const nonAsciiSeen = new Set<string>();

  const indexString = (text: string, entryIndex: number, stamp: number): void => {
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code < 128) {
        if (isAsciiWhitespace(code) || asciiSeen[code] === stamp) continue;
        asciiSeen[code] = stamp;
        let posting = asciiPostings[code];
        if (!posting) {
          posting = [];
          asciiPostings[code] = posting;
        }
        posting.push(entryIndex);
        continue;
      }
      // Handle astral Unicode code points cleanly.
      const codePoint = text.codePointAt(index)!;
      const char = codePoint > 0xffff ? (index++, String.fromCodePoint(codePoint)) : text[index]!;
      if (/\s/u.test(char)) continue;
      if (nonAsciiSeen.has(char)) continue;
      nonAsciiSeen.add(char);
      let posting = characterPostings.get(char);
      if (!posting) {
        posting = [];
        characterPostings.set(char, posting);
      }
      posting.push(entryIndex);
    }
  };

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const normalized = entries[entryIndex]!.normalized;
    const stamp = entryIndex + 1;
    if (nonAsciiSeen.size > 0) nonAsciiSeen.clear();
    if (normalized.name) indexString(normalized.name, entryIndex, stamp);
    if (normalized.comment) indexString(normalized.comment, entryIndex, stamp);
    if (normalized.context) indexString(normalized.context, entryIndex, stamp);
    if (normalized.path) indexString(normalized.path, entryIndex, stamp);
    if (normalized.searchText) indexString(normalized.searchText, entryIndex, stamp);
    if (normalized.pinyinName) indexString(normalized.pinyinName, entryIndex, stamp);
  }

  const byCharacter = new Map<string, Uint32Array>();
  for (let code = 0; code < 128; code++) {
    const posting = asciiPostings[code];
    if (posting) byCharacter.set(ASCII_CHAR_STRINGS[code]!, Uint32Array.from(posting));
  }
  for (const [character, posting] of characterPostings) {
    byCharacter.set(character, Uint32Array.from(posting));
  }
  return { entries, byName: new Map(), byComment: new Map(), byCharacter };
}

/** Narrow the full index using characters that must occur in any literal or fuzzy match. */
export function quickSearchCandidateEntries<T extends QuickSearchResult>(index: QuickSearchIndex<T>, query: QuickSearchQuery): QuickSearchIndexEntry<T>[] {
  const filterText = [query.text, query.filters.comment, query.filters.file, query.filters.connection, query.filters.database, query.filters.schema].filter(Boolean).join(" ").toLowerCase();
  const characters = [...new Set([...filterText].filter((character) => !/\s/u.test(character)))];
  if (characters.length === 0) return index.entries;

  let smallest: Uint32Array | undefined;
  for (const character of characters) {
    const entries = index.byCharacter.get(character);
    if (!entries) return [];
    if (!smallest || entries.length < smallest.length) smallest = entries;
  }
  if (!smallest) return index.entries;
  if (characters.length === 1) {
    const result: QuickSearchIndexEntry<T>[] = [];
    for (let i = 0; i < smallest.length; i++) result.push(index.entries[smallest[i]!]!);
    return result;
  }

  let candidates: number[] = Array.from(smallest);
  if (candidateMarksScratch.length < index.entries.length) {
    candidateMarksScratch = new Uint32Array(index.entries.length);
  }
  // Clear only the entries slice if needed, using a monotonically unique stamp per call avoids zeroing!
  const allowedMarks = candidateMarksScratch;
  allowedMarks.fill(0, 0, index.entries.length);
  let mark = 0;
  for (const character of characters) {
    const entries = index.byCharacter.get(character)!;
    if (entries === smallest) continue;
    mark += 1;
    for (let i = 0; i < entries.length; i++) allowedMarks[entries[i]!] = mark;
    let write = 0;
    for (let i = 0; i < candidates.length; i++) {
      const entryIndex = candidates[i]!;
      if (allowedMarks[entryIndex] === mark) candidates[write++] = entryIndex;
    }
    candidates.length = write;
    if (write === 0) return [];
  }
  const result: QuickSearchIndexEntry<T>[] = [];
  for (let i = 0; i < candidates.length; i++) result.push(index.entries[candidates[i]!]!);
  return result;
}

export function matchesIndexedQuickSearchQuery<T extends QuickSearchResult>(entry: QuickSearchIndexEntry<T>, query: QuickSearchQuery): boolean {
  return matchesQuickSearchQueryFields(entry.result, query, entry.normalized);
}

export interface QuickSearchFieldMatch {
  kind: "exact" | "prefix" | "substring";
  score: number;
}

/** Literal field matching used for comments, paths and connection context. */
export function matchQuickSearchField(query: string, value: string): QuickSearchFieldMatch | null {
  return matchQuickSearchFieldNormalized(query.trim().toLowerCase(), value.toLowerCase());
}

export function matchQuickSearchFieldNormalized(normalizedQuery: string, normalizedValue: string): QuickSearchFieldMatch | null {
  if (!normalizedQuery) return { kind: "exact", score: 900 };
  if (normalizedValue === normalizedQuery) return { kind: "exact", score: 5 };
  if (normalizedValue.startsWith(normalizedQuery)) return { kind: "prefix", score: 220 + Math.min(normalizedValue.length - normalizedQuery.length, 99) };
  const index = normalizedValue.indexOf(normalizedQuery);
  if (index >= 0) return { kind: "substring", score: 420 + Math.min(index, 99) };
  return null;
}
