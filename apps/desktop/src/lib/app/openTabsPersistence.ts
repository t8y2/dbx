import type { QueryResultSourceLabelKind, QueryTab, ResultSqlField, ResultSqlRecovery, ResultSqlRecoveryFile, TabOutputView } from "@/types/database";
import { sanitizeTabUiState } from "@/lib/tabs/tabUiState";
import { restoreOracleTypeManagementDraft } from "@/lib/table/oracleTypeManagement";
import { normalizePersistedBookmarks } from "@/lib/editor/workspaceBookmarks";
import { restoreSavedSqlEditorFoldSnapshot } from "@/lib/app/savedSqlEditorPosition";
import { normalizeMultiDbExecutionTarget } from "@/types/sqlExecution";

export const OPEN_TABS_STORAGE_KEY = "dbx-open-tabs";
export const ACTIVE_TAB_STORAGE_KEY = "dbx-active-tab";

/**
 * Hard cap on how much SQL we persist per tab. The open-tabs state is a session
 * snapshot, not a document store: a multi-megabyte body (an imported dump, a
 * generated script) would otherwise be re-parsed and re-rendered on every launch
 * and can stall WebView2 before the workspace even appears. Oversized bodies are
 * spilled to a recovery file by `planOpenTabSqlSpill`; only a truncated preview
 * is persisted here.
 */
export const MAX_PERSISTED_TAB_SQL_CHARS = 2 * 1024 * 1024;

const LEGACY_RESULT_SQL_PREVIEW_MIN_CHARS = MAX_PERSISTED_TAB_SQL_CHARS - 1;
const REPLAY_SQL_FIELDS = ["resultReplayMetadataSql", "resultPageSql", "resultCountSql"] as const;
const TAB_RESULT_SQL_FIELDS = ["lastExecutedSql", "resultInputSql", "resultExecutedSql", "resultBaseSql", "resultSortedSql", ...REPLAY_SQL_FIELDS] as const;
const RUN_RESULT_SQL_FIELDS = ["sql", "resultInputSql", "resultExecutedSql", "resultBaseSql", "resultSortedSql", ...REPLAY_SQL_FIELDS] as const;
type SavedResultSqlBindings = Partial<Record<ResultSqlField, number | null>>;
type ResultSqlContent = string | ResultSqlRecoveryFile;
type ResultSqlFields = Partial<Record<ResultSqlField, string>>;

export interface SavedQueryResultRun {
  id: string;
  connectionId?: string;
  title: string;
  sequence: number;
  sql: string;
  resultInputSql?: string;
  resultExecutedSql?: string;
  resultExecutionTarget?: QueryTab["resultExecutionTarget"];
  resultReplayPlan?: QueryTab["resultReplayPlan"];
  resultReplayMetadataSql?: string;
  resultPageSql?: string;
  resultCountSql?: string;
  resultBaseSql?: string;
  resultSortedSql?: string;
  resultSqlBindings?: SavedResultSqlBindings;
  createdAt: number;
  pinned?: boolean;
  /** 标题是否为用户/多库执行显式指定；为假时结果标签改用来源名显示 */
  customTitle?: boolean;
  activeResultIndex?: number;
  resultCacheKey?: string;
  resultEvicted?: boolean;
  /** 结果来源（库名.表名 / 表名），用于结果标签命名；与结果 payload 分离，回收 payload 后仍可显示 */
  sourceLabel?: string;
  sourceName?: string;
  sourceLabelKind?: QueryResultSourceLabelKind;
}

