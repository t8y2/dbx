import type { QueryResultSourceLabelKind, QueryTab, TabOutputView } from "@/types/database";
import { sanitizeTabUiState } from "@/lib/tabs/tabUiState";
import { restoreOracleTypeManagementDraft } from "@/lib/table/oracleTypeManagement";
import { normalizePersistedBookmarks } from "@/lib/editor/workspaceBookmarks";
import { nativeJobAdminSelection } from "@/lib/database/nativeJobAdmin";
import { restoreSavedSqlEditorFoldSnapshot } from "@/lib/app/savedSqlEditorPosition";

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

export interface SavedQueryResultRun {
  id: string;
  connectionId?: string;
  title: string;
  sequence: number;
  sql: string;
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
  editorViewport?: QueryTab["editorViewport"];
  editorSelection?: QueryTab["editorSelection"];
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
  resultBaseSql?: string;
  resultSortedSql?: string;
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
  nativeJobPage?: QueryTab["nativeJobPage"];
  nativeJobAdmin?: QueryTab["nativeJobAdmin"];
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
  /** Tab-bar group ids collapsed in this pane. Absent means every group is expanded. */
  collapsedTabGroupIds?: string[];
}

/** Keep only real group ids. Anything else in a saved snapshot is ignored. */
export function collapsedTabGroupIdsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** Snapshots written before collapse persistence carry no ids and restore fully expanded. */
export function restorePersistedEditorGroup(group: Record<string, unknown>): PersistedEditorGroup {
  const collapsedTabGroupIds = collapsedTabGroupIdsFrom(group.collapsedTabGroupIds);
  return {
    id: String(group.id),
    tabIds: Array.isArray(group.tabIds) ? (group.tabIds as unknown[]).map(String) : [],
    activeTabId: typeof group.activeTabId === "string" ? group.activeTabId : null,
    ...(collapsedTabGroupIds.length > 0 ? { collapsedTabGroupIds } : {}),
  };
}

/** Returns false when the pane already holds exactly these ids, so callers can skip a redundant save. */
export function writeCollapsedTabGroupIds(group: Pick<PersistedEditorGroup, "collapsedTabGroupIds">, ids: Iterable<string>): boolean {
  const next = [...new Set(ids)].sort();
  const current = [...(group.collapsedTabGroupIds ?? [])].sort();
  if (next.length === current.length && next.every((id, index) => id === current[index])) return false;
  if (next.length > 0) group.collapsedTabGroupIds = next;
  else delete group.collapsedTabGroupIds;
  return true;
}

/**
 * Tracks which panes still owe the active-tab reveal for the workspace that was
 * just loaded. Each pane consumes its entry once, so a tab bar that remounts
 * later in the session keeps whatever the user collapsed since.
 */
export function createCollapsedTabGroupRevealTracker() {
  const pending = new Set<string>();
  return {
    arm(groups: readonly Pick<PersistedEditorGroup, "id" | "collapsedTabGroupIds">[]) {
      pending.clear();
      for (const group of groups) {
        if (group.collapsedTabGroupIds?.length) pending.add(group.id);
      }
    },
    consume(groupId: string): boolean {
      return pending.delete(groupId);
    },
  };
}

