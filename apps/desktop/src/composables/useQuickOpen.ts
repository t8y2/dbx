import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import type { SqlCompletionColumn, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { buildSqlServerSourceSearchSql, mapSqlServerSourceRows, supportsSqlServerSourceSearch } from "@/lib/database/sqlServerSourceSearch";
import { isQueryExecutionErrorResult, queryResultFailure } from "@/lib/query/queryResultError";
import { resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { connectionIsDorisFamilyCatalogCapable, isInternalDorisCatalog } from "@/lib/database/databaseCapabilities";
import { databaseObjectTreeQuerySchema } from "@/lib/database/databaseFeatureSupport";
import { runDatabaseStructureSearch, supportsDatabaseStructureSearchFromManifest, type DatabaseStructureSearchHit } from "@/lib/database/databaseStructureSearch";
import { usesDocumentStructureSearch, usesSqlCatalogStructureSearch } from "@/lib/database/databaseStructureSearchCapabilities";
import { connectionObjectTreeNodeSchema, connectionObjectTreeQuerySchema, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { sqlObjectNavigationTypeFromTableType } from "@/lib/sql/sqlNavigation";
import {
  decodeQuickOpenMetadataCache,
  encodeQuickOpenMetadataCache,
  encodeQuickOpenMetadataStatusCache,
  isPersistedQuickOpenResultType,
  invalidateQuickOpenMetadataCache,
  quickOpenMetadataCacheGeneration,
  quickOpenMetadataCacheKey,
  quickOpenMetadataConnectionFingerprint,
  quickOpenMetadataStatusKey,
  type PersistedQuickOpenItem,
  type PersistedQuickOpenResultType,
  type QuickOpenMetadataCache,
} from "@/lib/quickOpen/quickOpenMetadataCache";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import * as api from "@/lib/backend/api";
import type { SqlFileEntry } from "@/lib/backend/api";
import { getSqlFileFilter, getSqlFileFolderPaths, sqlFileFoldersVersion } from "@/lib/sqlFile/sqlFileFolders";
import { composeGlobalSearchRoots, getGlobalSearchExtensions, getGlobalSearchIndexColumns, getGlobalSearchIndexMaxItems, getGlobalSearchItemTypes, globalSearchSettingsVersion, type GlobalSearchItemType, type GlobalSearchMatchMode } from "@/lib/globalSearch/globalSearchSettings";
import { isQuickOpenScopeActive, pruneQuickOpenScope, quickOpenScopeIds, quickOpenScopeIncludes, setQuickOpenScopeIds } from "@/lib/quickOpen/quickOpenScope";
import { containsHan, pinyinFirstLetters } from "@/lib/common/pinyin";
import {
  applyQuickSearchStructuredFilters,
  createQuickSearchEntry,
  hasQuickSearchStructuredFilters,
  quickSearchCategory,
  type QuickSearchCategory,
  type QuickSearchIndexEntry,
  type QuickSearchQuery,
  type QuickSearchStructuredFilters,
  matchQuickSearchFieldNormalized,
  matchesQuickSearchContext,
  matchesQuickSearchQuery,
  matchesIndexedQuickSearchQuery,
  parseQuickSearchQuery,
  quickSearchCandidateEntries,
  updateQuickSearchIndex,
  type QuickSearchIndex,
  type QuickSearchResult,
  type QuickSearchResultType,
  type QuickSearchSource,
} from "@/lib/quickOpen/quickSearch";
import { createFrontendPluginRegistry } from "@/lib/plugins/frontendPlugin";
import { isQuickOpenMetadataIndexSupported, quickOpenIndexStatus, type QuickOpenIndexProgress, type QuickOpenIndexStatus } from "@/lib/quickOpen/quickOpenIndex";
import type { SettingsCategory, SettingsSearchEntry } from "@/lib/settings/settingsSearch";
import i18n, { currentLocale } from "@/i18n";
import { translateBackendError } from "@/i18n/backend-errors";

const REMOTE_SEARCH_DEBOUNCE_MS = 180;
const REMOTE_SEARCH_MIN_QUERY_LENGTH = 2;
const REMOTE_SEARCH_MAX_REQUESTS = 8;
const REMOTE_SEARCH_CONCURRENCY = 2;
const REMOTE_STRUCTURE_SEARCH_CONCURRENCY = 2;
const REMOTE_SEARCH_RESULTS_PER_REQUEST = 25;
const REMOTE_SEARCH_MAX_RESULTS_PER_CATEGORY = 100;
const QUICK_OPEN_MAX_RESULTS = 200;
const INITIAL_SQL_LIBRARY_LIMIT = 20;
const INITIAL_SQL_FILE_LIMIT = 20;
const RECENT_QUICK_OPEN_LIMIT = 12;
const RECENT_QUICK_OPEN_STORAGE_KEY = "dbx.quick-open.recent-items";
const RECENT_QUICK_OPEN_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30;

const CONTENT_SEARCH_DEBOUNCE_MS = 200;
const CONTENT_SEARCH_MAX_RESULTS = 500;
const METADATA_INDEX_TABLE_PAGE_SIZE = 200;
const METADATA_INDEX_ROUTINE_LIMIT = 1000;
const METADATA_INDEX_CONNECTION_CONCURRENCY = 2;
const METADATA_INDEX_SCOPE_CONCURRENCY = 2;
const QUICK_OPEN_RESULTS_DEBOUNCE_MS = 120;
const QUICK_OPEN_RESULTS_DEBOUNCE_THRESHOLD = 500;

function utf16OffsetForUnicodeColumn(text: string, column: number): number {
  let remainingCharacters = Math.max(0, column - 1);
  let offset = 0;
  for (const character of text) {
    if (remainingCharacters-- <= 0) break;
    offset += character.length;
  }
  return offset;
}

const REMOTE_SEARCH_UNSUPPORTED_TYPES = new Set<ConnectionConfig["db_type"]>(["redis", "meilisearch", "solr", "couchdb", "qdrant", "weaviate", "chromadb", "victoriametrics", "etcd", "zookeeper", "mq", "nacos", "consul", "salesforce"]);

type QuickOpenCacheApiMethod = (...args: any[]) => Promise<any>;

function optionalQuickOpenCacheApiMethod(name: "deleteSchemaCachePrefix" | "loadSchemaCache" | "saveSchemaCache"): QuickOpenCacheApiMethod | undefined {
  try {
    const method = (api as unknown as Record<string, unknown>)[name];
    return typeof method === "function" ? (method as QuickOpenCacheApiMethod) : undefined;
  } catch {
    // Some unit-test module mocks intentionally omit unrelated backend methods.
    return undefined;
  }
}

export interface QuickOpenItem extends QuickSearchResult {
  type: QuickSearchResultType;
  source?: QuickSearchSource;
  objectName?: string; // For non-table objects (views, procedures, functions, sequences, packages)
  tableName?: string; // Kept for backward compatibility
  columnName?: string;
  columnComment?: string;
  tableComment?: string;
  tableType?: string;
  // Search text is retained for plugin and legacy integrations.
  filePath?: string; // For external SQL files
  fileModifiedAt?: number; // Filesystem mtime for external SQL files
  sqlFileId?: string; // For saved SQL library files
  fileName?: string; // For content matches: file name shown in the group header
  line?: number; // For content matches: 1-based line
  column?: number; // For content matches: 1-based char column
  matchText?: string; // For content matches: matched slice
  lineText?: string; // For content matches: full matching line
  highlightIndices?: [number, number]; // For content matches: [start, end) chars into lineText to highlight
  pluginId?: string; // For plugin commands and plugin workbenches: source plugin manifest id
  commandId?: string; // For plugin commands: short id of the command contribution
  pluginName?: string; // For plugin commands: source plugin display name (provenance hint)
  contributionId?: string; // For plugin workbenches: workbench contribution id
  pluginIcon?: string; // For plugin workbenches: contribution icon path, falling back to the manifest icon
  settingId?: string; // For settings search entries: canonical settingsSearch definition id
  settingCategory?: SettingsCategory; // For settings search entries: owning settings tab
  settingCategoryLabel?: string; // For settings search entries: localized settings tab label
  settingEntry?: SettingsSearchEntry; // For settings search entries: full navigation payload
}

function globalSearchItemType(item: Pick<QuickOpenItem, "type">): GlobalSearchItemType {
  if (item.type === "connection") return "connection";
  if (item.type === "database") return "database";
  if (item.type === "schema") return "schema";
  if (item.type === "table") return "table";
  if (item.type === "view" || item.type === "materialized_view") return "view";
  if (["procedure", "function", "sequence", "package", "package-body"].includes(item.type)) return "routine";
  if (item.type === "column") return "column";
  if (item.type === "sql_file" || item.type === "sql_library_file") return "file";
  if (item.type === "content_match") return "content";
  if (item.type === "setting") return "setting";
  return "command";
}

export interface UseQuickOpenOptions {
  /**
   * External extra items (e.g. plugin commandPalette commands): merged into the initial list and the search result pool,
   * refreshed by the caller; with no query they are appended after the built-in entries in injection order.
   */
  extraItems?: Ref<QuickOpenItem[]>;
  category?: Ref<QuickSearchCategory>;
  /** Dialog visibility; standalone callers are enabled by default. */
  enabled?: Readonly<Ref<boolean>>;
  /** Object-name matching policy. Standalone callers retain enhanced matching for compatibility. */
  matchMode?: Readonly<Ref<GlobalSearchMatchMode>>;
  /** Interactive UI filters (type/source/comment) applied without injecting raw syntax tokens into the input box. */
  structuredFilters?: Readonly<Ref<QuickSearchStructuredFilters>>;
}

export type QuickOpenMatchKind = "exact" | "initials" | "prefix" | "word-prefix" | "substring" | "fuzzy";

export interface QuickOpenMatch {
  kind: QuickOpenMatchKind;
  score: number;
  indices: number[];
}

interface IdentifierWord {
  text: string;
  start: number;
}

const IDENTIFIER_SEPARATOR_RE = /[_\-. /\\]/;

function identifierWords(text: string): IdentifierWord[] {
  const words: IdentifierWord[] = [];
  let start = -1;

  function pushWord(end: number): void {
    if (start < 0 || end <= start) return;
    words.push({ text: text.slice(start, end), start });
  }

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (IDENTIFIER_SEPARATOR_RE.test(char)) {
      pushWord(index);
      start = -1;
      continue;
    }
    if (start < 0) {
      start = index;
      continue;
    }
    const previous = text[index - 1];
    if (previous >= "a" && previous <= "z" && char >= "A" && char <= "Z") {
      pushWord(index);
      start = index;
    }
  }
  pushWord(text.length);
  return words;
}

function rangeIndices(start: number, length: number): number[] {
  return Array.from({ length }, (_, index) => start + index);
}

const PINYIN_QUERY_RE = /^[a-z0-9]+$/;

/**
 * Original-text indices of the characters that feed `pinyinFirstLetters(text)`, in order.
 * Iterates by Unicode code point (like `pinyinFirstLetters`), not UTF-16 code unit, so
 * supplementary-plane Han characters (surrogate pairs) stay aligned with the letters they produce.
 */
function pinyinLetterPositions(text: string): number[] {
  const positions: number[] = [];
  let index = 0;
  for (const char of text) {
    if (/[\p{Script=Han}a-z0-9]/iu.test(char)) positions.push(index);
    index += char.length;
  }
  return positions;
}

function matchWordPrefixes(words: IdentifierWord[], query: string): number[] | null {
  interface PrefixState {
    queryIndex: number;
    firstWordIndex: number;
    lastWordIndex: number;
    usedWords: number;
    indices: number[];
  }

  function stateScore(state: PrefixState): number {
    if (state.usedWords === 0) return 0;
    return (state.lastWordIndex - state.firstWordIndex - state.usedWords + 1) * 10 + state.usedWords;
  }

  function retainBest(states: Map<string, PrefixState>, candidate: PrefixState): void {
    const key = `${candidate.queryIndex}:${candidate.usedWords}`;
    const current = states.get(key);
    if (!current || stateScore(candidate) < stateScore(current)) states.set(key, candidate);
  }

  let states = new Map<string, PrefixState>([["0:0", { queryIndex: 0, firstWordIndex: -1, lastWordIndex: -1, usedWords: 0, indices: [] }]]);
  for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
    const nextStates = new Map(states);
    const word = words[wordIndex];
    const lowerWord = word.text.toLowerCase();
    for (const state of states.values()) {
      const maxLength = Math.min(lowerWord.length, query.length - state.queryIndex);
      for (let length = 1; length <= maxLength; length++) {
        if (lowerWord.slice(0, length) !== query.slice(state.queryIndex, state.queryIndex + length)) break;
        retainBest(nextStates, {
          queryIndex: state.queryIndex + length,
          firstWordIndex: state.usedWords === 0 ? wordIndex : state.firstWordIndex,
          lastWordIndex: wordIndex,
          usedWords: state.usedWords + 1,
          indices: [...state.indices, ...rangeIndices(word.start, length)],
        });
      }
    }
    states = nextStates;
  }

  return [...states.values()].filter((state) => state.queryIndex === query.length && state.usedWords >= 2).sort((a, b) => stateScore(a) - stateScore(b))[0]?.indices ?? null;
}

const EMPTY_MATCH_INDICES: number[] = [];

/** Match one quick-open field using pre-lowercased text and optional precomputed pinyin initials. */
function matchQuickOpenTextNormalized(lowerQuery: string, lowerText: string, text: string, mode: GlobalSearchMatchMode = "enhanced", precomputedPinyin?: string): QuickOpenMatch | null {
  if (!lowerQuery) return { kind: "exact", score: Infinity, indices: EMPTY_MATCH_INDICES };

  if (lowerText === lowerQuery) {
    return { kind: "exact", score: 1, indices: rangeIndices(0, text.length) };
  }

  let words: IdentifierWord[] | undefined;
  if (mode === "enhanced") {
    words = identifierWords(text);
    const initials = words.map((word) => word.text[0]?.toLowerCase() ?? "").join("");
    if (words.length >= 2 && initials === lowerQuery) {
      return { kind: "initials", score: 100 + Math.min(words.length, 99), indices: words.map((word) => word.start) };
    }
  }

  if (lowerText.startsWith(lowerQuery)) {
    return { kind: "prefix", score: 200 + Math.min(text.length - lowerQuery.length, 99), indices: rangeIndices(0, lowerQuery.length) };
  }

  // DataGrip-style pinyin-initials matching for Chinese identifiers, e.g. "总租金" via "zzj".
  // Only tried after literal matches fail, so a mixed Han+Latin name that literally prefix-matches
  // (e.g. "abc表" via "abc") keeps its better literal-prefix score instead of being intercepted here.
  const isPinyinQuery = mode === "enhanced" && PINYIN_QUERY_RE.test(lowerQuery) && (precomputedPinyin !== undefined ? precomputedPinyin.length > 0 : containsHan(text));
  let pinyinLetters: string | undefined;
  if (isPinyinQuery) {
    pinyinLetters = precomputedPinyin !== undefined ? precomputedPinyin : pinyinFirstLetters(text);
    if (pinyinLetters === lowerQuery) {
      return { kind: "initials", score: 150 + Math.min(text.length, 99), indices: pinyinLetterPositions(text) };
    }
    if (pinyinLetters.startsWith(lowerQuery)) {
      return { kind: "prefix", score: 250 + Math.min(text.length - lowerQuery.length, 99), indices: pinyinLetterPositions(text).slice(0, lowerQuery.length) };
    }
  }

  if (mode === "enhanced" && words) {
    const wordPrefixIndices = matchWordPrefixes(words, lowerQuery);
    if (wordPrefixIndices) {
      return { kind: "word-prefix", score: 300 + Math.min(text.length - lowerQuery.length, 99), indices: wordPrefixIndices };
    }
  }

  const substringIndex = lowerText.indexOf(lowerQuery);
  if (substringIndex >= 0) {
    return { kind: "substring", score: 400 + Math.min(substringIndex, 99), indices: rangeIndices(substringIndex, lowerQuery.length) };
  }

  if (mode !== "enhanced" || lowerQuery.length < 2) return null;
  const indices: number[] = [];
  let queryIndex = 0;
  for (let index = 0; index < lowerText.length && queryIndex < lowerQuery.length; index++) {
    if (lowerText[index] !== lowerQuery[queryIndex]) continue;
    indices.push(index);
    queryIndex++;
  }
  if (queryIndex === lowerQuery.length) {
    const span = indices[indices.length - 1] - indices[0] + 1;
    return { kind: "fuzzy", score: 500 + Math.min(span - lowerQuery.length, 99), indices };
  }

  // Non-contiguous pinyin-initials fallback, e.g. "zj" matching "总租金" (pinyin initials "zzj"),
  // matching the ordered-subsequence behavior every other pinyin call site in the app already has.
  if (isPinyinQuery && pinyinLetters) {
    const positions = pinyinLetterPositions(text);
    const letterIndices: number[] = [];
    let letterQueryIndex = 0;
    let letterCount = 0;
    // Iterate the initials by code point, keeping letterCount aligned with
    // positions: unmapped supplementary-plane Han characters occupy two code
    // units in pinyinLetters but still correspond to exactly one position.
    for (const letter of pinyinLetters) {
      if (letterQueryIndex >= lowerQuery.length) break;
      if (letter === lowerQuery[letterQueryIndex]) {
        letterIndices.push(positions[letterCount] ?? letterCount);
        letterQueryIndex += 1;
      }
      letterCount += 1;
    }
    if (letterQueryIndex === lowerQuery.length) {
      const pinyinSpan = letterIndices[letterIndices.length - 1] - letterIndices[0] + 1;
      return { kind: "fuzzy", score: 500 + Math.min(pinyinSpan - lowerQuery.length, 99), indices: letterIndices };
    }
  }

  return null;
}

/** Match one quick-open field and return label-relative highlight indices. */
export function matchQuickOpenText(query: string, text: string, mode: GlobalSearchMatchMode = "enhanced"): QuickOpenMatch | null {
  return matchQuickOpenTextNormalized(query.trim().toLowerCase(), text.toLowerCase(), text, mode);
}

interface MatchedItem extends QuickOpenItem {
  matchScore: number;
  matchIndices: number[];
}

function loadSavedSqlFileFolderPaths(): string[] {
  return getSqlFileFolderPaths();
}

function folderNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts.pop() || path;
}