export interface SavedOpenTab {
  id: string;
  createdAt?: number;
  title: string;
  customTitle?: boolean;
  /** 用户自定义的标签后缀，取代自动编号 */
  titleSuffix?: string;
  connectionId: string;
  database: string;
  /** 原连接已被删除但页签被保留时记录的原连接名，用于新建同名连接后重新绑定。 */
  detachedConnectionName?: string;
  catalog?: string;
  schema?: string;
  sql: string;
  /** Set when `sql` was truncated to MAX_PERSISTED_TAB_SQL_CHARS for persistence. */
  sqlTruncated?: boolean;
  /** Original SQL length before truncation, surfaced in the restore notice. */
  sqlTruncatedChars?: number;
  /** Absolute path of the recovery file holding the full SQL, when it was spilled. */
  sqlRecoveryPath?: string;
  /** SHA-256 of the complete UTF-8 SQL body, when recorded by a versioned spill. */
  sqlRecoveryFingerprint?: string;
  editorViewport?: QueryTab["editorViewport"];
  editorViewportUpdatedAt?: number;
  editorSelection?: QueryTab["editorSelection"];
  editorSelectionUpdatedAt?: number;
  editorBookmarks?: number[];
  editorBookmarksUpdatedAt?: number;
  editorFolds?: QueryTab["editorFolds"];
  originalSql?: string;
  savedSqlId?: string;
  isDefaultQuery?: boolean;
  externalSqlPath?: string;
  externalSqlCustomTitle?: boolean;
  externalSqlFileVersion?: QueryTab["externalSqlFileVersion"];
  externalSqlIgnoredFileVersion?: QueryTab["externalSqlIgnoredFileVersion"];
  externalSqlFileMissing?: boolean;
  lastExecutedSql?: string;
  resultInputSql?: string;
  resultExecutedSql?: string;
  resultExecutionTarget?: QueryTab["resultExecutionTarget"];
  resultReplayPlan?: QueryTab["resultReplayPlan"];
  resultReplayMetadataSql?: string;
  resultPageSql?: string;
  resultCountSql?: string;
  resultBaseSql?: string;
  resultSortedSql?: string;
  resultSqlBindings?: SavedResultSqlBindings;
  resultSqlContents?: ResultSqlContent[];
  resultSortColumn?: string;
  resultSortColumnIndex?: number;
  resultSortDirection?: QueryTab["resultSortDirection"];
  resultSortMode?: QueryTab["resultSortMode"];
  orderByInput?: string;
  structuredOrderByInput?: string;
  resultPageLimit?: number;
  resultPageOffset?: number;
  whereInput?: string;
  pinned?: boolean;
  mode?: QueryTab["mode"];
  pluginWorkbench?: QueryTab["pluginWorkbench"];
  pluginFilesystem?: QueryTab["pluginFilesystem"];
  autoCommit?: boolean;
  mqTenant?: string;
  mqInitialTab?: QueryTab["mqInitialTab"];
  nacosNamespace?: string;
  nacosNamespaceName?: string;
  structureTableName?: string;
  structureExactIdentity?: boolean;
  structureDraft?: QueryTab["structureDraft"];
  databaseSearchState?: QueryTab["databaseSearchState"];
  objectBrowser?: QueryTab["objectBrowser"];
  objectSource?: QueryTab["objectSource"];
  typeManagementDraft?: QueryTab["typeManagementDraft"];
  objectDetails?: QueryTab["objectDetails"];
  sourceView?: boolean;
  ddlViewer?: QueryTab["ddlViewer"];
  tableComment?: QueryTab["tableComment"];
  tableMeta?: QueryTab["tableMeta"];
  mongoEditTarget?: QueryTab["mongoEditTarget"];
  mongoQueryLanguage?: QueryTab["mongoQueryLanguage"];
  resultEvicted?: boolean;
  resultCacheKey?: string;
  resultRuns?: SavedQueryResultRun[];
  activeResultRunId?: string;
  resultAutoSave?: boolean;
  uiState?: QueryTab["uiState"];
}

export interface RestoredOpenTabs {
  tabs: QueryTab[];
  activeTabId: string | null;
}

/** Group membership persisted with the open-tabs payload. */
export interface PersistedEditorGroup {
  id: string;
  tabIds: string[];
  activeTabId: string | null;
}

/** Shared open-tabs transport payload — the single definition both backend adapters persist. */
export interface OpenTabsStatePayload {
  tabs: unknown[];
  activeTabId: string | null;
  closedQueryDrafts?: unknown[];
  /** Main-window draft copies awaiting reconciliation with a detached handoff. */
  ownershipBlockedDrafts?: SavedOwnershipBlockedDraft[];
  groups?: PersistedEditorGroup[];
  focusedGroupId?: string;
  orientation?: "vertical" | "horizontal";
  sizes?: number[];
}

export interface SavedOwnershipBlockedDraft {
  tab: SavedOpenTab;
  closed?: {
    groupId?: string;
    indexInGroup?: number;
  };
}

export type OpenTabsRestoreFilter = "all" | "pinned" | "recovery";
export interface OpenTabsRestoreOptions {
  queryOnly?: boolean;
  filter?: OpenTabsRestoreFilter;
  validConnectionIds?: Iterable<string>;
}

function shouldPersistTabSql(tab: QueryTab) {
  if (!tab.savedSqlId) return true;
  return tab.originalSql !== undefined && tab.sql !== tab.originalSql;
}

// Pending object-source tabs are transient work surfaces. Persisting one while
// its request is in flight would restore an empty source tab after restart,
// because the request itself is intentionally not durable.
function shouldPersistOpenTab(tab: QueryTab): boolean {
  return tab.mode !== "pl-routine" && (!tab.sourceLoad || !!tab.typeManagementDraft);
}