/** Shared open-tabs transport payload — the single definition both backend adapters persist. */
export interface OpenTabsStatePayload {
  tabs: unknown[];
  activeTabId: string | null;
  closedQueryDrafts?: unknown[];
  groups?: PersistedEditorGroup[];
  focusedGroupId?: string;
  orientation?: "vertical" | "horizontal";
  sizes?: number[];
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

// Restart and window transfers both require a self-contained tab. Pending
// creation targets, routine sessions and source loads belong to the original window.
export function canSerializeOpenTab(tab: Partial<Pick<QueryTab, "mode" | "sourceLoad" | "typeManagementDraft" | "structureCreationTargets" | "structureCreationTargetIndex" | "queryCreation" | "nativeJobCreationTargets">>): boolean {
  if (tab.nativeJobCreationTargets) return false;
  if (tab.structureCreationTargets && tab.structureCreationTargetIndex === undefined) return false;
  if (tab.queryCreation && tab.queryCreation.selected === undefined) return false;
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

function serializeDdlViewer(viewer: NonNullable<QueryTab["ddlViewer"]>): NonNullable<QueryTab["ddlViewer"]> {
  // Omit the raw/formatted runtime caches from open-tabs.json so huge DDLs are not duplicated on disk.
  const { originalSource: _originalSource, formattedSource: _formattedSource, ...persisted } = viewer;
  return {
    ...persisted,
    ...(persisted.preferences ? { preferences: { ...persisted.preferences } } : {}),
  };
}

function restoreDdlViewer(viewer: QueryTab["ddlViewer"]): QueryTab["ddlViewer"] {
  if (!viewer) return undefined;
  const { originalSource: _originalSource, formattedSource: _formattedSource, displayMode, ...rest } = viewer;
  return {
    ...rest,
    ...(displayMode === "formatted" || displayMode === "original" ? { displayMode } : {}),
    ...(rest.preferences ? { preferences: { ...rest.preferences } } : {}),
  };
}

function truncateForPersistence(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.length > MAX_PERSISTED_TAB_SQL_CHARS ? value.slice(0, MAX_PERSISTED_TAB_SQL_CHARS) : value;
}

function persistedTabSql(tab: QueryTab): Pick<SavedOpenTab, "sql" | "sqlTruncated" | "sqlTruncatedChars" | "sqlRecoveryPath"> {
  if (!shouldPersistTabSql(tab)) return { sql: "" };
  const recovery = tab.sqlRecoveryPath ? { sqlRecoveryPath: tab.sqlRecoveryPath } : {};
  if (tab.sql.length > MAX_PERSISTED_TAB_SQL_CHARS) {
    return { sql: tab.sql.slice(0, MAX_PERSISTED_TAB_SQL_CHARS), sqlTruncated: true, sqlTruncatedChars: tab.sql.length, ...recovery };
  }
  // A tab restored from a truncated payload keeps its marker (and recovery path)
  // so later saves keep pointing at the full content instead of silently
  // forgetting that the editor only holds a preview.
  return {
    sql: tab.sql,
    ...(tab.sqlTruncated ? { sqlTruncated: true, sqlTruncatedChars: tab.sqlTruncatedChars ?? tab.sql.length } : {}),
    ...recovery,
  };
}

export function serializeOpenTabs(tabs: QueryTab[]): SavedOpenTab[] {
  return tabs.filter(canSerializeOpenTab).map((tab) => {
    const persistedSql = persistedTabSql(tab);
    const viewingWorker = tab.parallelResultRuns?.some((run) => run.id === tab.activeResultRunId);
    const activeResultRunId = viewingWorker ? (tab.pendingResultRun?.previousRunId ?? tab.resultRuns?.[tab.resultRuns.length - 1]?.id) : (tab.activeResultRunId ?? tab.pendingResultRun?.previousRunId);
    return {
      ...(tab.mode === "database-jobs" && tab.nativeJobPage ? { nativeJobPage: { schema: tab.nativeJobPage.schema, kind: tab.nativeJobPage.kind, ...(tab.nativeJobPage.schedulerCategory ? { schedulerCategory: tab.nativeJobPage.schedulerCategory } : {}) } } : {}),
      ...((tab.mode === "database-jobs" || tab.mode === "dameng-jobs") && tab.nativeJobAdmin ? { nativeJobAdmin: nativeJobAdminSelection(tab.nativeJobAdmin) } : {}),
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
      sql: persistedSql.sql,
      ...(persistedSql.sqlTruncated ? { sqlTruncated: true, sqlTruncatedChars: persistedSql.sqlTruncatedChars } : {}),
      ...(persistedSql.sqlRecoveryPath ? { sqlRecoveryPath: persistedSql.sqlRecoveryPath } : {}),
      ...(tab.editorViewport ? { editorViewport: tab.editorViewport } : {}),
      ...(tab.editorSelection ? { editorSelection: tab.editorSelection } : {}),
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
      ...(tab.lastExecutedSql !== undefined ? { lastExecutedSql: truncateForPersistence(tab.lastExecutedSql) } : {}),
      ...(tab.resultBaseSql !== undefined ? { resultBaseSql: truncateForPersistence(tab.resultBaseSql) } : {}),
      ...(tab.resultSortedSql !== undefined ? { resultSortedSql: truncateForPersistence(tab.resultSortedSql) } : {}),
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
      ...(tab.ddlViewer ? { ddlViewer: serializeDdlViewer(tab.ddlViewer) } : {}),
      ...(tab.tableComment !== undefined ? { tableComment: tab.tableComment } : {}),
      tableMeta: tab.tableMeta,
      ...(tab.mongoEditTarget !== undefined ? { mongoEditTarget: tab.mongoEditTarget } : {}),
      ...(tab.mongoQueryLanguage === "sql" ? { mongoQueryLanguage: "sql" as const } : {}),
      ...(tab.mode !== "data" && tab.resultEvicted ? { resultEvicted: true } : {}),
      ...(tab.mode !== "data" && tab.resultEvicted && tab.resultCacheKey !== undefined ? { resultCacheKey: tab.resultCacheKey } : {}),
      ...(tab.mode === "query" && tab.resultRuns?.length
        ? {
            resultRuns: tab.resultRuns.map((run) => ({
              id: run.id,
              ...(run.multiDbExecution?.kind === "multi-db" ? { connectionId: run.multiDbExecution.target.connectionId } : run.connectionId !== undefined ? { connectionId: run.connectionId } : {}),
              title: run.title,
              sequence: run.sequence,
              sql: truncateForPersistence(run.sql) ?? "",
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
      ...(tab.mode === "query" && activeResultRunId !== undefined ? { activeResultRunId } : {}),
      ...(tab.mode === "query" && typeof tab.resultAutoSave === "boolean" ? { resultAutoSave: tab.resultAutoSave } : {}),
      ...(tab.pluginWorkbench ? { pluginWorkbench: tab.pluginWorkbench } : {}),
      ...(tab.pluginFilesystem ? { pluginFilesystem: tab.pluginFilesystem } : {}),
      ...(tab.uiState ? { uiState: sanitizeTabUiState(tab.uiState) } : {}),
      ...(tab.mode === "query" && tab.resultAutoSave ? { resultAutoSave: true } : {}),
    };
  });
}

function isSavedOpenTab(value: unknown): value is SavedOpenTab {
  if (!value || typeof value !== "object") return false;
  const tab = value as Record<string, unknown>;
  return typeof tab.id === "string" && typeof tab.title === "string" && typeof tab.connectionId === "string" && typeof tab.database === "string" && (typeof tab.sql === "string" || typeof tab.savedSqlId === "string");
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
          ? tab.resultRuns?.map((run) => ({
              ...run,
              result: undefined,
              results: undefined,
              resultCacheState: run.resultCacheKey ? ("disk" as const) : undefined,
            }))
          : undefined;
      return {
        ...tab,
        nativeJobWorkspace: undefined,
        nativeJobCreateRequest: undefined,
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
        ddlViewer: restoreDdlViewer(tab.ddlViewer),
        typeManagementDraft: mode === "query" ? restoreOracleTypeManagementDraft(tab.typeManagementDraft) : undefined,
        typeSourceEditing: false,
        executingResultRunId: undefined,
        pendingResultRun: undefined,
        parallelResultRuns: undefined,
        editorViewport: restoredEditorViewport(tab),
        editorSelection: restoredEditorSelection(tab, sql.length),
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
 * recovery file and stamping `sqlRecoveryPath` on the matching saved tab; when
 * the spill cannot be written the tab still restores with a truncated preview.
 */
export function planOpenTabSqlSpill(tabs: QueryTab[]): PlannedOpenTabs {
  const spills: OpenTabSqlSpill[] = [];
  for (const tab of tabs) {
    if (!canSerializeOpenTab(tab) || !shouldPersistTabSql(tab)) continue;
    if (tab.sql.length > MAX_PERSISTED_TAB_SQL_CHARS) spills.push({ tabId: tab.id, sql: tab.sql });
  }
  return { savedTabs: serializeOpenTabs(tabs), spills };
}