function collectSqlFileEntries(entries: SqlFileEntry[], results: SqlFileEntry[]): void {
  for (const entry of entries) {
    if (entry.is_dir) {
      collectSqlFileEntries(entry.children, results);
    } else {
      results.push(entry);
    }
  }
}

export function useQuickOpen(options: UseQuickOpenOptions = {}) {
  const connectionStore = useConnectionStore();
  const savedSqlStore = useSavedSqlStore();
  const extraItems = options.extraItems;
  const searchQuery = ref("");
  const enabledSearchItemTypes = shallowRef(getGlobalSearchItemTypes());
  const displayedSearchQuery = ref("");
  const selectedIndex = ref(0);
  const databaseScopeId = ref("");
  const procedureSourceMode = ref(false);
  const procedureSourceError = ref<string | null>(null);
  const resultPageLimit = ref(QUICK_OPEN_MAX_RESULTS);
  const remoteItems = shallowRef<QuickOpenItem[]>([]);
  let resultsDisplayTimer: ReturnType<typeof setTimeout> | undefined;
  // Remote metadata is fetched after a debounce, and the previous batch is cleared as
  // soon as the query changes. Without this flag the list shows "no results" during
  // that window and then fills in, which makes the dialog jump (issue #16498).
  const remoteSearching = ref(false);
  const remainingRemoteScopes = ref(0);
  let nextRemoteBatch: (() => Promise<void>) | undefined;
  const sqlFileItems = shallowRef<QuickOpenItem[]>([]);
  let remoteSearchGeneration = 0;
  let remoteSearchTimer: ReturnType<typeof setTimeout> | undefined;
  let activeRemoteRequests = 0;
  const activeRemoteExecutionIds = new Set<string>();
  let activeRemoteStructureRequests = 0;
  const remoteRequestWaiters: Array<{ generation: number; resolve: (acquired: boolean) => void }> = [];
  const remoteStructureRequestWaiters: Array<{ generation: number; resolve: (acquired: boolean) => void }> = [];
  let sqlFilesLoaded = false;
  let sqlFilesLoadingPromise: Promise<void> | null = null;
  let sqlFilesLoadGeneration = 0;
  const pluginWorkbenchItems = shallowRef<QuickOpenItem[]>([]);
  let pluginWorkbenchesLoading = false;
  const persistedMetadataItems = shallowRef<QuickOpenItem[]>([]);
  let persistedMetadataDisposed = false;
  let persistedMetadataLoadPromise: Promise<void> | null = null;
  let persistedMetadataLoadGeneration = 0;
  let persistedMetadataConnectionSignature = "";
  const persistedMetadataWriteQueues = new Map<string, Promise<void>>();
  type MetadataBuildStatus = Pick<QuickOpenMetadataCache, "state" | "error" | "truncated" | "maxItems">;
  const persistedMetadataWriteSignatures = new Map<string, { generation: number; connectionFingerprint: string; signature: string; status: MetadataBuildStatus }>();
  const metadataIndexStatuses = ref<Record<string, QuickOpenIndexStatus>>({});
  const metadataIndexBuilds = new Map<string, Promise<boolean>>();
  const metadataIndexBuildGenerations = new Map<string, number>();
  let metadataIndexBatchGeneration = 0;
  let metadataIndexStatusGeneration = 0;
  const metadataIndexBuildingConnections = new Set<string>();
  const metadataIndexPreviousStatuses = new Map<string, QuickOpenIndexStatus | undefined>();
  const metadataIndexClearedConnections = new Set<string>();

  function persistedQuickOpenItemKey(item: PersistedQuickOpenItem): string {
    if (item.type === "column") return `column\u001f${item.connectionId}\u001f${item.catalog ?? ""}\u001f${item.database ?? ""}\u001f${item.schema ?? ""}\u001f${item.tableName ?? ""}\u001f${item.columnName ?? item.label}`;
    if (item.type === "table" || item.type === "view" || item.type === "materialized_view") return `relation\u001f${item.connectionId}\u001f${item.catalog ?? ""}\u001f${item.database ?? ""}\u001f${item.schema ?? ""}\u001f${item.tableName ?? item.objectName ?? item.label}`;
    return `item\u001f${item.type}\u001f${item.connectionId}\u001f${item.catalog ?? ""}\u001f${item.database ?? ""}\u001f${item.schema ?? ""}\u001f${item.objectName ?? item.label}\u001f${item.signature ?? ""}`;
  }

  /** Compact streaming fingerprint so write-dedup never retains a 50MB JSON string in memory. */
  function computePersistedSnapshotHash(connectionFingerprint: string, items: readonly PersistedQuickOpenItem[], status: MetadataBuildStatus): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const mixStr = (value: string | undefined) => {
      if (!value) {
        h1 = Math.imul(h1 ^ 0x1f, 0x01000193);
        h2 = Math.imul(h2 ^ 0x1f, 0x85ebca6b);
        return;
      }
      for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        h1 = Math.imul(h1 ^ code, 0x01000193);
        h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b);
      }
      h1 = Math.imul(h1 ^ 0xff, 0x01000193);
      h2 = Math.imul(h2 ^ 0xff, 0x85ebca6b);
    };
    mixStr(connectionFingerprint);
    mixStr(status.state);
    mixStr(status.error);
    mixStr(status.truncated ? "1" : "0");
    mixStr(status.maxItems == null ? "" : String(status.maxItems));
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      mixStr(item.type);
      mixStr(item.label);
      mixStr(item.catalog);
      mixStr(item.database);
      mixStr(item.schema);
      mixStr(item.tableName);
      mixStr(item.objectName);
      mixStr(item.columnName);
      mixStr(item.columnComment);
      mixStr(item.tableComment);
      mixStr(item.tableType);
      mixStr(item.signature);
    }
    return `${items.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
  }

  function persistedQuickOpenSnapshot(item: QuickOpenItem): PersistedQuickOpenItem | null {
    if (!item.connectionId || !isPersistedQuickOpenResultType(item.type)) return null;
    return {
      type: item.type as PersistedQuickOpenResultType,
      label: item.label,
      connectionId: item.connectionId,
      ...(item.database === undefined ? {} : { database: item.database }),
      ...(item.schema === undefined ? {} : { schema: item.schema }),
      ...(item.catalog === undefined ? {} : { catalog: item.catalog }),
      ...(item.tableName === undefined ? {} : { tableName: item.tableName }),
      ...(item.objectName === undefined ? {} : { objectName: item.objectName }),
      ...(item.columnName === undefined ? {} : { columnName: item.columnName }),
      ...(item.columnComment === undefined ? {} : { columnComment: item.columnComment }),
      ...(item.tableComment === undefined ? {} : { tableComment: item.tableComment }),
      ...(item.tableType === undefined ? {} : { tableType: item.tableType }),
      ...(item.signature === undefined ? {} : { signature: item.signature }),
    };
  }

  function cachedQuickOpenItem(item: PersistedQuickOpenItem, conn: ConnectionConfig): QuickOpenItem | null {
    if (item.connectionId !== conn.id) return null;
    const database = item.database;
    const schema = database ? connectionObjectTreeNodeSchema(conn, database, item.schema) : item.schema;
    const catalog = item.catalog;
    const location = [conn.name, catalog, database, schema].filter(Boolean).join(" / ");
    const objectName = item.objectName || item.tableName || item.label;
    const tableType = item.tableType || (item.type === "view" ? "VIEW" : item.type === "materialized_view" ? "MATERIALIZED_VIEW" : item.type === "table" || item.type === "column" ? "TABLE" : undefined);
    const description = item.type === "database" ? conn.name : item.type === "schema" ? [conn.name, catalog, database].filter(Boolean).join(" / ") : [location, item.type === "column" ? item.tableName : objectName].filter(Boolean).join(" / ");
    const searchText = [conn.name, catalog, database, schema, item.tableName, item.objectName, item.columnName, item.label, item.columnComment, item.tableComment, item.signature].filter(Boolean).join(" ");
    const id = JSON.stringify([item.type, conn.id, catalog ?? "", database ?? "", schema ?? "", item.tableName ?? item.objectName ?? "", item.columnName ?? null, item.signature ?? null]);
    return {
      id,
      type: item.type,
      label: item.label,
      description,
      connectionId: conn.id,
      ...(database === undefined ? {} : { database }),
      ...(schema === undefined ? {} : { schema }),
      ...(catalog === undefined ? {} : { catalog }),
      ...(item.type === "table" ? { tableName: item.tableName || item.label } : {}),
      ...(item.type === "view" || item.type === "materialized_view" ? { objectName: item.objectName || item.label } : {}),
      ...(item.type === "column" ? { tableName: item.tableName, columnName: item.columnName || item.label, columnComment: item.columnComment } : {}),
      ...(item.type === "procedure" || item.type === "function" || item.type === "sequence" || item.type === "package" || item.type === "package-body" ? { objectName: item.objectName || item.label, signature: item.signature } : {}),
      ...(item.tableComment === undefined ? {} : { tableComment: item.tableComment }),
      ...(tableType === undefined ? {} : { tableType }),
      connectionName: conn.name,
      schemaNamespace: databaseIsSearchSchema(conn) && database ? database : undefined,
      searchText,
      source: "cache",
    };
  }

  function cachedTableType(tableType: string): "table" | "view" | "materialized_view" {
    const normalized = tableType.toUpperCase().replaceAll(" ", "_");
    if (normalized === "MATERIALIZED_VIEW") return "materialized_view";
    if (normalized === "VIEW") return "view";
    return "table";
  }

  interface RecentQuickOpenEntry {
    id: string;
    item: QuickOpenItem;
    lastOpenedAt: number;
  }

  function loadRecentQuickOpenEntries(): RecentQuickOpenEntry[] {
    try {
      const stored = localStorage.getItem(RECENT_QUICK_OPEN_STORAGE_KEY);
      if (!stored) return [];
      const parsed: unknown = JSON.parse(stored);
      if (!Array.isArray(parsed)) return [];
      const now = Date.now();
      return parsed
        .flatMap((entry): RecentQuickOpenEntry[] => {
          if (!entry || typeof entry !== "object") return [];
          const candidate = entry as Partial<RecentQuickOpenEntry>;
          if (typeof candidate.id !== "string" || !candidate.item || typeof candidate.item !== "object" || typeof candidate.item.id !== "string" || typeof candidate.item.label !== "string") return [];
          const lastOpenedAt = typeof candidate.lastOpenedAt === "number" ? candidate.lastOpenedAt : now;
          return now - lastOpenedAt > RECENT_QUICK_OPEN_MAX_AGE_MS ? [] : [{ id: candidate.id, item: recentItemSnapshot(candidate.item), lastOpenedAt }];
        })
        .slice(0, RECENT_QUICK_OPEN_LIMIT);
    } catch {
      return [];
    }
  }

  const recentQuickOpenEntries = ref<RecentQuickOpenEntry[]>(loadRecentQuickOpenEntries());

  function recentItemSnapshot(item: QuickOpenItem): QuickOpenItem {
    if (item.type === "content_match" && item.filePath) {
      return {
        id: `recent-file-${item.filePath}`,
        type: "sql_file",
        label: item.fileName || item.label,
        description: item.filePath,
        connectionId: "",
        filePath: item.filePath,
        searchText: `${item.fileName || item.label} ${item.filePath}`,
        source: "file",
      };
    }
    // History stores a target, not the modifier action used to open it.
    // Apply this on both load and save to normalize previously persisted entries.
    const snapshot = { ...item };
    delete snapshot.searchScope;
    // 最近记录只保存可重新打开的对象，不保存过程源码。
    if (snapshot.type === "procedure" && snapshot.source === "remote") delete snapshot.description;
    return snapshot;
  }

  function recordRecentItem(item: QuickOpenItem): void {
    const snapshot = recentItemSnapshot(item);
    recentQuickOpenEntries.value = [{ id: snapshot.id, item: snapshot, lastOpenedAt: Date.now() }, ...recentQuickOpenEntries.value.filter((entry) => entry.id !== snapshot.id)].slice(0, RECENT_QUICK_OPEN_LIMIT);
    try {
      localStorage.setItem(RECENT_QUICK_OPEN_STORAGE_KEY, JSON.stringify(recentQuickOpenEntries.value));
    } catch {
      // Recent history is a convenience; restricted storage must not affect search.
    }
  }

  // --- Content search mode (global search of local SQL/text file contents) ---
  const contentMode = ref(false);
  const contentSearching = ref(false);
  const contentSearchError = ref<string | null>(null);
  const contentItems = ref<MatchedItem[]>([]);
  let contentSearchGeneration = 0;
  let contentSearchTimer: ReturnType<typeof setTimeout> | undefined;
  let activeContentSearchId: string | undefined;

  function cancelActiveContentSearch(): void {
    const searchId = activeContentSearchId;
    activeContentSearchId = undefined;
    if (searchId && typeof api.cancelGlobalSearch === "function") {
      void api.cancelGlobalSearch(searchId).catch(() => undefined);
    }
  }

  interface ContentGroup {
    header: string;
    filePath: string;
    matches: MatchedItem[];
  }

  const contentGroups = computed<ContentGroup[]>(() => {
    const groups: ContentGroup[] = [];
    const indexByPath = new Map<string, ContentGroup>();
    for (const item of contentItems.value) {
      const path = item.filePath;
      if (!path) continue;
      let group = indexByPath.get(path);
      if (!group) {
        group = { header: item.fileName || item.label, filePath: path, matches: [] };
        indexByPath.set(path, group);
        groups.push(group);
      }
      group.matches.push(item);
    }
    for (const group of groups) {
      group.matches.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    }
    return groups;
  });

  const selectableContentItems = computed<MatchedItem[]>(() => contentGroups.value.flatMap((group) => group.matches));

  function clearContentResults(): void {
    contentItems.value = [];
    contentSearching.value = false;
    contentSearchError.value = null;
  }

  async function runContentSearch(query: string, generation: number): Promise<void> {
    if (generation !== contentSearchGeneration || !contentMode.value || options.enabled?.value === false) return;
    if (contentSearchTimer) clearTimeout(contentSearchTimer);
    contentSearchTimer = undefined;
    cancelActiveContentSearch();
    const searchId = `quick-open-${Date.now()}-${generation}`;
    activeContentSearchId = searchId;
    const roots = composeGlobalSearchRoots();
    if (roots.length === 0) {
      if (activeContentSearchId === searchId) activeContentSearchId = undefined;
      if (generation === contentSearchGeneration) clearContentResults();
      return;
    }
    contentSearchError.value = null;
    contentSearching.value = true;
    try {
      const response = await api.globalSearch({
        roots,
        query,
        extensions: getGlobalSearchExtensions(),
        limit: CONTENT_SEARCH_MAX_RESULTS,
        searchId,
      });
      if (generation !== contentSearchGeneration) return;
      // Accept the legacy array shape from older desktop binaries while the
      // current backend returns partial matches together with scan errors.
      const matches = Array.isArray(response) ? response : response.matches;
      const scanErrors = Array.isArray(response) ? [] : response.errors;
      contentSearchError.value = scanErrors.length > 0 ? scanErrors.map((error) => `${error.path}: ${error.message}`).join("\n") : null;
      contentItems.value = matches.map((match) => {
        const isFileName = match.line === 0;
        const highlightStart = isFileName ? utf16OffsetForUnicodeColumn(match.fileName, match.column) : utf16OffsetForUnicodeColumn(match.lineText, match.column);
        const highlightIndices: [number, number] = [highlightStart, highlightStart + match.matchText.length];
        return {
          id: `content-${match.path}-${match.line}-${match.column}`,
          type: "content_match" as const,
          label: match.fileName,
          description: match.fileName,
          connectionId: "",
          filePath: match.path,
          fileName: match.fileName,
          line: match.line,
          column: match.column,
          matchText: match.matchText,
          lineText: isFileName ? match.fileName : match.lineText,
          highlightIndices,
          searchText: match.lineText,
          matchScore: 0,
          matchIndices: [],
        };
      });
    } catch (error) {
      if (generation === contentSearchGeneration) {
        contentItems.value = [];
        contentSearchError.value = translateBackendError(i18n.global.t, error);
      }
    } finally {
      if (generation === contentSearchGeneration) contentSearching.value = false;
      if (activeContentSearchId === searchId) activeContentSearchId = undefined;
    }
  }

  function setContentMode(enabled: boolean): void {
    if (contentMode.value === enabled) return;
    if (enabled) procedureSourceMode.value = false;
    contentMode.value = enabled;
    selectedIndex.value = 0;
    if (!enabled) {
      contentSearchGeneration += 1;
      cancelActiveContentSearch();
      if (contentSearchTimer) clearTimeout(contentSearchTimer);
      contentSearchTimer = undefined;
      clearContentResults();
      return;
    }
    if (enabled) {
      const query = searchQuery.value.trim();
      if (query) {
        const generation = ++contentSearchGeneration;
        void runContentSearch(query, generation);
      } else {
        clearContentResults();
      }
    }
  }

  function retryContentSearch(): void {
    if (!contentMode.value) return;
    const query = searchQuery.value.trim();
    if (!query) {
      clearContentResults();
      return;
    }
    selectedIndex.value = 0;
    contentSearchError.value = null;
    contentSearchGeneration += 1;
    const generation = contentSearchGeneration;
    if (contentSearchTimer) clearTimeout(contentSearchTimer);
    contentSearchTimer = undefined;
    void runContentSearch(query, generation);
  }

  function getConnectionLabel(connectionId: string): string {
    if (!connectionId) return i18n.global.t("sqlLibrary.unassociated");
    const conn = connectionStore.connections.find((c) => c.id === connectionId);
    return conn?.name || i18n.global.t("sqlLibrary.deletedConnection");
  }

  const sqlLibraryAllItems = computed<QuickOpenItem[]>(() => {
    // Files bound to a connection outside the scope are hidden with it; unbound files stay visible.
    return savedSqlStore.allFiles
      .filter((file) => !file.connectionId || quickOpenScopeIncludes(file.connectionId))
      .map((file) => ({
        id: `sqllib-${file.id}`,
        type: "sql_library_file" as const,
        label: file.name,
        description: getConnectionLabel(file.connectionId),
        connectionId: file.connectionId,
        connectionName: getConnectionLabel(file.connectionId),
        database: file.database || undefined,
        catalog: file.catalog,
        sqlFileId: file.id,
        searchText: `${file.name} ${getConnectionLabel(file.connectionId)}`,
      }));
  });

  const sqlLibraryRecentItems = computed<QuickOpenItem[]>(() => {
    return sqlLibraryAllItems.value
      .filter(matchesDatabaseScope)
      .sort((a, b) => {
        const fileA = savedSqlStore.getFile(a.sqlFileId!);
        const fileB = savedSqlStore.getFile(b.sqlFileId!);
        const timeA = fileA?.openedAt || fileA?.updatedAt || "";
        const timeB = fileB?.openedAt || fileB?.updatedAt || "";
        return timeB.localeCompare(timeA);
      })
      .slice(0, INITIAL_SQL_LIBRARY_LIMIT);
  });

  async function loadExternalSqlFiles(): Promise<void> {
    if (sqlFilesLoaded || sqlFilesLoadingPromise) return sqlFilesLoadingPromise ?? undefined;
    const generation = sqlFilesLoadGeneration;
    const loadingPromise = (async () => {
      try {
        const folderPaths = loadSavedSqlFileFolderPaths();
        if (folderPaths.length === 0) {
          if (generation === sqlFilesLoadGeneration) sqlFilesLoaded = true;
          return;
        }
        const allEntries: Array<{ entry: SqlFileEntry; rootFolder: string }> = [];
        for (const folderPath of folderPaths) {
          try {
            const entries = await api.listSqlFilesInFolder(folderPath, getSqlFileFilter());
            const collected: SqlFileEntry[] = [];
            collectSqlFileEntries(entries, collected);
            const rootName = folderNameFromPath(folderPath);
            for (const entry of collected) {
              allEntries.push({ entry, rootFolder: rootName });
            }
          } catch {
            // Skip folders that fail to load
          }
        }
        // Folder changes invalidate this snapshot; an updated scan runs after cleanup below.
        if (generation !== sqlFilesLoadGeneration) return;
        sqlFileItems.value = allEntries.map(({ entry, rootFolder }) => {
          const parentDir = entry.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
          const parentName = folderNameFromPath(parentDir || entry.path);
          // Show the top-level folder name so users can distinguish files from different directories
          const description = parentName === rootFolder ? rootFolder : `${rootFolder} / ${parentName}`;
          return {
            id: `sqlfile-${entry.path}`,
            type: "sql_file" as const,
            label: entry.name,
            description,
            connectionId: "",
            filePath: entry.path,
            fileModifiedAt: entry.modified_at,
            searchText: `${entry.name} ${rootFolder} ${parentName}`,
          };
        });
        sqlFilesLoaded = true;
      } catch {
        // ignore errors
      }
    })();
    sqlFilesLoadingPromise = loadingPromise;
    try {
      await loadingPromise;
    } finally {
      if (sqlFilesLoadingPromise === loadingPromise) sqlFilesLoadingPromise = null;
    }
    if (generation !== sqlFilesLoadGeneration) await loadExternalSqlFiles();
  }

  /**
   * Limited set of external SQL files for the initial (no-query) view.
   * Shows files from all configured folders, capped to INITIAL_SQL_FILE_LIMIT.
   */
  const sqlFileRecentItems = computed<QuickOpenItem[]>(() => {
    const recentOrder = new Map(recentQuickOpenEntries.value.filter((entry) => entry.item.type === "sql_file" && entry.item.filePath).map((entry, index) => [entry.item.filePath!, index]));
    return [...sqlFileItems.value]
      .sort((left, right) => {
        const leftOrder = left.filePath ? recentOrder.get(left.filePath) : undefined;
        const rightOrder = right.filePath ? recentOrder.get(right.filePath) : undefined;
        if (leftOrder !== undefined || rightOrder !== undefined) return (leftOrder ?? Number.MAX_SAFE_INTEGER) - (rightOrder ?? Number.MAX_SAFE_INTEGER);
        const leftModifiedAt = left.fileModifiedAt ?? 0;
        const rightModifiedAt = right.fileModifiedAt ?? 0;
        if (leftModifiedAt !== rightModifiedAt) return rightModifiedAt - leftModifiedAt;
        return (left.filePath || left.label).localeCompare(right.filePath || right.label);
      })
      .slice(0, INITIAL_SQL_FILE_LIMIT);
  });

  /**
   * Refresh quick-open entries for plugin workbenches that no connection
   * provider claims. A workbench bound via a provider's `workbench` pointer is
   * opened through its connection (which quick open already lists as a
   * connection item with full context), so listing it here would only offer a
   * contextless dead end. Unclaimed workbenches otherwise have no entry point
   * outside the Plugin Center's Installed tab.
   * Re-runs on every dialog open so installs/uninstalls show up without a restart.
   */
  async function loadPluginWorkbenches(): Promise<void> {
    if (pluginWorkbenchesLoading) return;
    pluginWorkbenchesLoading = true;
    try {
      const registry = createFrontendPluginRegistry(await api.listPlugins(), currentLocale());
      const connectionBound = new Set(
        registry
          .listConnectionProviders()
          .filter((entry) => entry.contribution.workbench)
          .map((entry) => `${entry.plugin.manifest.id}/${entry.contribution.workbench}`),
      );
      pluginWorkbenchItems.value = registry
        .listWorkbenches()
        .filter((entry) => !connectionBound.has(`${entry.plugin.manifest.id}/${entry.contribution.id}`))
        .map((entry) => ({
          id: `pluginwb-${entry.plugin.manifest.id}-${entry.contribution.id}`,
          type: "plugin_workbench" as const,
          label: entry.contribution.label,
          description: entry.plugin.manifest.name,
          connectionId: "",
          pluginId: entry.plugin.manifest.id,
          contributionId: entry.contribution.id,
          pluginIcon: entry.contribution.icon || entry.plugin.manifest.icon,
          searchText: `${entry.plugin.manifest.name} ${entry.contribution.label} ${entry.contribution.id}`,
        }));
    } catch {
      // Plugin listings are best-effort; quick open keeps working without them.
    } finally {
      pluginWorkbenchesLoading = false;
    }
  }

  const databaseTreeNodesByConnection = computed(() => {
    const roots = connectionStore.treeNodes;
    const byConnection = new Map<string, TreeNode[]>();
    // Keep supporting metadata trees that expose database nodes at the root.
    for (const node of roots) {
      if (!node.connectionId) continue;
      const fallback = byConnection.get(node.connectionId);
      if (fallback) fallback.push(node);
      else byConnection.set(node.connectionId, [node]);
    }

    const seenConnections = new Set<string>();
    function indexConnectionNodes(nodes: TreeNode[]): void {
      for (const node of nodes) {
        const connectionId = node.connectionId;
        if (node.type === "connection" && connectionId && !seenConnections.has(connectionId)) {
          seenConnections.add(connectionId);
          if (node.children) byConnection.set(connectionId, node.children);
        }
        if (node.children?.length) indexConnectionNodes(node.children);
      }
    }

    indexConnectionNodes(roots);
    return byConnection;
  });

  const allItems = computed((): QuickOpenItem[] => {
    const items: QuickOpenItem[] = [];
    // A narrowed scope hides unselected connections and everything beneath them,
    // keeping local tree entries in sync with the remote search pool.
    const connections = connectionStore.connections.filter((conn) => quickOpenScopeIncludes(conn.id));

    // Add connections
    for (const conn of connections) {
      items.push({
        id: `conn-${conn.id}`,
        type: "connection",
        label: conn.name,
        connectionId: conn.id,
        connectionName: conn.name,
        searchText: `${conn.name}`,
      });
    }

    // Standalone plugin workbenches sit right after connections so they stay
    // reachable in the no-query list before the (much longer) tree items.
    items.push(...pluginWorkbenchItems.value);

    const databaseTreeNodes = databaseTreeNodesByConnection.value;
    for (const conn of connections) {
      const nodes = databaseTreeNodes.get(conn.id);
      if (nodes?.length) processDatabaseTreeNodes(nodes, conn, items);
    }

    return items;
  });

  const searchableMetadataItems = computed<QuickOpenItem[]>(() => {
    const live = allItems.value;
    const persisted = persistedMetadataItems.value;
    const result: QuickOpenItem[] = [];
    const seen = new Set<string>();
    const liveTypesByConnection = new Map<string, Set<string>>();
    for (let index = 0; index < live.length; index++) {
      const item = live[index]!;
      const key = quickOpenItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(item);
      if (item.connectionId && isPersistedQuickOpenResultType(item.type)) {
        let types = liveTypesByConnection.get(item.connectionId);
        if (!types) {
          types = new Set<string>();
          liveTypesByConnection.set(item.connectionId, types);
        }
        types.add(item.type);
      }
    }
    const scopeActive = isQuickOpenScopeActive();
    for (let index = 0; index < persisted.length; index++) {
      const item = persisted[index]!;
      if (scopeActive && item.connectionId && !quickOpenScopeIncludes(item.connectionId)) continue;
      // Persisted snapshots are already deduplicated on load. Skip key hashing
      // unless a live tree node of the same (connectionId, type) can shadow it.
      if (item.connectionId && liveTypesByConnection.get(item.connectionId)?.has(item.type)) {
        const key = quickOpenItemKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      result.push(item);
    }
    return result;
  });

  const databaseScopes = computed(() => {
    if (quickOpenScopeIds.value.length !== 1) return [];
    const connectionId = quickOpenScopeIds.value[0];
    return searchableMetadataItems.value.filter((item) => item.type === "database" && item.connectionId === connectionId && item.database);
  });
  const databaseScope = computed(() => databaseScopes.value.find((item) => item.id === databaseScopeId.value));

  const canSearchProcedureSource = computed(() => {
    const scope = databaseScope.value;
    if (!scope?.database || scope.catalog || !enabledSearchItemTypes.value.routine || !connectionStore.connectedIds.has(scope.connectionId)) return false;
    const conn = connectionStore.getConfig(scope.connectionId);
    return supportsSqlServerSourceSearch(conn?.db_type, conn?.driver_profile);
  });

  // 切换范围或断开连接后，原库的 SQL 片段不能被当成普通关键词发给其他数据库。
  watch(
    [canSearchProcedureSource, databaseScopeId],
    () => {
      procedureSourceMode.value = false;
    },
    { flush: "sync" },
  );
  watch(
    procedureSourceMode,
    () => {
      searchQuery.value = "";
      procedureSourceError.value = null;
    },
    { flush: "sync" },
  );

  function matchesDatabaseScope(item: Pick<QuickOpenItem, "connectionId" | "database" | "catalog"> & { type?: QuickOpenItem["type"] }): boolean {
    const scope = databaseScope.value;
    if (!scope || !item.connectionId) return true;
    if (scope.connectionId !== item.connectionId) return false;
    if (item.type === "sql_library_file" && !item.database) return !item.catalog || item.catalog === scope.catalog;
    return scope.database === item.database && scope.catalog === item.catalog;
  }

  // Update the local inverted index only when stable local sources change —
  // never when ephemeral remote search results arrive or clear on keystrokes.
  let previousQuickSearchIndex: QuickSearchIndex<QuickOpenItem> | undefined;
  const localQuickSearchIndex = computed(() => {
    const results = [...searchableMetadataItems.value, ...sqlLibraryAllItems.value, ...sqlFileItems.value, ...(extraItems?.value ?? [])];
    previousQuickSearchIndex = updateQuickSearchIndex(previousQuickSearchIndex, results, quickOpenItemKey);
    return previousQuickSearchIndex;
  });

  function processDatabaseTreeNodes(nodes: any[], conn: ConnectionConfig, results: QuickOpenItem[], ownerType?: string, ownerCatalog?: string): void {
    for (const node of nodes) {
      const catalog = node.type === "doris-catalog" && isInternalDorisCatalog(node.catalogType, node.catalog) ? undefined : (node.catalog ?? ownerCatalog);
      const items = {
        push(item: QuickOpenItem) {
          const schema = item.database ? connectionObjectTreeNodeSchema(conn, item.database, item.schema) : item.schema;
          results.push({
            ...item,
            catalog,
            schema,
            schemaNamespace: databaseIsSearchSchema(conn) ? item.database : undefined,
            id: JSON.stringify([item.type, conn.id, catalog ?? "", item.database ?? "", schema ?? "", item.tableName ?? item.objectName ?? "", item.columnName ?? null, item.signature ?? null]),
            description: catalog ? `${catalog} / ${item.description || ""}` : item.description,
            searchText: catalog ? `${catalog} ${item.searchText}` : item.searchText,
          });
        },
      };
      // Column nodes (including persisted nodes) do not carry the owner's type.
      // Keep it across metadata groups, resetting at database/schema boundaries.
      const inheritedType = node.type === "view" ? "VIEW" : node.type === "materialized_view" ? "MATERIALIZED_VIEW" : node.type === "table" ? "TABLE" : node.type === "database" || node.type === "schema" ? undefined : ownerType;
      // Skip certain node types
      if (node.type === "group" || node.type === "linked-server-root") {
        if (node.children) {
          processDatabaseTreeNodes(node.children, conn, results, inheritedType, catalog);
        }
        continue;
      }

      // Database nodes
      if (node.type === "database" && node.database) {
        items.push({
          id: `db-${conn.id}-${node.database}`,
          type: "database",
          label: node.label || node.database,
          description: conn.name,
          connectionId: conn.id,
          database: node.database,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database}`,
        });
      }

      // Schema nodes are navigable results and also contain database objects.
      if (node.type === "schema" && node.database && node.schema) {
        items.push({
          id: `schema-${conn.id}-${node.database}-${node.schema}`,
          type: "schema",
          label: node.label || node.schema,
          description: `${conn.name} / ${node.database}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema}`,
        });
        if (node.children) processDatabaseTreeNodes(node.children, conn, results, inheritedType, catalog);
        continue;
      }

      // Table nodes
      if (node.type === "table" && node.database && node.label) {
        items.push({
          id: `table-${conn.id}-${node.database}-${node.schema || ""}-${node.label}`,
          type: "table",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          tableName: node.label,
          tableType: "TABLE",
          tableComment: node.comment || undefined,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${node.label} ${node.comment || ""}`,
        });
      }

      // Cached column nodes are searchable immediately and retain enough context
      // to jump directly to the owning table structure.
      if (node.type === "column" && node.database && node.tableName) {
        const meta = node.meta as { name?: string; data_type?: string; comment?: string | null } | undefined;
        const columnName = meta?.name || node.objectName || String(node.label || "").split(" (")[0];
        if (columnName) {
          const comment = meta?.comment || undefined;
          items.push({
            id: `column-${conn.id}-${node.database}-${node.schema || ""}-${node.tableName}-${columnName}`,
            type: "column",
            label: columnName,
            description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""} / ${node.tableName}${meta?.data_type ? ` · ${meta.data_type}` : ""}${comment ? ` · ${comment}` : ""}`,
            connectionId: conn.id,
            database: node.database,
            schema: node.schema,
            tableName: node.tableName,
            columnName,
            columnComment: comment,
            tableType: node.tableType || inheritedType || "TABLE",
            connectionName: conn.name,
            searchText: `${conn.name} ${node.database} ${node.schema || ""} ${node.tableName} ${columnName} ${comment || ""}`,
          });
        }
      }

      // View nodes
      if (node.type === "view" && node.database && node.label) {
        items.push({
          id: `view-${conn.id}-${node.database}-${node.schema || ""}-${node.label}`,
          type: "view",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          tableType: "VIEW",
          tableComment: node.comment || undefined,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${node.label} ${node.comment || ""}`,
        });
      }

      // Materialized view nodes
      if (node.type === "materialized_view" && node.database && node.label) {
        items.push({
          id: `mview-${conn.id}-${node.database}-${node.schema || ""}-${node.label}`,
          type: "materialized_view",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          tableType: "MATERIALIZED_VIEW",
          tableComment: node.comment || undefined,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${node.label} ${node.comment || ""}`,
        });
      }

      // Procedure nodes
      if (node.type === "procedure" && node.database && node.label) {
        items.push({
          id: `proc-${conn.id}-${node.database}-${node.schema || ""}-${routineIdentity(node)}`,
          type: "procedure",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          signature: node.signature,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${routineIdentity(node)}`,
        });
      }

      // Function nodes
      if (node.type === "function" && node.database && node.label) {
        items.push({
          id: `func-${conn.id}-${node.database}-${node.schema || ""}-${routineIdentity(node)}`,
          type: "function",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          signature: node.signature,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${routineIdentity(node)}`,
        });
      }

      // Sequence nodes
      if (node.type === "sequence" && node.database && node.label) {
        items.push({
          id: `seq-${conn.id}-${node.database}-${node.schema || ""}-${node.label}`,
          type: "sequence",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${node.label}`,
        });
      }

      // Package nodes
      if (node.type === "package" && node.database && node.label) {
        items.push({
          id: `pkg-${conn.id}-${node.database}-${node.schema || ""}-${routineIdentity(node)}`,
          type: "package",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          signature: node.signature,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${routineIdentity(node)}`,
        });
      }

      // Package-body nodes
      if (node.type === "package-body" && node.database && node.label) {
        items.push({
          id: `pkgbody-${conn.id}-${node.database}-${node.schema || ""}-${routineIdentity(node)}`,
          type: "package-body",
          label: node.label,
          description: `${conn.name} / ${node.database}${node.schema ? " / " + node.schema : ""}`,
          connectionId: conn.id,
          database: node.database,
          schema: node.schema,
          objectName: node.label,
          signature: node.signature,
          connectionName: conn.name,
          searchText: `${conn.name} ${node.database} ${node.schema || ""} ${routineIdentity(node)}`,
        });
      }

      // Process children recursively
      if (node.children) {
        processDatabaseTreeNodes(node.children, conn, results, inheritedType, catalog);
      }
    }
  }

  const liveMetadataItemsForPersistence = computed<QuickOpenItem[]>(() => {
    const items: QuickOpenItem[] = [];
    const databaseTreeNodes = databaseTreeNodesByConnection.value;
    for (const conn of connectionStore.connections) {
      const nodes = databaseTreeNodes.get(conn.id);
      if (nodes?.length) processDatabaseTreeNodes(nodes, conn, items);
    }
    return items;
  });

  function quickOpenItemKey(item: QuickOpenItem): string {
    if (item.type === "setting") return `setting\u001f${item.settingId ?? item.id}`;
    if (item.type === "plugin_command" || item.type === "plugin_workbench") return `plugin\u001f${item.id}`;
    if (item.type === "sql_file" && item.filePath) return `file\u001f${item.filePath}`;
    if (item.type === "sql_library_file") return `library-file\u001f${item.sqlFileId ?? item.id}`;
    if (item.type === "column") {
      return `column\u001f${item.connectionId}\u001f${item.catalog ?? ""}\u001f${item.database ?? ""}\u001f${item.schema ?? ""}\u001f${item.tableName ?? ""}\u001f${item.columnName ?? item.label}`;
    }
    if (item.type === "table" || item.type === "view" || item.type === "materialized_view") {
      return `relation\u001f${item.connectionId}\u001f${item.catalog ?? ""}\u001f${item.database ?? ""}\u001f${item.schema ?? ""}\u001f${item.tableName ?? item.objectName ?? item.label}`;
    }
    return `item\u001f${item.type}\u001f${item.connectionId}\u001f${item.catalog ?? ""}\u001f${item.database ?? ""}\u001f${item.schema ?? ""}\u001f${item.objectName ?? item.label}\u001f${item.signature ?? ""}`;
  }

  function routineIdentity(node: { label: string; signature?: string }): string {
    return `${node.label}${node.signature ? `(${node.signature})` : ""}`;
  }

  function databaseIsSearchSchema(conn: ConnectionConfig): boolean {
    return connectionIsDorisFamilyCatalogCapable(conn) || ["mysql", "sqlite", "manticoresearch", "goldendb", "clickhouse", "tdengine"].includes(effectiveDatabaseTypeForConnection(conn) || "");
  }

  function persistedMetadataConnectionSignatureFor(connections: readonly ConnectionConfig[]): string {
    return connections
      .map((conn) => `${conn.id}:${quickOpenMetadataConnectionFingerprint(conn)}`)
      .sort()
      .join("\n");
  }

  function mergePersistedMetadataItems(items: readonly QuickOpenItem[]): QuickOpenItem[] {
    const merged = new Map<string, QuickOpenItem>();
    for (const item of items) {
      const key = quickOpenItemKey(item);
      merged.set(key, item);
    }
    return [...merged.values()];
  }

  async function waitForPersistedMetadataWrites(): Promise<void> {
    const pendingWrites = [...persistedMetadataWriteQueues.values()];
    if (pendingWrites.length > 0) await Promise.allSettled(pendingWrites);
  }

  async function loadPersistedQuickOpenMetadata(): Promise<void> {
    if (persistedMetadataDisposed) return;
    const configs = [...connectionStore.connections];
    const signature = persistedMetadataConnectionSignatureFor(configs);
    if (persistedMetadataConnectionSignature === signature && !persistedMetadataLoadPromise) return;
    if (persistedMetadataLoadPromise) return persistedMetadataLoadPromise;
    const generation = ++persistedMetadataLoadGeneration;
    const loading = (async () => {
      await waitForPersistedMetadataWrites();
      if (persistedMetadataDisposed || generation !== persistedMetadataLoadGeneration) return;
      const configById = new Map(configs.map((conn) => [conn.id, conn]));
      const loadedItems: QuickOpenItem[] = [];
      const tableScopes = typeof connectionStore.loadSidebarTableSearchIndexScopes === "function" ? await connectionStore.loadSidebarTableSearchIndexScopes((scope) => configById.has(scope.connectionId)).catch(() => []) : [];

      // A complete sidebar table index is the best available offline source for
      // tables and views. Stale entries are retained as last-known metadata;
      // opening the result still revalidates the live object. It is intentionally
      // read without ensureConnected().
      for (const { scope, entries } of tableScopes) {
        const conn = configById.get(scope.connectionId);
        if (!conn) continue;
        const database = scope.database;
        const databaseItem = cachedQuickOpenItem({ type: "database", label: database, connectionId: conn.id, database, catalog: scope.catalog }, conn);
        if (databaseItem) loadedItems.push(databaseItem);
        if (scope.schema) {
          const schemaItem = cachedQuickOpenItem({ type: "schema", label: scope.schema, connectionId: conn.id, database, schema: scope.schema, catalog: scope.catalog }, conn);
          if (schemaItem) loadedItems.push(schemaItem);
        }
        for (const entry of entries) {
          const type = cachedTableType(entry.table_type);
          const item = cachedQuickOpenItem(
            {
              type,
              label: entry.name,
              connectionId: conn.id,
              database,
              schema: scope.schema,
              catalog: scope.catalog,
              ...(type === "table" ? { tableName: entry.name } : { objectName: entry.name }),
              tableType: entry.table_type,
              ...(entry.comment == null ? {} : { tableComment: entry.comment }),
            },
            conn,
          );
          if (item) loadedItems.push(item);
        }
      }

      const loadSchemaCache = optionalQuickOpenCacheApiMethod("loadSchemaCache");
      if (loadSchemaCache) {
        await Promise.all(
          configs.map(async (conn) => {
            try {
              const decoded = decodeQuickOpenMetadataCache(await loadSchemaCache(quickOpenMetadataCacheKey(conn.id)));
              if (!decoded || decoded.connectionId !== conn.id || decoded.connectionFingerprint !== quickOpenMetadataConnectionFingerprint(conn)) return;
              for (const item of decoded.items) {
                const cached = cachedQuickOpenItem(item, conn);
                if (cached) loadedItems.push(cached);
              }
            } catch {
              // A missing or unreadable offline cache must not affect Quick Open.
            }
          }),
        );
      }

      if (persistedMetadataDisposed || generation !== persistedMetadataLoadGeneration || persistedMetadataConnectionSignatureFor([...connectionStore.connections]) !== signature) return;
      persistedMetadataItems.value = mergePersistedMetadataItems(loadedItems);
      persistedMetadataConnectionSignature = signature;
    })();
    persistedMetadataLoadPromise = loading;
    try {
      await loading;
    } finally {
      if (persistedMetadataLoadPromise === loading) persistedMetadataLoadPromise = null;
      const currentSignature = persistedMetadataConnectionSignatureFor([...connectionStore.connections]);
      if (!persistedMetadataDisposed && currentSignature !== signature && options.enabled?.value !== false) void loadPersistedQuickOpenMetadata();
    }
  }

  function persistedItemMatchesMetadataScope(item: PersistedQuickOpenItem, scope: MetadataIndexScope): boolean {
    if (item.database !== scope.database || (item.catalog ?? "") !== (scope.catalog ?? "")) return false;
    return scope.schema === undefined || (item.schema ?? "") === scope.schema;
  }

  async function persistLiveQuickOpenMetadata(
    items: readonly QuickOpenItem[],
    options: { replaceConnectionId?: string; replaceScopes?: readonly MetadataIndexScope[]; throwOnError?: boolean; status?: MetadataBuildStatus; previousStatus?: QuickOpenIndexStatus; isCancelled?: () => boolean; onPersistedStatus?: (status: QuickOpenIndexStatus) => void } = {},
  ): Promise<void> {
    if (persistedMetadataDisposed || options.isCancelled?.()) return;
    const loadSchemaCache = optionalQuickOpenCacheApiMethod("loadSchemaCache");
    const saveSchemaCache = optionalQuickOpenCacheApiMethod("saveSchemaCache");
    if (!saveSchemaCache) return;
    const deleteSchemaCachePrefix = optionalQuickOpenCacheApiMethod("deleteSchemaCachePrefix");
    const byConnection = new Map<string, QuickOpenItem[]>();
    for (const item of items) {
      if (!item.connectionId || !isPersistedQuickOpenResultType(item.type)) continue;
      const connectionItems = byConnection.get(item.connectionId) ?? [];
      connectionItems.push(item);
      byConnection.set(item.connectionId, connectionItems);
    }
    if (byConnection.size === 0 && options.replaceConnectionId) byConnection.set(options.replaceConnectionId, []);
    if (byConnection.size === 0) return;
    await loadPersistedQuickOpenMetadata();
    if (persistedMetadataDisposed || options.isCancelled?.()) return;
    await Promise.all(
      [...byConnection.entries()].map(async ([connectionId, liveItems]) => {
        const conn = typeof connectionStore.getConfig === "function" ? connectionStore.getConfig(connectionId) : connectionStore.connections.find((candidate) => candidate.id === connectionId);
        if (!conn) return;
        const connectionFingerprint = quickOpenMetadataConnectionFingerprint(conn);
        const cacheGeneration = quickOpenMetadataCacheGeneration(connectionId);
        const snapshots = liveItems.flatMap((item) => {
          const snapshot = persistedQuickOpenSnapshot(item);
          return snapshot ? [snapshot] : [];
        });
        if (snapshots.length === 0 && options.replaceConnectionId !== connectionId && !options.replaceScopes?.some((scope) => scope.database === conn.database)) return;
        const cacheKey = quickOpenMetadataCacheKey(connectionId);
        const statusKey = quickOpenMetadataStatusKey(connectionId);
        const previous = persistedMetadataWriteQueues.get(cacheKey) ?? Promise.resolve();
        const pending = previous
          .catch(() => undefined)
          .then(async () => {
            if (persistedMetadataDisposed || options.isCancelled?.() || quickOpenMetadataCacheGeneration(connectionId) !== cacheGeneration) return;
            const current = typeof connectionStore.getConfig === "function" ? connectionStore.getConfig(connectionId) : connectionStore.connections.find((candidate) => candidate.id === connectionId);
            if (!current || quickOpenMetadataConnectionFingerprint(current) !== connectionFingerprint) return;
            const lastWrite = persistedMetadataWriteSignatures.get(cacheKey);
            const sameCache = lastWrite?.generation === cacheGeneration && lastWrite.connectionFingerprint === connectionFingerprint;
            let status = options.status ?? (sameCache ? lastWrite.status : {});
            if (!options.status && !sameCache && loadSchemaCache) {
              // A passive update must preserve a previous explicit build, including after restart.
              let storedStatus: unknown = null;
              try {
                storedStatus = await loadSchemaCache(statusKey);
              } catch {
                storedStatus = null;
              }
              if (storedStatus == null) storedStatus = await loadSchemaCache(cacheKey);
              const parsedStatus = quickOpenIndexStatus(connectionId, storedStatus, Date.now(), connectionFingerprint);
              if (parsedStatus.state === "ready" || parsedStatus.state === "partial") {
                status = {
                  state: parsedStatus.state,
                  ...(parsedStatus.error ? { error: parsedStatus.error } : {}),
                  ...(parsedStatus.truncated ? { truncated: true } : {}),
                  ...(typeof parsedStatus.maxItems === "number" ? { maxItems: parsedStatus.maxItems } : {}),
                };
              }
              if (persistedMetadataDisposed || options.isCancelled?.() || quickOpenMetadataCacheGeneration(connectionId) !== cacheGeneration) return;
            }
            const previousPersistedSnapshots: PersistedQuickOpenItem[] = [];
            for (const item of persistedMetadataItems.value) {
              if (item.connectionId !== connectionId) continue;
              const snapshot = persistedQuickOpenSnapshot(item);
              if (snapshot) previousPersistedSnapshots.push(snapshot);
            }
            const mergedByKey = new Map<string, PersistedQuickOpenItem>();
            if (options.replaceConnectionId !== connectionId) {
              const replaceScopes = options.replaceScopes ?? [];
              for (const snapshot of previousPersistedSnapshots) {
                if (replaceScopes.some((scope) => persistedItemMatchesMetadataScope(snapshot, scope))) continue;
                mergedByKey.set(persistedQuickOpenItemKey(snapshot), snapshot);
              }
            }
            for (const snapshot of snapshots) mergedByKey.set(persistedQuickOpenItemKey(snapshot), snapshot);
            const merged = [...mergedByKey.values()];
            const writeSignature = computePersistedSnapshotHash(connectionFingerprint, merged, status);
            if (persistedMetadataDisposed || options.isCancelled?.() || quickOpenMetadataCacheGeneration(connectionId) !== cacheGeneration) return;
            if (sameCache && lastWrite.signature === writeSignature) {
              if (options.onPersistedStatus && status.state) {
                const existing = metadataIndexStatuses.value[connectionId];
                options.onPersistedStatus({
                  connectionId,
                  state: status.state,
                  itemCount: merged.length,
                  capturedAt: existing?.capturedAt ?? new Date().toISOString(),
                  ...(status.error ? { error: status.error } : {}),
                  ...(status.truncated ? { truncated: true } : {}),
                  ...(typeof status.maxItems === "number" ? { maxItems: status.maxItems } : {}),
                });
              }
              return;
            }
            const nowMs = Date.now();
            let statusWrite: Promise<unknown> | null = null;
            if (status.state) {
              try {
                statusWrite = Promise.resolve(saveSchemaCache(statusKey, encodeQuickOpenMetadataStatusCache(connectionId, connectionFingerprint, merged.length, nowMs, status))).catch(() => undefined);
              } catch {
                statusWrite = null;
              }
            }
            try {
              await saveSchemaCache(cacheKey, encodeQuickOpenMetadataCache(connectionId, connectionFingerprint, merged, nowMs, status));
              if (statusWrite) await statusWrite;
            } catch (error) {
              if (statusWrite) await statusWrite;
              if (status.state && deleteSchemaCachePrefix) {
                try {
                  await deleteSchemaCachePrefix(statusKey);
                } catch {
                  // Best-effort rollback.
                }
              }
              throw error;
            }
            const cleanupCacheKeys = async (): Promise<void> => {
              if (!deleteSchemaCachePrefix) return;
              try {
                await deleteSchemaCachePrefix(cacheKey);
              } catch {
                // Best-effort cleanup.
              }
              try {
                await deleteSchemaCachePrefix(statusKey);
              } catch {
                // Best-effort cleanup.
              }
            };
            if (quickOpenMetadataCacheGeneration(connectionId) !== cacheGeneration) {
              await cleanupCacheKeys();
              return;
            }
            if (options.isCancelled?.()) {
              // Roll back the cancelled disk write so on-disk cache and status stay aligned with the restored UI status.
              const prevStatus = options.previousStatus;
              const prevBuildStatus: MetadataBuildStatus | null =
                prevStatus && (prevStatus.state === "ready" || prevStatus.state === "partial")
                  ? {
                      state: prevStatus.state,
                      ...(prevStatus.error ? { error: prevStatus.error } : {}),
                      ...(prevStatus.truncated ? { truncated: true } : {}),
                      ...(typeof prevStatus.maxItems === "number" ? { maxItems: prevStatus.maxItems } : {}),
                    }
                  : sameCache && lastWrite.status.state
                    ? lastWrite.status
                    : null;
              if (prevBuildStatus) {
                const parsedCapturedAt = prevStatus?.capturedAt ? Date.parse(prevStatus.capturedAt) : Number.NaN;
                const prevNowMs = Number.isFinite(parsedCapturedAt) ? parsedCapturedAt : Date.now();
                try {
                  await saveSchemaCache(statusKey, encodeQuickOpenMetadataStatusCache(connectionId, connectionFingerprint, previousPersistedSnapshots.length, prevNowMs, prevBuildStatus));
                } catch {
                  // Best-effort rollback.
                }
                try {
                  await saveSchemaCache(cacheKey, encodeQuickOpenMetadataCache(connectionId, connectionFingerprint, previousPersistedSnapshots, prevNowMs, prevBuildStatus));
                } catch {
                  // Best-effort rollback.
                }
              } else if (previousPersistedSnapshots.length > 0) {
                if (deleteSchemaCachePrefix) {
                  try {
                    await deleteSchemaCachePrefix(statusKey);
                  } catch {
                    // Best-effort rollback.
                  }
                }
                try {
                  await saveSchemaCache(cacheKey, encodeQuickOpenMetadataCache(connectionId, connectionFingerprint, previousPersistedSnapshots));
                } catch {
                  // Best-effort rollback.
                }
              } else {
                await cleanupCacheKeys();
              }
              if (quickOpenMetadataCacheGeneration(connectionId) !== cacheGeneration) {
                await cleanupCacheKeys();
              }
              return;
            }
            if (persistedMetadataDisposed) return;
            const latest = typeof connectionStore.getConfig === "function" ? connectionStore.getConfig(connectionId) : connectionStore.connections.find((candidate) => candidate.id === connectionId);
            if (!latest || quickOpenMetadataConnectionFingerprint(latest) !== connectionFingerprint) return;
            persistedMetadataWriteSignatures.set(cacheKey, { generation: cacheGeneration, connectionFingerprint, signature: writeSignature, status });
            const cachedItems: QuickOpenItem[] = [];
            for (let index = 0; index < merged.length; index++) {
              const cached = cachedQuickOpenItem(merged[index]!, latest);
              if (cached) cachedItems.push(cached);
            }
            persistedMetadataItems.value = [...persistedMetadataItems.value.filter((item) => item.connectionId !== connectionId), ...cachedItems];
            if (options.onPersistedStatus && status.state) {
              options.onPersistedStatus({
                connectionId,
                state: status.state,
                itemCount: merged.length,
                capturedAt: new Date(nowMs).toISOString(),
                ...(status.error ? { error: status.error } : {}),
                ...(status.truncated ? { truncated: true } : {}),
                ...(typeof status.maxItems === "number" ? { maxItems: status.maxItems } : {}),
              });
            }
          });
        persistedMetadataWriteQueues.set(cacheKey, pending);
        try {
          await pending;
        } catch (error) {
          if (options.throwOnError) throw error;
          // Persistence is best-effort; live tree results remain available.
        } finally {
          if (persistedMetadataWriteQueues.get(cacheKey) === pending) persistedMetadataWriteQueues.delete(cacheKey);
        }
      }),
    );
  }

  async function refreshMetadataIndexStatuses(): Promise<void> {
    const generation = ++metadataIndexStatusGeneration;
    const loadSchemaCache = optionalQuickOpenCacheApiMethod("loadSchemaCache");
    if (!loadSchemaCache) return;
    const statuses: Record<string, QuickOpenIndexStatus> = {};
    await Promise.all(
      connectionStore.connections.map(async (connection) => {
        if (metadataIndexBuildingConnections.has(connection.id) && metadataIndexStatuses.value[connection.id]?.state === "building") {
          statuses[connection.id] = metadataIndexStatuses.value[connection.id]!;
          return;
        }
        try {
          const expectedFingerprint = quickOpenMetadataConnectionFingerprint(connection);
          let lightStatus: unknown = null;
          try {
            lightStatus = await loadSchemaCache(quickOpenMetadataStatusKey(connection.id));
          } catch {
            lightStatus = null;
          }
          const payload = lightStatus ?? (await loadSchemaCache(quickOpenMetadataCacheKey(connection.id)));
          statuses[connection.id] = quickOpenIndexStatus(connection.id, payload, Date.now(), expectedFingerprint);
        } catch (error) {
          statuses[connection.id] = { connectionId: connection.id, state: "failed", itemCount: 0, error: String(error) };
        }
      }),
    );
    if (generation === metadataIndexStatusGeneration) metadataIndexStatuses.value = statuses;
  }

  class MetadataIndexBuildCancelled extends Error {
    constructor() {
      super("Metadata index build cancelled");
      this.name = "MetadataIndexBuildCancelled";
    }
  }

  interface MetadataIndexScope {
    database: string;
    catalog?: string;
    schema?: string;
  }

  interface MetadataIndexBuildResult {
    items: QuickOpenItem[];
    failedScopes: MetadataIndexScope[];
    incompleteScopes: MetadataIndexScope[];
    coveredScopes: MetadataIndexScope[];
    incomplete: boolean;
    truncated: boolean;
    maxItems: number;
  }

  const metadataIndexScopeLabel = (scope: MetadataIndexScope): string => [scope.catalog, scope.database, scope.schema].filter(Boolean).join(" / ");

  async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    let nextIndex = 0;
    const run = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await worker(items[index]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => run()));
    return results;
  }

  async function loadMetadataIndexTables(connection: ConnectionConfig, scope: MetadataIndexScope, assertCurrent: () => void): Promise<{ tables: SqlCompletionTable[]; complete: boolean }> {
    const { database, catalog, schema } = scope;
    const querySchema = catalog ? databaseObjectTreeQuerySchema(effectiveDatabaseTypeForConnection(connection), database, schema) : connectionObjectTreeQuerySchema(connection, database, schema);
    const tables: SqlCompletionTable[] = [];
    const seen = new Set<string>();
    for (let offset = 0; ;) {
      assertCurrent();
      const page = await api.listTables(connection.id, database, querySchema, undefined, METADATA_INDEX_TABLE_PAGE_SIZE, offset, undefined, catalog);
      assertCurrent();
      for (const table of page) {
        const tableSchema = table.schema ?? schema;
        const identity = JSON.stringify([tableSchema, table.name]);
        // A repeated row can indicate an unstable listing or a driver ignoring the offset.
        if (seen.has(identity)) return { tables, complete: false };
        seen.add(identity);
        tables.push({ name: table.name, schema: tableSchema, catalog, type: sqlObjectNavigationTypeFromTableType(table.table_type), comment: table.comment });
      }
      if (page.length < METADATA_INDEX_TABLE_PAGE_SIZE) return { tables, complete: true };
      offset += page.length;
    }
  }

  async function loadAllMetadataIndexObjects(connection: ConnectionConfig, assertCurrent: () => void, buildOptions: { maxItems: number; includeColumns: boolean; onProgress?: (progress: QuickOpenIndexProgress) => void }): Promise<MetadataIndexBuildResult> {
    const items = new Map<string, QuickOpenItem>();
    const scopes = new Map<string, { database: string; catalog?: string }>();
    const { maxItems, includeColumns, onProgress } = buildOptions;
    let incomplete = false;
    let truncated = false;
    let scannedTables = 0;
    let totalTables = 0;
    let lastProgressAt = 0;
    const emitProgress = (currentScope?: string, force = false): void => {
      if (!onProgress) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 120) return;
      lastProgressAt = now;
      onProgress({ scannedTables, totalTables, collectedItems: items.size, ...(currentScope ? { currentScope } : {}) });
    };
    const addScope = (database: string, catalog?: string): void => {
      if (!database) return;
      scopes.set(JSON.stringify([catalog ?? "", database]), { database, catalog });
    };

    const treeScopes = new Map<string, { database: string; catalog?: string }>();
    collectConnectionDatabases(connectionStore.treeNodes, connection.id, treeScopes);
    for (const scope of treeScopes.values()) addScope(scope.database, scope.catalog);
    if (connectionIsDorisFamilyCatalogCapable(connection) && typeof api.listDorisCatalogs === "function" && typeof api.listDorisCatalogDatabases === "function") {
      try {
        const catalogs = await api.listDorisCatalogs(connection.id);
        for (const catalog of catalogs) {
          const databases = await api.listDorisCatalogDatabases(connection.id, catalog.name);
          for (const database of databases) addScope(database.name, catalog.name);
        }
      } catch {
        // Keep tree/configured database scopes when catalog discovery is unavailable,
        // but preserve the old cache for scopes that could not be confirmed.
        incomplete = true;
      }
    }
    if (typeof connectionStore.listCompletionDatabases === "function") {
      try {
        for (const database of await connectionStore.listCompletionDatabases(connection.id)) addScope(database);
      } catch {
        // Keep configured/tree-discovered scopes when database discovery is unavailable,
        // but do not treat the resulting snapshot as complete.
        incomplete = true;
      }
    }
    if (connection.database?.trim()) addScope(connection.database.trim());
    for (const database of connection.visible_databases ?? []) if (database.trim()) addScope(database.trim());
    for (const database of connection.attached_databases ?? []) if (database.name.trim()) addScope(database.name.trim());
    if (scopes.size === 0) {
      const fallback = resolveDefaultDatabase(connection, []);
      if (fallback) addScope(fallback);
    }

    const addItem = (item: QuickOpenItem): boolean => {
      const key = quickOpenItemKey(item);
      if (items.has(key)) {
        items.set(key, item);
        return true;
      }
      if (items.size >= maxItems) {
        truncated = true;
        return false;
      }
      items.set(key, item);
      return true;
    };
    const createDatabaseItem = (database: string, catalog?: string): QuickOpenItem => ({
      id: JSON.stringify(["database", connection.id, catalog ?? "", database]),
      type: "database",
      label: database,
      description: [connection.name, catalog].filter(Boolean).join(" / "),
      connectionId: connection.id,
      database,
      ...(catalog ? { catalog } : {}),
      connectionName: connection.name,
      schemaNamespace: databaseIsSearchSchema(connection) ? database : undefined,
      searchText: [connection.name, catalog, database].filter(Boolean).join(" "),
      source: "remote",
    });
    const createSchemaItem = (database: string, schema: string, catalog?: string): QuickOpenItem => ({
      id: JSON.stringify(["schema", connection.id, catalog ?? "", database, schema]),
      type: "schema",
      label: schema,
      description: [connection.name, catalog, database].filter(Boolean).join(" / "),
      connectionId: connection.id,
      database,
      schema,
      ...(catalog ? { catalog } : {}),
      connectionName: connection.name,
      searchText: [connection.name, catalog, database, schema].filter(Boolean).join(" "),
      source: "remote",
    });
    const createColumnItem = (table: SqlCompletionTable, column: SqlCompletionColumn, database: string, catalog?: string): QuickOpenItem => {
      const schema = connectionObjectTreeNodeSchema(connection, database, column.schema ?? table.schema);
      const tableType = table.type === "view" ? "VIEW" : table.type === "materialized_view" ? "MATERIALIZED_VIEW" : "TABLE";
      return {
        id: JSON.stringify(["column", connection.id, catalog ?? "", database, schema ?? "", table.name, column.name]),
        type: "column",
        label: column.name,
        description: [connection.name, catalog, database, schema, table.name, column.dataType].filter(Boolean).join(" / "),
        connectionId: connection.id,
        database,
        schema,
        ...(catalog ? { catalog } : {}),
        tableName: table.name,
        columnName: column.name,
        columnComment: column.comment ?? undefined,
        tableComment: table.comment ?? undefined,
        tableType,
        connectionName: connection.name,
        searchText: [connection.name, catalog, database, schema, table.name, column.name, column.comment].filter(Boolean).join(" "),
        source: "remote",
      };
    };
    const createRoutineItem = (object: SqlCompletionObject, database: string, schema?: string, catalog?: string): QuickOpenItem | null => {
      if (!["procedure", "function", "sequence", "package"].includes(object.type)) return null;
      const type = object.type as "procedure" | "function" | "sequence" | "package";
      return {
        id: JSON.stringify([type, connection.id, catalog ?? "", database, schema ?? "", object.name, object.signature ?? null]),
        type,
        label: object.name,
        description: [connection.name, database, schema].filter(Boolean).join(" / "),
        connectionId: connection.id,
        database,
        ...(catalog ? { catalog } : {}),
        ...(schema ? { schema } : {}),
        objectName: object.name,
        signature: object.signature,
        connectionName: connection.name,
        searchText: [connection.name, catalog, database, schema, object.name, object.signature, object.comment].filter(Boolean).join(" "),
        source: "remote",
      };
    };

    const failedScopes: MetadataIndexScope[] = [];
    const incompleteScopes: MetadataIndexScope[] = [];
    const coveredScopes: MetadataIndexScope[] = [];
    interface DiscoveredTableScope {
      tableScope: MetadataIndexScope;
      scopeLabel: string;
      tables: SqlCompletionTable[];
      scopeComplete: boolean;
    }
    const discoveredScopes: DiscoveredTableScope[] = [];

    // Phase 1: discover databases, schemas, tables/views, and routines across all
    // scopes first so every object stays searchable even if column count hits maxItems.
    for (const { database, catalog } of scopes.values()) {
      assertCurrent();
      addItem(createDatabaseItem(database, catalog));
      let schemas: string[] = [];
      try {
        if (!catalog && !databaseIsSearchSchema(connection) && typeof connectionStore.listCompletionSchemas === "function") {
          schemas = await connectionStore.listCompletionSchemas(connection.id, database);
        }
      } catch {
        failedScopes.push({ database, catalog });
        continue;
      }
      for (const schema of schemas) addItem(createSchemaItem(database, schema, catalog));
      const tableScopes: MetadataIndexScope[] = schemas.length > 0 ? schemas.map((schema) => ({ database, schema, catalog })) : [{ database, schema: undefined, catalog }];

      await mapWithConcurrency(tableScopes, METADATA_INDEX_SCOPE_CONCURRENCY, async (tableScope) => {
        try {
          assertCurrent();
          const scopeLabel = metadataIndexScopeLabel(tableScope);
          const { tables, complete } = await loadMetadataIndexTables(connection, tableScope, assertCurrent);
          let scopeComplete = complete;
          totalTables += tables.length;

          for (const table of tables) {
            addItem(remoteTableItem(table, connection, database, catalog));
          }

          if (!catalog) {
            try {
              assertCurrent();
              // The completion endpoint caps results at 1,000 and does not expose a next page.
              const objects = await connectionStore.listCompletionObjects(connection.id, database, "", METADATA_INDEX_ROUTINE_LIMIT, tableScope.schema, undefined, tableScope.schema === undefined, undefined, ["routine"], false, { requireComplete: true });
              if (objects.length >= METADATA_INDEX_ROUTINE_LIMIT) scopeComplete = false;
              for (const object of objects) {
                const item = createRoutineItem(object, database, object.schema ?? tableScope.schema, catalog);
                if (item) addItem(item);
              }
            } catch (error) {
              if (error instanceof MetadataIndexBuildCancelled) throw error;
              scopeComplete = false;
            }
          }
          emitProgress(scopeLabel, true);
          discoveredScopes.push({ tableScope, scopeLabel, tables, scopeComplete });
        } catch (error) {
          if (error instanceof MetadataIndexBuildCancelled) throw error;
          failedScopes.push({ database, catalog, schema: tableScope.schema });
        }
      });
    }

    // Phase 2: collect columns within the remaining per-connection item cap.
    await mapWithConcurrency(discoveredScopes, METADATA_INDEX_SCOPE_CONCURRENCY, async (entry) => {
      const { tableScope, scopeLabel, tables } = entry;
      let { scopeComplete } = entry;
      if (includeColumns && !truncated) {
        await mapWithConcurrency(tables, 4, async (table) => {
          assertCurrent();
          if (truncated || items.size >= maxItems) {
            truncated = true;
            return;
          }
          try {
            const columns = await connectionStore.listCompletionColumns(connection.id, tableScope.database, table.name, table.schema, undefined, tableScope.catalog, { activateConnection: false, requireComplete: true });
            assertCurrent();
            for (const column of columns) {
              if (!addItem(createColumnItem(table, column, tableScope.database, tableScope.catalog))) break;
            }
          } catch (error) {
            if (error instanceof MetadataIndexBuildCancelled) throw error;
            scopeComplete = false;
          } finally {
            scannedTables += 1;
            emitProgress(scopeLabel);
          }
        });
      } else {
        scannedTables += tables.length;
        emitProgress(scopeLabel);
      }
      assertCurrent();
      (scopeComplete ? coveredScopes : incompleteScopes).push(tableScope);
    });
    emitProgress(undefined, true);
    return { items: [...items.values()], failedScopes, incompleteScopes, coveredScopes, incomplete, truncated, maxItems };
  }

  async function rebuildMetadataIndex(connectionId: string): Promise<boolean> {
    const existing = metadataIndexBuilds.get(connectionId);
    if (existing) return existing;
    metadataIndexClearedConnections.delete(connectionId);
    const buildGeneration = (metadataIndexBuildGenerations.get(connectionId) ?? 0) + 1;
    metadataIndexBuildGenerations.set(connectionId, buildGeneration);
    const isCancelled = (): boolean => metadataIndexBuildGenerations.get(connectionId) !== buildGeneration;
    const assertCurrent = (): void => {
      if (isCancelled()) throw new MetadataIndexBuildCancelled();
    };
    metadataIndexStatusGeneration += 1;
    metadataIndexBuildingConnections.add(connectionId);
    const build = (async () => {
      const connection = typeof connectionStore.getConfig === "function" ? connectionStore.getConfig(connectionId) : connectionStore.connections.find((candidate) => candidate.id === connectionId);
      const previousStatus = metadataIndexStatuses.value[connectionId];
      metadataIndexPreviousStatuses.set(connectionId, previousStatus);
      try {
        if (!connection) throw new Error(`Connection not found: ${connectionId}`);
        if (!isQuickOpenMetadataIndexSupported(connection.db_type)) throw new Error(`Metadata indexes are not supported for ${connection.db_type}`);
        const maxItems = getGlobalSearchIndexMaxItems();
        const includeColumns = getGlobalSearchIndexColumns();
        metadataIndexStatuses.value = {
          ...metadataIndexStatuses.value,
          [connectionId]: { connectionId, state: "building", itemCount: previousStatus?.itemCount ?? 0, capturedAt: previousStatus?.capturedAt, progress: { scannedTables: 0, totalTables: 0, collectedItems: 0 } },
        };
        if (typeof connectionStore.invalidateCompletionCache === "function") connectionStore.invalidateCompletionCache(connectionId);
        await connectionStore.ensureConnected(connectionId, { activate: false, passive: true });
        assertCurrent();
        const buildResult = await loadAllMetadataIndexObjects(connection, assertCurrent, {
          maxItems,
          includeColumns,
          onProgress: (progress) => {
            if (metadataIndexBuildGenerations.get(connectionId) !== buildGeneration) return;
            metadataIndexStatuses.value = {
              ...metadataIndexStatuses.value,
              [connectionId]: {
                connectionId,
                state: "building",
                itemCount: progress.collectedItems,
                capturedAt: previousStatus?.capturedAt,
                progress,
              },
            };
          },
        });
        assertCurrent();
        if (buildResult.failedScopes.length > 0 && buildResult.coveredScopes.length === 0 && buildResult.incompleteScopes.length === 0 && !buildResult.incomplete) throw new Error(`Metadata index collection failed for ${buildResult.failedScopes.length} scope(s)`);
        const preserveExistingScopes = buildResult.failedScopes.length > 0 || buildResult.incompleteScopes.length > 0 || buildResult.incomplete;
        const partial = preserveExistingScopes || buildResult.truncated;
        const failedScopeText = buildResult.failedScopes.map(metadataIndexScopeLabel).join(", ");
        const incompleteScopeText = buildResult.incompleteScopes.map(metadataIndexScopeLabel).join(", ");
        const truncatedText = buildResult.truncated ? i18n.global.t("quickOpen.indexLimitReached", { limit: buildResult.maxItems.toLocaleString() }) : "";
        const statusError = [truncatedText, buildResult.incomplete ? "Database discovery was incomplete" : "", failedScopeText ? `Failed scopes: ${failedScopeText}` : "", incompleteScopeText ? `Incomplete scopes: ${incompleteScopeText}` : ""].filter(Boolean).join("; ");
        let persistedStatus: QuickOpenIndexStatus | undefined;
        await persistLiveQuickOpenMetadata(buildResult.items, {
          ...(preserveExistingScopes ? { replaceScopes: buildResult.coveredScopes } : { replaceConnectionId: connectionId }),
          throwOnError: true,
          previousStatus,
          isCancelled,
          status: partial ? { state: "partial", ...(statusError ? { error: statusError } : {}), ...(buildResult.truncated ? { truncated: true, maxItems: buildResult.maxItems } : {}) } : { state: "ready" },
          onPersistedStatus: (status) => {
            persistedStatus = status;
          },
        });
        assertCurrent();
        metadataIndexStatuses.value = {
          ...metadataIndexStatuses.value,
          [connectionId]: partial
            ? {
                connectionId,
                state: "partial",
                itemCount: persistedStatus?.itemCount ?? buildResult.items.length,
                capturedAt: persistedStatus?.capturedAt ?? new Date().toISOString(),
                error: statusError,
                ...(buildResult.truncated ? { truncated: true, maxItems: buildResult.maxItems } : {}),
              }
            : (persistedStatus ?? { connectionId, state: "ready", itemCount: buildResult.items.length, capturedAt: new Date().toISOString() }),
        };
        return true;
      } catch (error) {
        if (error instanceof MetadataIndexBuildCancelled || metadataIndexBuildGenerations.get(connectionId) !== buildGeneration) {
          if (!metadataIndexBuildingConnections.has(connectionId) && metadataIndexStatuses.value[connectionId]?.state === "building") {
            metadataIndexStatuses.value = {
              ...metadataIndexStatuses.value,
              [connectionId]: previousStatus ?? { connectionId, state: "not-built", itemCount: 0 },
            };
          }
          return false;
        }
        // A failed build did not replace the cache. Subsequent live metadata
        // loads continue refreshing the previous snapshot normally.
        metadataIndexStatuses.value = {
          ...metadataIndexStatuses.value,
          [connectionId]: { connectionId, state: "failed", itemCount: previousStatus?.itemCount ?? 0, capturedAt: previousStatus?.capturedAt, error: error instanceof Error ? error.message : String(error) },
        };
        throw error;
      } finally {
        if (metadataIndexBuildGenerations.get(connectionId) === buildGeneration) {
          metadataIndexBuildingConnections.delete(connectionId);
          metadataIndexPreviousStatuses.delete(connectionId);
        }
      }
    })();
    metadataIndexBuilds.set(connectionId, build);
    try {
      return await build;
    } finally {
      if (metadataIndexBuilds.get(connectionId) === build) metadataIndexBuilds.delete(connectionId);
    }
  }

  async function rebuildAllMetadataIndexes(): Promise<boolean> {
    const indexable = connectionStore.connections.filter((connection) => isQuickOpenMetadataIndexSupported(connection.db_type));
    const generation = metadataIndexBatchGeneration;
    let failures = 0;
    const results = await mapWithConcurrency(indexable, METADATA_INDEX_CONNECTION_CONCURRENCY, async (connection) => {
      if (generation !== metadataIndexBatchGeneration) return false;
      try {
        return await rebuildMetadataIndex(connection.id);
      } catch {
        failures += 1;
        return false;
      }
    });
    if (generation !== metadataIndexBatchGeneration) return false;
    if (failures > 0) throw new Error(`${failures} search index build(s) failed`);
    return results.some(Boolean);
  }

  async function clearMetadataIndex(connectionId: string): Promise<void> {
    const deleteSchemaCachePrefix = optionalQuickOpenCacheApiMethod("deleteSchemaCachePrefix");
    if (!deleteSchemaCachePrefix) return;
    metadataIndexStatusGeneration += 1;
    metadataIndexBuildGenerations.set(connectionId, (metadataIndexBuildGenerations.get(connectionId) ?? 0) + 1);
    metadataIndexBuilds.delete(connectionId);
    metadataIndexBuildingConnections.delete(connectionId);
    metadataIndexPreviousStatuses.delete(connectionId);
    metadataIndexClearedConnections.add(connectionId);
    invalidateQuickOpenMetadataCache(connectionId);
    await deleteSchemaCachePrefix(quickOpenMetadataCacheKey(connectionId));
    persistedMetadataItems.value = persistedMetadataItems.value.filter((item) => item.connectionId !== connectionId);
    persistedMetadataWriteSignatures.delete(quickOpenMetadataCacheKey(connectionId));
    metadataIndexStatuses.value = { ...metadataIndexStatuses.value, [connectionId]: { connectionId, state: "not-built", itemCount: 0 } };
  }

  function watchPersistedQuickOpenMetadata(): void {
    watch(
      liveMetadataItemsForPersistence,
      (items) => {
        const writableItems = items.filter((item) => item.connectionId && !metadataIndexBuildingConnections.has(item.connectionId) && !metadataIndexClearedConnections.has(item.connectionId));
        void persistLiveQuickOpenMetadata(writableItems);
      },
      { flush: "post", immediate: true },
    );
    watch(
      () => options.enabled?.value ?? true,
      (enabled, prevEnabled) => {
        if (enabled) {
          void loadPersistedQuickOpenMetadata();
          if (prevEnabled === false) refreshDisplayedResults();
        }
      },
      { immediate: true },
    );
    watch(
      () => connectionStore.connections.map((conn) => `${conn.id}:${quickOpenMetadataConnectionFingerprint(conn)}`).join("\n"),
      () => {
        persistedMetadataLoadGeneration += 1;
        persistedMetadataConnectionSignature = "";
        // Do not expose a snapshot from an old endpoint while the new
        // connection configuration is being loaded and fingerprint-checked.
        persistedMetadataItems.value = [];
        if (options.enabled?.value !== false) void loadPersistedQuickOpenMetadata();
        pruneQuickOpenScope(connectionStore.connections.map((conn) => conn.id));
      },
      { flush: "post" },
    );
  }

  watchPersistedQuickOpenMetadata();
  if (options.enabled?.value !== false) void refreshMetadataIndexStatuses();

  function remoteTableItem(table: SqlCompletionTable, conn: ConnectionConfig, database: string, contextCatalog?: string): QuickOpenItem {
    const catalog = table.catalog ?? contextCatalog;
    database = table.database ?? database;
    const schema = connectionObjectTreeNodeSchema(conn, database, table.schema);
    // Completion "tables" may carry routine navigation types; quick-open relation entries only accept relation kinds.
    const type = table.type === "view" || table.type === "materialized_view" ? table.type : "table";
    const prefix = type === "materialized_view" ? "mview" : type;
    return {
      id: JSON.stringify([prefix, conn.id, catalog ?? "", database, schema ?? "", table.name]),
      type,
      label: table.name,
      description: `${conn.name}${catalog ? ` / ${catalog}` : ""} / ${database}${schema ? " / " + schema : ""}`,
      connectionId: conn.id,
      database,
      catalog,
      schema,
      schemaNamespace: databaseIsSearchSchema(conn) ? database : undefined,
      ...(type === "table" ? { tableName: table.name } : { objectName: table.name }),
      tableComment: table.comment ?? undefined,
      tableType: type === "view" ? "VIEW" : type === "materialized_view" ? "MATERIALIZED_VIEW" : "TABLE",
      connectionName: conn.name,
      searchText: `${conn.name} ${catalog || ""} ${database} ${table.schema || ""} ${table.name}`,
      source: "remote",
    };
  }

  function collectConnectionDatabases(nodes: any[], connectionId: string, databases: Map<string, { database: string; catalog?: string }>, ownerCatalog?: string): void {
    for (const node of nodes) {
      const catalog = node.type === "doris-catalog" && isInternalDorisCatalog(node.catalogType, node.catalog) ? undefined : (node.catalog ?? ownerCatalog);
      if (node.connectionId === connectionId && node.type === "database" && node.database) databases.set(JSON.stringify([catalog ?? "", node.database]), { database: node.database, catalog });
      if (node.children) collectConnectionDatabases(node.children, connectionId, databases, catalog);
    }
  }

  type RemoteSearchContext = { conn: ConnectionConfig; database: string; catalog?: string; schema?: string };

  function remoteSearchContexts(query: QuickSearchQuery): RemoteSearchContext[] {
    if (typeof connectionStore.listCompletionTables !== "function") return [];
    if (!connectionStore.connectedIds || typeof connectionStore.connectedIds.has !== "function") return [];

    const databasesByConnection: Array<{ conn: ConnectionConfig; databases: Array<{ database: string; catalog?: string }> }> = [];
    const orderedConnections = [...connectionStore.connections].sort((left, right) => {
      const priority = (conn: ConnectionConfig) => {
        if (conn.id === connectionStore.activeConnectionId) return 0;
        if (connectionStore.connectedIds.has(conn.id)) return 1;
        return 2;
      };
      return priority(left) - priority(right);
    });
    for (const conn of orderedConnections) {
      // Connection scope: unselected connections contribute neither results nor queries.
      if (!quickOpenScopeIncludes(conn.id)) continue;
      // Quick-open searches the live session and its cache. It must never turn a
      // search keystroke into an implicit connection attempt.
      if (!connectionStore.connectedIds.has(conn.id)) continue;
      if (REMOTE_SEARCH_UNSUPPORTED_TYPES.has(conn.db_type)) continue;
      const databases = new Map<string, { database: string; catalog?: string }>();
      const addDatabase = (database: string) => databases.set(JSON.stringify(["", database]), { database });
      collectConnectionDatabases(connectionStore.treeNodes, conn.id, databases);
      if (conn.database?.trim()) addDatabase(conn.database.trim());
      for (const database of conn.visible_databases ?? []) {
        if (database.trim()) addDatabase(database.trim());
      }
      for (const database of conn.attached_databases ?? []) {
        if (database.name.trim()) addDatabase(database.name.trim());
      }
      const defaultDatabase = resolveDefaultDatabase(
        conn,
        [...databases.values()].filter((context) => !context.catalog).map((context) => context.database),
      );
      if (defaultDatabase) addDatabase(defaultDatabase);
      const matchingDatabases = [...databases.values()].filter(({ database, catalog }) => {
        if (!matchesDatabaseScope({ connectionId: conn.id, database, catalog })) return false;
        if (!matchesQuickSearchContext({ connectionName: conn.name, database }, query)) return false;
        // Apply the database-as-schema alias before the global context budget;
        // otherwise a matching ninth database can be truncated before the
        // schema filter is resolved.
        return !query.filters.schema || !databaseIsSearchSchema(conn) || database.toLocaleLowerCase().includes(query.filters.schema.toLocaleLowerCase());
      });
      if (matchingDatabases.length > 0) databasesByConnection.push({ conn, databases: matchingDatabases });
    }

    const contexts: RemoteSearchContext[] = [];
    // Keep every cache-visible database until schema filters have been resolved.
    // The request budget is applied after that resolution so a matching schema in
    // a later database cannot be discarded before it is discovered.
    for (let databaseIndex = 0; ; databaseIndex++) {
      let added = false;
      for (const { conn, databases } of databasesByConnection) {
        const database = databases[databaseIndex];
        if (!database) continue;
        contexts.push({ conn, ...database });
        added = true;
      }
      if (!added) break;
    }
    return contexts;
  }

  async function resolveRemoteSchemaContexts(contexts: RemoteSearchContext[], query: QuickSearchQuery, generation: number): Promise<RemoteSearchContext[]> {
    const schemaFilter = query.filters.schema?.toLocaleLowerCase();
    if (!schemaFilter) return contexts;
    const groups = await Promise.all(
      contexts.map(async (context) => {
        const { conn, database } = context;
        if (databaseIsSearchSchema(conn)) {
          // These engines use the database (or attached database name) as the
          // navigable namespace. Their catalog builders do not expose a
          // general schema list, so filtering must happen at the context level.
          return database.toLocaleLowerCase().includes(schemaFilter) ? [context] : [];
        }
        if (!usesSqlCatalogStructureSearch(conn.db_type)) return [context];
        const acquired = await acquireRemoteRequestSlot(generation);
        if (!acquired) return [];
        try {
          if (generation !== remoteSearchGeneration || !connectionStore.connectedIds.has(conn.id)) return [];
          // Resolve the substring filter to exact names before asking a catalog to
          // apply its per-request limit. Schema listing uses the store's cache and
          // does not call ensureConnected.
          const schemas = await connectionStore.listCompletionSchemas(conn.id, database);
          if (generation !== remoteSearchGeneration || !connectionStore.connectedIds.has(conn.id)) return [];
          return [...new Set(schemas)].filter((schema) => schema.toLocaleLowerCase().includes(schemaFilter)).map((schema) => ({ ...context, schema }));
        } catch {
          return [];
        } finally {
          releaseRemoteRequestSlot();
        }
      }),
    );
    const scoped: RemoteSearchContext[] = [];
    for (let index = 0; ; index++) {
      let added = false;
      for (const group of groups) {
        if (!group[index]) continue;
        scoped.push(group[index]!);
        added = true;
      }
      if (!added) break;
    }
    return scoped;
  }

  async function acquireRemoteRequestSlot(generation: number): Promise<boolean> {
    if (generation !== remoteSearchGeneration) return false;
    if (activeRemoteRequests < REMOTE_SEARCH_CONCURRENCY) {
      activeRemoteRequests++;
      return true;
    }
    return new Promise<boolean>((resolve) => remoteRequestWaiters.push({ generation, resolve }));
  }

  function cancelStaleRemoteRequestWaiters(generation: number): void {
    for (let index = remoteRequestWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = remoteRequestWaiters[index]!;
      if (waiter.generation === generation) continue;
      remoteRequestWaiters.splice(index, 1);
      waiter.resolve(false);
    }
  }

  function releaseRemoteRequestSlot(): void {
    let next = remoteRequestWaiters.shift();
    while (next && next.generation !== remoteSearchGeneration) {
      next.resolve(false);
      next = remoteRequestWaiters.shift();
    }
    if (next) next.resolve(true);
    else activeRemoteRequests--;
  }

  async function acquireRemoteStructureRequestSlot(generation: number): Promise<boolean> {
    if (generation !== remoteSearchGeneration) return false;
    if (activeRemoteStructureRequests < REMOTE_STRUCTURE_SEARCH_CONCURRENCY) {
      activeRemoteStructureRequests += 1;
      return true;
    }
    return new Promise<boolean>((resolve) => remoteStructureRequestWaiters.push({ generation, resolve }));
  }

  function releaseRemoteStructureRequestSlot(): void {
    let next = remoteStructureRequestWaiters.shift();
    while (next && next.generation !== remoteSearchGeneration) {
      next.resolve(false);
      next = remoteStructureRequestWaiters.shift();
    }
    if (next) next.resolve(true);
    else activeRemoteStructureRequests--;
  }

  function cancelStaleRemoteStructureRequestWaiters(generation: number): void {
    for (let index = remoteStructureRequestWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = remoteStructureRequestWaiters[index]!;
      if (waiter.generation === generation) continue;
      remoteStructureRequestWaiters.splice(index, 1);
      waiter.resolve(false);
    }
  }

  function remoteStructureItem(hit: DatabaseStructureSearchHit, conn: ConnectionConfig, database: string): QuickOpenItem {
    const schema = connectionObjectTreeNodeSchema(conn, database, hit.schema || undefined);
    const tableName = hit.tableName;
    const normalizedTableType = (hit.tableType || "").toUpperCase().replaceAll(" ", "_");
    const isView = normalizedTableType === "VIEW" || normalizedTableType === "MATERIALIZED_VIEW";
    const type = hit.columnName ? "column" : isView ? (normalizedTableType.toLowerCase() as "view" | "materialized_view") : "table";
    const comment = hit.columnName ? hit.columnComment : hit.tableComment;
    const catalog = hit.catalog;
    const context = `${conn.name}${catalog ? ` / ${catalog}` : ""} / ${database}${schema ? ` / ${schema}` : ""} / ${tableName}`;
    return {
      id: JSON.stringify(["structure", conn.id, catalog ?? "", database, schema ?? "", tableName, type, hit.columnName ?? null]),
      type,
      label: hit.columnName || tableName,
      description: `${context}${comment ? ` · ${comment}` : ""}`,
      connectionId: conn.id,
      database,
      catalog,
      schema,
      schemaNamespace: databaseIsSearchSchema(conn) ? database : undefined,
      tableName,
      ...(hit.columnName ? { columnName: hit.columnName, columnComment: hit.columnComment } : { objectName: tableName, tableComment: hit.tableComment }),
      tableType: hit.tableType || "TABLE",
      connectionName: conn.name,
      searchText: `${conn.name} ${catalog || ""} ${database} ${schema || ""} ${tableName} ${hit.columnName || ""} ${hit.columnComment || ""} ${hit.tableComment || ""}`,
      source: "remote",
    };
  }

  async function runRemoteStructureSearch(query: string, generation: number, conn: ConnectionConfig, database: string, index: number, schema?: string, catalog?: string): Promise<QuickOpenItem[]> {
    const usesSqlCatalog = usesSqlCatalogStructureSearch(conn.db_type);
    const usesDocumentCatalog = usesDocumentStructureSearch(conn.db_type);
    if ((!usesSqlCatalog && !usesDocumentCatalog) || !supportsDatabaseStructureSearchFromManifest(conn.db_type, conn.driver_profile)) return [];
    if (usesSqlCatalog && (typeof api.buildDatabaseStructureSearchSql !== "function" || typeof api.executeQuery !== "function")) return [];
    if (usesDocumentCatalog && (typeof connectionStore.listCompletionColumns !== "function" || typeof connectionStore.listCompletionTables !== "function")) return [];
    const acquired = await acquireRemoteStructureRequestSlot(generation);
    if (!acquired) return [];
    if (generation !== remoteSearchGeneration || !connectionStore.connectedIds.has(conn.id)) {
      releaseRemoteStructureRequestSlot();
      return [];
    }
    const executionId = `quick-open-structure-${generation}-${index}`;
    activeRemoteExecutionIds.add(executionId);
    try {
      const hits = await runDatabaseStructureSearch({
        connectionId: conn.id,
        databaseType: conn.db_type,
        driverProfile: conn.driver_profile,
        database,
        catalog,
        // A configured SQLite attachment is an exact namespace, even when its
        // alias resembles a filename. Keep it distinct from legacy DB paths.
        schema: schema ?? (conn.db_type === "sqlite" && conn.attached_databases?.some((attachment) => attachment.name === database) ? database : undefined),
        term: query,
        limit: REMOTE_SEARCH_RESULTS_PER_REQUEST,
        executionId,
        shouldAbort: () => generation !== remoteSearchGeneration || !connectionStore.connectedIds.has(conn.id),
        listTables: async (schema) => {
          if (!usesDocumentCatalog || !connectionStore.connectedIds.has(conn.id)) return [];
          const tables = await connectionStore.listCompletionTables(conn.id, database, "", REMOTE_SEARCH_RESULTS_PER_REQUEST, schema, true, undefined, catalog, { activateConnection: false, allowConnection: false });
          return tables.map((table) => ({ name: table.name, table_type: table.type || "TABLE" }));
        },
        getColumns: async (schema, table) => {
          if (!usesDocumentCatalog || !connectionStore.connectedIds.has(conn.id)) return [];
          const columns = await connectionStore.listCompletionColumns(conn.id, database, table, schema, undefined, undefined, { activateConnection: false });
          return columns.map((column) => ({
            name: column.name,
            data_type: column.dataType || "",
            is_nullable: column.isNullable ?? true,
            column_default: null,
            is_primary_key: false,
            extra: null,
            comment: column.comment ?? null,
            numeric_precision: null,
            numeric_scale: null,
            character_maximum_length: null,
          }));
        },
        executeQuery: async (sql, id) => api.executeQuery(conn.id, database, sql, undefined, id, { maxRows: REMOTE_SEARCH_RESULTS_PER_REQUEST * 2, ...(catalog ? { catalog } : {}) }),
      });
      if (generation !== remoteSearchGeneration) return [];
      return hits.map((hit) => remoteStructureItem(hit, conn, database));
    } catch {
      return [];
    } finally {
      activeRemoteExecutionIds.delete(executionId);
      releaseRemoteStructureRequestSlot();
    }
  }

  async function searchProcedureSource(term: string, generation: number) {
    if (!(await acquireRemoteStructureRequestSlot(generation))) return;
    const executionId = `quick-open-source-${generation}`;
    try {
      const scope = databaseScope.value;
      if (!scope?.database || !canSearchProcedureSource.value || generation !== remoteSearchGeneration) return;
      activeRemoteExecutionIds.add(executionId);
      const sql = buildSqlServerSourceSearchSql(term, "PROCEDURE", REMOTE_SEARCH_RESULTS_PER_REQUEST);
      const result = await api.executeQuery(scope.connectionId, scope.database, sql, undefined, executionId);
      if (generation !== remoteSearchGeneration) return;
      if (isQueryExecutionErrorResult(result)) throw queryResultFailure(result);
      remoteItems.value = mapSqlServerSourceRows(result.columns, result.rows).map((hit) => ({
        id: JSON.stringify(["source", scope.connectionId, scope.database, hit.id]),
        type: "procedure",
        label: `${hit.schema}.${hit.tableName}`,
        description: hit.preview,
        connectionId: scope.connectionId,
        connectionName: scope.connectionName,
        database: scope.database,
        schema: hit.schema,
        objectName: hit.tableName,
        source: "remote",
        searchText: hit.tableName,
      }));
    } catch (error) {
      if (generation === remoteSearchGeneration) procedureSourceError.value = translateBackendError(i18n.global.t, error);
    } finally {
      activeRemoteExecutionIds.delete(executionId);
      releaseRemoteStructureRequestSlot();
      if (generation === remoteSearchGeneration) remoteSearching.value = false;
    }
  }

  function searchNextRemoteBatch() {
    if (remoteSearching.value || options.enabled?.value === false) return;
    return nextRemoteBatch?.();
  }

  async function runRemoteSearch(query: string, structureQuery: string, generation: number, scopes: RemoteSearchContext[], offset = 0): Promise<void> {
    if (generation !== remoteSearchGeneration) return;
    remoteSearching.value = true;
    // 每次只查一批已连接的范围，保留前面已命中的结果，避免输入时遍历全部远端库。
    const contexts = scopes.slice(offset, offset + REMOTE_SEARCH_MAX_REQUESTS);
    const next = offset + contexts.length;
    remainingRemoteScopes.value = scopes.length - next;
    nextRemoteBatch = next < scopes.length ? () => runRemoteSearch(query, structureQuery, generation, scopes, next) : undefined;
    const previous = remoteItems.value;
    const groups = contexts.map(() => [] as QuickOpenItem[]);
    const structureGroups = contexts.map(() => [] as QuickOpenItem[]);
    const publish = () => {
      if (generation !== remoteSearchGeneration) return;
      // Each request is bounded; keep its candidates until matching and deduplication
      // so table completion cannot crowd fields or comment hits out of another category.
      remoteItems.value = [...previous, ...groups.flat(), ...structureGroups.flat()];
    };
    try {
      await Promise.all(
        contexts.map(async ({ conn, database, schema, catalog }, index) => {
          const acquired = await acquireRemoteRequestSlot(generation);
          if (!acquired) return;
          // A newer query may supersede queued work before it reaches the metadata API.
          if (generation !== remoteSearchGeneration) {
            releaseRemoteRequestSlot();
            return;
          }
          try {
            try {
              if (!connectionStore.connectedIds.has(conn.id) || !quickOpenScopeIncludes(conn.id)) return;
              const tables = await connectionStore.listCompletionTables(conn.id, database, query, REMOTE_SEARCH_RESULTS_PER_REQUEST, schema, !schema, undefined, catalog, { activateConnection: false, allowConnection: false });
              if (generation !== remoteSearchGeneration || !connectionStore.connectedIds.has(conn.id)) return;
              groups[index] = tables.slice(0, REMOTE_SEARCH_RESULTS_PER_REQUEST).map((table) => remoteTableItem(table, conn, database, catalog));
              publish();
            } catch {
              // The structure catalog can still answer when table completion fails.
            }
          } finally {
            // Release the table-search slot before the supplemental structure query
            // so a slow catalog lookup cannot delay the next table result wave.
            releaseRemoteRequestSlot();
          }
          if (generation !== remoteSearchGeneration || !connectionStore.connectedIds.has(conn.id)) return;
          structureGroups[index] = await runRemoteStructureSearch(structureQuery, generation, conn, database, offset + index, schema, catalog);
          publish();
        }),
      );
    } finally {
      // A newer query already owns the flag; only the current generation may clear it.
      if (generation === remoteSearchGeneration) remoteSearching.value = false;
    }
  }

  /**
   * Reload external SQL files when folder paths or folder contents change.
   * `sqlFileFoldersVersion` is bumped by SqlFilePanel on add/remove/refresh.
   */
  watch(sqlFileFoldersVersion, () => {
    sqlFilesLoadGeneration++;
    sqlFilesLoaded = false;
    sqlFileItems.value = [];
    void loadExternalSqlFiles();
  });

  /**
   * Invalidate in-flight remote work and schedule a fresh search for `rawQuery`.
   * Both the query watcher and the scope watcher funnel through here: bumping the
   * generation keeps stale responses from landing, and the debounce coalesces bursts.
   */
  function cancelMetadataIndexBuilds(): void {
    metadataIndexBatchGeneration += 1;
    let nextStatuses: Record<string, QuickOpenIndexStatus> | null = null;
    for (const connectionId of metadataIndexBuilds.keys()) {
      metadataIndexBuildGenerations.set(connectionId, (metadataIndexBuildGenerations.get(connectionId) ?? 0) + 1);
      metadataIndexBuilds.delete(connectionId);
      metadataIndexBuildingConnections.delete(connectionId);
      if (metadataIndexStatuses.value[connectionId]?.state === "building") {
        nextStatuses ??= { ...metadataIndexStatuses.value };
        nextStatuses[connectionId] = metadataIndexPreviousStatuses.get(connectionId) ?? { connectionId, state: "not-built", itemCount: 0 };
      }
      metadataIndexPreviousStatuses.delete(connectionId);
    }
    if (nextStatuses) metadataIndexStatuses.value = nextStatuses;
  }

  function cancelSearch(): void {
    remoteSearchGeneration += 1;
    contentSearchGeneration += 1;
    cancelMetadataIndexBuilds();
    cancelActiveContentSearch();
    procedureSourceMode.value = false;
    if (searchQuery.value !== "") searchQuery.value = "";
    if (remoteSearchTimer) clearTimeout(remoteSearchTimer);
    if (contentSearchTimer) clearTimeout(contentSearchTimer);
    if (resultsDisplayTimer) clearTimeout(resultsDisplayTimer);
    remoteSearchTimer = undefined;
    contentSearchTimer = undefined;
    resultsDisplayTimer = undefined;
    displayedSearchQuery.value = "";
    displayedMatchingItems.value = [];
    resultPageLimit.value = QUICK_OPEN_MAX_RESULTS;
    for (const executionId of activeRemoteExecutionIds) {
      if (typeof api.cancelQuery === "function") void api.cancelQuery(executionId).catch(() => undefined);
    }
    cancelStaleRemoteRequestWaiters(remoteSearchGeneration);
    cancelStaleRemoteStructureRequestWaiters(remoteSearchGeneration);
    activeRemoteExecutionIds.clear();
    nextRemoteBatch = undefined;
    remainingRemoteScopes.value = 0;
    remoteItems.value = [];
    clearContentResults();
  }

  function refreshDisplayedResults(): void {
    if (resultsDisplayTimer) clearTimeout(resultsDisplayTimer);
    resultsDisplayTimer = undefined;
    displayedSearchQuery.value = searchQuery.value;
    displayedMatchingItems.value = matchingItems.value;
  }

  function scheduleResultDisplay(): void {
    if (resultsDisplayTimer) clearTimeout(resultsDisplayTimer);
    resultsDisplayTimer = undefined;
    if (options.enabled?.value === false) return;
    const resultCount = searchableMetadataItems.value.length + sqlLibraryAllItems.value.length + sqlFileItems.value.length + remoteItems.value.length + (extraItems?.value.length ?? 0);
    if (resultCount < QUICK_OPEN_RESULTS_DEBOUNCE_THRESHOLD || !searchQuery.value.trim()) {
      refreshDisplayedResults();
      return;
    }
    resultsDisplayTimer = setTimeout(() => {
      refreshDisplayedResults();
    }, QUICK_OPEN_RESULTS_DEBOUNCE_MS);
  }

  function scheduleRemoteSearch(rawQuery: string): void {
    selectedIndex.value = 0;
    const generation = ++remoteSearchGeneration;
    for (const executionId of activeRemoteExecutionIds) {
      if (typeof api.cancelQuery === "function") void api.cancelQuery(executionId).catch(() => undefined);
    }
    cancelStaleRemoteRequestWaiters(generation);
    cancelStaleRemoteStructureRequestWaiters(generation);
    if (remoteSearchTimer) clearTimeout(remoteSearchTimer);
    remoteSearchTimer = undefined;
    nextRemoteBatch = undefined;
    remainingRemoteScopes.value = 0;
    remoteItems.value = [];
    // Every early return below leaves no request in flight, so the list can settle.
    remoteSearching.value = false;

    if (options.enabled?.value === false) return;
    if (procedureSourceMode.value) {
      procedureSourceError.value = null;
      const term = rawQuery.trim();
      if (!canSearchProcedureSource.value || !term) return;
      remoteSearching.value = true;
      remoteSearchTimer = setTimeout(() => void searchProcedureSource(term, generation), REMOTE_SEARCH_DEBOUNCE_MS);
      return;
    }
    const parsedQuery = applyQuickSearchStructuredFilters(parseQuickSearchQuery(rawQuery), options.structuredFilters?.value);
    const normalizedQuery = parsedQuery.text.trim() || parsedQuery.filters.comment || "";
    const structureQuery = parsedQuery.filters.comment || normalizedQuery;
    if (Math.max(normalizedQuery.length, structureQuery.length) < REMOTE_SEARCH_MIN_QUERY_LENGTH) return;
    const contexts = remoteSearchContexts(parsedQuery);
    if (contexts.length === 0) return;

    // Past this point a request will actually run, so the empty list is "searching"
    // rather than "nothing matched" (issue #16498).
    remoteSearching.value = true;
    remoteSearchTimer = setTimeout(() => {
      remoteSearchTimer = undefined;
      void resolveRemoteSchemaContexts(contexts, parsedQuery, generation).then((scopedContexts) => {
        if (generation === remoteSearchGeneration) return runRemoteSearch(normalizedQuery, structureQuery, generation, scopedContexts);
      });
    }, REMOTE_SEARCH_DEBOUNCE_MS);
  }

  watch(
    searchQuery,
    (query) => {
      resultPageLimit.value = QUICK_OPEN_MAX_RESULTS;
      const normalizedQuery = query.trim();

      if (procedureSourceMode.value) {
        scheduleRemoteSearch(query);
        refreshDisplayedResults();
        return;
      }

      // Ensure external SQL files are loaded when the user starts searching
      if (normalizedQuery.length > 0 && !sqlFilesLoaded && !sqlFilesLoadingPromise) {
        void loadExternalSqlFiles();
      }
      if (normalizedQuery.length > 0) {
        void loadPluginWorkbenches();
      }

      scheduleResultDisplay();
      scheduleRemoteSearch(query);
    },
    { flush: "sync" },
  );

  watch(
    globalSearchSettingsVersion,
    () => {
      enabledSearchItemTypes.value = getGlobalSearchItemTypes();
      scheduleResultDisplay();
    },
    { flush: "sync" },
  );

  // Publish the scoped snapshot before the new remote results arrive.
  watch([quickOpenScopeIds, () => databaseScope.value?.id], () => {
    resultPageLimit.value = QUICK_OPEN_MAX_RESULTS;
    scheduleRemoteSearch(searchQuery.value);
    refreshDisplayedResults();
  });

  if (options.category) {
    watch(options.category, () => {
      resultPageLimit.value = QUICK_OPEN_MAX_RESULTS;
    });
  }

  if (options.structuredFilters) {
    watch(
      options.structuredFilters,
      () => {
        resultPageLimit.value = QUICK_OPEN_MAX_RESULTS;
        scheduleRemoteSearch(searchQuery.value);
        refreshDisplayedResults();
      },
      { deep: true, flush: "sync" },
    );
  }

  function loadMoreResults(): void {
    resultPageLimit.value += QUICK_OPEN_MAX_RESULTS;
  }

  const typeOrder: Record<QuickSearchResultType, number> = {
    connection: 0,
    plugin_workbench: 1,
    database: 2,
    schema: 3,
    table: 4,
    column: 5,
    view: 6,
    materialized_view: 7,
    procedure: 8,
    function: 9,
    sequence: 10,
    package: 11,
    "package-body": 12,
    sql_library_file: 13,
    sql_file: 14,
    content_match: 15,
    setting: 16,
    plugin_command: 17,
  };

  const resultCategoryOrder = (item: QuickOpenItem): number => {
    if (item.type === "sql_file" || item.type === "sql_library_file" || item.type === "content_match") return 1;
    if (item.type === "setting") return 2;
    if (item.type === "plugin_command" || item.type === "plugin_workbench") return 3;
    return 0;
  };

  function compareMatchedItems(a: MatchedItem, b: MatchedItem): number {
    const categoryDifference = resultCategoryOrder(a) - resultCategoryOrder(b);
    if (categoryDifference !== 0) return categoryDifference;
    if (a.matchScore !== b.matchScore) return a.matchScore - b.matchScore;
    const typeDifference = typeOrder[a.type] - typeOrder[b.type];
    if (typeDifference !== 0) return typeDifference;
    const lengthDifference = a.label.length - b.label.length;
    if (lengthDifference !== 0) return lengthDifference;
    return a.label.localeCompare(b.label);
  }

  function compareMatchedItemsFast(a: MatchedItem, b: MatchedItem): number {
    const categoryDifference = resultCategoryOrder(a) - resultCategoryOrder(b);
    if (categoryDifference !== 0) return categoryDifference;
    if (a.matchScore !== b.matchScore) return a.matchScore - b.matchScore;
    const typeDifference = typeOrder[a.type] - typeOrder[b.type];
    if (typeDifference !== 0) return typeDifference;
    const lengthDifference = a.label.length - b.label.length;
    if (lengthDifference !== 0) return lengthDifference;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  }

  /** Maintain a fixed-size binary max-heap (bucket[0] = worst item) for O(log K) top-K retention. */
  function addTopMatchedItem(bucket: MatchedItem[], item: MatchedItem, limit: number): void {
    if (bucket.length < limit) {
      bucket.push(item);
      let index = bucket.length - 1;
      while (index > 0) {
        const parent = (index - 1) >> 1;
        if (compareMatchedItemsFast(bucket[parent]!, bucket[index]!) >= 0) break;
        const temp = bucket[parent]!;
        bucket[parent] = bucket[index]!;
        bucket[index] = temp;
        index = parent;
      }
      return;
    }
    if (compareMatchedItemsFast(item, bucket[0]!) >= 0) return;
    bucket[0] = item;
    let index = 0;
    const size = bucket.length;
    while (true) {
      const left = (index << 1) + 1;
      const right = left + 1;
      let largest = index;
      if (left < size && compareMatchedItemsFast(bucket[left]!, bucket[largest]!) > 0) largest = left;
      if (right < size && compareMatchedItemsFast(bucket[right]!, bucket[largest]!) > 0) largest = right;
      if (largest === index) break;
      const temp = bucket[index]!;
      bucket[index] = bucket[largest]!;
      bucket[largest] = temp;
      index = largest;
    }
  }

  function toEmptyMatchedItem(item: QuickOpenItem): MatchedItem {
    return {
      ...item,
      matchScore: Infinity,
      matchIndices: EMPTY_MATCH_INDICES,
    };
  }

  const matchingItems = computed((): MatchedItem[] => {
    const enabledItemTypes = enabledSearchItemTypes.value;
    if (procedureSourceMode.value) return remoteItems.value.map(toEmptyMatchedItem);
    const activeStructuredFilters = options.structuredFilters?.value;
    if (!searchQuery.value.trim()) {
      // Keep empty-query snapshots lightweight and preserve canonical order (without Top-200 heap truncation).
      const emptyFilterQuery = hasQuickSearchStructuredFilters(activeStructuredFilters) ? applyQuickSearchStructuredFilters(parseQuickSearchQuery(""), activeStructuredFilters) : null;
      const result: QuickOpenItem[] = [];
      const appendEnabled = (source: readonly QuickOpenItem[]) => {
        for (let index = 0; index < source.length; index++) {
          const item = source[index]!;
          if (!enabledItemTypes[globalSearchItemType(item)] || !matchesDatabaseScope(item)) continue;
          if (emptyFilterQuery && !matchesQuickSearchQuery(item, emptyFilterQuery)) continue;
          result.push(item);
        }
      };
      appendEnabled(searchableMetadataItems.value);
      appendEnabled(sqlLibraryRecentItems.value);
      appendEnabled(sqlFileRecentItems.value);
      if (extraItems?.value) appendEnabled(extraItems.value);
      return result as MatchedItem[];
    }

    const parsedQuery = applyQuickSearchStructuredFilters(parseQuickSearchQuery(searchQuery.value), activeStructuredFilters);
    const queryText = parsedQuery.text;
    const normalizedQuery = queryText.trim().toLowerCase();
    const localCandidates = quickSearchCandidateEntries(localQuickSearchIndex.value, parsedQuery);
    const buckets = new Map<string, MatchedItem[]>();
    const remoteBuckets = new Map<string, MatchedItem[]>();
    const seen = new Set<string>();
    const matchMode = options.matchMode?.value ?? "enhanced";

    const evaluateEntry = (entry: QuickSearchIndexEntry<QuickOpenItem>) => {
      const item = entry.result;
      if (!enabledItemTypes[globalSearchItemType(item)] || !matchesDatabaseScope(item)) return;
      const key = entry.dedupeKey ?? quickOpenItemKey(item);
      if (seen.has(key) || !matchesIndexedQuickSearchQuery(entry, parsedQuery)) return;

      const labelMatch = matchQuickOpenTextNormalized(normalizedQuery, entry.normalized.name, item.label, matchMode, entry.normalized.pinyinName);
      let metadataMatch: { score: number } | null = null;
      if (!labelMatch) {
        const { comment, context, path, searchText } = entry.normalized;
        if (comment) {
          const m = matchQuickSearchFieldNormalized(normalizedQuery, comment);
          if (m) metadataMatch = m;
        }
        if (context) {
          const m = matchQuickSearchFieldNormalized(normalizedQuery, context);
          if (m && (!metadataMatch || m.score < metadataMatch.score)) metadataMatch = m;
        }
        if (path) {
          const m = matchQuickSearchFieldNormalized(normalizedQuery, path);
          if (m && (!metadataMatch || m.score < metadataMatch.score)) metadataMatch = m;
        }
        if (searchText) {
          const m = matchQuickSearchFieldNormalized(normalizedQuery, searchText);
          if (m && (!metadataMatch || m.score < metadataMatch.score)) metadataMatch = m;
          else if (!metadataMatch && item.type === "setting" && parsedQuery.terms.length > 1) {
            if (parsedQuery.terms.every((term) => searchText.includes(term.toLowerCase()))) {
              metadataMatch = { score: 450 };
            }
          }
        }
      }
      const result = labelMatch ?? metadataMatch;
      if (!result) return;

      seen.add(key);
      const matchScore = result.score + (labelMatch ? 0 : 1000);
      const category = quickSearchCategory(item);
      const bucketMap = item.source === "remote" ? remoteBuckets : buckets;
      let bucket = bucketMap.get(category);
      const limit = item.source === "remote" ? REMOTE_SEARCH_MAX_RESULTS_PER_CATEGORY : QUICK_OPEN_MAX_RESULTS;
      // Fast O(1) rejection before allocating a MatchedItem copy when the heap is full.
      if (bucket && bucket.length >= limit && matchScore > bucket[0]!.matchScore) return;
      if (!bucket) {
        bucket = [];
        bucketMap.set(category, bucket);
      }
      addTopMatchedItem(
        bucket,
        {
          ...item,
          matchScore,
          matchIndices: labelMatch?.indices ?? EMPTY_MATCH_INDICES,
        },
        limit,
      );
    };

    // Candidate narrowing happens before the expensive identifier, pinyin and fuzzy matching.
    for (let index = 0; index < localCandidates.length; index++) {
      evaluateEntry(localCandidates[index]!);
    }
    const remote = remoteItems.value;
    for (let index = 0; index < remote.length; index++) {
      const remoteItem = remote[index]!;
      evaluateEntry(createQuickSearchEntry(remoteItem, quickOpenItemKey(remoteItem)));
    }

    const matchedByCategory = new Map<string, MatchedItem[]>();
    for (const [category, items] of buckets) {
      const combined = matchedByCategory.get(category) ?? [];
      for (const item of items) addTopMatchedItem(combined, item, QUICK_OPEN_MAX_RESULTS);
      matchedByCategory.set(category, combined);
    }
    for (const [category, items] of remoteBuckets) {
      const combined = matchedByCategory.get(category) ?? [];
      for (const item of items) addTopMatchedItem(combined, item, QUICK_OPEN_MAX_RESULTS);
      matchedByCategory.set(category, combined);
    }

    const matched = [...matchedByCategory.values()].flat();
    matched.sort(compareMatchedItems);
    return matched;
  });

  function takePagedCategoryItems(items: readonly MatchedItem[], category: QuickSearchCategory, limit: number, isEmptyQuery: boolean): MatchedItem[] {
    if (category === "all") {
      const end = Math.min(items.length, limit);
      if (!isEmptyQuery) return items.slice(0, end);
      const result: MatchedItem[] = [];
      for (let index = 0; index < end; index++) result.push(toEmptyMatchedItem(items[index]!));
      return result;
    }
    const result: MatchedItem[] = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      if (quickSearchCategory(item) !== category) continue;
      result.push(isEmptyQuery ? toEmptyMatchedItem(item) : item);
      if (result.length >= limit) break;
    }
    return result;
  }

  const filteredItems = computed((): MatchedItem[] => {
    const category = options.category?.value ?? "all";
    const isEmpty = !searchQuery.value.trim();
    return takePagedCategoryItems(matchingItems.value, category, resultPageLimit.value, isEmpty);
  });
  const displayedMatchingItems = shallowRef<MatchedItem[]>(options.enabled?.value === false ? [] : matchingItems.value);
  const displayedCategoryCounts = computed<Record<QuickSearchCategory, number>>(() => {
    const counts: Record<QuickSearchCategory, number> = {
      all: displayedMatchingItems.value.length,
      connections: 0,
      databases: 0,
      objects: 0,
      fields: 0,
      files: 0,
      content: 0,
      settings: 0,
      commands: 0,
    };
    const items = displayedMatchingItems.value;
    for (let index = 0; index < items.length; index++) {
      counts[quickSearchCategory(items[index]!)] += 1;
    }
    return counts;
  });
  const displayedCategoryTotal = computed(() => {
    const category = options.category?.value ?? "all";
    return displayedCategoryCounts.value[category] ?? 0;
  });
  const displayedFilteredItems = computed((): MatchedItem[] => {
    const category = options.category?.value ?? "all";
    const isEmpty = !displayedSearchQuery.value.trim();
    return takePagedCategoryItems(displayedMatchingItems.value, category, resultPageLimit.value, isEmpty);
  });
  const hasMoreResults = computed(() => displayedCategoryTotal.value > displayedFilteredItems.value.length);
  const displayedSelectedItem = computed((): MatchedItem | null => {
    if (selectedIndex.value < 0 || selectedIndex.value >= displayedFilteredItems.value.length) return null;
    return displayedFilteredItems.value[selectedIndex.value];
  });

  watch([searchableMetadataItems, sqlLibraryAllItems, sqlFileItems, remoteItems, () => extraItems?.value], () => {
    scheduleResultDisplay();
  });
  if (options.matchMode) {
    watch(options.matchMode, () => {
      if (searchQuery.value.trim()) scheduleResultDisplay();
    });
  }

  const homeItems = computed<QuickOpenItem[]>(() => {
    const enabledItemTypes = enabledSearchItemTypes.value;
    const scopedDatabase = databaseScope.value;
    const activeConnectionId = scopedDatabase?.connectionId ?? connectionStore.activeConnectionId;
    // Resolve history against the complete current sources without building a
    // full Map across tens of thousands of indexed metadata entries.
    const recentIds = new Set(recentQuickOpenEntries.value.map((entry) => entry.id));
    const candidateById = new Map<string, QuickOpenItem>();
    if (recentIds.size > 0) {
      const scanForRecents = (source: readonly QuickOpenItem[]) => {
        if (candidateById.size >= recentIds.size) return;
        for (let index = 0; index < source.length; index++) {
          const item = source[index]!;
          if (recentIds.has(item.id) && !candidateById.has(item.id)) {
            candidateById.set(item.id, item);
            if (candidateById.size >= recentIds.size) return;
          }
        }
      };
      scanForRecents(sqlLibraryAllItems.value);
      scanForRecents(sqlFileItems.value);
      if (extraItems?.value) scanForRecents(extraItems.value);
      scanForRecents(searchableMetadataItems.value);
    }
    const recentItems = recentQuickOpenEntries.value
      .filter((entry) => {
        const currentItem = candidateById.get(entry.id);
        if (currentItem) return !currentItem.connectionId || quickOpenScopeIncludes(currentItem.connectionId);
        if (entry.item.type === "plugin_command" || entry.item.type === "plugin_workbench" || entry.item.type === "sql_library_file" || entry.item.type === "setting") return false;
        if (entry.item.connectionId && !quickOpenScopeIncludes(entry.item.connectionId)) return false;
        return !entry.item.connectionId || connectionStore.connections.some((connection) => connection.id === entry.item.connectionId);
      })
      .map((entry) => candidateById.get(entry.id) || entry.item);
    const activeObjects: QuickOpenItem[] = [];
    if (activeConnectionId) {
      const metadata = searchableMetadataItems.value;
      const activeObjectLimit = scopedDatabase ? RECENT_QUICK_OPEN_LIMIT : 8;
      for (let index = 0; index < metadata.length && activeObjects.length < activeObjectLimit; index++) {
        const item = metadata[index]!;
        if (item.connectionId === activeConnectionId && item.type !== "connection" && matchesDatabaseScope(item)) activeObjects.push(item);
      }
    }
    const connectedConnections: QuickOpenItem[] = [];
    const allConnectionItems: QuickOpenItem[] = [];
    for (const item of allItems.value) {
      if (item.type !== "connection") continue;
      allConnectionItems.push(item);
      if (item.connectionId && connectionStore.connectedIds.has(item.connectionId)) connectedConnections.push(item);
    }
    const candidates = scopedDatabase ? [...recentItems, ...sqlLibraryRecentItems.value, ...sqlFileRecentItems.value, ...activeObjects] : [...recentItems, ...activeObjects, ...sqlLibraryRecentItems.value, ...sqlFileRecentItems.value, ...connectedConnections, ...allConnectionItems];
    const seen = new Set<string>();
    const result: QuickOpenItem[] = [];
    for (const item of candidates) {
      if (!enabledItemTypes[globalSearchItemType(item)] || !matchesDatabaseScope(item)) continue;
      const key = quickOpenItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(item);
      if (result.length >= RECENT_QUICK_OPEN_LIMIT) break;
    }
    return result;
  });

  const recentHomeIds = computed<ReadonlySet<string>>(() => new Set(recentQuickOpenEntries.value.map((entry) => entry.id)));

  const selectedItem = computed((): MatchedItem | null => {
    if (selectedIndex.value < 0 || selectedIndex.value >= filteredItems.value.length) {
      return null;
    }
    return filteredItems.value[selectedIndex.value];
  });

  const contentSelectedItem = computed((): MatchedItem | null => {
    if (!contentMode.value) return null;
    if (selectedIndex.value < 0 || selectedIndex.value >= selectableContentItems.value.length) return null;
    return selectableContentItems.value[selectedIndex.value];
  });

  function selectNext(): void {
    const length = contentMode.value ? selectableContentItems.value.length : filteredItems.value.length;
    if (selectedIndex.value < length - 1) {
      selectedIndex.value++;
    }
  }

  function selectPrevious(): void {
    if (selectedIndex.value > 0) {
      selectedIndex.value--;
    }
  }

  function resetSelection(): void {
    selectedIndex.value = 0;
  }

  function setQuery(query: string): void {
    searchQuery.value = query;
    resultPageLimit.value = QUICK_OPEN_MAX_RESULTS;
    resetSelection();
    // Dialog reopen resets the query to the same empty string after cancelSearch
    // cleared the displayed snapshot, so refresh it explicitly here.
    scheduleResultDisplay();
  }

  // Content search: debounced full-text search fired from the shared query.
  watch(
    searchQuery,
    (query) => {
      selectedIndex.value = 0;
      const generation = ++contentSearchGeneration;
      cancelActiveContentSearch();
      if (contentSearchTimer) clearTimeout(contentSearchTimer);
      contentSearchTimer = undefined;
      if (!contentMode.value) {
        clearContentResults();
        return;
      }
      const normalizedQuery = query.trim();
      if (!normalizedQuery) {
        clearContentResults();
        return;
      }
      // Do not leave results from the previous query selectable while the new
      // backend search is waiting for its debounce timer or response.
      contentItems.value = [];
      contentSearchError.value = null;
      contentSearching.value = true;
      contentSearchTimer = setTimeout(() => {
        contentSearchTimer = undefined;
        void runContentSearch(normalizedQuery, generation);
      }, CONTENT_SEARCH_DEBOUNCE_MS);
    },
    { flush: "sync" },
  );

  // Re-run the current content search when search roots or extensions change.
  watch(globalSearchSettingsVersion, () => {
    if (contentMode.value && searchQuery.value.trim()) {
      const generation = ++contentSearchGeneration;
      contentItems.value = [];
      contentSearching.value = true;
      void runContentSearch(searchQuery.value.trim(), generation);
    }
  });

  watch(sqlFileFoldersVersion, () => {
    if (contentMode.value && searchQuery.value.trim()) {
      const generation = ++contentSearchGeneration;
      void runContentSearch(searchQuery.value.trim(), generation);
    }
  });

  onScopeDispose(() => {
    persistedMetadataDisposed = true;
    persistedMetadataLoadGeneration += 1;
    persistedMetadataConnectionSignature = "";
    cancelSearch();
  }, true);

  return {
    searchQuery,
    matchingItems,
    filteredItems,
    homeItems,
    recentHomeIds,
    selectedIndex,
    selectedItem,
    displayedSelectedItem,
    contentMode,
    contentSearching,
    remoteSearching,
    remainingRemoteScopes,
    searchNextRemoteBatch,
    contentSearchError,
    contentGroups,
    displayedSearchQuery,
    displayedMatchingItems,
    displayedFilteredItems,
    displayedCategoryCounts,
    displayedCategoryTotal,
    hasMoreResults,
    resultPageSize: QUICK_OPEN_MAX_RESULTS,
    loadMoreResults,
    contentSelectedItem,
    setContentMode,
    retryContentSearch,
    cancelSearch,
    selectNext,
    selectPrevious,
    resetSelection,
    setQuery,
    recordRecentItem,
    loadExternalSqlFiles,
    loadPluginWorkbenches,
    // Connection scope: empty = all connections.
    scopeConnectionIds: quickOpenScopeIds,
    scopeActive: computed(() => isQuickOpenScopeActive()),
    setScopeConnectionIds: setQuickOpenScopeIds,
    databaseScopes,
    databaseScopeId,
    canSearchProcedureSource,
    procedureSourceLimit: REMOTE_SEARCH_RESULTS_PER_REQUEST,
    procedureSourceMode,
    procedureSourceError,
    refreshDisplayedResults,
    metadataIndexStatuses,
    refreshMetadataIndexStatuses,
    rebuildMetadataIndex,
    rebuildAllMetadataIndexes,
    cancelMetadataIndexBuilds,
    clearMetadataIndex,
  };
}