function restoredOriginalSql(tab: SavedOpenTab, mode: QueryTab["mode"], sql: string) {
  if (mode !== "query") return undefined;
  if (tab.externalSqlPath) return tab.originalSql ?? sql;
  if (tab.savedSqlId) return tab.originalSql ?? (sql ? "" : undefined);
  // Prefer the persisted originalSql so a clean prefilled query tab (sql === originalSql)
  // restores clean instead of being marked dirty. Older saved state without this field
  // falls through to "" (preserving prior behavior for user-edited scratch tabs).
  if (tab.originalSql !== undefined) return tab.originalSql;
  return "";
}

function restoredEditorSelection(tab: SavedOpenTab, docLength: number): QueryTab["editorSelection"] {
  const selection = tab.editorSelection;
  if (!selection || !Number.isFinite(selection.anchor) || !Number.isFinite(selection.head)) return undefined;
  return {
    anchor: Math.min(Math.max(0, Math.trunc(selection.anchor)), docLength),
    head: Math.min(Math.max(0, Math.trunc(selection.head)), docLength),
  };
}

function restoredEditorViewport(tab: SavedOpenTab): QueryTab["editorViewport"] {
  const viewport = tab.editorViewport;
  if (!viewport || !Number.isFinite(viewport.scrollTop) || !Number.isFinite(viewport.scrollLeft)) return undefined;
  return {
    scrollTop: Math.max(0, viewport.scrollTop),
    scrollLeft: Math.max(0, viewport.scrollLeft),
  };
}

const TAB_OUTPUT_VIEWS = new Set<TabOutputView>(["result", "graph", "summary", "explain", "chart", "messages", "profile"]);

function restoredTabUiState(tab: SavedOpenTab): QueryTab["uiState"] {
  const activeOutputView = tab.uiState?.activeOutputView;
  const redisResultViewMode = tab.uiState?.redisResultViewMode;
  const resultPaneOpen = tab.uiState?.resultPaneOpen;
  const restored: NonNullable<QueryTab["uiState"]> = {};
  if (activeOutputView && TAB_OUTPUT_VIEWS.has(activeOutputView)) restored.activeOutputView = activeOutputView;
  if (redisResultViewMode === "grid" || redisResultViewMode === "console") restored.redisResultViewMode = redisResultViewMode;
  if (typeof resultPaneOpen === "boolean") restored.resultPaneOpen = resultPaneOpen;
  if (tab.uiState?.page) {
    const sanitized = sanitizeTabUiState({ page: tab.uiState.page });
    if (sanitized?.page) restored.page = sanitized.page;
  }
  return Object.keys(restored).length > 0 ? restored : undefined;
}

function truncateForPersistence(value: string | undefined): string | undefined {
  if (value === undefined || value.length <= MAX_PERSISTED_TAB_SQL_CHARS) return value;
  const limit = MAX_PERSISTED_TAB_SQL_CHARS;
  const previous = value.charCodeAt(limit - 1);
  const next = value.charCodeAt(limit);
  const splitsSurrogatePair = previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return value.slice(0, splitsSurrogatePair ? limit - 1 : limit);
}

function persistedTabSql(tab: QueryTab, previewLargeSql: boolean): Pick<SavedOpenTab, "sql" | "sqlTruncated" | "sqlTruncatedChars" | "sqlRecoveryPath" | "sqlRecoveryFingerprint"> {
  if (!shouldPersistTabSql(tab)) return { sql: "" };
  if (tab.sqlTruncated) return { sql: tab.sql, sqlTruncated: true, sqlTruncatedChars: tab.sqlTruncatedChars, sqlRecoveryPath: tab.sqlRecoveryPath, sqlRecoveryFingerprint: tab.sqlRecoveryFingerprint };
  if (previewLargeSql && tab.sql.length > MAX_PERSISTED_TAB_SQL_CHARS) return { sql: truncateForPersistence(tab.sql)!, sqlTruncated: true, sqlTruncatedChars: tab.sql.length };
  return { sql: tab.sql };
}

function storeResultSqlBindings(tab: QueryTab, saved: SavedOpenTab) {
  const contents: ResultSqlContent[] = [];
  const indexByContent = new Map<string, number>();
  const save = (source: ResultSqlFields & { resultSqlRecovery?: ResultSqlRecovery }, target: ResultSqlFields, fields: readonly ResultSqlField[]) => {
    const bindings: SavedResultSqlBindings = {};
    for (const field of fields) {
      const recovery = source.resultSqlRecovery?.[field];
      const sql = source[field];
      if (recovery === undefined && (sql === undefined || sql.length < LEGACY_RESULT_SQL_PREVIEW_MIN_CHARS)) continue;
      if (recovery === null) bindings[field] = null;
      else {
        const content = recovery ?? sql!;
        const key = typeof content === "string" ? content : JSON.stringify([content.ownerTabId, content.sqlRecoveryPath, content.sqlRecoveryFingerprint, content.length]);
        let index = indexByContent.get(key);
        if (index === undefined) {
          index = contents.length;
          contents.push(content);
          indexByContent.set(key, index);
        }
        bindings[field] = index;
      }
      if (field === "sql") target.sql = "";
      else delete target[field];
    }
    return Object.keys(bindings).length ? bindings : undefined;
  };
  const tabBindings = save(tab, saved, TAB_RESULT_SQL_FIELDS);
  if (tabBindings) saved.resultSqlBindings = tabBindings;
  for (const [index, run] of (tab.resultRuns ?? []).entries()) {
    const savedRun = saved.resultRuns?.[index];
    if (!savedRun) break;
    const bindings = save(run, savedRun, RUN_RESULT_SQL_FIELDS);
    if (bindings) savedRun.resultSqlBindings = bindings;
  }
  if (contents.length) saved.resultSqlContents = contents;
}

function restoreResultSqlFields(saved: ResultSqlFields & { resultSqlBindings?: SavedResultSqlBindings }, contents: ResultSqlContent[] | undefined, fields: readonly ResultSqlField[]) {
  const values: ResultSqlFields = {};
  const recovery: ResultSqlRecovery = {};
  for (const field of fields) {
    const binding = saved.resultSqlBindings?.[field];
    if (binding !== undefined) {
      const content = typeof binding === "number" && Number.isSafeInteger(binding) && binding >= 0 ? contents?.[binding] : undefined;
      if (typeof content === "string") values[field] = content;
      else recovery[field] = content && typeof content === "object" ? content : null;
    } else {
      const sql = saved[field];
      // Older versions capped one character earlier to avoid splitting a surrogate pair.
      if (typeof sql === "string" && (sql.length === MAX_PERSISTED_TAB_SQL_CHARS || sql.length === LEGACY_RESULT_SQL_PREVIEW_MIN_CHARS)) recovery[field] = null;
      else if (typeof sql === "string") values[field] = sql;
    }
    if (recovery[field] !== undefined) values[field] = undefined;
  }
  return { ...values, resultSqlRecovery: Object.keys(recovery).length ? recovery : undefined };
}

export function serializeOpenTabs(tabs: QueryTab[], { previewLargeSql = false }: { previewLargeSql?: boolean } = {}): SavedOpenTab[] {
  return tabs.filter(shouldPersistOpenTab).map((tab) => {
    const persistedSql = persistedTabSql(tab, previewLargeSql);
    const saved: SavedOpenTab = {
      id: tab.id,
      ...(typeof tab.createdAt === "number" ? { createdAt: tab.createdAt } : {}),
      title: tab.title,
      ...(tab.customTitle ? { customTitle: true } : {}),
      ...(tab.titleSuffix?.trim() ? { titleSuffix: tab.titleSuffix.trim() } : {}),
      connectionId: tab.connectionId,
      database: tab.database,
      ...(tab.detachedConnectionName ? { detachedConnectionName: tab.detachedConnectionName } : {}),
      ...(tab.catalog !== undefined ? { catalog: tab.catalog } : {}),
      schema: tab.schema,
      ...persistedSql,
      ...(tab.editorViewport ? { editorViewport: tab.editorViewport } : {}),
      ...(tab.editorViewportUpdatedAt !== undefined ? { editorViewportUpdatedAt: tab.editorViewportUpdatedAt } : {}),
      ...(tab.editorSelection ? { editorSelection: tab.sqlRecoverySelection ?? tab.editorSelection } : {}),
      ...(tab.editorSelectionUpdatedAt !== undefined ? { editorSelectionUpdatedAt: tab.editorSelectionUpdatedAt } : {}),
      ...(tab.editorBookmarks?.length ? { editorBookmarks: normalizePersistedBookmarks(tab.editorBookmarks) } : {}),
      ...(tab.editorBookmarksUpdatedAt !== undefined ? { editorBookmarksUpdatedAt: tab.editorBookmarksUpdatedAt } : {}),
      ...(tab.savedSqlId && tab.editorFolds ? { editorFolds: tab.editorFolds } : {}),
      // File-backed drafts retain their baseline, including when the edited SQL is empty.
      // Clean file-backed tabs omit it so startup can hydrate the current file content.
      ...(tab.originalSql !== undefined && ((!tab.savedSqlId && !tab.externalSqlPath) || tab.sql !== tab.originalSql) ? { originalSql: tab.originalSql } : {}),
      savedSqlId: tab.savedSqlId,
      ...(tab.isDefaultQuery ? { isDefaultQuery: true } : {}),
      externalSqlPath: tab.externalSqlPath,
      ...(tab.externalSqlPath && tab.externalSqlCustomTitle ? { externalSqlCustomTitle: true } : {}),
      ...(tab.externalSqlFileVersion ? { externalSqlFileVersion: tab.externalSqlFileVersion } : {}),
      ...(tab.externalSqlIgnoredFileVersion ? { externalSqlIgnoredFileVersion: tab.externalSqlIgnoredFileVersion } : {}),
      ...(tab.externalSqlFileMissing ? { externalSqlFileMissing: true } : {}),
      ...(tab.lastExecutedSql !== undefined ? { lastExecutedSql: tab.lastExecutedSql } : {}),
      ...(tab.resultInputSql !== undefined ? { resultInputSql: tab.resultInputSql } : {}),
      ...(tab.resultExecutedSql !== undefined ? { resultExecutedSql: tab.resultExecutedSql } : {}),
      ...(tab.resultExecutionTarget ? { resultExecutionTarget: tab.resultExecutionTarget } : {}),
      ...(tab.resultReplayPlan ? { resultReplayPlan: tab.resultReplayPlan } : {}),
      ...(tab.resultReplayMetadataSql !== undefined ? { resultReplayMetadataSql: tab.resultReplayMetadataSql } : {}),
      ...(tab.resultPageSql !== undefined ? { resultPageSql: tab.resultPageSql } : {}),
      ...(tab.resultCountSql !== undefined ? { resultCountSql: tab.resultCountSql } : {}),
      ...(tab.resultBaseSql !== undefined ? { resultBaseSql: tab.resultBaseSql } : {}),
      ...(tab.resultSortedSql !== undefined ? { resultSortedSql: tab.resultSortedSql } : {}),
      ...(tab.resultSortColumn !== undefined ? { resultSortColumn: tab.resultSortColumn } : {}),
      ...(tab.resultSortColumnIndex !== undefined ? { resultSortColumnIndex: tab.resultSortColumnIndex } : {}),
      ...(tab.resultSortDirection !== undefined ? { resultSortDirection: tab.resultSortDirection } : {}),
      ...(tab.resultSortMode !== undefined ? { resultSortMode: tab.resultSortMode } : {}),
      ...(tab.orderByInput !== undefined ? { orderByInput: tab.orderByInput } : {}),
      ...(tab.structuredOrderByInput !== undefined ? { structuredOrderByInput: tab.structuredOrderByInput } : {}),
      ...(tab.resultPageLimit !== undefined ? { resultPageLimit: tab.resultPageLimit } : {}),
      ...(tab.resultPageOffset !== undefined ? { resultPageOffset: tab.resultPageOffset } : {}),
      ...(tab.whereInput !== undefined ? { whereInput: tab.whereInput } : {}),
      pinned: tab.pinned,
      mode: tab.mode,
      ...(tab.pluginWorkbench ? { pluginWorkbench: tab.pluginWorkbench } : {}),
      ...(tab.pluginFilesystem ? { pluginFilesystem: tab.pluginFilesystem } : {}),
      ...(tab.mode === "query" && tab.autoCommit !== undefined ? { autoCommit: tab.autoCommit } : {}),
      ...(tab.mqTenant !== undefined ? { mqTenant: tab.mqTenant } : {}),
      ...(tab.mqInitialTab !== undefined ? { mqInitialTab: tab.mqInitialTab } : {}),
      ...(tab.nacosNamespace !== undefined ? { nacosNamespace: tab.nacosNamespace } : {}),
      ...(tab.nacosNamespaceName !== undefined ? { nacosNamespaceName: tab.nacosNamespaceName } : {}),
      ...(tab.structureTableName !== undefined ? { structureTableName: tab.structureTableName } : {}),
      ...(tab.structureExactIdentity ? { structureExactIdentity: true } : {}),
      ...(tab.structureDraft ? { structureDraft: JSON.parse(JSON.stringify(tab.structureDraft)) } : {}),
      ...(tab.databaseSearchState ? { databaseSearchState: tab.databaseSearchState } : {}),
      objectBrowser: tab.objectBrowser,
      objectSource: tab.objectSource,
      ...(tab.typeManagementDraft ? { typeManagementDraft: JSON.parse(JSON.stringify(tab.typeManagementDraft)) } : {}),
      ...(tab.objectDetails ? { objectDetails: { ...tab.objectDetails } } : {}),
      ...(tab.sourceView ? { sourceView: true } : {}),
      ...(tab.ddlViewer ? { ddlViewer: { ...tab.ddlViewer } } : {}),
      ...(tab.tableComment !== undefined ? { tableComment: tab.tableComment } : {}),
      tableMeta: tab.tableMeta,
      ...(tab.mongoEditTarget !== undefined ? { mongoEditTarget: tab.mongoEditTarget } : {}),
      ...(tab.mongoQueryLanguage === "sql" ? { mongoQueryLanguage: "sql" as const } : {}),
      ...(tab.mode !== "data" && (tab.resultEvicted || (tab.mode === "query" && (tab.result || tab.results?.length || tab.activeResultRunId))) ? { resultEvicted: true } : {}),
      ...(tab.mode !== "data" && tab.resultCacheKey !== undefined ? { resultCacheKey: tab.resultCacheKey } : {}),
      ...(tab.mode === "query" && tab.resultRuns?.length
        ? {
            resultRuns: tab.resultRuns.map((run) => ({
              id: run.id,
              ...(run.multiDbExecution?.kind === "multi-db" ? { connectionId: run.multiDbExecution.target.connectionId } : run.connectionId !== undefined ? { connectionId: run.connectionId } : {}),
              title: run.title,
              sequence: run.sequence,
              sql: run.sql,
              ...(run.resultInputSql !== undefined ? { resultInputSql: run.resultInputSql } : {}),
              ...(run.resultExecutedSql !== undefined ? { resultExecutedSql: run.resultExecutedSql } : {}),
              ...(run.resultExecutionTarget ? { resultExecutionTarget: run.resultExecutionTarget } : {}),
              ...(run.resultReplayPlan ? { resultReplayPlan: run.resultReplayPlan } : {}),
              ...(run.resultReplayMetadataSql !== undefined ? { resultReplayMetadataSql: run.resultReplayMetadataSql } : {}),
              ...(run.resultPageSql !== undefined ? { resultPageSql: run.resultPageSql } : {}),
              ...(run.resultCountSql !== undefined ? { resultCountSql: run.resultCountSql } : {}),
              ...(run.resultBaseSql !== undefined ? { resultBaseSql: run.resultBaseSql } : {}),
              ...(run.resultSortedSql !== undefined ? { resultSortedSql: run.resultSortedSql } : {}),
              createdAt: run.createdAt,
              ...(run.sourceLabel ? { sourceLabel: run.sourceLabel } : {}),
              ...(run.sourceName ? { sourceName: run.sourceName } : {}),
              ...(run.sourceLabelKind ? { sourceLabelKind: run.sourceLabelKind } : {}),
              ...(run.customTitle ? { customTitle: true } : {}),
              ...(run.pinned ? { pinned: true } : {}),
              activeResultIndex: run.activeResultIndex,
              ...(run.resultCacheKey !== undefined ? { resultCacheKey: run.resultCacheKey } : {}),
              ...(run.resultEvicted ? { resultEvicted: true } : {}),
            })),
          }
        : {}),
      ...(tab.mode === "query" && tab.activeResultRunId !== undefined ? { activeResultRunId: tab.activeResultRunId } : {}),
      ...(tab.mode === "query" && typeof tab.resultAutoSave === "boolean" ? { resultAutoSave: tab.resultAutoSave } : {}),
      ...(tab.pluginWorkbench ? { pluginWorkbench: tab.pluginWorkbench } : {}),
      ...(tab.pluginFilesystem ? { pluginFilesystem: tab.pluginFilesystem } : {}),
      ...(tab.uiState ? { uiState: sanitizeTabUiState(tab.uiState) } : {}),
      ...(tab.mode === "query" && tab.resultAutoSave ? { resultAutoSave: true } : {}),
    };
    storeResultSqlBindings(tab, saved);
    return saved;
  });
}

export function isSavedOpenTab(value: unknown): value is SavedOpenTab {
  if (!value || typeof value !== "object") return false;
  const tab = value as Record<string, unknown>;
  return typeof tab.id === "string" && typeof tab.title === "string" && typeof tab.connectionId === "string" && typeof tab.database === "string" && (typeof tab.sql === "string" || typeof tab.savedSqlId === "string");
}

export function canTransferTabDraft(tab: QueryTab): boolean {
  return !tab.sourceLoad && !tab.sqlTruncated && (tab.pendingDataChangeCount ?? 0) <= 0 && !tab.hasPendingDataEditorDraft;
}

export function matchesTransferredDraft(current: QueryTab, expected: SavedOpenTab, live?: QueryTab): boolean {
  if (!canTransferTabDraft(current) || expected.sqlTruncated || (live && current.sql !== live.sql)) return false;
  const [saved] = serializeOpenTabs([current]);
  return (
    !!saved &&
    saved.id === expected.id &&
    (expected.createdAt === undefined || saved.createdAt === expected.createdAt) &&
    (saved.mode ?? "query") === (expected.mode ?? "query") &&
    saved.connectionId === expected.connectionId &&
    saved.database === expected.database &&
    (saved.catalog ?? "") === (expected.catalog ?? "") &&
    (saved.schema ?? "") === (expected.schema ?? "") &&
    saved.savedSqlId === expected.savedSqlId &&
    saved.externalSqlPath === expected.externalSqlPath &&
    saved.externalSqlFileVersion?.contentHash === expected.externalSqlFileVersion?.contentHash &&
    saved.sql === expected.sql &&
    (saved.originalSql ?? "") === (expected.originalSql ?? "") &&
    JSON.stringify(saved.structureDraft) === JSON.stringify(expected.structureDraft) &&
    JSON.stringify(saved.objectSource) === JSON.stringify(expected.objectSource) &&
    JSON.stringify(saved.typeManagementDraft) === JSON.stringify(expected.typeManagementDraft)
  );
}

function restoreOpenTabsArray(parsed: unknown, rawActiveTabId: string | null, options: OpenTabsRestoreOptions = {}): RestoredOpenTabs {
  if (!Array.isArray(parsed)) return { tabs: [], activeTabId: null };

  try {
    const validConnectionIds = options.validConnectionIds ? new Set(options.validConnectionIds) : undefined;
    const saved = parsed.filter(isSavedOpenTab);
    let restoredDebugger = false;
    const filtered = saved.filter((tab) => {
      const mode = tab.mode ?? "query";
      const recovery = restoreOracleTypeManagementDraft(tab.typeManagementDraft);
      const unfinishedTypeChange = !!recovery && recovery.state !== "complete";
      if (mode === "pl-routine") return false;
      if (options.queryOnly && mode !== "query") return false;
      if (options.filter === "pinned" && !tab.pinned && !unfinishedTypeChange) return false;
      if (options.filter === "recovery" && !unfinishedTypeChange) return false;
      // 删除连接时按策略保留下来的非 SQL 页签会带 detachedConnectionName，等新建同名连接后
      // 重绑；不能在恢复阶段因为连接「暂时不存在」就把它们丢掉，否则 keep-all-tabs 形同虚设。
      if (mode !== "query" && !tab.detachedConnectionName && validConnectionIds && !validConnectionIds.has(tab.connectionId)) return false;
      if (mode === "pl-debug") {
        if (restoredDebugger) return false;
        restoredDebugger = true;
      }
      return true;
    });
    const tabs: QueryTab[] = filtered.map((tab) => {
      const mode = tab.mode ?? "query";
      const sql = typeof tab.sql === "string" ? tab.sql : "";
      const awaitingSavedSql = !!tab.savedSqlId && !sql && tab.originalSql === undefined;
      let editorFolds: QueryTab["editorFolds"];
      if (mode === "query" && tab.savedSqlId) {
        editorFolds = awaitingSavedSql ? tab.editorFolds : restoreSavedSqlEditorFoldSnapshot(tab.editorFolds, sql);
      }
      const resultRuns =
        mode === "query"
          ? tab.resultRuns?.map((run) => {
              const resultSql = restoreResultSqlFields(run, tab.resultSqlContents, RUN_RESULT_SQL_FIELDS);
              return {
                ...run,
                ...resultSql,
                sql: resultSql.sql ?? "",
                resultExecutionTarget: run.resultExecutionTarget ? normalizeMultiDbExecutionTarget(run.resultExecutionTarget) : undefined,
                result: undefined,
                results: undefined,
                resultCacheState: run.resultCacheKey ? ("disk" as const) : undefined,
              };
            })
          : undefined;
      return {
        ...tab,
        ...restoreResultSqlFields(tab, tab.resultSqlContents, TAB_RESULT_SQL_FIELDS),
        resultSqlContents: undefined,
        resultExecutionTarget: tab.resultExecutionTarget ? normalizeMultiDbExecutionTarget(tab.resultExecutionTarget) : undefined,
        mode,
        mongoQueryLanguage: tab.mongoQueryLanguage === "sql" ? "sql" : undefined,
        sql,
        isExecuting: false,
        redisMonitorActive: false,
        isCancelling: false,
        queryExecutionStartedAt: undefined,
        // sourceLoad 是纯运行期态（serializeOpenTabs 不落盘）。这里显式清空，
        // 让「恢复后的 tab 不会停在加载中」成为不变量，而不是依赖白名单的副作用。
        sourceLoad: undefined,
        typeManagementDraft: mode === "query" ? restoreOracleTypeManagementDraft(tab.typeManagementDraft) : undefined,
        typeSourceEditing: false,
        executingResultRunId: undefined,
        editorViewport: restoredEditorViewport(tab),
        editorViewportUpdatedAt: Number.isSafeInteger(tab.editorViewportUpdatedAt) && tab.editorViewportUpdatedAt! >= 0 ? tab.editorViewportUpdatedAt : undefined,
        editorSelection: restoredEditorSelection(tab, sql.length),
        editorSelectionUpdatedAt: Number.isSafeInteger(tab.editorSelectionUpdatedAt) && tab.editorSelectionUpdatedAt! >= 0 ? tab.editorSelectionUpdatedAt : undefined,
        sqlRecoverySelection: tab.sqlTruncated && Number.isSafeInteger(tab.sqlTruncatedChars) && tab.sqlTruncatedChars! > sql.length ? restoredEditorSelection(tab, tab.sqlTruncatedChars!) : undefined,
        editorBookmarks: normalizePersistedBookmarks(tab.editorBookmarks),
        editorBookmarksUpdatedAt: Number.isSafeInteger(tab.editorBookmarksUpdatedAt) && tab.editorBookmarksUpdatedAt! >= 0 ? tab.editorBookmarksUpdatedAt : undefined,
        editorFolds,
        isExplaining: false,
        originalSql: restoredOriginalSql(tab, mode, sql),
        resultEvicted: mode === "data" ? undefined : tab.resultEvicted,
        resultCacheKey: mode === "data" ? undefined : tab.resultCacheKey,
        resultCacheState: mode !== "data" && tab.resultCacheKey ? "disk" : undefined,
        resultRuns,
        activeResultRunId: resultRuns?.some((run) => run.id === tab.activeResultRunId) ? tab.activeResultRunId : resultRuns?.[0]?.id,
        resultAutoSave: mode === "query" && typeof tab.resultAutoSave === "boolean" ? tab.resultAutoSave : undefined,
        uiState: restoredTabUiState(tab),
      };
    });
    const activeTabId = rawActiveTabId || null;

    return {
      tabs,
      activeTabId: tabs.some((tab) => tab.id === activeTabId) ? activeTabId : tabs[0]?.id || null,
    };
  } catch {
    return { tabs: [], activeTabId: null };
  }
}

export function restoreOpenTabsPayload(payload: { tabs?: unknown; activeTabId?: unknown } | null | undefined, options: OpenTabsRestoreOptions = {}): RestoredOpenTabs {
  if (!payload) return { tabs: [], activeTabId: null };
  return restoreOpenTabsArray(payload.tabs, typeof payload.activeTabId === "string" ? payload.activeTabId : null, options);
}

export function restoreOpenTabsState(rawTabs: string | null, rawActiveTabId: string | null, options: OpenTabsRestoreOptions = {}): RestoredOpenTabs {
  if (!rawTabs) return { tabs: [], activeTabId: null };

  try {
    return restoreOpenTabsArray(JSON.parse(rawTabs), rawActiveTabId, options);
  } catch {
    return { tabs: [], activeTabId: null };
  }
}

export interface OpenTabSqlSpill {
  tabId: string;
  /** Full editor SQL that exceeded the cap; the caller writes it to a recovery file. */
  sql: string;
}

export interface PlannedOpenTabs {
  savedTabs: SavedOpenTab[];
  spills: OpenTabSqlSpill[];
}

/**
 * Serialize tabs for persistence and report which editor SQL bodies were too
 * large to inline. The caller is responsible for writing each spill to a
 * recovery file before saving the preview. Keep the full text inline if the
 * spill cannot be written.
 */
export function planOpenTabSqlSpill(tabs: QueryTab[]): PlannedOpenTabs {
  const spills: OpenTabSqlSpill[] = [];
  for (const tab of tabs) {
    if (!shouldPersistOpenTab(tab) || !shouldPersistTabSql(tab)) continue;
    if (!tab.sqlTruncated && tab.sql.length > MAX_PERSISTED_TAB_SQL_CHARS) spills.push({ tabId: tab.id, sql: tab.sql });
  }
  return { savedTabs: serializeOpenTabs(tabs, { previewLargeSql: true }), spills };
}
