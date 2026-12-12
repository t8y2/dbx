import { shouldReportOracleCompilationErrors } from "@/lib/query/oracleCompilationErrors";
import { hasShortDataGridSqlPage } from "@/lib/dataGrid/dataGridPagination";
import { createQueryRequestTiming } from "@/lib/queryRequestTiming";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { executeCursorOffsetPage } from "@/lib/query/queryCursorOffsetPagination";
import { mergeQueryMessages, queryResultMessages } from "@/lib/query/queryResultMessages";
import { appendNeo4jNodeCells, extractNeo4jNodeCells } from "@/lib/neo4j/neo4jNodeResult";
import { UPDATE_RESTORE_KEY, assertUpdateAllowsInteraction } from "@/lib/app/updatePreparation";
import { defineStore } from "pinia";
import { usePlDebugStore } from "@/stores/plDebugStore";
import { useRoutineExecutionStore, type RoutineCloseIntent, type RoutineExecutionTarget } from "@/stores/routineExecutionStore";
import type { PlRoutineTransactionEndReason } from "@/lib/backend/pl-routine";
import { isRedisMonitorCommand, startRedisMonitor } from "@/lib/redis/redisMonitor";
import { uuid } from "@/lib/common/utils";
import { computed, markRaw, nextTick, onScopeDispose, reactive, ref, shallowRef, toRaw, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useToast } from "@/composables/useToast";
import { savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { sanitizeTabPageUiState } from "@/lib/tabs/tabUiState";
import { mapPersistedBookmarks } from "@/lib/editor/workspaceBookmarks";
import { flushSqlDocumentBookmarks, markSqlDocumentBookmarksChanged, queueSqlDocumentBookmarks, restoreSqlDocumentBookmarks } from "@/lib/editor/sqlDocumentBookmarks";
import { nativeJobAdminEngine, nativeJobAdminSelection, nativeJobAdminSupported, type NativeJobAdminSelection } from "@/lib/database/nativeJobAdmin";
import type { DeletedConnectionTabKeepMode } from "@/lib/tabs/deletedConnectionTabs";
import type {
  BatchSqlExecution,
  BatchStatementExecutionItem,
  ConnectionConfig,
  DatabaseSearchTabState,
  DatabaseType,
  IndexInfo,
  NacosConfigEditorViewport,
  ObjectBrowserFilter,
  ObjectBrowserViewport,
  ObjectSource,
  ObjectSourceKind,
  PackageMemberFocus,
  QueryResult,
  QueryResultSourceColumnRef,
  QueryTab,
  TableInfoTab,
  TableStructureEditorTarget,
} from "@/types/database";
import { orderPinnedFirst } from "@/lib/app/pinnedItems";
import { canCancelQueryExecution } from "@/lib/sql/queryExecutionState";
import { isSqlErrorPositionDebugEnabled, logSqlErrorPosition, sqlErrorHasMessagePosition, sqlErrorMessageText } from "@/lib/sql/errorPosition";
import { buildExplainSql, parseExplainResult, parseDamengExplainText, parseOracleExplainText, parseDb2ExplainText, sqlServerExplainResult, type BuildExplainSqlResult, type ExplainPlanDatabaseType } from "@/lib/diagram/explainPlan";
import { mysqlExplainCompatibilityHint } from "@/lib/diagram/mysqlExplainCompatibility";
import {
  allEditableColumnsWriteable,
  allPrimaryKeysPresent,
  analyzeEditableQueryEditability,
  analyzeQueryDisplayStructure,
  analyzeSelectStructureForDisplay,
  foldUnquotedPostgresMetadataIdentifier,
  flattenSimpleDerivedTablesForDisplay,
  hasTopLevelKeyword,
  hasUnparsedQuerySource,
  resolveMetadataColumnName,
  resolveSourceColumnsByOrdinal,
  sourceColumnsForResult,
  type EditableQueryInfo,
  type EditableQuerySource,
  type QueryDisplayStructure,
} from "@/lib/sql/sqlAnalysis";
import { buildQueryWithHiddenPrimaryKeys, hiddenResultColumnIndexes, type HiddenPrimaryKeyProjection } from "@/lib/sql/editableQueryHiddenKeys";
import { currentTabWindowLabel, isDetachedTabWindow } from "@/lib/tabs/tabWindowTransfer";
import { reportTabWindowTransactionState, restoreTabWindowOwnership, type TabWindowTransactionState } from "@/lib/tabs/tabWindowOwnership";
import { loadWorkspaceWindow, saveWorkspaceWindow, listWorkspaceWindows } from "@/lib/app/workspaceWindows";
import {
  ACTIVE_TAB_STORAGE_KEY,
  MAX_PERSISTED_TAB_SQL_CHARS,
  OPEN_TABS_STORAGE_KEY,
  canTransferTabDraft,
  isSavedOpenTab,
  matchesTransferredDraft,
  planOpenTabSqlSpill,
  restoreOpenTabsPayload,
  serializeOpenTabs,
  type OpenTabsStatePayload,
  type SavedOpenTab,
  type SavedOwnershipBlockedDraft,
} from "@/lib/app/openTabsPersistence";
import { detachedSqlDraftReferences, preserveUnresolvedSqlReplicas, pruneOpenTabSqlRecovery, readOpenTabResultSql, restoreOpenTabSql, restoreWorkspaceSql, spillOpenTabResultSql, workspaceSqlDrafts, writeOpenTabSqlRecovery } from "@/lib/app/openTabsRecovery";
import {
  evaluateMongoAggregateSafety,
  evaluateMongoWriteSafety,
  mongoCollectionStatsToQueryResult,
  mongoCountToQueryResult,
  mongoDatabasesToQueryResult,
  mongoDistinctToQueryResult,
  mongoCreateIndexToQueryResult,
  mongoDocumentsToQueryResult,
  describeMongoCommandParseFailure,
  mongoDroppedIndexesToQueryResult,
  mongoFindLogicalTotal,
  mongoFindPageCoversLogicalLimit,
  mongoIndexesToQueryResult,
  planMongoFindPagination,
  mongoUseToQueryResult,
  mongoVersionToQueryResult,
  mongoBulkWriteToQueryResult,
  mongoScalarToQueryResult,
  mongoWriteToQueryResult,
  splitMongoCommandRanges,
  splitSiblingDbPrefix,
  type MongoAggregateSafetyOptions,
} from "@/lib/mongo/mongoShellCommand";
import { prepareMongoQueryText, type MongoQueryLanguage } from "@/lib/mongo/mongoSql";
import { refreshLoadedMongoIndexes } from "@/lib/mongo/mongoIndexMetadata";
import { redisCommandResultToQueryResult } from "@/lib/redis/redisQueryResult";
import { nextRedisCommandDb } from "@/lib/redis/redisCommandSession";
import { isRedisMutatingCommand } from "@/lib/redis/redisCommandTable";
import { extractGraphCells, graphResultRows, mergeGraphResults } from "@/lib/graph/graphResult";
import { formatRedisConsoleValue } from "@/lib/redis/redisValuePresentation";
import { usesAgentCursorForQuery, usesAgentCursorForTableData } from "@/lib/database/databaseDriverManifest";
import { connectionIsDorisFamilyCatalogCapable, defaultAutoCommitForDbType, isSchemaAware, supportsClearableQuerySchema, supportsTransaction, usesOracleStickyTransactionState, usesProvenReadOnlyStickyTransactionState } from "@/lib/database/databaseFeatureSupport";
import { canInsertTableRows, canUseKeylessRowPredicate, DBX_ROWID_COLUMN, isViewTableType, postgresAccessMethodSupportsTupleLocator, postgresTupleLocatorUnsupportedEngine, shouldIncludeSyntheticRowId, usesSyntheticRowIdKey } from "@/lib/table/tableEditing";
import { isPostgresTupleLocatorRejection, markRowIdLocatorUnsupported, rowIdLocatorTableKey, rowIdLocatorUnsupported, shouldKeepRowIdLocatorDisabled, shouldRetryWithoutRowIdLocator } from "@/lib/table/tableRowIdSupport";
import { TABLE_DATA_EXPORT_PAGE_SIZE } from "@/lib/table/tableDataExport";
import { repairRestoredDataTabTableIdentity, tableMetaForDataTab } from "@/lib/table/tableDataTabMeta";
import { isDataTabMetadataLifecycleStale } from "@/lib/sidebar/dataTabOpenPolicy";
import type { SqlInsertMode } from "@/lib/export/sqlInsertMode";
import { csvNullLiteralForMode, queryResultCsvNullLiteral } from "@/lib/export/csvNullMode";
import { SnapshotCompletionError, type ExportReadControl } from "@/lib/export/snapshotCompletion";
import { tableOpenPageLimit } from "@/lib/table/tableOpenPageLimit";
import { formatMetadataColumnTypeLabel } from "@/lib/dataGrid/dataGridColumnType";
import { getCachedTableMetadata, loadTableColumns, loadTableIndexes, loadTableMetadata, loadTableMetadataForExport, tableMetadataToDataTabMeta, updateCachedTableMetadataType, type TableMetadataRequest } from "@/lib/metadata/tableMetadataCache";
import { resolveCapturedLegacyLargeValueCells, type CapturedLegacyLargeValueExport } from "@/lib/dataGrid/legacyLargeValueExport";
import { loadVirtualRowIdentifier } from "@/lib/table/virtualRowIdentifier";
import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";
import { MetadataTaskLimiter } from "@/lib/metadata/metadataTaskLimiter";
import { formatDdlForDisplay } from "@/lib/sql/ddlDisplay";
import { findOraclePackageMember } from "@/lib/sql/oraclePackageMembers";
import { createIndexTable } from "@/lib/sql/sqlMetadataRefresh";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { foldUnquotedTableIdentifier, tableStructureIdentifierComparisonKey } from "@/lib/table/tableStructureEditorState";
import { applyDdlTextPreferences } from "@/lib/sql/ddlPreferences";
import { buildTableSelectSql, quoteTableDataIdentifier } from "@/lib/table/tableSelectSql";
import {
  connectionObjectTreeNodeSchema,
  connectionQueryExecutionSchema,
  connectionUsesDatabaseObjectTreeMode,
  effectiveDatabaseTypeForConnection,
  gaussdbCountQueryDopHint,
  jdbcConnectionUsesDriverRowOffset,
  metadataSchemaForConnection,
  sqlServerQualifiesSqlWithTabSchema,
} from "@/lib/database/jdbcDialect";
import { frontendDeadlineForConnection, frontendQueryTimeoutDelayMs, queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import { useTransactionChoiceStore } from "@/stores/transactionChoiceStore";
import { queryResultNameFromPreamble, queryResultSourceLabel, queryResultSourceNameParts } from "@/lib/sql/queryResultSource";
import { sqlServerCountUsesLocalTempTable } from "@/lib/query/queryResultCountSession";
import { stripPaginationRowNumber, trimQueryPageProbe } from "@/lib/query/queryPaginationResult";
import { prepareBatchQueryPagination, type BatchQueryPaginationPlan } from "@/lib/query/batchQueryPagination";
import { hashResultReplayTarget, resultReplayTargetIdentity } from "@/lib/query/resultReplayIdentity";
import { originalResultRowOrder } from "@/lib/dataGrid/resultKeyLocator";
import { mysqlTablePageBaseSql } from "@/lib/table/tableDataPageProbe";
import { beginDataGridNativeSelectionBlock, finishDataGridNativeSelectionBlock } from "@/lib/dataGrid/dataGridNativeSelection";
import { appendIndexedResultCells, remapIndexedResultCells, appendLargeValueCells, canUseTableDataLargeValuePreview, remapLargeValueCells, supportsTableDataLargeValuePreview, tableDataLargeValuePreviewOptions, TABLE_DATA_RESULT_MAX_BYTES } from "@/lib/dataGrid/dataGridLargeValues";
import { simpleDataGridOrderByReferencesMissingColumn, sortDataGridRowIndexes, type DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";
import { normalizeResultPageSize } from "@/lib/dataGrid/paginationPageSize";
import { agentProtocolQueryResultMaxRows, capSinglePagePaginationLimit, effectiveQueryResultMaxRows, limitQueryPagination, normalizeQueryResultMaxRows, queryResultLimitReached, resolveDiscreteQueryPaginationMaxRows, resolveQueryResultMaxRows } from "@/lib/dataGrid/queryResultRowLimit";
import { elasticsearchRestRequestRanges, executableStatementRanges, splitSqlStatementRanges, sqlStatementParameterOptionsForCompatibility, stripMysqlClientDisplayCommand, type MysqlDelimiterCommand } from "@/lib/sql/sqlStatementRanges";
import type { SqlParameterOptions } from "@/lib/sql/sqlParameters";
import { replaceSqlServerLeadingUseQuery, sqlServerLeadingUseScript, switchesDatabaseWithUseStatement, useDatabaseFromStatement } from "@/lib/sql/sqlCompletionLookupTarget";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import { selectLimitStyleForDatabase } from "@/lib/sql/sqlDialectSelectLimit";
import { externalSqlFileDisplayTitles, normalizeExternalSqlPath, relocateExternalSqlPathWithinFolder } from "@/lib/sql/sqlFileOpen";
import { clearDataGridPendingSnapshot, clearDataGridPendingSnapshotsForTab } from "@/composables/useDataGridEditor";
import { combineDataGridOrderByInputs, copyDataGridSortBuilderStatesForTab } from "@/composables/useDataGridSortBuilder";
import { beginClosingDataGridViewSnapshotsForTab, clearDataGridViewSnapshot, clearDataGridViewSnapshotsForTab } from "@/lib/dataGrid/dataGridViewStateCache";
import { beginClosingBrowserState, restoreDocumentBrowserState, saveDocumentBrowserState } from "@/lib/tabs/documentBrowserStateCache";
import { clearDataGridStructuredFilterStatesForTab, copyDataGridStructuredFilterStatesForTab } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
import { clearDataGridSearchStatesForTab } from "@/lib/dataGrid/dataGridSearchStatePersistence";
import { buildTabResultSnapshot, deleteTabResultSnapshot, pruneTabResultSnapshots, readTabResultSnapshot, tabResultCacheKey, writeTabResultSnapshot } from "@/lib/tabs/tabResultCache";
import { estimateQueryResultsBytes, selectInactiveResultEvictions } from "@/lib/tabs/queryResultSize";
import { queryResultBaseSql, queryResultExecutionSql, resultGridInstanceKey, syncTabTitleNumbers, TAB_TITLE_SUFFIX_MAX_LENGTH, tabDisplayTitle } from "@/lib/tabs/tabPresentation";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { batchSqlRecoverySql, batchSqlRecoveryState, mergeBatchQueryResults, offsetBatchQueryResultIndexes, prepareBatchSqlRecovery, type BatchSqlRecoveryAction } from "@/lib/query/batchSqlRecovery";
import { decodeQueryResultArchive, encodeQueryResultArchive, type DecodedQueryResultArchive } from "@/lib/query/queryResultArchive";
import * as api from "@/lib/backend/api";
import { createFrontendPluginRegistry } from "@/lib/plugins/frontendPlugin";
import { snapshotPluginWorkbenchContext } from "@/lib/plugins/pluginData";
import { usePluginBottomDock } from "@/lib/plugins/pluginBottomDock";
import { anySurfaceReferencesPluginConnection, pluginWorkbenchTitlesForConnection } from "@/lib/plugins/pluginConnectionSurfaces";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useExportTracker } from "@/composables/useExportTracker";
import { getDefaultExportExecutionMode } from "@/lib/export/exportExecutionMode";
import { recordQueryCancellationLatency, resourceLifecycleDiagnostics } from "@/lib/diagnostics/resourceLifecycleDiagnostics";
import { appendDebugLog } from "@/lib/backend/debugLog";
import { BackendErrorException, formatError, isManualTransactionSessionExpired, isMysqlSessionState, isUnsupportedManualTransactionMethod, LEGACY_BACKEND_ERROR_CODE, normalizeBackendError, type BackendError, type MysqlSessionState } from "@/lib/backend/errorUtils";
import {
  createSavedSqlEditorFoldSnapshot,
  createSavedSqlEditorPosition,
  initSavedSqlEditorPositions,
  refreshSavedSqlEditorPositions,
  restoreSavedSqlEditorFoldSnapshot,
  restoreSavedSqlEditorPosition,
  savedSqlFoldDocument,
  saveSavedSqlEditorPosition,
  type SavedSqlEditorFold,
} from "@/lib/app/savedSqlEditorPosition";
import { detachedWindowLabel, isDetachedWindow, resolveWindowContext } from "@/lib/app/windowContext";
import { detachedTabHandoffVersion, normalizeDetachedTabRuntime, type DetachedTabHandoff, type DetachedTabRuntimeState } from "@/lib/app/detachedTabHandoff";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { resolveSavedSqlExecutionTarget, savedSqlExecutionTargetFromFile, savedSqlExecutionTargetFromTab, type SavedSqlExecutionTarget, type SavedSqlOpenTargetMode } from "@/lib/savedSql/savedSqlExecutionTarget";
import { safeLocalStorageGet, safeLocalStorageRemove } from "@/lib/backend/safeStorage";
import { sqlTextFingerprint } from "@/lib/sql/sqlTextFingerprint";
import { loadEditableObjectSourceForEditor, oracleTriggerErrorEditorOffset } from "@/lib/table/objectSourceLoad";
import { assertSourceIdentity, captureSourceIdentity, renewSourceIdentity, type SourceIdentitySnapshot } from "@/lib/table/objectSourceIdentity";
import { buildEditableObjectSource, prepareRoutineSourceRun, supportsRoutineSourceReplaceOnRun } from "@/lib/table/objectSourceEditor";
import { oracleTriggerReadOptions } from "@/lib/database/oracleTriggerIdentity";
import { readOracleTriggerSource, prepareOracleTriggerPlan, type OracleTriggerSnapshot, type OracleTriggerExecutionResult, type OracleTriggerAction } from "@/lib/database/oracleTriggerPlan";
import { confirmOracleTriggerPlan } from "@/lib/database/oracleTriggerActions";
import { restoreOracleTypeManagementDraft, type OracleTypeManagementDraft } from "@/lib/table/oracleTypeManagement";
import { typeManagementRecordsEqual } from "@/lib/table/oracleTypeManagementRecord";
import { isOracleFamilyTypeSource, isTriggerSourceSaveSupported } from "@/lib/database/databaseObjectCapabilities";
import { disposeAllSqlServerActivityTraces, disposeSqlServerActivityTrace } from "@/lib/sqlserver/sqlServerActivityTraceRuntime";
import type { SavedSqlFile } from "@/types/database";
import i18n, { currentLocale } from "@/i18n";
import { translateBackendError } from "@/i18n/backend-errors";
import type { SqlExecutionTargetContext } from "@/lib/database/sqlExecutionTargetRegistry";
import { targetDefaultDatabase } from "@/lib/database/sqlExecutionTargetCapabilities";
import type { DriverProfileWorkspaceScope } from "@/lib/database/driverProfileExtensions";
import type { MultiDbExecutionTarget, MultiDbResultRunExecution } from "@/types/sqlExecution";

const QUERY_SURFACE_ACTIVATION_EVENT = "dbx:activate-query-surface";
export const QUERY_TAB_REVEAL_EVENT = "dbx:reveal-query-tab";

const ORACLE_LIKE_METADATA_TYPES = new Set<string>(["oracle", "dameng", "oceanbase-oracle"]);
const ORACLE_DEFERRED_LOB_TYPES = new Set<string>(["CLOB", "NCLOB", "BLOB", "BFILE", "XMLTYPE", "SYS.XMLTYPE"]);
const DB2_DEFERRED_LOB_TYPES = new Set<string>(["CLOB", "DBCLOB", "BLOB"]);

// Bounded concurrency for grouped-query display column loads, scoped per
// connection so different connections never block each other. Matches the
// project's existing completion-metadata concurrency policy (<2>).
const GROUPED_DISPLAY_METADATA_CONCURRENCY = 2;
const GROUPED_DISPLAY_LIMITER_SCOPE_PREFIX = "query-column-comments:";
const groupedDisplayMetadataLimiter = new MetadataTaskLimiter(GROUPED_DISPLAY_METADATA_CONCURRENCY, (event) => {
  console.debug("[DBX][metadata-load:grouped-display-limiter]", event);
});
const UPPERCASE_FOLDED_METADATA_TYPES = new Set<string>([...ORACLE_LIKE_METADATA_TYPES, "saphana", "db2"]);
// Engines whose SQL takes dbx's appended hidden primary-key projection. The rewrite
// quotes the key through the engine's own semantic dialect adapter, so Dameng and
// OceanBase Oracle mode ride the Oracle adapter and HighGo rides the PostgreSQL one
// (issue #10233: without this, a query that omits the primary key stays read-only
// even though the table has one).
const HIDDEN_QUERY_KEY_DATABASE_TYPES = new Set<DatabaseType>(["mysql", "postgres", "sqlserver", "oracle", "xugu", "dameng", "highgo", "oceanbase-oracle", "db2"]);
const QUERY_RESULT_EXPORT_UNSUPPORTED_ERROR = "Streaming export is unsupported for this query. Simplify it or use a supported driver.";
const BACKGROUND_CLIENT_SESSION_SUFFIXES = ["count", "explain", "export"] as const;
const CANCEL_QUERY_TIMEOUT_MS = 10_000;
const CANCEL_ACK_SETTLE_TIMEOUT_MS = 2_000;
const QUERY_METADATA_PREFLIGHT_BUDGET_MS = 1_000;
const QUERY_METADATA_PREFLIGHT_TIMEOUT = Symbol("query-metadata-preflight-timeout");
const SAVED_SQL_EDITOR_POSITION_PERSIST_DELAY_MS = 500;
type CloseConfirmContext = "tab" | "batch" | "app";

export interface EditorGroup {
  id: string;
  tabIds: string[];
  activeTabId: string | null;
}

export interface EditorWorkspacePersistState {
  groups: EditorGroup[];
  focusedGroupId: string;
  orientation: "vertical" | "horizontal";
  sizes: number[];
}

export type QueryMetadataPatch = Pick<QueryTab, "queryAnalysis" | "querySourceColumns" | "queryWriteTargets" | "queryEditabilityReason" | "tableMeta" | "resultColumnComments" | "resultColumnTypeLabels" | "queryDisplaySourceColumns">;

export interface WorkspaceDraftDiscard {
  tabIds: string[];
  apply: () => () => void;
}
type QueryDisplayMetadataReady = Pick<QueryMetadataPatch, "resultColumnComments" | "resultColumnTypeLabels" | "queryDisplaySourceColumns">;

interface BatchSqlResumeOptions {
  batch: BatchSqlExecution;
  previousResults: QueryResult[];
  startStatementIndex: number;
  continueOnError: boolean;
}

function hasHiddenPhysicalRowKey(databaseType: DatabaseType | undefined, hiddenPrimaryKeys: HiddenPrimaryKeyProjection[]): boolean {
  return hiddenPrimaryKeys.some((projection) => !usesSyntheticRowIdKey(databaseType, [projection.sourceName]));
}

function cloneTabDraft<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface ClosedTabHistoryEntry {
  tab: QueryTab;
  groupId?: string;
  indexInGroup?: number;
  keepQueryDraft?: boolean;
}

interface OwnershipBlockedDraft {
  tab: QueryTab;
  closed?: ClosedTabHistoryEntry;
  requiresNativeGrant: boolean;
}

function snapshotClosedTab(tab: QueryTab): QueryTab {
  return {
    ...tab,
    isExecuting: false,
    isCancelling: false,
    queryExecutionStartedAt: undefined,
    executionId: undefined,
    executingResultRunId: undefined,
    isExplaining: false,
    explainExecutionId: undefined,
    txnSessionId: undefined,
    result: undefined,
    results: undefined,
    resultSessionId: undefined,
    resultClientSessionId: undefined,
    sourceLoad: undefined,
    activeResultIndex: undefined,
    resultRuns: undefined,
    activeResultRunId: undefined,
    structureDraft: tab.structureDraft ? cloneTabDraft(tab.structureDraft) : undefined,
    tableMeta: tab.tableMeta
      ? {
          ...tab.tableMeta,
          columns: [...tab.tableMeta.columns],
          primaryKeys: [...tab.tableMeta.primaryKeys],
          ...(tab.tableMeta.virtualPrimaryKeys ? { virtualPrimaryKeys: [...tab.tableMeta.virtualPrimaryKeys] } : {}),
        }
      : undefined,
    objectBrowser: tab.objectBrowser ? { ...tab.objectBrowser } : undefined,
    objectSource: tab.objectSource ? { ...tab.objectSource } : undefined,
    editorViewport: tab.editorViewport ? { ...tab.editorViewport } : undefined,
    editorSelection: tab.editorSelection ? { ...tab.editorSelection } : undefined,
    editorBookmarks: tab.editorBookmarks ? [...tab.editorBookmarks] : undefined,
    uiState: tab.uiState ? cloneTabDraft(tab.uiState) : undefined,
  };
}

interface BuildQueryResultExportRequestOptions {
  exportId: string;
  filePath: string;
  format: "csv" | "xlsx" | "json" | "txt" | "sql";
  includeSqlSheet?: boolean;
  exportTableName?: string;
  exportSchema?: string;
  exportColumnTypes?: Array<string | null | undefined>;
  exportColumnExtras?: Array<string | null | undefined>;
  insertMode?: SqlInsertMode;
}

export interface OpenSavedSqlOptions {
  targetMode?: SavedSqlOpenTargetMode;
  reveal?: { line: number; column?: number };
}

interface OpenObjectSourceTabOptions {
  connectionId: string;
  database: string;
  title: string;
  schema?: string;
  catalog?: string;
  sql: string;
  objectSource: NonNullable<QueryTab["objectSource"]>;
}

/**
 * 请求身份：`objectSource.objectType` 要等 routine fallback 跑完才知道，所以
 * pending 去重只能按请求时的身份判定。请求身份必须含 objectType —— PACKAGE 与
 * PACKAGE_BODY 同名同 schema，仅靠 name+schema 会错误合并。
 */
interface ObjectSourceRequestIdentity {
  name: string;
  objectType: ObjectSourceKind;
  signature?: string;
}

interface OpenPendingObjectSourceTabOptions {
  connectionId: string;
  database: string;
  title: string;
  schema?: string;
  catalog?: string;
  initialEditing?: boolean;
  initialSection?: NonNullable<QueryTab["objectDetails"]>["section"];
  request: ObjectSourceRequestIdentity;
  /** 源码落地后要定位到的包成员；见 `QueryTab.objectSourceFocusMember`。 */
  focusMember?: PackageMemberFocus;
}

/**
 * 拿到源码也没有可编辑形态的对象类型：只填内容，不挂 objectSource。
 * （`App.vue` 的 Ctrl+click 路径有一份少了 `JOB` 的旧副本，是既有不一致。）
 * TRIGGER 例外：MySQL 系走 DROP+CREATE 的可执行语句，Oracle 系走
 * `runOracleTriggerSourceAction`（#14489）；其余方言的保存语义未适配，保持只读。
 */
const OBJECT_SOURCE_READ_ONLY_TYPES: readonly ObjectSourceKind[] = ["SEQUENCE", "TRIGGER", "TYPE", "TYPE_BODY", "JOB"];

/**
 * 「查看」与「编辑」拿到的文本本就不同的对象类型：OceanBase Oracle 的序列在查看态
 * 展示原生 `CREATE SEQUENCE`（信息量更大），编辑态才是可执行的 `ALTER SEQUENCE`，
 * 所以查看态不能落成可保存的源码 tab —— 否则 Ctrl+S 会把 `CREATE SEQUENCE` 当增量
 * 修改执行。其余类型（存储过程/函数/视图等）查看态与编辑态文本一致，查看态沿用
 * v0.6.17 行为，仍是带 objectSource 的可保存源码 tab。
 */
function isViewOnlySourceWithoutEditablePayload(initialEditing: boolean | undefined, objectType: ObjectSourceKind): boolean {
  return initialEditing === false && objectType === "SEQUENCE";
}

interface UpdateExecutionTargetOptions {
  persistSavedSqlTarget?: boolean;
  /** 用户显式选择了该 Schema（工具栏/对象选择器），允许 SQL Server 改写。 */
  schemaQualifiesSql?: boolean;
}

type DroppedTableObjectType = "TABLE" | "VIEW" | "MATERIALIZED_VIEW";

interface DroppedTableObjectTarget {
  connectionId: string;
  database: string;
  schema?: string;
  schemaCandidates?: Array<string | undefined>;
  name: string;
  objectType?: DroppedTableObjectType;
}

interface TableDataRefreshTarget {
  connectionId: string;
  database: string;
  schema?: string;
  schemaCandidates?: Array<string | undefined>;
  catalog?: string;
  name: string;
}

function tabClientSessionId(tab: Pick<QueryTab, "id">, suffix?: (typeof BACKGROUND_CLIENT_SESSION_SUFFIXES)[number]): string {
  return suffix ? `${tab.id}:${suffix}` : tab.id;
}

function normalizeWorkloadClientSessionId(clientSessionId?: string): string | undefined {
  // Match Rust str::trim, which uses Unicode White_Space, rather than JS trim.
  const sessionId = clientSessionId?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  return sessionId?.replaceAll(":", "_") || undefined;
}

// The export session is a separate connection, so it only sees committed data.
// An open manual transaction is passed along for the backend to read through.
function exportTxnSessionId(tab: Pick<QueryTab, "autoCommit" | "txnSessionId">): string | undefined {
  return tab.autoCommit === false ? tab.txnSessionId : undefined;
}

function resultRunCacheKey(tabId: string, runId: string): string {
  return `tab:${tabId}:run:${runId}`;
}

function normalizeOptionalSchema(schema: string | null | undefined): string {
  return schema?.trim() ?? "";
}

function droppedTableObjectSchemaCandidates(target: DroppedTableObjectTarget): Set<string> {
  const schemas = target.schemaCandidates?.length ? target.schemaCandidates : [target.schema];
  return new Set(schemas.map(normalizeOptionalSchema));
}

function markQueryResultRowsRaw(result: QueryResult): QueryResult {
  extractNeo4jNodeCells(result);
  extractGraphCells(result);
  markRaw(result.rows);
  if (result.neo4j_node_cells) markRaw(result.neo4j_node_cells);
  if (result.large_value_cells) markRaw(result.large_value_cells);
  if (result.raw_key_cells) markRaw(result.raw_key_cells);
  if (result.mongo_documents) markRaw(result.mongo_documents);
  if (result.mongo_copy_documents) markRaw(result.mongo_copy_documents);
  return result;
}

function markQueryResultsRowsRaw(results: QueryResult[]): QueryResult[] {
  for (const result of results) markQueryResultRowsRaw(result);
  return results;
}

function exactTotalFromIncompletePage(result: QueryResult, pageLimit: number | undefined, pageOffset: number | undefined, useAgentResultSession: boolean | undefined): number | undefined {
  if (typeof pageLimit !== "number" || result.truncated === true || result.page_has_more === true) return undefined;
  if (result.rows.length >= pageLimit && result.page_has_more !== false) return undefined;
  // Cursor-backed drivers must explicitly confirm exhaustion; an omitted
  // has_more value may come from an older driver or an exhausted row cap.
  if (useAgentResultSession && result.has_more !== false) return undefined;
  return (pageOffset ?? 0) + result.rows.length;
}

export function appendQueryResultSegment(previous: QueryResult, segment: QueryResult, maxRows: number): QueryResult {
  markQueryResultRowsRaw(segment);
  if (segment.execution_error) {
    throw segment.error ? new BackendErrorException(segment.error) : new BackendErrorException(String(segment.rows[0]?.[0] ?? "Failed to load the next result segment"));
  }
  if (previous.columns.length !== segment.columns.length || previous.columns.some((column, index) => column !== segment.columns[index])) {
    throw new Error("Result columns changed while loading the next segment");
  }
  const remainingRows = Math.max(0, maxRows - previous.rows.length);
  markQueryResultRowsRaw(previous);
  markQueryResultRowsRaw(segment);
  const appendedRowCount = Math.min(remainingRows, segment.rows.length);
  const appendParallelValues = <T>(existing: T[] | undefined, next: T[] | undefined): T[] | undefined => {
    if (!existing || !next) return undefined;
    if (existing.length !== previous.rows.length || next.length !== segment.rows.length) return undefined;
    return [...existing, ...next.slice(0, appendedRowCount)];
  };
  const sridByColumn = new Map<number, number | null>();
  for (const column of previous.spatial_columns ?? []) {
    sridByColumn.set(column.column_index, column.srid);
  }
  for (const column of segment.spatial_columns ?? []) {
    const existing = sridByColumn.get(column.column_index) ?? null;
    sridByColumn.set(column.column_index, existing ?? column.srid);
  }
  const spatial_columns = Array.from(sridByColumn.entries())
    .map(([column_index, srid]) => ({ column_index, srid }))
    .sort((a, b) => a.column_index - b.column_index);
  // Keep prior row objects intact so source-index based dirty/new/deleted state
  // remains valid, while bounding the in-memory result by the configured cap.
  return markQueryResultRowsRaw({
    ...segment,
    statement_index: previous.statement_index ?? segment.statement_index,
    sqlPage: segment.sqlPage ? { ...segment.sqlPage, limit: previous.sqlPage?.limit ?? segment.sqlPage.limit, offset: previous.sqlPage?.offset ?? segment.sqlPage.offset } : undefined,
    appended_from_row_count: previous.rows.length,
    rows: [...previous.rows, ...segment.rows.slice(0, appendedRowCount)],
    neo4j_node_cells: appendNeo4jNodeCells(previous, segment, appendedRowCount),
    graph_data: mergeGraphResults(previous.graph_data, graphResultRows(segment.graph_data, appendedRowCount), previous.rows.length),
    spatial_columns: spatial_columns.length > 0 ? spatial_columns : undefined,
    spatial_values: appendParallelValues(previous.spatial_values, segment.spatial_values),
    large_value_cells: appendLargeValueCells(previous.large_value_cells, segment.large_value_cells, previous.rows.length, appendedRowCount),
    raw_key_cells: appendIndexedResultCells(previous.raw_key_cells, segment.raw_key_cells, previous.rows.length, appendedRowCount),
    large_value_context: segment.large_value_context ?? previous.large_value_context,
    large_value_refs: [
      ...new Set([...(previous.large_value_refs ?? []), ...(segment.large_value_refs ?? []), ...(previous.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : [])), ...(segment.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))]),
    ],
    mongo_documents: appendParallelValues(previous.mongo_documents, segment.mongo_documents),
    mongo_copy_documents: appendParallelValues(previous.mongo_copy_documents, segment.mongo_copy_documents),
    execution_time_ms: (previous.execution_time_ms ?? 0) + (segment.execution_time_ms ?? 0),
    // A JDBC cursor's terminal page audits the entire original statement.
    // Independent page SQLs need every page sampled before a total is shown.
    server_execute_time_us: previous.session_id ? segment.server_execute_time_us : previous.server_execute_time_us !== undefined && segment.server_execute_time_us !== undefined ? previous.server_execute_time_us + segment.server_execute_time_us : undefined,
    client_request_wait_ms: previous.client_request_wait_ms !== undefined && segment.client_request_wait_ms !== undefined ? previous.client_request_wait_ms + segment.client_request_wait_ms : undefined,
    query_timings_ms:
      previous.query_timings_ms && segment.query_timings_ms ? Object.fromEntries([...new Set([...Object.keys(previous.query_timings_ms), ...Object.keys(segment.query_timings_ms)])].map((key) => [key, (previous.query_timings_ms![key] ?? 0) + (segment.query_timings_ms![key] ?? 0)])) : undefined,
    client_prepare_ms: previous.client_prepare_ms !== undefined && segment.client_prepare_ms !== undefined ? previous.client_prepare_ms + segment.client_prepare_ms : undefined,
    client_result_ms: previous.client_result_ms !== undefined && segment.client_result_ms !== undefined ? previous.client_result_ms + segment.client_result_ms : undefined,
    timing_page_count: (previous.timing_page_count ?? 1) + (segment.timing_page_count ?? 1),
    has_more: previous.rows.length + appendedRowCount >= maxRows ? false : segment.has_more,
    page_has_more: appendedRowCount < segment.rows.length ? true : segment.page_has_more,
  });
}

function markQueryResultRunsRowsRaw(resultRuns: NonNullable<QueryTab["resultRuns"]>): NonNullable<QueryTab["resultRuns"]> {
  for (const run of resultRuns) {
    if (run.result) markQueryResultRowsRaw(run.result);
    if (run.results) markQueryResultsRowsRaw(run.results);
    if (run.resultLocalSortOriginalRows) markRaw(run.resultLocalSortOriginalRows);
    if (run.resultLocalSortOriginalLargeValueCells) markRaw(run.resultLocalSortOriginalLargeValueCells);
    if (run.resultLocalSortOriginalRawKeyCells) markRaw(run.resultLocalSortOriginalRawKeyCells);
    if (run.resultLocalSortOriginalMongoDocuments) markRaw(run.resultLocalSortOriginalMongoDocuments);
    if (run.resultLocalSortOriginalMongoCopyDocuments) markRaw(run.resultLocalSortOriginalMongoCopyDocuments);
  }
  return resultRuns;
}

/** Drop heavyweight fields even when a deactivated DataGrid still retains the result object. */
function releaseResultObjectPayload(result: QueryResult): void {
  result.columns = [];
  result.rows = [];
  result.graph_data = undefined;
  result.column_types = undefined;
  result.column_sortables = undefined;
  result.spatial_columns = undefined;
  result.spatial_values = undefined;
  result.hidden_column_indexes = undefined;
  result.local_column_filters = undefined;
  result.local_hidden_column_keys = undefined;
  result.mongo_documents = undefined;
  result.neo4j_node_cells = undefined;
  result.mongo_copy_documents = undefined;
  result.large_value_cells = undefined;
  result.raw_key_cells = undefined;
  result.elasticsearch_raw_body = undefined;
  result.redis_console_output = undefined;
  result.messages = undefined;
  result.error = undefined;
  result.sourceLabel = undefined;
  result.sourceLabelKind = undefined;
  result.sourceQualifier = undefined;
  result.sourceName = undefined;
  result.sourceStatement = undefined;
}

function preservedResultIndex(results: QueryResult[], currentIndex: number | undefined, preserve: boolean | undefined): number | undefined {
  if (preserve !== true || typeof currentIndex !== "number" || currentIndex < 0 || currentIndex >= results.length) return undefined;
  return currentIndex;
}

function findSourceDocumentStatement(statements: ReturnType<typeof splitSqlStatementRanges>, sourceFrom: number) {
  let lower = 0;
  let upper = statements.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (statements[middle].to < sourceFrom) lower = middle + 1;
    else upper = middle;
  }
  const statement = statements[lower];
  return statement && statement.from <= sourceFrom ? statement : undefined;
}

function annotateQueryResultSources(results: QueryResult[], sql: string, database: string | undefined, databaseType?: DatabaseType, sourceOffset?: number, parameterOptions?: SqlParameterOptions, executedSql?: string, sourceDocumentSql?: string): { results: QueryResult[]; useDatabase?: string } {
  const statements = splitSqlStatementRanges(sql, databaseType, parameterOptions);
  // The backend positions errors against the SQL it actually received. When the
  // sent SQL was rewritten (pagination wrapper, injected hidden keys…), record
  // each statement's executed text so the error mapper can project the position
  // back onto `sourceStatement`.
  const executedStatements = executedSql && executedSql !== sql ? splitSqlStatementRanges(executedSql, databaseType, parameterOptions) : undefined;
  const alignedExecutedStatements = executedStatements && executedStatements.length === statements.length ? executedStatements : undefined;
  const documentStatements = sourceDocumentSql && sourceOffset !== undefined ? splitSqlStatementRanges(sourceDocumentSql, databaseType, parameterOptions) : [];
  let statementIndex = 0;
  let sourceDatabase = database;
  let useDatabase: string | undefined;
  for (const result of results) {
    const explicitIndex = Number.isInteger(result.statement_index) && result.statement_index! >= 0 ? result.statement_index : undefined;
    const sourceIndex = explicitIndex ?? statementIndex;
    statementIndex = Math.max(statementIndex, sourceIndex + 1);
    const statement = statements[sourceIndex];
    if (!statement) continue;
    annotateQueryResultSource(result, statement.sql, sourceDatabase, databaseType, sourceOffset === undefined ? undefined : { from: sourceOffset + statement.from, to: sourceOffset + statement.to });
    const executedStatement = alignedExecutedStatements?.[sourceIndex]?.sql;
    if (executedStatement && executedStatement !== statement.sql) {
      result.executedStatement = executedStatement;
      if (isSqlErrorPositionDebugEnabled()) {
        logSqlErrorPosition("executed-statement-drift", {
          statementIndex: sourceIndex,
          sourceStatement: statement.sql,
          executedStatement,
          resultIsError: result.execution_error === true,
          errorPosition: result.error?.errorPosition ?? null,
        });
      }
    }
    const documentStatement = sourceOffset === undefined ? undefined : findSourceDocumentStatement(documentStatements, sourceOffset + statement.from);
    const preamble = documentStatement ? sourceDocumentSql!.slice(documentStatement.hitFrom, documentStatement.from) : sql.slice(statement.hitFrom, statement.from);
    const customName = queryResultNameFromPreamble(preamble, { databaseType });
    if (customName) {
      result.sourceLabel = customName;
      result.sourceLabelKind = "comment";
      // 保留结构化来源，方便“来源表名”模式在注释存在时仍显示表名。
      // “注释”模式通过 sourceLabelKind 选择这个自定义名称。
    }
    const successfulUseDatabase = result.execution_error !== true ? useDatabaseFromStatement(statement.sql, databaseType) : undefined;
    if (successfulUseDatabase) {
      sourceDatabase = successfulUseDatabase;
      useDatabase = successfulUseDatabase;
    }
  }
  return { results, useDatabase };
}

/**
 * Annotate the synthesized error result of a thrown single-statement execution
 * so the row/column locate flow can map the backend position back to the editor.
 *
 * The core returns per-statement error results for batches, but a
 * single-statement failure aborts the whole execute-multi command, leaving the
 * frontend to synthesize the error result here. Only annotated when the error
 * actually carries a position — either typed (PostgreSQL) or parseable from the
 * message text (Oracle's Agent offset) — and the submission is a single statement
 * (a multi-statement thrown error's position cannot be attributed to one statement).
 */
function annotateSingleStatementErrorResult(errorResult: QueryResult, sourceSql: string, databaseType: DatabaseType | undefined, sourceOffset: number | undefined, parameterOptions: SqlParameterOptions | undefined, executedSql: string | undefined): void {
  if (!errorResult.error?.errorPosition && !sqlErrorHasMessagePosition(sqlErrorMessageText(errorResult))) return;
  if (splitSqlStatementRanges(sourceSql, databaseType, parameterOptions).length !== 1) return;
  annotateQueryResultSources([errorResult], sourceSql, undefined, databaseType, sourceOffset, parameterOptions, executedSql);
}

const NON_STREAMING_BATCH_DATABASE_TYPES = new Set<DatabaseType>(["sqlserver", "turso", "cloudflare-d1"]);
const liveBatchSqlExecutions = new WeakMap<QueryTab, BatchSqlExecution>();
// Per running batch: statements before this index are already settled by an
// earlier progress event of the same run.
const batchSqlProgressSettledEnds = new WeakMap<BatchSqlExecution, number>();

function isCompletedBatchStatement(item: BatchStatementExecutionItem): boolean {
  return item.status === "success" || item.status === "error";
}

function cloneBatchSqlExecution(batch: BatchSqlExecution | undefined): BatchSqlExecution | undefined {
  return batch ? { ...batch, executionTarget: batch.executionTarget ? { ...batch.executionTarget } : undefined, items: batch.items.map((item) => ({ ...item })) } : undefined;
}

function batchSqlExecutionFor(tab: QueryTab, executionId: string): BatchSqlExecution | undefined {
  const liveBatch = liveBatchSqlExecutions.get(tab);
  if (liveBatch?.executionId === executionId) return liveBatch;
  return tab.batchSqlExecution?.executionId === executionId ? tab.batchSqlExecution : undefined;
}

function clearLiveBatchSqlExecution(tab: QueryTab, executionId: string) {
  if (liveBatchSqlExecutions.get(tab)?.executionId === executionId) liveBatchSqlExecutions.delete(tab);
}

function createBatchSqlExecution(
  executionId: string,
  editorSql: string,
  submittedSql: string,
  databaseType: DatabaseType | undefined,
  sourceOffset: number | undefined,
  executionTarget: MultiDbExecutionTarget,
  parameterOptions?: SqlParameterOptions,
  timeoutSecsOverride?: number,
): BatchSqlExecution | undefined {
  const mysqlDelimiterCommands: MysqlDelimiterCommand[] = [];
  const statements = databaseType === "mongodb" ? splitMongoCommandRanges(submittedSql).map(({ from, to, text }) => ({ from, to, sql: text })) : splitSqlStatementRanges(submittedSql, databaseType, parameterOptions, mysqlDelimiterCommands);
  if (statements.length === 0) return undefined;
  if (statements.length > 1 && databaseType && NON_STREAMING_BATCH_DATABASE_TYPES.has(databaseType)) return undefined;
  const offset = sourceOffset ?? 0;
  return {
    executionId,
    submittedSql,
    ...(mysqlDelimiterCommands.length > 0 ? { mysqlDelimiterCommands } : {}),
    editorFingerprint: sqlTextFingerprint(editorSql),
    sourceOffset: offset,
    completed: 0,
    total: statements.length,
    startedAt: Date.now(),
    executionTarget: { ...executionTarget },
    ...(timeoutSecsOverride !== undefined ? { timeoutSecsOverride } : {}),
    items: statements.map((statement, statementIndex) => ({
      statementIndex,
      sql: statement.sql,
      from: offset + statement.from,
      to: offset + statement.to,
      status: statementIndex === 0 ? "running" : "pending",
      ...(statementIndex === 0 ? { startedAt: Date.now() } : {}),
    })),
  };
}

function applyBatchSqlProgress(
  tab: QueryTab,
  progress: {
    executionId: string;
    statementIndex: number;
    completed: number;
    total: number;
    success: boolean;
    executionTimeMs: number;
    affectedRows: number;
    error?: BackendError;
  },
  continueOnError: boolean,
  statementOffset = 0,
) {
  const batch = batchSqlExecutionFor(tab, progress.executionId);
  if (!batch) return;
  const statementIndex = statementOffset + progress.statementIndex;
  const item = batch.items[statementIndex];
  if (!item) return;
  // Statements complete in order and the desktop backend coalesces successful
  // ones, so an event also settles every statement since the previous event.
  // Walking only that gap and counting incrementally keeps a batch linear;
  // rescanning every statement per event made large scripts O(N²).
  const rawBatch = toRaw(batch);
  const settledStart = Math.max(statementOffset, batchSqlProgressSettledEnds.get(rawBatch) ?? statementOffset);
  const settledEnd = statementOffset + progress.completed - 1;
  let completed = batch.completed;
  for (let index = settledStart; index < settledEnd; index += 1) {
    const completedItem = batch.items[index];
    if (completedItem && (completedItem.status === "pending" || completedItem.status === "running")) {
      completedItem.status = "success";
      completed += 1;
    }
  }
  if (settledEnd > settledStart) batchSqlProgressSettledEnds.set(rawBatch, settledEnd);
  if (!isCompletedBatchStatement(item)) completed += 1;
  item.status = progress.success ? "success" : "error";
  item.executionTimeMs = progress.executionTimeMs;
  item.affectedRows = progress.affectedRows;
  item.errorDetails = progress.error;
  item.error = progress.error ? translateBackendError(i18n.global.t, progress.error) : undefined;
  batch.completed = completed;
  if ((progress.success || continueOnError) && progress.completed < progress.total) {
    const next = batch.items[statementOffset + progress.completed];
    if (next?.status === "pending") {
      next.status = "running";
      next.startedAt = Date.now();
    }
  }
}

function reconcileBatchSqlResults(tab: QueryTab, executionId: string, results: QueryResult[]) {
  const batch = batchSqlExecutionFor(tab, executionId);
  if (!batch) return;
  let fallbackIndex = 0;
  for (const result of results) {
    const statementIndex = Number.isInteger(result.statement_index) && result.statement_index! >= 0 ? result.statement_index! : fallbackIndex;
    fallbackIndex = Math.max(fallbackIndex, statementIndex + 1);
    const item = batch.items[statementIndex];
    if (!item) continue;
    const failed = result.execution_error === true;
    item.status = failed ? "error" : "success";
    item.executionTimeMs = result.execution_time_ms;
    item.affectedRows = result.affected_rows;
    item.errorDetails = failed ? result.error : undefined;
    item.error = failed ? (result.error ? translateBackendError(i18n.global.t, result.error, result.rows[0]?.[0]) : String(result.rows[0]?.[0] ?? "")) : undefined;
  }
  batch.completed = batch.items.filter(isCompletedBatchStatement).length;
}

function failBatchSqlExecution(tab: QueryTab, executionId: string, error: unknown, cancelled: boolean) {
  const batch = batchSqlExecutionFor(tab, executionId);
  if (!batch) return;
  const item = batch.items.find((candidate) => candidate.status === "running") ?? batch.items.find((candidate) => candidate.status === "pending");
  if (!item) return;
  item.status = cancelled ? "cancelled" : "error";
  item.errorDetails = cancelled ? undefined : (normalizeBackendError(error) ?? undefined);
  item.error = cancelled ? undefined : translateBackendError(i18n.global.t, error, error instanceof Error ? error.message : undefined);
  batch.completed = batch.items.filter(isCompletedBatchStatement).length;
}

function finishBatchSqlExecution(tab: QueryTab, executionId: string, cancelled: boolean) {
  const batch = batchSqlExecutionFor(tab, executionId);
  if (!batch) return;
  if (cancelled) {
    const cancelledError = [...batch.items].reverse().find((item) => item.status === "error" && (item.errorDetails?.code === "DBX-JDBC-2003" || /cancel|取消/i.test(item.error ?? "")));
    if (cancelledError) {
      cancelledError.status = "cancelled";
      cancelledError.error = undefined;
    }
  }
  let markedCancelled = false;
  for (const item of batch.items) {
    if (item.status === "running" && cancelled && !markedCancelled) {
      item.status = "cancelled";
      markedCancelled = true;
    } else if (item.status === "running" || item.status === "pending") {
      item.status = "skipped";
    }
  }
  batch.completed = batch.items.filter(isCompletedBatchStatement).length;
  batch.finishedAt = Date.now();
}

function sqlStatementWithoutLeadingComments(statement: string | undefined): string {
  let remaining = statement?.trimStart() ?? "";
  while (remaining) {
    if (remaining.startsWith("--")) {
      const newline = remaining.indexOf("\n");
      remaining = newline < 0 ? "" : remaining.slice(newline + 1).trimStart();
      continue;
    }
    if (remaining.startsWith("/*")) {
      const end = remaining.indexOf("*/", 2);
      if (end < 0) return "";
      remaining = remaining.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  return remaining;
}

function postgresTransactionBoundary(statement: string): { action: "begin" | "commit" | "rollback"; open: boolean } | undefined {
  const sql = sqlStatementWithoutLeadingComments(statement);
  if (!/^(?:BEGIN|START|COMMIT|END|ROLLBACK|ABORT)\b/i.test(sql)) return undefined;
  const tokens = tokenizeSqlSemantic(sql, "postgres").filter((token) => token.kind !== "comment");
  const command = tokens.map((token) => token.normalized).join(" ");
  if (/^(?:begin|start transaction)(?: |$)/.test(command)) return { action: "begin", open: true };
  const match = /^(commit|end|rollback|abort)(?: (?:work|transaction))?(?: and (chain|no chain))?(?: ;)?$/.exec(command);
  if (!match) return undefined;
  return { action: match[1] === "commit" || match[1] === "end" ? "commit" : "rollback", open: match[2] === "chain" };
}

function isOracleCurrentSchemaStatement(statement: string | undefined): boolean {
  return /^ALTER\s+SESSION\s+SET\s+CURRENT_SCHEMA\s*=/i.test(sqlStatementWithoutLeadingComments(statement));
}

function damengSetSchemaTarget(statement: string | undefined): string | undefined {
  const match = /^SET\s+SCHEMA\s+(?:"((?:[^"]|"")+)"|([\p{ID_Start}_][\p{ID_Continue}$#]*))\s*;?\s*$/iu.exec(sqlStatementWithoutLeadingComments(statement));
  return match?.[1]?.replace(/""/g, '"') ?? match?.[2]?.toUpperCase();
}

function isSapHanaSetSchemaStatement(statement: string | undefined): boolean {
  return /^SET\s+SCHEMA\s+(?:"(?:[^"]|"")*"|[A-Za-z_][\w$#]*)\s*;?\s*$/i.test(sqlStatementWithoutLeadingComments(statement));
}

function sapHanaCurrentSchemaFromResult(result: QueryResult): string | undefined {
  const schema = result.rows[0]?.[0];
  return typeof schema === "string" && schema.trim() ? schema.trim() : undefined;
}

function annotateQueryResultSource(result: QueryResult, sourceStatement: string, database?: string, databaseType?: DatabaseType, sourceRange?: { from: number; to: number }): QueryResult {
  result.sourceStatement = sourceStatement;
  if (sourceRange) {
    result.sourceFrom = sourceRange.from;
    result.sourceTo = sourceRange.to;
  }
  const parts = databaseType ? queryResultSourceNameParts(sourceStatement, { database, databaseType }) : undefined;
  if (parts) {
    // 同时保留结构化来源信息：结果集页签可以按设置只展示对象名，避免退化成字符串切割
    result.sourceQualifier = parts.qualifier;
    result.sourceName = parts.name;
    const label = parts.qualifier ? `${parts.qualifier}.${parts.name}` : parts.name;
    if (label) {
      result.sourceLabel = label;
      result.sourceLabelKind = "source";
    }
  }
  return result;
}

export function canonicalizeQueryResultSourceLabel(currentLabel: string, sourceStatement: string, tableMeta: { tableName: string; schema?: string; database?: string }, options: { database?: string; databaseType?: DatabaseType } = {}): string | undefined {
  const canonicalTableName = tableMeta.tableName?.trim();
  if (!canonicalTableName) return undefined;

  const autoLabel = queryResultSourceLabel(sourceStatement, options);
  if (!autoLabel || autoLabel.toLowerCase() !== currentLabel.toLowerCase()) {
    return undefined;
  }

  const lastDot = currentLabel.lastIndexOf(".");
  if (lastDot < 0) {
    return canonicalTableName;
  }

  const existingQualifier = currentLabel.slice(0, lastDot);
  const lowerQualifier = existingQualifier.toLowerCase();
  let qualifier = existingQualifier;
  if (tableMeta.schema?.trim() && tableMeta.schema.trim().toLowerCase() === lowerQualifier) {
    qualifier = tableMeta.schema.trim();
  } else if (tableMeta.database?.trim() && tableMeta.database.trim().toLowerCase() === lowerQualifier) {
    qualifier = tableMeta.database.trim();
  }

  return `${qualifier}.${canonicalTableName}`;
}

function elasticsearchHttpErrorStatus(result: QueryResult): number | undefined {
  const statusIndex = result.columns.findIndex((column) => column.toLowerCase() === "status");
  if (statusIndex < 0) return undefined;
  const value = result.rows[0]?.[statusIndex];
  const status = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isInteger(status) && status >= 400 ? status : undefined;
}

function displayedQueryMetadataSql(tab: QueryTab, fallbackSql: string): string {
  return tab.results?.length ? (tab.result?.sourceStatement ?? fallbackSql) : fallbackSql;
}

async function withFrontendQueryTimeout<T>(promise: Promise<T>, timeoutSecs: number, message: string, onTimeout?: () => void): Promise<T> {
  const timeoutMs = frontendQueryTimeoutDelayMs(timeoutSecs);
  if (timeoutMs === undefined) return promise;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error(message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withCancelQueryTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Cancel request timed out after 10s.")), CANCEL_QUERY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForQueryMetadataPreflight<T>(promise: Promise<T>): Promise<T | typeof QUERY_METADATA_PREFLIGHT_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof QUERY_METADATA_PREFLIGHT_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(QUERY_METADATA_PREFLIGHT_TIMEOUT), QUERY_METADATA_PREFLIGHT_BUDGET_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeUppercaseFoldedMetadataIdentifier(dbType: string, identifier: string | undefined, quoted?: boolean) {
  if (!identifier || quoted || !UPPERCASE_FOLDED_METADATA_TYPES.has(dbType)) return identifier;
  return identifier.toUpperCase();
}

function normalizeUppercaseFoldedQueryAnalysis(dbType: string, analysis: EditableQueryInfo, schema: string | undefined, tableName: string): EditableQueryInfo {
  if (!UPPERCASE_FOLDED_METADATA_TYPES.has(dbType)) return analysis;
  return {
    ...analysis,
    schema,
    tableName,
    sources: analysis.sources?.map((source) => ({
      ...source,
      schema: normalizeUppercaseFoldedMetadataIdentifier(dbType, source.schema, source.schemaQuoted),
      tableName: normalizeUppercaseFoldedMetadataIdentifier(dbType, source.tableName, source.tableNameQuoted)!,
    })),
    columns: analysis.columns.map((column) => ({
      ...column,
      sourceName: normalizeUppercaseFoldedMetadataIdentifier(dbType, column.sourceName, column.sourceNameQuoted),
    })),
  };
}

function editableQuerySources(analysis: EditableQueryInfo): EditableQuerySource[] {
  return analysis.sources?.length
    ? analysis.sources
    : [
        {
          key: `${analysis.tableAlias ?? analysis.tableName}:0`,
          catalog: analysis.catalog,
          catalogQuoted: analysis.catalogQuoted,
          schema: analysis.schema,
          schemaQuoted: analysis.schemaQuoted,
          tableName: analysis.tableName,
          tableNameQuoted: analysis.tableNameQuoted,
          alias: analysis.tableAlias,
        },
      ];
}

function projectsAllColumnsForSource(analysis: EditableQueryInfo, sourceKey: string): boolean {
  return analysis.selectStar || analysis.columns.some((column) => column.star && (!column.sourceKey || column.sourceKey === sourceKey));
}

function queryProjectsDeferredLob(databaseType: DatabaseType, analysis: EditableQueryInfo, sourceKey: string, columns: readonly { name: string; data_type: string }[]): boolean {
  const deferredTypes = databaseType === "oracle" || databaseType === "oceanbase-oracle" ? ORACLE_DEFERRED_LOB_TYPES : databaseType === "db2" ? DB2_DEFERRED_LOB_TYPES : undefined;
  if (!deferredTypes) return false;
  const deferredColumns = new Set(
    columns
      .filter((column) => {
        const normalized = column.data_type.trim().toUpperCase();
        return deferredTypes.has(normalized) || deferredTypes.has(normalized.split("(", 1)[0]!.trim());
      })
      .map((column) => column.name.toLowerCase()),
  );
  if (deferredColumns.size === 0) return false;
  if (projectsAllColumnsForSource(analysis, sourceKey)) return true;
  return analysis.columns.some((column) => column.sourceName && column.sourceKey === sourceKey && deferredColumns.has(column.sourceName.toLowerCase()));
}

function columnsAllowDeferredLobMarkers(columns: readonly { name: string }[]): boolean {
  return !columns.some((column) => column.name.toUpperCase().startsWith("__DBX_LARGE_VALUE_BYTES_"));
}

function cloneAnalysisForSource(analysis: EditableQueryInfo, source: EditableQuerySource): EditableQueryInfo {
  return {
    ...analysis,
    catalog: source.catalog,
    catalogQuoted: source.catalogQuoted,
    schema: source.schema,
    schemaQuoted: source.schemaQuoted,
    tableName: source.tableName,
    tableNameQuoted: source.tableNameQuoted,
    tableAlias: source.alias,
    editableSourceKey: source.key,
    allowInsertDelete: analysis.sources?.length || analysis.distinct ? false : analysis.allowInsertDelete,
  };
}

function resolveSourceColumnName(dbType: string, columnName: string, quoted: boolean | undefined, tableColumns: readonly { name: string }[]): string | undefined {
  return resolveMetadataColumnName(
    dbType,
    columnName,
    quoted,
    tableColumns.map((column) => column.name),
  );
}

function bindColumnsForSource(
  dbType: string,
  analysis: EditableQueryInfo,
  source: EditableQuerySource,
  tableColumns: readonly { name: string }[],
  allSourceColumns: Array<{ source: EditableQuerySource; columns: readonly { name: string }[] }> = [{ source, columns: tableColumns }],
): EditableQueryInfo {
  return {
    ...analysis,
    columns: analysis.columns.map((column) => {
      if (!column.sourceName) return column;
      if (column.sourceKey) {
        if (column.sourceKey !== source.key) return column;
        if ((dbType === "oracle" || dbType === "oceanbase-oracle") && !column.sourceNameQuoted && column.sourceName.toUpperCase() === "ROWID") return column;
        const canonicalName = resolveSourceColumnName(dbType, column.sourceName, column.sourceNameQuoted, tableColumns);
        return { ...column, sourceName: canonicalName };
      }
      if (column.sourceQualifier) return column;
      if (dbType === "oceanbase-oracle" && !column.sourceNameQuoted && column.sourceName.toUpperCase() === "ROWID" && editableQuerySources(analysis).length === 1) {
        return { ...column, sourceKey: source.key };
      }
      const matchingSources = allSourceColumns.flatMap((entry) => {
        const canonicalName = resolveSourceColumnName(dbType, column.sourceName!, column.sourceNameQuoted, entry.columns);
        return canonicalName ? [{ source: entry.source, canonicalName }] : [];
      });
      if (matchingSources.length !== 1 || matchingSources[0]?.source.key !== source.key) return column;
      return { ...column, sourceName: matchingSources[0].canonicalName, sourceKey: source.key };
    }),
  };
}

function primaryKeysPresentForSource(dbType: string, primaryKeys: string[], resultColumns: string[], analysis: EditableQueryInfo, sourceKey: string, tableColumns: readonly { name: string }[]): boolean {
  if (!analysis.selectStar) return allPrimaryKeysPresent(primaryKeys, resultColumns, analysis, sourceKey, dbType as DatabaseType);
  const metadataNames = tableColumns.map((column) => column.name);
  const canonicalResultColumns = resultColumns.flatMap((column) => {
    const canonicalName = resolveMetadataColumnName(dbType, column, undefined, metadataNames);
    return canonicalName ? [canonicalName] : [];
  });
  return allPrimaryKeysPresent(primaryKeys, canonicalResultColumns);
}

function expandStarProjectionColumnsForSource(analysis: EditableQueryInfo, source: EditableQuerySource, tableColumns: readonly { name: string }[]): EditableQueryInfo {
  if (analysis.selectStar || !analysis.columns.some((column) => column.star)) return analysis;
  return {
    ...analysis,
    columns: analysis.columns.flatMap((column) => {
      if (!column.star) return [column];
      if (column.sourceKey && column.sourceKey !== source.key) return [column];
      return tableColumns.map((tableColumn) => ({
        sourceName: tableColumn.name,
        sourceNameQuoted: true,
        ...(column.sourceQualifier ? { sourceQualifier: column.sourceQualifier } : {}),
        sourceKey: source.key,
        resultName: tableColumn.name,
        resultNameQuoted: true,
        expression: column.sourceQualifier ? `${column.sourceQualifier}.${tableColumn.name}` : tableColumn.name,
      }));
    }),
  };
}

let saveTabsQueue = Promise.resolve();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistGeneration = 0;
/** Monotonic id for content-search jump requests; lets repeated clicks on the same result re-trigger the editor reveal. */
let contentRevealSeq = 0;
/** Monotonic id for data-grid column reveal requests; lets repeated clicks on the same column re-trigger grid scroll and highlight. */
let gridRevealColumnSeq = 0;

async function saveTabs(tabs: QueryTab[], activeTabId: string | null, workspace: EditorWorkspacePersistState, closedDrafts: ClosedTabHistoryEntry[], blockedDrafts: readonly OwnershipBlockedDraft[], afterSave?: (payloads: readonly OpenTabsStatePayload[]) => Promise<void>): Promise<void> {
  if (isDetachedWindow()) return;
  const draftById = new Map(closedDrafts.map((draft) => [draft.tab.id, draft]));
  for (const tab of tabs) draftById.delete(tab.id);
  const openIds = new Set(tabs.map((tab) => tab.id));
  const blockedById = new Map(blockedDrafts.filter(({ tab }) => !openIds.has(tab.id) && !draftById.has(tab.id)).map((draft) => [draft.tab.id, draft]));
  const allTabs = [...tabs, ...Array.from(draftById.values(), (draft) => draft.tab), ...Array.from(blockedById.values(), (draft) => draft.tab)];
  const { savedTabs, spills } = planOpenTabSqlSpill(allTabs);
  const unresolvedIds = new Set(allTabs.filter((tab) => tab.sqlTruncated).map((tab) => tab.id));
  const closedQueryDrafts = savedTabs.flatMap((tab) => {
    const draft = draftById.get(tab.id);
    return draft ? [{ tab, groupId: draft.groupId, indexInGroup: draft.indexInGroup }] : [];
  });
  const ownershipBlockedDrafts = savedTabs.flatMap((tab): SavedOwnershipBlockedDraft[] => {
    const blocked = blockedById.get(tab.id);
    if (!blocked) return [];
    return [{ tab, ...(blocked.closed ? { closed: { groupId: blocked.closed.groupId, indexInGroup: blocked.closed.indexInGroup } } : {}) }];
  });
  const payload: OpenTabsStatePayload = {
    tabs: savedTabs.filter((tab) => !draftById.has(tab.id) && !blockedById.has(tab.id)),
    activeTabId,
    ...(closedQueryDrafts.length ? { closedQueryDrafts } : {}),
    ...(ownershipBlockedDrafts.length ? { ownershipBlockedDrafts } : {}),
    ...(tabs.length > 0
      ? {
          groups: workspace.groups.map((group) => ({ ...group, tabIds: [...group.tabIds] })),
          focusedGroupId: workspace.focusedGroupId,
          orientation: workspace.orientation,
          sizes: [...workspace.sizes],
        }
      : {}),
  };
  saveTabsQueue = saveTabsQueue
    .catch(() => undefined)
    .then(async () => {
      // Keep recovery files and their workspace snapshot in the same save order.
      // A later reopen must not be overwritten by an earlier close still spilling SQL.
      for (const { tabId, sql } of spills) {
        const saved = savedTabs.find((candidate) => candidate.id === tabId)!;
        const reference = await writeOpenTabSqlRecovery(tabId, sql);
        if (reference) Object.assign(saved, reference);
        else {
          saved.sql = sql;
          delete saved.sqlTruncated;
          delete saved.sqlTruncatedChars;
        }
      }
      for (const saved of savedTabs) await spillOpenTabResultSql(saved);
      const written: OpenTabsStatePayload[] = [];
      if (isTauriRuntime()) {
        await saveWorkspaceWindow(payload);
        written.push(payload);
      }
      if (!isTauriRuntime() || !isDetachedTabWindow()) {
        const fallback = isTauriRuntime() && unresolvedIds.size ? await preserveUnresolvedSqlReplicas(payload, await api.loadOpenTabsState(), unresolvedIds) : payload;
        await api.saveOpenTabsState(fallback);
        written.push(fallback);
      }
      await afterSave?.(written);
      if (isTauriRuntime()) {
        await pruneOpenTabSqlRecovery(savedTabs, async () => {
          const [records, compatibility] = await Promise.all([api.listDetachedTabHandoffs(), api.loadOpenTabsState()]);
          return [...detachedSqlDraftReferences(records), ...workspaceSqlDrafts(compatibility)];
        });
      }
    });
  return saveTabsQueue;
}

function loadLegacySavedTabs(): { rawTabs: string | null; rawActiveTabId: string | null } {
  return {
    rawTabs: safeLocalStorageGet(OPEN_TABS_STORAGE_KEY),
    rawActiveTabId: safeLocalStorageGet(ACTIVE_TAB_STORAGE_KEY),
  };
}

function clearLegacySavedTabs() {
  safeLocalStorageRemove(OPEN_TABS_STORAGE_KEY);
  safeLocalStorageRemove(ACTIVE_TAB_STORAGE_KEY);
}

function restoreSavedTabsFromPayload(
  payload: { tabs?: unknown; activeTabId?: unknown; groups?: unknown; focusedGroupId?: unknown; orientation?: unknown; sizes?: unknown } | null | undefined,
  options: { validConnectionIds?: Iterable<string>; restoreWorkspace?: boolean } = {},
): { tabs: QueryTab[]; activeTabId: string | null; workspace?: unknown } {
  const restoreMode = options.restoreWorkspace || safeLocalStorageGet(UPDATE_RESTORE_KEY) === "1" ? "all" : useSettingsStore().editorSettings.openTabsRestoreMode;
  const restored = restoreOpenTabsPayload(payload, {
    filter: restoreMode === "none" ? "recovery" : restoreMode === "pinned" ? "pinned" : "all",
    validConnectionIds: options.validConnectionIds,
  });
  return {
    ...restored,
    workspace:
      payload && "groups" in payload
        ? {
            groups: payload.groups,
            focusedGroupId: payload.focusedGroupId,
            orientation: payload.orientation,
            sizes: payload.sizes,
          }
        : undefined,
  };
}

async function restoreLegacySavedTabs(options: { validConnectionIds?: Iterable<string> } = {}): Promise<{ tabs: QueryTab[]; activeTabId: string | null }> {
  const restoreMode = safeLocalStorageGet(UPDATE_RESTORE_KEY) === "1" ? "all" : useSettingsStore().editorSettings.openTabsRestoreMode;
  if (restoreMode === "none") {
    return { tabs: [], activeTabId: null };
  }
  const legacy = loadLegacySavedTabs();
  let tabs: unknown;
  try {
    tabs = legacy.rawTabs ? JSON.parse(legacy.rawTabs) : [];
  } catch {
    return { tabs: [], activeTabId: null };
  }
  const payload = await restoreWorkspaceSql({ tabs: Array.isArray(tabs) ? tabs : [], activeTabId: legacy.rawActiveTabId });
  return restoreOpenTabsPayload(payload, { filter: restoreMode === "pinned" ? "pinned" : "all", validConnectionIds: options.validConnectionIds });
}

function getI18nT() {
  try {
    return useI18n().t;
  } catch {
    return ((key: string, ..._args: unknown[]) => key) as ReturnType<typeof useI18n>["t"];
  }
}

/** Mirrors the MySQL auto-commit settlement the backend reported for this
 *  execution onto the tab. Absent markers (non-MySQL connections, executions
 *  that never touched a tab connection) leave the previous state untouched.
 *
 *  The two rollback notices are deliberately different: a `BEGIN` the user
 *  typed is reported on every execution (the tab just lost real work), while a
 *  session sitting on `SET autocommit = 0` has an implicit transaction rolled
 *  back after *every* execution — that one is raised once per connection and
 *  re-armed only after the connection stops reporting it, so dismissing it
 *  does not bring it back on the next keystroke batch. */
export function applyAutoCommitTransactionReport(tab: QueryTab, results: QueryResult[]) {
  const openTransaction = mysqlOpenTransactionReceipt(results);
  if (openTransaction !== undefined) tab.autoCommitOpenTransaction = openTransaction;
  const explicitRolledBack = results.some((result) => result.auto_commit_explicit_transaction_rolled_back === true);
  const sessionRolledBack = results.some((result) => result.auto_commit_session_autocommit_rolled_back === true);
  if (explicitRolledBack) {
    tab.autoCommitTxnRolledBack = true;
    tab.autoCommitSessionTxnRolledBackNotified = false;
    return;
  }
  if (sessionRolledBack) {
    if (!tab.autoCommitSessionTxnRolledBackNotified) {
      tab.autoCommitSessionTxnRolledBack = true;
      tab.autoCommitSessionTxnRolledBackNotified = true;
    }
    return;
  }
  // This execution rolled nothing back: the auto-commit-off session may be gone
  // (or the execution never used the tab connection), so re-arm the notice for
  // the next time it happens.
  tab.autoCommitSessionTxnRolledBackNotified = false;
}

function mysqlOpenTransactionReceipt(results: QueryResult[]): boolean | undefined {
  return results.find((result) => typeof result.auto_commit_open_transaction === "boolean")?.auto_commit_open_transaction;
}

function mysqlSessionStateFromResults(results: QueryResult[]): MysqlSessionState | undefined {
  const state = results.find((result) => isMysqlSessionState(result.mysql_session_state))?.mysql_session_state;
  if (state !== undefined) return state;
  const open = mysqlOpenTransactionReceipt(results);
  return open === undefined ? undefined : open ? "open" : "idle";
}

function isMysqlClientSessionLostError(error: unknown): boolean {
  const backend = normalizeBackendError(error);
  if (isMysqlSessionState(backend?.mysqlSessionState)) return backend.mysqlSessionState === "lost";
  // Compatibility for older native session guards. Statement errors and result
  // rows are not session receipts.
  return backend?.code === LEGACY_BACKEND_ERROR_CODE && backend.source === "legacyBackend" && backend.operationOutcome === "unknown" && backend.origin?.subsystem === "backend" && backend.origin.adapter === "legacy" && backend.detail?.startsWith("MYSQL_CLIENT_SESSION_LOST:") === true;
}

export const useQueryStore = defineStore("query", () => {
  const openedDataTabTargets = new WeakMap<QueryTab, string>();
  const redisMonitors = new Map<string, () => void>();
  const t = getI18nT();
  const settingsStore = useSettingsStore();
  const tabs = ref<QueryTab[]>([]);
  /** Runtime authority is never restored from persisted tabs or cached SQL. */
  const oracleTriggerSources = reactive<Record<string, { baseline?: OracleTriggerSnapshot; profile?: ObjectSource["trigger"]; result?: OracleTriggerExecutionResult; error?: string; busy?: boolean; readVersion?: number }>>({});
  let triggerSourceReadVersion = 0;
  function oracleTriggerSourceState(id: string) {
    return oracleTriggerSources[id];
  }
  function revealOracleTriggerSourceError(id: string, location: { line: number; position: number }, expectedObjectId?: string): boolean {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    const baseline = oracleTriggerSources[id]?.baseline;
    if (!tab || tab.objectSource?.objectType !== "TRIGGER" || !baseline || (expectedObjectId !== undefined && baseline.metadata.objectId !== expectedObjectId)) return false;
    const offset = oracleTriggerErrorEditorOffset(baseline.raw, tab.sql, location);
    if (offset === undefined) return false;
    const lines = tab.sql.replace(/\r\n?/g, "\n").slice(0, offset).split("\n");
    if (tab.objectDetails) tab.objectDetails.section = "source";
    tab.editorRevealRequest = { id: ++contentRevealSeq, line: lines.length, column: lines[lines.length - 1].length + 1 };
    return true;
  }
  function acceptOracleTriggerDiagnosticResult(id: string, result: OracleTriggerExecutionResult, before: OracleTriggerSnapshot, originRevision?: number): void {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    const state = oracleTriggerSources[id];
    const source = tab?.objectSource;
    const baseline = state?.baseline;
    if (!tab || source?.objectType !== "TRIGGER" || !baseline || (originRevision !== undefined && state.readVersion !== originRevision) || JSON.stringify(baseline.target) !== JSON.stringify(before.target) || baseline.metadata.objectId !== before.metadata.objectId) return;
    state.result = result;
    if (!result.cancelled && result.steps.every((step) => step.state === "committed") && result.snapshot && result.snapshot.metadata.objectId === baseline.metadata.objectId && baseline.raw.source === before.raw.source) {
      state.baseline = result.snapshot;
      sourceIdentities.set(source, result.snapshot.identity);
    } else if (result.snapshot) state.error = t("oracleTrigger.reloadBaseline");
  }
  const sourceIdentities = new WeakMap<NonNullable<QueryTab["objectSource"]>, SourceIdentitySnapshot>();
  function getObjectSourceIdentitySnapshot(tab: QueryTab): SourceIdentitySnapshot | undefined {
    if (!tab.objectSource) return undefined;
    let snapshot = sourceIdentities.get(tab.objectSource);
    if (!snapshot) {
      snapshot = captureSourceIdentity({ connectionId: tab.connectionId, database: tab.database, schema: tab.objectSource.schema || tab.schema || tab.database, objectType: tab.objectSource.objectType, name: tab.objectSource.name });
      sourceIdentities.set(tab.objectSource, snapshot);
    }
    if (snapshot.connectionId !== tab.connectionId || snapshot.database !== tab.database || (snapshot.schema || snapshot.database) !== (tab.objectSource.schema || tab.schema || tab.database) || snapshot.objectType !== tab.objectSource.objectType || snapshot.name !== tab.objectSource.name)
      throw new Error(i18n.global.t("objects.sourceIdentityChanged"));
    return snapshot;
  }
  watch(
    () => tabs.value.map((tab) => tab.objectSource),
    () => {
      for (const tab of tabs.value) {
        if (tab.objectSource && !sourceIdentities.has(tab.objectSource)) getObjectSourceIdentitySnapshot(tab);
      }
    },
    { flush: "sync" },
  );
  // New tabs are created by many feature-specific entry points. Tracking id
  // changes here gives every one a stable timestamp without duplicating the
  // field at each call site; restored legacy tabs retain their saved order.
  function ensureTabCreationTimes() {
    const migrationBase = Date.now() - tabs.value.length;
    tabs.value.forEach((tab, index) => {
      if (typeof tab.createdAt !== "number" || !Number.isFinite(tab.createdAt)) tab.createdAt = migrationBase + index;
    });
  }
  watch(() => tabs.value.map((tab) => tab.id), ensureTabCreationTimes, { immediate: true, flush: "sync" });
  watch(
    () => tabs.value.map((tab) => tab.id),
    (ids) => {
      for (const id of Object.keys(oracleTriggerSources))
        if (!ids.includes(id)) {
          delete oracleTriggerSources[id];
        }
    },
  );
  // 重名标签的编号同样在这里集中分配：编号只在标签首次重名时发一次，关闭标签不会
  // 让幸存标签改名（#9938），新建的标签接着最大编号往后排。放在 store 的 watcher
  // 里而不是渲染函数里，是为了避免在 computed 求值过程中写标签状态；getter 只读
  // 参与标题计算的字段（id + 显示标题），分配编号本身不会再次触发它。
  watch(
    () => tabs.value.map((tab) => `${tab.id}\u0000${tab.mode || "query"}\u0000${tabDisplayTitle(tab, t)}\u0000${tab.titleSuffix ?? ""}`),
    () => syncTabTitleNumbers(tabs.value, t),
    { immediate: true, flush: "sync" },
  );
  // Default auto-commit for a fresh query tab follows the user's global
  // "默认事务提交方式" setting (Settings > Editor), not a hard-coded constant.
  const defaultAutoCommitForDbTypeWithSetting = (dbType?: string) => defaultAutoCommitForDbType(dbType, settingsStore.editorSettings.defaultTransactionMode);
  // A stable Set of "connectionId\x00database" keys. Computed only from the
  // minimal tab identity fields so that it does NOT invalidate when other
  // properties change (isExecuting, result, sql, tableMeta...). Previously
  // isDatabaseOpen() called tabs.value.some() which tracked the full reactive
  // array — every mutation during openData() forced all database-type sidebar
  // TreeItems to recompute showsDatabaseOpenIndicator.
  const openDatabaseKeys = computed(() => {
    const keys = new Set<string>();
    for (const tab of tabs.value) {
      if (tab.connectionId && tab.database != null) {
        keys.add(`${tab.connectionId}\x00${tab.database}`);
      }
    }
    return keys;
  });
  const activeTabId = ref<string | null>(null);
  const groups = ref<EditorGroup[]>([{ id: "main", tabIds: [], activeTabId: null }]);
  const focusedGroupId = ref("main");
  const orientation = ref<"vertical" | "horizontal">("vertical");
  const sizes = ref<number[]>([100]);
  const isOpenTabsLoaded = ref(false);
  const activeTabHistory = ref<string[]>([]);
  // Most-recently-activated tab ids, oldest first. Read-only view for the
  // Ctrl+Tab switcher, which renders them in reverse.
  const recentTabIds = computed(() => activeTabHistory.value);
  const MAX_CLOSED_TABS_HISTORY = 30;
  const closedTabsHistory = ref<ClosedTabHistoryEntry[]>([]);
  const canReopenClosedTab = computed(() => closedTabsHistory.value.length > 0);

  function clearClosedTabsHistory() {
    closedTabsHistory.value = [];
  }

  function recordClosedTabHistory(tab: QueryTab, groupId: string | undefined, indexInGroup: number | undefined, discardDraft: boolean) {
    const keepQueryDraft = !discardDraft && tab.mode === "query" && !tab.isDefaultQuery && !tab.typeManagementDraft && !shouldConfirmUnsavedSqlClose.value && isTabDirty(tab) && !isDetachedWindow() && !isDetachedTabWindow() && settingsStore.editorSettings.openTabsRestoreMode !== "none";
    closedTabsHistory.value.push({
      tab: snapshotClosedTab(tab),
      groupId,
      indexInGroup,
      ...(keepQueryDraft ? { keepQueryDraft: true } : {}),
    });
    if (closedTabsHistory.value.length > MAX_CLOSED_TABS_HISTORY) {
      closedTabsHistory.value.shift();
    }
  }

  const persistedClosedQueryDrafts = computed(() => (settingsStore.editorSettings.openTabsRestoreMode === "none" ? [] : closedTabsHistory.value.filter((entry) => entry.keepQueryDraft)));

  const ownershipBlockedDrafts = new Map<string, OwnershipBlockedDraft>();

  function readOwnershipBlockedDrafts(saved: OpenTabsStatePayload, validConnectionIds?: Iterable<string>): OwnershipBlockedDraft[] {
    if (!isMainRecoveryWorkspace() || !Array.isArray(saved.ownershipBlockedDrafts)) return [];
    return saved.ownershipBlockedDrafts.flatMap((draft) => {
      if (!draft || typeof draft !== "object") return [];
      const [tab] = restoreOpenTabsPayload({ tabs: [draft.tab] }, { queryOnly: !!draft.closed, validConnectionIds }).tabs;
      if (!tab) return [];
      const closed = draft.closed && {
        tab,
        groupId: typeof draft.closed.groupId === "string" ? draft.closed.groupId : undefined,
        indexInGroup: Number.isInteger(draft.closed.indexInGroup) ? draft.closed.indexInGroup : undefined,
        keepQueryDraft: true,
      };
      return [{ tab, closed, requiresNativeGrant: false }];
    });
  }

  function readClosedQueryDrafts(saved: OpenTabsStatePayload, open: readonly QueryTab[], validConnectionIds?: Iterable<string>): ClosedTabHistoryEntry[] {
    if (!Array.isArray(saved.closedQueryDrafts) || settingsStore.editorSettings.openTabsRestoreMode === "none" || isDetachedTabWindow()) return [];
    const seenIds = new Set(open.map((tab) => tab.id));
    return saved.closedQueryDrafts.slice(-MAX_CLOSED_TABS_HISTORY).flatMap((value) => {
      if (!value || typeof value !== "object") return [];
      const draft = value as { tab?: unknown; groupId?: unknown; indexInGroup?: unknown };
      const [tab] = restoreOpenTabsPayload({ tabs: [draft.tab] }, { queryOnly: true, validConnectionIds }).tabs;
      if (!tab || tab.isDefaultQuery || (!tab.sqlTruncated && !isTabDirty(tab)) || seenIds.has(tab.id)) return [];
      seenIds.add(tab.id);
      return [
        {
          tab,
          groupId: typeof draft.groupId === "string" ? draft.groupId : undefined,
          indexInGroup: typeof draft.indexInGroup === "number" && Number.isInteger(draft.indexInGroup) ? draft.indexInGroup : undefined,
          keepQueryDraft: true,
        },
      ];
    });
  }

  function findGroup(groupId: string): EditorGroup | undefined {
    return groups.value.find((group) => group.id === groupId);
  }

  function focusedGroup(): EditorGroup {
    return findGroup(focusedGroupId.value) ?? groups.value[0];
  }

  function groupForTab(tabId: string): EditorGroup | undefined {
    return groups.value.find((group) => group.tabIds.includes(tabId));
  }

  function syncActiveTabFromFocusedGroup() {
    const group = focusedGroup();
    if (!group) {
      return;
    }
    if (group.activeTabId && tabs.value.some((tab) => tab.id === group.activeTabId)) {
      activeTabId.value = group.activeTabId;
      return;
    }
    const firstAvailable = groups.value.find((candidate) => candidate.tabIds.length > 0)?.tabIds.find((id) => tabs.value.some((tab) => tab.id === id)) ?? tabs.value[0]?.id ?? null;
    if (firstAvailable) {
      activeTabId.value = firstAvailable;
      if (group.tabIds.includes(firstAvailable)) {
        group.activeTabId = firstAvailable;
      }
    } else {
      group.activeTabId = null;
      activeTabId.value = null;
    }
  }

  function normalizeGroups() {
    const validIds = new Set(tabs.value.map((tab) => tab.id));

    // Group ids must be unique and non-empty; keep only the first occurrence.
    const seenGroupIds = new Set<string>();
    groups.value = groups.value.filter((group) => {
      if (!group.id || seenGroupIds.has(group.id)) {
        return false;
      }
      seenGroupIds.add(group.id);
      return true;
    });

    // Enforce the four-group limit before assigning missing tabs, so tabs from
    // dropped groups are merged into a kept group instead of becoming ownerless.
    if (groups.value.length > 1) {
      groups.value = groups.value.filter((group) => group.tabIds.length > 0);
    }
    if (groups.value.length > 4) {
      const target = groups.value[0];
      for (const group of groups.value.slice(4)) {
        target.tabIds.push(...group.tabIds);
      }
      groups.value = groups.value.slice(0, 4);
    }

    // A tab may only belong to the first group that claims it.
    const globallyAssigned = new Set<string>();
    for (const group of groups.value) {
      const nextTabIds: string[] = [];
      for (const id of group.tabIds) {
        if (!validIds.has(id) || globallyAssigned.has(id)) {
          continue;
        }
        globallyAssigned.add(id);
        nextTabIds.push(id);
      }
      group.tabIds = nextTabIds;
      if (group.activeTabId && !group.tabIds.includes(group.activeTabId)) {
        group.activeTabId = group.tabIds[0] ?? null;
      }
    }

    const assigned = new Set(groups.value.flatMap((group) => group.tabIds));
    const missing = tabs.value.filter((tab) => !assigned.has(tab.id));
    if (missing.length > 0) {
      const target = focusedGroup() ?? groups.value[0];
      if (target) {
        for (const tab of missing) {
          target.tabIds.push(tab.id);
        }
      }
    }

    if (groups.value.length > 1) {
      groups.value = groups.value.filter((group) => group.tabIds.length > 0);
    }
    if (groups.value.length === 0) {
      groups.value = [{ id: "main", tabIds: [], activeTabId: null }];
    }
    if (!groups.value.some((group) => group.id === focusedGroupId.value)) {
      focusedGroupId.value = groups.value[0].id;
    }

    // Restore boundary order (guide §3.9): repair each group's active tab,
    // then repair sizes, and only at the very end derive the global active tab
    // from the focused group. A stale persisted activeTabId must never pull
    // focus (or the group active) toward another group.
    for (const group of groups.value) {
      if (!group.activeTabId || !group.tabIds.includes(group.activeTabId)) {
        group.activeTabId = group.tabIds[0] ?? null;
      }
    }

    repairGroupSizes();

    syncActiveTabFromFocusedGroup();
  }

  /** Keeps `sizes` aligned with the current group count after structural changes. */
  function repairGroupSizes() {
    const sizeCount = groups.value.length;
    const validSizes = Array.isArray(sizes.value) && sizes.value.length === sizeCount && sizes.value.every((size) => Number.isFinite(size) && size > 0);
    if (!validSizes) {
      const each = Math.floor(100 / sizeCount);
      sizes.value = groups.value.map((_, index) => (index === sizeCount - 1 ? 100 - each * (sizeCount - 1) : each));
      return;
    }
    const total = sizes.value.reduce((sum, size) => sum + size, 0);
    if (total <= 0) {
      const each = Math.floor(100 / sizeCount);
      sizes.value = groups.value.map((_, index) => (index === sizeCount - 1 ? 100 - each * (sizeCount - 1) : each));
    } else if (Math.abs(total - 100) > 0.01) {
      sizes.value = sizes.value.map((size) => (size / total) * 100);
    }
  }

  /**
   * Drops groups that no longer own any tab, keeps one (possibly empty) main
   * group, re-points the focused group, and re-pairs sizes. Structural store
   * operations call this directly instead of leaning on a full normalization
   * pass or a post-flush watcher.
   */
  function pruneEmptyGroups() {
    if (groups.value.length > 1) {
      groups.value = groups.value.filter((group) => group.tabIds.length > 0);
    }
    if (groups.value.length === 0) {
      groups.value = [{ id: "main", tabIds: [], activeTabId: null }];
    }
    if (!groups.value.some((group) => group.id === focusedGroupId.value)) {
      focusedGroupId.value = groups.value[0].id;
    }
    repairGroupSizes();
  }

  function focusGroup(groupId: string) {
    const group = findGroup(groupId) ?? groups.value[0];
    if (!group) {
      return;
    }
    focusedGroupId.value = group.id;
    const candidate = group.activeTabId && tabs.value.some((tab) => tab.id === group.activeTabId) ? group.activeTabId : (group.tabIds.find((tabId) => tabs.value.some((tab) => tab.id === tabId)) ?? null);
    if (candidate) {
      group.activeTabId = candidate;
      activeTabId.value = candidate;
    }
    // If the focused group has no valid active tab, keep the current global
    // active tab rather than clearing it and unmounting the workspace.
    settingsStore.settingsPageActive = false;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(QUERY_SURFACE_ACTIVATION_EVENT));
    }
  }

  function activateTabInGroup(groupId: string, tabId: string) {
    const group = findGroup(groupId);
    if (!group || !group.tabIds.includes(tabId)) {
      return;
    }
    group.activeTabId = tabId;
    focusedGroupId.value = group.id;
    activeTabId.value = tabId;
    settingsStore.settingsPageActive = false;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(QUERY_SURFACE_ACTIVATION_EVENT));
    }
  }

  function activateTab(tabId: string): boolean {
    const owner = groupForTab(tabId);
    if (!owner) {
      return false;
    }
    owner.activeTabId = tabId;
    focusedGroupId.value = owner.id;
    activeTabId.value = tabId;
    settingsStore.settingsPageActive = false;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(QUERY_SURFACE_ACTIVATION_EVENT));
    }
    return true;
  }

  function initializeResultAutoSave(tab: QueryTab) {
    if (tab.mode === "query" && tab.resultAutoSave === undefined && settingsStore.editorSettings.defaultAutoKeepResults === true) {
      tab.resultAutoSave = true;
    }
  }

  // Apply after the settings mutation completes, never during tab registration
  // or restoration while the workspace still has incomplete group membership.
  watch(
    () => settingsStore.editorSettings.defaultAutoKeepResults,
    (enabled) => {
      for (const tab of tabs.value) {
        if (tab.mode === "query") setResultAutoSave(tab, enabled === true);
      }
    },
  );

  /**
   * Atomically registers a freshly built tab: the tab joins the focused group
   * and (by default) becomes that group's active tab and the global active tab
   * in one synchronous step. Programmatic open paths must use this instead of
   * pushing to `tabs` and writing `activeTabId` separately, which used to leave
   * the new tab ownerless until a post-flush watcher repaired the groups.
   */
  function registerOpenTab(tab: QueryTab, options: { activate?: boolean; insertAfterTabId?: string } = {}): string {
    assertUpdateAllowsInteraction();
    initializeResultAutoSave(tab);
    const anchorIndex = options.insertAfterTabId ? tabs.value.findIndex((item) => item.id === options.insertAfterTabId) : -1;
    if (anchorIndex >= 0) {
      tabs.value.splice(anchorIndex + 1, 0, tab);
    } else {
      tabs.value.push(tab);
    }
    const group = focusedGroup() ?? groups.value[0];
    if (group && !group.tabIds.includes(tab.id)) {
      const groupAnchorIndex = options.insertAfterTabId ? group.tabIds.indexOf(options.insertAfterTabId) : -1;
      if (groupAnchorIndex >= 0) {
        // Fresh tabs are never pinned; keep them behind the group's pinned block.
        const pinnedCount = group.tabIds.filter((id) => tabs.value.find((item) => item.id === id)?.pinned).length;
        const insertAt = tab.pinned ? groupAnchorIndex + 1 : Math.max(groupAnchorIndex + 1, pinnedCount);
        group.tabIds.splice(insertAt, 0, tab.id);
      } else {
        group.tabIds.push(tab.id);
      }
    }
    if (options.activate !== false) {
      activateTab(tab.id);
    }
    return tab.id;
  }

  function splitTab(tabId: string, direction: "right" | "down"): boolean {
    if (groups.value.length >= 4) {
      return false;
    }
    // With a single open tab the split is a no-op: the tab moves into the new
    // group, the emptied source group is pruned, and the layout returns to one
    // group holding the same tab (only the group identity churns).
    if (tabs.value.length <= 1) {
      return false;
    }
    const tab = tabs.value.find((item) => item.id === tabId);
    if (!tab) {
      return false;
    }
    const owner = groupForTab(tabId);
    if (!owner) {
      return false;
    }

    orientation.value = direction === "right" ? "vertical" : "horizontal";

    const newGroupId = uuid();
    const newGroup: EditorGroup = { id: newGroupId, tabIds: [tabId], activeTabId: tabId };
    const ownerIndex = groups.value.findIndex((group) => group.id === owner.id);
    owner.tabIds = owner.tabIds.filter((id) => id !== tabId);
    if (owner.activeTabId === tabId) {
      owner.activeTabId = owner.tabIds[0] ?? null;
    }
    groups.value.splice(ownerIndex + 1, 0, newGroup);
    // Removing the tab may leave the source group empty; pruning keeps sizes
    // paired with the surviving groups without a full normalization pass.
    pruneEmptyGroups();
    focusedGroupId.value = newGroup.id;
    activeTabId.value = tabId;
    return true;
  }

  function splitTabRight(tabId: string): boolean {
    return splitTab(tabId, "right");
  }

  function splitTabDown(tabId: string): boolean {
    return splitTab(tabId, "down");
  }

  function setOrientation(value: "vertical" | "horizontal") {
    orientation.value = value;
  }

  function moveTabToGroup(tabId: string, targetGroupId: string, index?: number): boolean {
    const tab = tabs.value.find((item) => item.id === tabId);
    const target = findGroup(targetGroupId);
    if (!tab || !target) {
      return false;
    }

    const source = groupForTab(tabId);
    if (!source) {
      return false;
    }

    function pinnedCountIn(tabIds: string[]): number {
      return tabIds.filter((id) => tabs.value.find((item) => item.id === id)?.pinned).length;
    }

    if (source.id === target.id) {
      if (index === undefined) {
        return false;
      }
      const fromIndex = target.tabIds.indexOf(tabId);
      if (fromIndex < 0) {
        return false;
      }
      const next = [...target.tabIds];
      next.splice(fromIndex, 1);
      let insertAt = index;
      if (fromIndex < insertAt) {
        insertAt -= 1;
      }
      const pinnedCount = pinnedCountIn(next);
      if (tab.pinned) {
        insertAt = Math.max(0, Math.min(insertAt, pinnedCount));
      } else {
        insertAt = Math.max(pinnedCount, Math.min(insertAt, next.length));
      }
      next.splice(insertAt, 0, tabId);
      target.tabIds = next;
      return true;
    }

    source.tabIds = source.tabIds.filter((id) => id !== tabId);
    if (source.activeTabId === tabId) {
      source.activeTabId = source.tabIds[0] ?? null;
    }

    const pinnedCount = pinnedCountIn(target.tabIds);
    const rawIndex = index ?? target.tabIds.length;
    const insertAt = tab.pinned ? Math.max(0, Math.min(rawIndex, pinnedCount)) : Math.max(pinnedCount, Math.min(rawIndex, target.tabIds.length));
    target.tabIds.splice(insertAt, 0, tabId);

    target.activeTabId = tabId;
    focusedGroupId.value = target.id;
    activeTabId.value = tabId;
    pruneEmptyGroups();
    return true;
  }

  function unsplitTab(tabId: string): boolean {
    const main = groups.value[0];
    if (!main) {
      return false;
    }
    if (main.tabIds.includes(tabId)) {
      focusGroup(main.id);
      return true;
    }
    const source = groupForTab(tabId);
    if (!source) {
      return false;
    }

    source.tabIds = source.tabIds.filter((id) => id !== tabId);
    if (source.activeTabId === tabId) {
      source.activeTabId = source.tabIds[0] ?? null;
    }
    main.tabIds.push(tabId);
    main.activeTabId = tabId;
    focusedGroupId.value = main.id;
    activeTabId.value = tabId;
    pruneEmptyGroups();
    return true;
  }

  const showCloseConfirm = ref(false);
  const pendingCloseTabId = ref<string | null>(null);
  const pendingBatchCloseTabIds = ref<string[] | null>(null);
  let batchRoutineClosePlan: readonly RoutineCloseIntent[] = [];
  let batchDebugCloseConsent: PlDebugCloseConsent | undefined;
  const pendingBatchCloseFinalActiveTabId = ref<string | null | undefined>(undefined);
  let pendingBatchCloseComplete: (() => void) | null = null;
  const isConfirmingAppClose = ref(false);
  const closeConfirmContext = ref<CloseConfirmContext>("tab");
  const tableStructureRefreshVersions = ref<Record<string, number>>({});
  const savedSqlEditorPositionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingTabSessionResets = new Map<string, Promise<void>>();
  const pendingResultRunRestores = new Map<string, string>();
  const pendingQueryTotalCounts = new Map<string, { key: string; promise: Promise<void> }>();
  const pendingResultRunPreparations = new WeakMap<QueryTab, string>();
  const multiDbExecutionWorkers = new Map<string, QueryTab>();
  const multiDbExecutionWorkerScopes = new Map<string, Set<string>>();
  let resultCacheTrimScheduled = false;
  let resultCacheTrimRunning = false;
  let resultCacheTrimRequested = false;
  let detachedHandoffRevision = 0;

  function tableStructureKey(connectionId: string, database: string, schema: string | undefined, tableName: string, exactIdentity = false, catalog?: string): string {
    if (exactIdentity) return JSON.stringify(["exact-v1", connectionId, database, schema ?? "", tableName, catalog ?? ""]);
    return [connectionId, database, schema || "", tableName].map((part) => part.toLowerCase()).join("\u0000");
  }

  function invalidateTableStructure(connectionId: string, database: string, schema: string | undefined, tableName: string, exactIdentity = false, catalog?: string) {
    if (!tableName) return;
    const key = tableStructureKey(connectionId, database, schema, tableName, exactIdentity, catalog);
    tableStructureRefreshVersions.value = {
      ...tableStructureRefreshVersions.value,
      [key]: (tableStructureRefreshVersions.value[key] ?? 0) + 1,
    };
    for (const tab of tabs.value) {
      if (tab.mode !== "query" || tab.connectionId !== connectionId || tab.database !== database) continue;
      tab.completionContextVersion = (tab.completionContextVersion ?? 0) + 1;
    }
  }

  function indexRefreshTargetKey(tab: QueryTab): string {
    return tableStructureKey(tab.connectionId, tab.database, tab.schema, tab.structureTableName ?? "", true, tab.catalog);
  }

  function structureTabsWithDrafts() {
    return [...tabs.value, ...closedTabsHistory.value.map((entry) => entry.tab)].filter((tab) => tab.mode === "structure" && tab.structureTableName && tab.structureDraft);
  }

  function requestStructureIndexRefresh(targets: ReadonlySet<string>) {
    if (!targets.size) return;
    for (const target of structureTabsWithDrafts()) {
      if (target.structureDraft && targets.has(indexRefreshTargetKey(target))) target.structureDraft = { ...target.structureDraft, indexesRefreshToken: uuid() };
    }
  }

  const transactionIndexRefreshTargets = new WeakMap<QueryTab, Set<string>>();
  // PostgreSQL keeps the manual session ID after an explicit COMMIT or ROLLBACK.
  const postgresIndexRefreshTransactions = new WeakMap<QueryTab, { sessionId: string; open: boolean }>();

  function flushTransactionIndexRefresh(tab: QueryTab) {
    const targets = transactionIndexRefreshTargets.get(tab);
    transactionIndexRefreshTargets.delete(tab);
    if (targets) requestStructureIndexRefresh(targets);
  }

  function refreshIndexesAfterQuery(
    tab: QueryTab,
    statements: readonly string[],
    scope: { connectionId: string; database: string; schema?: string; catalog?: string },
    connection: ConnectionConfig | undefined,
    databaseType: DatabaseType | undefined,
    rolledBack = false,
    hadAutoCommitOpenTransaction = false,
  ) {
    if (tab.mode !== "query" || !databaseType) return;
    const catalogCapable = connectionIsDorisFamilyCatalogCapable(connection);
    const databaseScoped = connectionUsesDatabaseObjectTreeMode(connection);
    const identifierKey = (name: string) => tableStructureIdentifierComparisonKey(name, databaseType, connection?.database_info);
    const matches = (part: { name: string; quoted: boolean }, name: string | undefined) => {
      if (name === undefined) return false;
      if (part.quoted) return part.name === name;
      return identifierKey(foldUnquotedTableIdentifier(part.name, databaseType, connection?.database_info)) === identifierKey(name);
    };
    const structures = structureTabsWithDrafts().filter((target) => target.connectionId === scope.connectionId);
    const existingTargets = transactionIndexRefreshTargets.get(tab);
    const postgresSessionId = databaseType === "postgres" ? tab.txnSessionId : undefined;
    if (!structures.length && !existingTargets && !postgresSessionId) return;
    const previousPostgresTransaction = postgresIndexRefreshTransactions.get(tab);
    let postgresTransactionOpen = postgresSessionId ? (previousPostgresTransaction && previousPostgresTransaction.sessionId === postgresSessionId ? previousPostgresTransaction.open : true) : hadAutoCommitOpenTransaction;
    let database = scope.database;
    const ready = new Set<string>();
    const pending = existingTargets ?? new Set<string>();
    for (const statement of statements) {
      const boundary = databaseType === "postgres" ? postgresTransactionBoundary(statement) : undefined;
      if (boundary) {
        if (boundary.action === "commit") {
          for (const target of pending) ready.add(target);
        }
        if (boundary.action !== "begin") pending.clear();
        postgresTransactionOpen = boundary.open;
        continue;
      }
      const parts = createIndexTable(statement, databaseType);
      if (parts) {
        const name = parts[parts.length - 1]!;
        const qualifier = parts.length >= 2 ? parts[parts.length - 2] : undefined;
        const outer = parts.length >= 3 ? parts[parts.length - 3] : undefined;
        const waitForCommit = databaseType === "sqlserver" || (databaseType === "postgres" && postgresTransactionOpen);
        for (const target of structures) {
          if (!matches(name, target.structureTableName)) continue;
          if (catalogCapable && (outer ? !matches(outer, target.catalog) : (target.catalog || "") !== (scope.catalog || ""))) continue;
          const explicitDatabase = catalogCapable || databaseScoped ? qualifier : outer;
          if (explicitDatabase ? !matches(explicitDatabase, target.database) : target.database !== database) continue;
          if (!catalogCapable && !databaseScoped) {
            const currentSchema = metadataSchemaForConnection(connection, target.database, target.schema);
            if (qualifier ? !matches(qualifier, currentSchema) : scope.schema && currentSchema !== scope.schema) continue;
          }
          (waitForCommit ? pending : ready).add(indexRefreshTargetKey(target));
        }
      }
      database = useDatabaseFromStatement(statement, databaseType) ?? database;
    }
    const transactionOpen = postgresSessionId ? postgresTransactionOpen : !!tab.txnSessionId || tab.autoCommitOpenTransaction === true;
    if (postgresSessionId && !rolledBack) postgresIndexRefreshTransactions.set(tab, { sessionId: postgresSessionId, open: postgresTransactionOpen });
    else postgresIndexRefreshTransactions.delete(tab);
    // An error rolls back only the open transaction. Indexes already committed
    // explicitly or executed outside a transaction still require a fresh read.
    if (rolledBack) {
      pending.clear();
    } else if (!transactionOpen) {
      for (const target of pending) ready.add(target);
      pending.clear();
    }
    if (pending.size) transactionIndexRefreshTargets.set(tab, pending);
    else transactionIndexRefreshTargets.delete(tab);
    requestStructureIndexRefresh(ready);
  }

  function tableStructureRefreshVersion(connectionId: string, database: string, schema: string | undefined, tableName: string, exactIdentity = false, catalog?: string): number {
    return tableStructureRefreshVersions.value[tableStructureKey(connectionId, database, schema, tableName, exactIdentity, catalog)] ?? 0;
  }
  const MAX_CACHED_RESULTS = 5;
  const MAX_CACHED_RESULT_BYTES = 128 * 1024 * 1024;

  function queryExecutionLog(level: "debug" | "info" | "warn" | "error", event: string, details: Record<string, unknown>) {
    appendDebugLog(level, `[DBX][executeTabSql:${event}]`, details);
  }

  /**
   * MySQL cannot replace a stored routine in place, so running the CREATE statement of a routine source tab would fail
   * with "already exists". Run the replace preparation (validate the new body, drop the old routine) first. Best effort:
   * when it does not apply or fails, the statement runs unchanged and reports the real error (e.g. the syntax error
   * the validation hit) instead of this step masking it.
   */
  async function prepareObjectSourceRoutineRun(tab: QueryTab, databaseType: DatabaseType, database: string, sql: string, parameterOptions: SqlParameterOptions | undefined, traceId: string) {
    const source = tab.objectSource;
    if (!source || !supportsRoutineSourceReplaceOnRun(databaseType, source.objectType)) return;
    // The preparation targets one routine; a script with other statements runs exactly as written.
    if (splitSqlStatementRanges(sql, databaseType, parameterOptions).length !== 1) return;
    try {
      await prepareRoutineSourceRun({ identity: getObjectSourceIdentitySnapshot(tab)!, connectionId: tab.connectionId, database, databaseType, schema: source.schema || tab.schema || database, objectType: source.objectType, name: source.name, sql });
    } catch (error) {
      queryExecutionLog("warn", "routine-source-run:prepare-failed", { traceId, error });
    }
  }

  function findExecutionTab(id: string): QueryTab | undefined {
    return tabs.value.find((tab) => tab.id === id) ?? multiDbExecutionWorkers.get(id);
  }

  function getExecutionTab(id: string): QueryTab | undefined {
    return findExecutionTab(id);
  }

  function activeResultExecutionTarget(id: string): MultiDbExecutionTarget | undefined {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.activeResultRunId) return undefined;
    const run = tab.resultRuns?.find((candidate) => candidate.id === tab.activeResultRunId);
    return run?.multiDbExecution?.kind === "multi-db" ? run.multiDbExecution.target : run?.resultExecutionTarget;
  }

  /**
   * SQL Server 的 Schema 参数会触发后端把未限定表名改写为 `[schema].[table]`。
   * 只有用户显式选择的 Schema 才能参与该改写；默认/恢复/保存的 Schema 继续用于
   * 浏览与补全，但不再改变 SQL 语义。其它数据库原样返回。
   */
  function queryExecutionSchemaForTab(tab: QueryTab, connection?: ConnectionConfig): string | undefined {
    if (!tab.schema) return undefined;
    return sqlServerQualifiesSqlWithTabSchema(connection ?? useConnectionStore().getConfig(tab.connectionId)) && tab.schemaQualifiesSql !== true ? undefined : tab.schema;
  }

  const damengSessionSchemas = new WeakMap<QueryTab, { sessionId: string; connectionId: string; database: string; schema: string }>();
  const damengResultSchemas = new WeakMap<QueryResult, { schema: string | undefined }>();

  function queryResultSchema(tab: QueryTab, result = tab.result): string | undefined {
    const captured = result && damengResultSchemas.get(toRaw(result));
    return captured ? captured.schema : queryExecutionSchemaForTab(tab);
  }

  function queryResultExecutionLocation(tab: QueryTab) {
    const frozenTarget = activeResultExecutionTarget(tab.id);
    return frozenTarget
      ? { ...frozenTarget, ...(tab.result && damengResultSchemas.get(toRaw(tab.result))) }
      : {
          connectionId: tab.connectionId,
          database: tab.database,
          schema: queryResultSchema(tab),
          catalog: tab.catalog,
        };
  }

  function matchesManualTransactionTarget(tab: QueryTab, target: MultiDbExecutionTarget, connection: ConnectionConfig | undefined): boolean {
    if (target.connectionId !== tab.connectionId || target.database !== tab.database || target.catalog !== tab.catalog) return false;
    const originalSchema = connectionQueryExecutionSchema(connection, tab.database, queryExecutionSchemaForTab(tab, connection), false);
    return connectionQueryExecutionSchema(connection, target.database, target.schema, false) === originalSchema;
  }

  function createMultiDbExecutionWorker(sourceTabId: string, target: MultiDbExecutionTarget, scopeId: string): string | undefined {
    const source = tabs.value.find((tab) => tab.id === sourceTabId);
    if (source && (source.typeManagementDraft || isOracleFamilyTypeSource(effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(source.connectionId)), source.objectSource?.objectType))) throw new Error(t("objects.typeManagementUseSave"));
    if (!source) return undefined;
    const id = `multi-worker-${uuid()}`;
    const worker = reactive<QueryTab>({
      ...source,
      id,
      connectionId: target.connectionId,
      catalog: target.catalog,
      database: target.database,
      schema: target.schema,
      sql: source.sql,
      result: undefined,
      results: undefined,
      activeResultIndex: undefined,
      resultRuns: undefined,
      activeResultRunId: undefined,
      resultCacheKey: undefined,
      resultSessionId: undefined,
      resultClientSessionId: undefined,
      resultCacheState: undefined,
      resultEvicted: undefined,
      isExecuting: false,
      isCancelling: false,
      executionId: undefined,
      executingResultRunId: undefined,
      queryExecutionStartedAt: undefined,
      batchSqlExecution: undefined,
      cancelRequestCount: 0,
      autoCommit: true,
      txnSessionId: undefined,
      txnAutoRolledBack: undefined,
    });
    // Workers must not inherit result navigation or write targets from the
    // source editor, including when a dedicated transaction supplies results.
    clearResultPayload(worker);
    clearResultNavigationState(worker);
    worker.resultBaseSql = undefined;
    multiDbExecutionWorkers.set(id, worker);
    const workers = multiDbExecutionWorkerScopes.get(scopeId) ?? new Set<string>();
    workers.add(id);
    multiDbExecutionWorkerScopes.set(scopeId, workers);
    return id;
  }

  async function removeMultiDbExecutionWorker(workerId: string, scopeId?: string): Promise<void> {
    const worker = multiDbExecutionWorkers.get(workerId);
    const transferredResultSessionId = worker?.resultSessionId && tabs.value.some((tab) => tab.resultRuns?.some((run) => run.resultSessionId === worker.resultSessionId)) ? worker.resultSessionId : undefined;
    await closeResultSession(worker, transferredResultSessionId);
    if (transferredResultSessionId && worker) {
      for (const suffix of BACKGROUND_CLIENT_SESSION_SUFFIXES) {
        await closeClientSessionId(worker.connectionId, worker.database, tabClientSessionId(worker, suffix), worker.catalog, { tabId: worker.id });
      }
    } else {
      await closeClientConnectionSession(worker);
    }
    pendingTabSessionResets.delete(workerId);
    liveBatchSqlExecutions.delete(worker as QueryTab);
    multiDbExecutionWorkers.delete(workerId);
    if (scopeId) {
      const workers = multiDbExecutionWorkerScopes.get(scopeId);
      workers?.delete(workerId);
      if (workers?.size === 0) multiDbExecutionWorkerScopes.delete(scopeId);
    } else {
      for (const [scope, workers] of multiDbExecutionWorkerScopes) {
        workers.delete(workerId);
        if (workers.size === 0) multiDbExecutionWorkerScopes.delete(scope);
      }
    }
  }

  async function cancelMultiDbExecutionScope(scopeId: string): Promise<void> {
    const workers = [...(multiDbExecutionWorkerScopes.get(scopeId) ?? [])];
    await Promise.all(workers.map((workerId) => cancelTabExecution(workerId)));
  }

  async function refreshLoadedMongoIndexesAfterMutation(connectionId: string, database: string, collection: string, traceId: string) {
    const connStore = useConnectionStore();
    try {
      await refreshLoadedMongoIndexes(connStore, { connectionId, database, collection });
    } catch (error) {
      queryExecutionLog("warn", "mongo-indexes:refresh-failed", {
        traceId,
        connectionId,
        database,
        collection,
        error: formatError(error),
      });
    }
  }

  async function closeResultSession(tab: QueryTab | undefined, preserveSessionId?: string, throwOnError = false, reportCompletion = false) {
    const sessionId = tab?.resultSessionId ?? tab?.result?.session_id;
    if (!tab || !sessionId || sessionId === preserveSessionId) return;
    const resultClientSessionId = tab.resultClientSessionId;
    const result = tab.result;
    const txnSessionId = result?.manual_transaction_session_id;
    const catalog = tab.mode === "data" ? tab.tableMeta?.catalog : tab.catalog;
    const location = tab.mode === "query" ? queryResultExecutionLocation(tab) : { connectionId: tab.connectionId, database: tab.database, catalog };
    try {
      const clientSessionId = tab.resultClientSessionId ?? tab.id;
      if (txnSessionId) await api.closeQuerySession(location.connectionId, location.database, sessionId, undefined, location.catalog, txnSessionId);
      else if (location.catalog) await api.closeQuerySession(location.connectionId, location.database, sessionId, clientSessionId, location.catalog);
      else await api.closeQuerySession(location.connectionId, location.database, sessionId, clientSessionId);
    } catch (error) {
      console.warn("[DBX][query-session:close:error]", { tabId: tab.id, sessionId, error });
      if (throwOnError) throw error;
    } finally {
      // Different transactions can generate the same cursor ID. Do not clear
      // a replacement result while the previous owner's close is in flight.
      if (tab.result === result) {
        if (tab.resultSessionId === sessionId) tab.resultSessionId = undefined;
        if (!tab.resultSessionId) tab.resultClientSessionId = undefined;
      }
      if (result?.session_id === sessionId) {
        result.session_id = undefined;
        result.manual_transaction_session_id = undefined;
        // 原地修改了负载，让持有它的 tab 与 run 的估算值都失效
        invalidateResultEstimateForPayload(result);
      }
      if (!txnSessionId && resultClientSessionId && resultClientSessionId !== tab.id) {
        await closeClientSessionId(location.connectionId, location.database, resultClientSessionId, location.catalog, { tabId: tab.id }, throwOnError, reportCompletion);
      }
    }
  }

  async function closeClientSessionId(connectionId: string, database: string, clientSessionId: string, catalog: string | undefined, logContext: Record<string, unknown> = {}, throwOnError = false, reportCompletion = false) {
    try {
      if (reportCompletion && isTauriRuntime()) await api.closeClientConnectionSession(connectionId, database, clientSessionId, catalog, true);
      else if (catalog) await api.closeClientConnectionSession(connectionId, database, clientSessionId, catalog);
      else await api.closeClientConnectionSession(connectionId, database, clientSessionId);
    } catch (error) {
      console.warn("[DBX][client-session:close:error]", { ...logContext, clientSessionId, error });
      if (throwOnError) throw error;
    }
  }

  async function closeClientConnectionSession(tab: QueryTab | undefined, throwOnError = false, reportCompletion = false) {
    if (!tab?.connectionId) return;
    damengSessionSchemas.delete(toRaw(tab));
    invalidateMysqlClientSession(tab);
    const catalog = tab.mode === "data" ? tab.tableMeta?.catalog : tab.catalog;
    const clientSessionIds = [...new Set([tabClientSessionId(tab), ...BACKGROUND_CLIENT_SESSION_SUFFIXES.map((suffix) => tabClientSessionId(tab, suffix)), tab.explainClientSessionId].filter((sessionId): sessionId is string => !!sessionId))];
    for (const clientSessionId of clientSessionIds) {
      await closeClientSessionId(tab.connectionId, tab.database, clientSessionId, catalog, { tabId: tab.id }, throwOnError, reportCompletion);
    }
  }

  function queueTabSessionReset(tab: QueryTab) {
    tab.completionContextVersion = (tab.completionContextVersion ?? 0) + 1;
    const previousReset = pendingTabSessionResets.get(tab.id);
    const reset = (async () => {
      if (previousReset) await previousReset;
      // A schema reset must fail closed: reusing the old session would retain Oracle CURRENT_SCHEMA.
      await closeResultSession(tab, undefined, true);
      await closeClientConnectionSession(tab, true);
    })();
    pendingTabSessionResets.set(tab.id, reset);
    const clearPendingReset = () => {
      if (pendingTabSessionResets.get(tab.id) === reset) pendingTabSessionResets.delete(tab.id);
    };
    void reset.then(clearPendingReset, clearPendingReset);
  }

  async function waitForTabSessionReset(tabId: string) {
    while (true) {
      const pendingReset = pendingTabSessionResets.get(tabId);
      if (!pendingReset) return;
      await pendingReset;
      if (pendingTabSessionResets.get(tabId) === pendingReset) pendingTabSessionResets.delete(tabId);
    }
  }

  function touchResult(tab: QueryTab | undefined, accessedAt = Date.now(), options: { reuseEstimatedBytes?: boolean } = {}) {
    if (tab?.result || tab?.results) {
      tab.resultAccessedAt = accessedAt;
      // 纯访问路径（如切换标签页）可复用已算好的估算值：estimateQueryResultsBytes
      // 会同步深遍历整份结果集，挂在 sync watch 上会直接阻塞切页交互。
      if (!options.reuseEstimatedBytes || tab.resultEstimatedBytes === undefined) {
        tab.resultEstimatedBytes = estimateQueryResultsBytes(tab.result, tab.results);
      }
      tab.resultCacheState = "memory";
      tab.resultEvicted = undefined;
    }
  }

  /** 结果负载被原地修改（如保存后写回单元格）时，让持有它的 tab/run 的字节估算失效，下次访问按需重算。 */
  function invalidateResultEstimateForPayload(result: QueryResult | undefined) {
    if (!result) return;
    for (const tab of tabs.value) {
      if (tab.result === result || tab.results?.includes(result)) tab.resultEstimatedBytes = undefined;
      for (const run of tab.resultRuns ?? []) {
        if (run.result === result || run.results?.includes(result)) run.resultEstimatedBytes = undefined;
      }
    }
  }

  function clearResultPayload(tab: QueryTab, options: { evicted?: boolean; preserveCacheSnapshot?: boolean } = {}) {
    if (!tab.isExecuting) tab.liveQueryMessages = undefined;
    tab.result = undefined;
    tab.results = undefined;
    tab.activeResultIndex = undefined;
    tab.batchSqlExecution = undefined;
    tab.resultEditorFingerprint = undefined;
    tab.resultLocalSortOriginalRows = undefined;
    tab.resultLocalSortOriginalLargeValueCells = undefined;
    tab.resultLocalSortOriginalRawKeyCells = undefined;
    tab.resultLocalSortOriginalMongoDocuments = undefined;
    tab.resultLocalSortOriginalMongoCopyDocuments = undefined;
    tab.resultSortMode = undefined;
    tab.resultSessionId = undefined;
    tab.resultClientSessionId = undefined;
    tab.resultAccessedAt = undefined;
    tab.resultEstimatedBytes = undefined;
    tab.queryAnalysis = undefined;
    tab.querySourceColumns = undefined;
    tab.queryWriteTargets = undefined;
    tab.resultColumnComments = undefined;
    tab.resultColumnTypeLabels = undefined;
    tab.queryDisplaySourceColumns = undefined;
    tab.queryEditabilityReason = undefined;
    tab.mongoEditTarget = undefined;
    if (tab.mode === "query") tab.tableMeta = undefined;
    tab.resultEvicted = options.evicted ? true : undefined;
    tab.resultCacheState = options.evicted ? tab.resultCacheState : undefined;
    if (!options.evicted) {
      if (tab.resultCacheKey && !options.preserveCacheSnapshot) void deleteTabResultSnapshot(tab.resultCacheKey);
      tab.resultCacheKey = undefined;
      // Drop the stale view snapshot but do NOT tombstone: ordinary execution
      // clears the payload before running, and the replacement result must stay
      // free to capture a fresh snapshot when the user switches away. Tab
      // closure (closeTab/closeTabsWhere/releaseTabsWhere) uses the tombstone.
      // An evicted result keeps its snapshot so returning to the tab can replay it.
      clearDataGridViewSnapshotsForTab(tab.id);
    }
  }

  function clearResultNavigationState(tab: QueryTab) {
    tab.resultSortedSql = undefined;
    clearResultReplay(tab);
    tab.resultSortColumn = undefined;
    tab.resultSortColumnIndex = undefined;
    tab.resultSortDirection = undefined;
    tab.resultSortMode = undefined;
    tab.resultLocalSortOriginalRows = undefined;
    tab.resultLocalSortOriginalLargeValueCells = undefined;
    tab.resultLocalSortOriginalRawKeyCells = undefined;
    tab.resultLocalSortOriginalMongoDocuments = undefined;
    tab.resultLocalSortOriginalMongoCopyDocuments = undefined;
    tab.orderByInput = undefined;
    tab.structuredOrderByInput = undefined;
    tab.resultPageSql = undefined;
    tab.resultPageLimit = undefined;
    tab.resultPageOffset = undefined;
    tab.resultExecutedPageLimit = undefined;
    tab.resultExecutedPageOffset = undefined;
    tab.resultQueryResultMaxRowsOverride = undefined;
    tab.resultCountSql = undefined;
    tab.resultTotalRowCount = undefined;
    tab.resultTotalRowCountLoading = false;
    tab.resultSessionId = undefined;
    tab.resultClientSessionId = undefined;
  }

  function clearResultReplay(tab: QueryTab) {
    tab.resultInputSql = undefined;
    tab.resultExecutedSql = undefined;
    tab.resultExecutionTarget = undefined;
    tab.resultReplayPlan = undefined;
    tab.resultReplayMetadataSql = undefined;
    tab.resultSqlRecovery = undefined;
    tab.resultSqlUnavailable = undefined;
  }

  function clearResultRunSnapshots(tab: QueryTab) {
    for (const run of tab.resultRuns ?? []) {
      if (run.resultSessionId) void closeResultRunSession(tab, run);
      if (run.resultCacheKey) void deleteTabResultSnapshot(run.resultCacheKey);
    }
  }

  function releaseTabResultObjectPayloads(tab: QueryTab) {
    const results = new Set<QueryResult>();
    if (tab.result) results.add(tab.result);
    for (const result of tab.results ?? []) results.add(result);
    for (const run of tab.resultRuns ?? []) {
      if (run.result) results.add(run.result);
      for (const result of run.results ?? []) results.add(result);
    }
    for (const result of results) releaseResultObjectPayload(result);
  }

  function clearResultRuns(tab: QueryTab) {
    for (const run of tab.resultRuns ?? []) clearResultRunPayload(run);
    tab.resultRuns = undefined;
    tab.activeResultRunId = undefined;
  }

  function clearResultRunPayload(run: NonNullable<QueryTab["resultRuns"]>[number], options: { evicted?: boolean } = {}) {
    if (run.result) releaseResultObjectPayload(run.result);
    for (const result of run.results ?? []) releaseResultObjectPayload(result);
    run.result = undefined;
    run.results = undefined;
    run.resultLocalSortOriginalRows = undefined;
    run.resultLocalSortOriginalLargeValueCells = undefined;
    run.resultLocalSortOriginalRawKeyCells = undefined;
    run.resultLocalSortOriginalMongoDocuments = undefined;
    run.resultLocalSortOriginalMongoCopyDocuments = undefined;
    run.resultSessionId = undefined;
    run.resultClientSessionId = undefined;
    run.resultEstimatedBytes = undefined;
    run.queryAnalysis = undefined;
    run.querySourceColumns = undefined;
    run.queryWriteTargets = undefined;
    run.resultColumnComments = undefined;
    run.resultColumnTypeLabels = undefined;
    run.queryDisplaySourceColumns = undefined;
    run.queryEditabilityReason = undefined;
    run.mongoEditTarget = undefined;
    run.tableMeta = undefined;
    run.resultEvicted = options.evicted ? true : undefined;
    run.resultCacheState = options.evicted ? "disk" : undefined;
  }

  function projectResultRun(tab: QueryTab, run: NonNullable<QueryTab["resultRuns"]>[number]) {
    const activeIndex = run.activeResultIndex ?? 0;
    tab.activeResultRunId = run.id;
    tab.result = run.result ?? run.results?.[activeIndex];
    tab.results = run.results;
    tab.activeResultIndex = run.activeResultIndex;
    tab.resultGridRevision = run.resultGridRevision;
    // A legacy run without the token must not inherit a stale tab value: fail
    // safe by starting a fresh logical result.
    tab.resultViewGeneration = run.resultViewGeneration ?? uuid();
    tab.resultColumnWidthRevision = run.resultColumnWidthRevision;
    tab.batchSqlExecution = cloneBatchSqlExecution(run.batchSqlExecution);
    tab.resultBaseSql = run.resultBaseSql ?? (run.sql || undefined);
    tab.resultInputSql = run.resultInputSql;
    tab.resultExecutedSql = run.resultExecutedSql;
    tab.resultExecutionTarget = run.resultExecutionTarget;
    tab.resultReplayPlan = run.resultReplayPlan;
    tab.resultReplayMetadataSql = run.resultReplayMetadataSql;
    const { sql: runSqlRecovery, ...resultSqlRecovery } = run.resultSqlRecovery ?? {};
    if (!tab.resultBaseSql && resultSqlRecovery.resultBaseSql === undefined && runSqlRecovery !== undefined) resultSqlRecovery.resultBaseSql = runSqlRecovery;
    tab.resultSqlRecovery = Object.keys(resultSqlRecovery).length ? resultSqlRecovery : undefined;
    tab.resultSqlUnavailable = undefined;
    tab.resultEditorFingerprint = run.resultEditorFingerprint;
    tab.resultSortedSql = run.resultSortedSql;
    tab.resultSortColumn = run.resultSortColumn;
    tab.resultSortColumnIndex = run.resultSortColumnIndex;
    tab.resultSortDirection = run.resultSortDirection;
    tab.resultSortMode = run.resultSortMode;
    tab.resultLocalSortOriginalRows = run.resultLocalSortOriginalRows;
    tab.resultLocalSortOriginalLargeValueCells = run.resultLocalSortOriginalLargeValueCells;
    tab.resultLocalSortOriginalRawKeyCells = run.resultLocalSortOriginalRawKeyCells;
    tab.resultLocalSortOriginalMongoDocuments = run.resultLocalSortOriginalMongoDocuments;
    tab.resultLocalSortOriginalMongoCopyDocuments = run.resultLocalSortOriginalMongoCopyDocuments;
    tab.orderByInput = run.orderByInput;
    tab.resultPageSql = run.resultPageSql;
    tab.resultPageLimit = run.resultPageLimit;
    tab.resultPageOffset = run.resultPageOffset;
    tab.resultExecutedPageLimit = run.resultExecutedPageLimit;
    tab.resultExecutedPageOffset = run.resultExecutedPageOffset;
    tab.resultQueryResultMaxRowsOverride = run.resultQueryResultMaxRowsOverride;
    tab.resultCountSql = run.resultCountSql;
    tab.resultTotalRowCount = run.resultTotalRowCount;
    tab.resultTotalRowCountLoading = run.resultTotalRowCountLoading;
    tab.resultSessionId = run.resultSessionId;
    tab.resultClientSessionId = run.resultClientSessionId;
    tab.resultAccessedAt = run.resultAccessedAt;
    tab.resultCacheKey = run.resultCacheKey;
    tab.resultCacheState = run.resultCacheState;
    tab.resultEstimatedBytes = run.resultEstimatedBytes ?? estimateQueryResultsBytes(run.result, run.results);
    tab.resultEvicted = run.resultEvicted;
    tab.queryAnalysis = run.queryAnalysis;
    tab.querySourceColumns = run.querySourceColumns;
    tab.queryWriteTargets = run.queryWriteTargets;
    tab.resultColumnComments = run.resultColumnComments;
    tab.resultColumnTypeLabels = run.resultColumnTypeLabels;
    tab.queryDisplaySourceColumns = run.queryDisplaySourceColumns;
    tab.queryEditabilityReason = run.queryEditabilityReason;
    tab.mongoEditTarget = run.mongoEditTarget;
    tab.tableMeta = run.tableMeta;
    touchResult(tab, Date.now(), { reuseEstimatedBytes: true });
  }

  function restorePendingResultRun(tab: QueryTab, executionId: string): boolean {
    const runId = pendingResultRunRestores.get(executionId);
    pendingResultRunRestores.delete(executionId);
    if (!runId) return false;
    const run = tab.resultRuns?.find((item) => item.id === runId);
    if (!run || !resultRunHasPayload(run)) return false;
    projectResultRun(tab, run);
    evictInactiveResultRunPayloads(tab);
    return true;
  }

  async function restoreResultRunPayload(tab: QueryTab, runId: string, isCurrent?: () => boolean) {
    const run = tab.resultRuns?.find((item) => item.id === runId);
    if (!run || run.result || run.results?.length) return run;

    const cacheKey = run.resultCacheKey ?? tab.resultCacheKey;
    if (!cacheKey) return run;

    const snapshot = await readTabResultSnapshot(cacheKey);
    if (isCurrent && !isCurrent()) return undefined;
    const snapshotRun = snapshot?.resultRuns?.find((item) => item.id === runId);
    if (!snapshotRun) return run;
    const recovery = { ...snapshotRun.resultSqlRecovery, ...run.resultSqlRecovery };
    const hasFullCachedSql = recovery.sql === null && snapshotRun.sql.length > MAX_PERSISTED_TAB_SQL_CHARS && snapshotRun.resultSqlRecovery?.sql === undefined;
    if (hasFullCachedSql) delete recovery.sql;

    const restoredRun = markQueryResultRunsRowsRaw([
      {
        ...run,
        ...snapshotRun,
        id: run.id,
        title: run.title,
        sequence: run.sequence,
        sql: hasFullCachedSql || (!run.sql && recovery.sql === undefined) ? snapshotRun.sql : run.sql,
        resultSqlRecovery: Object.keys(recovery).length ? recovery : undefined,
        createdAt: run.createdAt,
        pinned: run.pinned,
        activeResultIndex: run.activeResultIndex,
        resultCacheKey: run.resultCacheKey ?? snapshotRun.resultCacheKey,
        result: snapshotRun.result ? markQueryResultRowsRaw(snapshotRun.result) : undefined,
        results: snapshotRun.results ? markQueryResultsRowsRaw(snapshotRun.results) : undefined,
        resultCacheState: "memory" as const,
        resultEvicted: undefined,
        // 快照编解码会重建负载（如省略 session_id），落盘前的估算值不再对应
        // 恢复后的对象，置空以便 projectResultRun 按当前负载重算
        resultEstimatedBytes: undefined,
      },
    ])[0]!;
    tab.resultRuns = tab.resultRuns?.map((item) => (item.id === runId ? restoredRun : item));
    return restoredRun;
  }

  async function setActiveResultRun(id: string, runId: string, options: { evictInactive?: boolean; allowMissing?: boolean; isCurrent?: () => boolean } = {}) {
    const tab = findExecutionTab(id);
    if (!tab) return false;
    const existingRun = tab.resultRuns?.find((item) => item.id === runId);
    const run = existingRun && resultRunHasPayload(existingRun) ? existingRun : await restoreResultRunPayload(tab, runId, options.isCurrent);
    if (options.isCurrent && !options.isCurrent()) return false;
    if (!run) return false;
    if (!resultRunHasPayload(run)) {
      if (!options.allowMissing) return false;
      projectResultRun(tab, run);
      tab.resultEvicted = true;
      tab.resultCacheState = "missing";
      return true;
    }
    if (run.resultSqlRecovery) {
      const recovered = await recoverResultSql(run);
      if (options.isCurrent && !options.isCurrent()) return false;
      if (recovered) Object.assign(run, recovered);
    }
    projectResultRun(tab, run);
    if (options.evictInactive !== false) evictInactiveResultRunPayloads(tab);
    return true;
  }

  function toggleResultRunPinned(id: string, runId: string): boolean | undefined {
    const tab = tabs.value.find((item) => item.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab?.resultRuns || runIndex < 0) return undefined;

    const run = { ...tab.resultRuns[runIndex]!, pinned: tab.resultRuns[runIndex]!.pinned ? undefined : true };
    tab.resultRuns[runIndex] = run;
    void persistResultRun(tab, run);
    return run.pinned === true;
  }

  function renameResultRun(id: string, runId: string, title: string): boolean {
    const trimmed = title.trim();
    if (!trimmed) return false;
    const tab = tabs.value.find((item) => item.id === id);
    const run = tab?.resultRuns?.find((item) => item.id === runId);
    if (!tab || !run) return false;
    run.title = trimmed;
    run.customTitle = true;
    void persistResultRun(tab, run);
    return true;
  }

  function unpinAllResultRuns(id: string): number {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.resultRuns?.length) return 0;

    let changed = 0;
    tab.resultRuns = tab.resultRuns.map((run) => {
      if (!run.pinned) return run;
      changed += 1;
      const updated = { ...run, pinned: undefined };
      void persistResultRun(tab, updated);
      return updated;
    });
    return changed;
  }

  async function closeOtherResultRuns(id: string, keepRunId: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.resultRuns?.some((run) => run.id === keepRunId)) return false;

    const runIds = tab.resultRuns.filter((run) => run.id !== keepRunId).map((run) => run.id);
    if (runIds.length === 0) return false;
    // Do not delete otherwise usable runs until the run the user chose to keep
    // has been restored successfully. Disk-backed snapshots can be unavailable.
    if (!(await setActiveResultRun(id, keepRunId, { evictInactive: false }))) return false;
    for (const runId of runIds) {
      await removeResultRun(id, runId);
    }
    return true;
  }

  async function closeResultRunsToLeft(id: string, runId: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab?.resultRuns || runIndex <= 0) return false;

    if (!(await setActiveResultRun(id, runId, { evictInactive: false }))) return false;
    for (const run of tab.resultRuns.slice(0, runIndex)) {
      await removeResultRun(id, run.id);
    }
    return true;
  }

  async function closeResultRunsToRight(id: string, runId: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab?.resultRuns || runIndex < 0 || runIndex >= tab.resultRuns.length - 1) return false;

    if (!(await setActiveResultRun(id, runId, { evictInactive: false }))) return false;
    for (const run of tab.resultRuns.slice(runIndex + 1)) {
      await removeResultRun(id, run.id);
    }
    return true;
  }

  async function removeResultRun(id: string, runId: string) {
    const tab = tabs.value.find((t) => t.id === id);
    const runIndex = tab?.resultRuns?.findIndex((run) => run.id === runId) ?? -1;
    if (!tab || !tab.resultRuns || runIndex < 0) return false;

    const removedRun = tab.resultRuns[runIndex];
    if (removedRun) void releaseResultLargeValues(removedRun.result, ...(removedRun.results ?? []));
    if (removedRun?.resultSessionId) void closeResultRunSession(tab, removedRun);
    if (removedRun?.resultCacheKey) void deleteTabResultSnapshot(removedRun.resultCacheKey);
    if (removedRun) clearResultRunPayload(removedRun);
    const wasActive = tab.activeResultRunId === runId;
    const remainingRuns = tab.resultRuns.filter((run) => run.id !== runId);
    tab.resultRuns = remainingRuns;

    if (!wasActive) return true;

    const adjacentIndex = Math.min(runIndex, remainingRuns.length - 1);
    for (let offset = 0; offset < remainingRuns.length; offset += 1) {
      const candidate = remainingRuns[(adjacentIndex + offset) % remainingRuns.length];
      // Disk-backed runs may have missing or unreadable snapshots; keep searching before clearing output.
      if (candidate && (await setActiveResultRun(id, candidate.id))) return true;
    }

    tab.activeResultRunId = undefined;
    clearResultPayload(tab);
    return true;
  }

  async function closeQueryResult(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mode !== "query" || tab.isExecuting) return false;

    if (tab.activeResultRunId) return removeResultRun(id, tab.activeResultRunId);
    if (!tab.result && !tab.results?.length && !tab.resultEvicted) return false;

    const closeSession = closeResultSession(tab);
    const releaseValues = releaseResultLargeValues(tab.result, ...(tab.results ?? []));
    releaseTabResultObjectPayloads(tab);
    clearResultPayload(tab);
    await Promise.all([closeSession, releaseValues]);
    return true;
  }

  async function clearQueryResults(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mode !== "query" || tab.isExecuting) return false;

    const resultRuns = tab.resultRuns ?? [];
    if (!tab.result && !tab.results?.length && !tab.resultEvicted && resultRuns.length === 0) return false;

    const closedSessionIds = new Set<string>();
    const cursorKey = (owner: Pick<QueryTab, "result" | "resultClientSessionId">, sessionId: string) => JSON.stringify([owner.result?.manual_transaction_session_id, owner.resultClientSessionId ?? tab.id, sessionId]);
    const currentSessionId = tab.resultSessionId ?? tab.result?.session_id;
    if (currentSessionId) closedSessionIds.add(cursorKey(tab, currentSessionId));
    const closeOperations = [closeResultSession(tab)];
    closeOperations.push(releaseResultLargeValues(tab.result, ...(tab.results ?? [])));

    for (const run of resultRuns) {
      closeOperations.push(releaseResultLargeValues(run.result, ...(run.results ?? [])));
      if (run.resultCacheKey) void deleteTabResultSnapshot(run.resultCacheKey);
      if (!run.resultSessionId || closedSessionIds.has(cursorKey(run, run.resultSessionId))) continue;
      closedSessionIds.add(cursorKey(run, run.resultSessionId));
      closeOperations.push(closeResultRunSession(tab, run));
    }

    releaseTabResultObjectPayloads(tab);
    clearResultRuns(tab);
    clearResultPayload(tab);
    await Promise.all(closeOperations);
    return true;
  }

  function nextResultRunSequence(tab: QueryTab): number {
    return (tab.resultRuns?.reduce((max, run) => Math.max(max, run.sequence), 0) ?? 0) + 1;
  }

  function resultLargeValueKey(result: QueryResult, valueRef: string): string {
    const context = result.large_value_context;
    return JSON.stringify([context?.connectionId, context?.database, context?.clientSessionId, context?.txnSessionId, context?.catalog, valueRef]);
  }

  function resultLargeValueKeys(result?: QueryResult): string[] {
    if (!result?.large_value_context) return [];
    return [...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))].map((ref) => resultLargeValueKey(result, ref));
  }

  async function releaseResultLargeValues(...results: Array<QueryResult | undefined>) {
    const released = new Set<string>();
    for (const result of results) {
      if (!result?.large_value_context) continue;
      const context = result.large_value_context;
      const refs = new Set([...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))]);
      for (const valueRef of refs) {
        const key = resultLargeValueKey(result, valueRef);
        if (released.has(key)) continue;
        released.add(key);
        try {
          await api.releaseLargeValue({ ...context, valueRef });
        } catch (error) {
          console.warn("[DBX][large-value:release:error]", error);
        }
      }
    }
  }

  function releaseReplacedResultLargeValues(tab: QueryTab, ...previousResults: Array<QueryResult | undefined>) {
    const retainedResults = [tab.result, ...(tab.results ?? []), ...(tab.resultRuns ?? []).flatMap((run) => [run.result, ...(run.results ?? [])])];
    const retainedRefs = new Set(retainedResults.flatMap((result) => resultLargeValueKeys(result)));
    const discardedResults = previousResults.map((result) => {
      if (!result) return undefined;
      const refs = [...(result.large_value_refs ?? []), ...(result.large_value_cells ?? []).flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []))];
      return { ...result, large_value_cells: [], large_value_refs: refs.filter((valueRef) => !retainedRefs.has(resultLargeValueKey(result, valueRef))) };
    });
    void releaseResultLargeValues(...discardedResults);
  }

  async function closeResultRunSession(tab: QueryTab, run: NonNullable<QueryTab["resultRuns"]>[number]) {
    if (!run.resultSessionId) return;
    const target = run.multiDbExecution?.target;
    const sessionOwner = {
      ...tab,
      id: `result-run:${run.id}`,
      connectionId: target?.connectionId ?? tab.connectionId,
      database: target?.database ?? tab.database,
      schema: target?.schema ?? tab.schema,
      catalog: target?.catalog ?? tab.catalog,
      result: run.result,
      resultSessionId: run.resultSessionId,
      resultClientSessionId: run.resultClientSessionId,
      activeResultRunId: undefined,
    } as QueryTab;
    await closeResultSession(sessionOwner);
    run.resultSessionId = undefined;
    run.resultClientSessionId = undefined;
  }

  function persistResultRun(tab: QueryTab, run: NonNullable<QueryTab["resultRuns"]>[number]): Promise<boolean> {
    // An evicted run only has metadata in memory. Writing it back here would
    // replace its valid disk snapshot with an empty payload.
    if (!resultRunHasPayload(run)) return Promise.resolve(false);
    const key = run.resultCacheKey ?? resultRunCacheKey(tab.id, run.id);
    run.resultCacheKey = key;
    run.resultCacheState = "memory";
    return writeTabResultSnapshot(
      key,
      {
        result: run.result,
        results: run.results,
        activeResultIndex: run.activeResultIndex,
        resultEditorFingerprint: run.resultEditorFingerprint,
        resultRuns: [run],
        activeResultRunId: run.id,
        queryAnalysis: run.queryAnalysis,
        querySourceColumns: run.querySourceColumns,
        queryWriteTargets: run.queryWriteTargets,
        resultColumnComments: run.resultColumnComments,
        resultColumnTypeLabels: run.resultColumnTypeLabels,
        queryDisplaySourceColumns: run.queryDisplaySourceColumns,
        queryEditabilityReason: run.queryEditabilityReason,
        tableMeta: run.tableMeta,
        resultPageSql: run.resultPageSql,
        resultPageLimit: run.resultPageLimit,
        resultPageOffset: run.resultPageOffset,
        resultExecutedPageLimit: run.resultExecutedPageLimit,
        resultExecutedPageOffset: run.resultExecutedPageOffset,
        resultCountSql: run.resultCountSql,
        resultTotalRowCount: run.resultTotalRowCount,
        cachedAt: Date.now(),
      },
      tab.connectionId,
    );
  }

  function evictInactiveResultRunPayloads(tab: QueryTab) {
    const activeRunId = tab.activeResultRunId;
    if (!activeRunId || !tab.resultRuns?.length) return;

    for (const run of tab.resultRuns) {
      if (run.id === activeRunId || !resultRunHasPayload(run)) continue;
      const runId = run.id;
      void closeResultRunSession(tab, run)
        .then(() => persistResultRun(tab, run))
        .then((cached) => {
          const currentRun = tab.resultRuns?.find((item) => item.id === runId);
          if (!cached || !currentRun || currentRun.id === tab.activeResultRunId || !resultRunHasPayload(currentRun)) return;
          if (tab.result === currentRun.result || (currentRun.results && tab.results === currentRun.results)) return;
          clearResultRunPayload(currentRun, { evicted: true });
        });
    }
  }

  type ResultRunCaptureOptions = {
    reuseResultCacheKey?: boolean;
    title?: string;
    multiDbExecution?: MultiDbResultRunExecution;
    persist?: boolean;
  };

  function captureDisplayedResultRun(tab: QueryTab, sql: string, createdAt = Date.now(), options: ResultRunCaptureOptions = {}) {
    if (tab.mode !== "query" || !tab.result) return;
    const sequence = nextResultRunSequence(tab);
    // 批次级来源：非活动批次的 payload 会被回收，结果标签命名需要独立保存来源
    const primaryResult = tab.results?.[0] ?? tab.result;
    const run: NonNullable<QueryTab["resultRuns"]>[number] = {
      id: uuid(),
      connectionId: tab.connectionId,
      title: options.title ?? `Run ${sequence}`,
      customTitle: !!options.title,
      sequence,
      sql,
      createdAt,
      sourceLabel: primaryResult?.sourceLabel,
      sourceName: primaryResult?.sourceName,
      sourceLabelKind: primaryResult?.sourceLabelKind,
      result: tab.result,
      results: tab.results,
      activeResultIndex: tab.activeResultIndex,
      resultGridRevision: tab.resultGridRevision,
      resultViewGeneration: tab.resultViewGeneration,
      resultColumnWidthRevision: tab.resultColumnWidthRevision,
      batchSqlExecution: cloneBatchSqlExecution(tab.batchSqlExecution),
      resultBaseSql: tab.resultBaseSql,
      resultInputSql: tab.resultInputSql,
      resultExecutedSql: tab.resultExecutedSql,
      resultExecutionTarget: tab.resultExecutionTarget,
      resultReplayPlan: tab.resultReplayPlan,
      resultReplayMetadataSql: tab.resultReplayMetadataSql,
      resultSqlRecovery: tab.resultSqlRecovery,
      resultEditorFingerprint: tab.resultEditorFingerprint,
      resultSortedSql: tab.resultSortedSql,
      resultSortColumn: tab.resultSortColumn,
      resultSortColumnIndex: tab.resultSortColumnIndex,
      resultSortDirection: tab.resultSortDirection,
      resultSortMode: tab.resultSortMode,
      resultLocalSortOriginalRows: tab.resultLocalSortOriginalRows,
      resultLocalSortOriginalLargeValueCells: tab.resultLocalSortOriginalLargeValueCells,
      resultLocalSortOriginalRawKeyCells: tab.resultLocalSortOriginalRawKeyCells,
      resultLocalSortOriginalMongoDocuments: tab.resultLocalSortOriginalMongoDocuments,
      resultLocalSortOriginalMongoCopyDocuments: tab.resultLocalSortOriginalMongoCopyDocuments,
      orderByInput: tab.orderByInput,
      resultPageSql: tab.resultPageSql,
      resultPageLimit: tab.resultPageLimit,
      resultPageOffset: tab.resultPageOffset,
      resultExecutedPageLimit: tab.resultExecutedPageLimit,
      resultExecutedPageOffset: tab.resultExecutedPageOffset,
      resultQueryResultMaxRowsOverride: tab.resultQueryResultMaxRowsOverride,
      resultCountSql: tab.resultCountSql,
      resultTotalRowCount: tab.resultTotalRowCount,
      resultTotalRowCountLoading: tab.resultTotalRowCountLoading,
      resultSessionId: tab.resultSessionId,
      resultClientSessionId: tab.resultClientSessionId,
      resultAccessedAt: tab.resultAccessedAt,
      resultEstimatedBytes: tab.resultEstimatedBytes,
      resultCacheKey: options.reuseResultCacheKey === false ? undefined : tab.resultCacheKey,
      resultCacheState: tab.resultCacheState,
      resultEvicted: tab.resultEvicted,
      queryAnalysis: tab.queryAnalysis,
      querySourceColumns: tab.querySourceColumns,
      queryWriteTargets: tab.queryWriteTargets,
      resultColumnComments: tab.resultColumnComments,
      resultColumnTypeLabels: tab.resultColumnTypeLabels,
      queryDisplaySourceColumns: tab.queryDisplaySourceColumns,
      queryEditabilityReason: tab.queryEditabilityReason,
      mongoEditTarget: tab.mongoEditTarget,
      tableMeta: tab.tableMeta,
      multiDbExecution: options.multiDbExecution,
    };
    if (options.persist !== false) void persistResultRun(tab, run);
    tab.resultRuns = [...(tab.resultRuns ?? []), run];
    tab.activeResultRunId = run.id;
    if (options.reuseResultCacheKey === false) {
      tab.resultCacheKey = run.resultCacheKey;
      tab.resultCacheState = run.resultCacheState;
    }
    evictInactiveResultRunPayloads(tab);
  }

  function captureMultiDbExecutionWorkerResult(sourceTabId: string, workerId: string, sql: string, execution: MultiDbResultRunExecution): string | undefined {
    const source = tabs.value.find((tab) => tab.id === sourceTabId);
    const worker = multiDbExecutionWorkers.get(workerId);
    if (!source || !worker?.result) return undefined;

    // Preserve a pre-existing displayed result once, so the source tab can
    // show the original result alongside the multi-db result pages.
    if (source.result && !source.activeResultRunId) {
      captureDisplayedResultRun(source, source.resultBaseSql ?? source.lastExecutedSql ?? source.sql);
    }

    const title = execution.title ?? (execution.target.database || execution.target.connectionId);
    captureDisplayedResultRun(worker, sql, Date.now(), { title, multiDbExecution: execution, persist: false });
    const workerRun = worker.resultRuns?.find((run) => run.id === worker.activeResultRunId);
    if (!workerRun) return undefined;

    const runId = uuid();
    const run = {
      ...workerRun,
      id: runId,
      title,
      customTitle: true,
      sequence: nextResultRunSequence(source),
      multiDbExecution: execution,
      resultCacheKey: undefined,
      resultCacheState: "memory" as const,
      resultEvicted: undefined,
    };
    source.resultRuns = [...(source.resultRuns ?? []), run];
    projectResultRun(source, run);
    void persistResultRun(source, run);
    evictInactiveResultRunPayloads(source);
    return runId;
  }

  function toggleResultAutoSave(id: string): boolean {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "query") return false;
    setResultAutoSave(tab, tab.resultAutoSave !== true);
    return tab.resultAutoSave === true;
  }

  function setResultAutoSave(tab: QueryTab, enabled: boolean) {
    tab.resultAutoSave = enabled;
    if (enabled && !tab.isExecuting && tab.result && !tab.activeResultRunId) {
      captureDisplayedResultRun(tab, tab.resultBaseSql ?? tab.lastExecutedSql ?? tab.sql);
    }
  }

  /**
   * Whether the active result run currently owns the displayed result object.
   * Background follow-ups (metadata analysis, row counts) may only persist their
   * updates into a run that still displays the result they analyzed; a run the
   * user switched to mid-execution must not receive that result.
   */
  function activeResultRunOwnsDisplayedResult(tab: QueryTab): boolean {
    if (!tab.activeResultRunId) return false;
    const run = tab.resultRuns?.find((item) => item.id === tab.activeResultRunId);
    return run?.result === tab.result || !!run?.results?.some((item) => item === tab.result);
  }

  function syncActiveResultRunFromDisplayed(tab: QueryTab, sql?: string) {
    if (!tab.activeResultRunId || !tab.resultRuns?.length) return;
    const index = tab.resultRuns.findIndex((run) => run.id === tab.activeResultRunId);
    if (index < 0) return;
    const previousRun = tab.resultRuns[index];
    const previousRunSql = previousRun.resultSqlRecovery?.sql;
    const canUpdateSourceSql = !!sql && !tab.resultSqlRecovery;
    const recovery = { ...tab.resultSqlRecovery, ...(!canUpdateSourceSql && previousRunSql !== undefined ? { sql: previousRunSql } : {}) };
    const run = {
      ...tab.resultRuns[index],
      ...(canUpdateSourceSql ? { sql } : {}),
      connectionId: canUpdateSourceSql ? tab.connectionId : tab.resultRuns[index].connectionId,
      result: tab.result,
      results: tab.results,
      activeResultIndex: tab.activeResultIndex,
      resultGridRevision: tab.resultGridRevision,
      resultViewGeneration: tab.resultViewGeneration,
      resultColumnWidthRevision: tab.resultColumnWidthRevision,
      batchSqlExecution: cloneBatchSqlExecution(tab.batchSqlExecution),
      resultBaseSql: tab.resultBaseSql,
      resultInputSql: tab.resultInputSql,
      resultExecutedSql: tab.resultExecutedSql,
      resultExecutionTarget: tab.resultExecutionTarget,
      resultReplayPlan: tab.resultReplayPlan,
      resultReplayMetadataSql: tab.resultReplayMetadataSql,
      resultSqlRecovery: Object.keys(recovery).length ? recovery : undefined,
      resultEditorFingerprint: tab.resultEditorFingerprint,
      resultSortedSql: tab.resultSortedSql,
      resultSortColumn: tab.resultSortColumn,
      resultSortColumnIndex: tab.resultSortColumnIndex,
      resultSortDirection: tab.resultSortDirection,
      resultSortMode: tab.resultSortMode,
      resultLocalSortOriginalRows: tab.resultLocalSortOriginalRows,
      resultLocalSortOriginalLargeValueCells: tab.resultLocalSortOriginalLargeValueCells,
      resultLocalSortOriginalRawKeyCells: tab.resultLocalSortOriginalRawKeyCells,
      resultLocalSortOriginalMongoDocuments: tab.resultLocalSortOriginalMongoDocuments,
      resultLocalSortOriginalMongoCopyDocuments: tab.resultLocalSortOriginalMongoCopyDocuments,
      orderByInput: tab.orderByInput,
      resultPageSql: tab.resultPageSql,
      resultPageLimit: tab.resultPageLimit,
      resultPageOffset: tab.resultPageOffset,
      resultExecutedPageLimit: tab.resultExecutedPageLimit,
      resultExecutedPageOffset: tab.resultExecutedPageOffset,
      resultQueryResultMaxRowsOverride: tab.resultQueryResultMaxRowsOverride,
      resultCountSql: tab.resultCountSql,
      resultTotalRowCount: tab.resultTotalRowCount,
      resultTotalRowCountLoading: tab.resultTotalRowCountLoading,
      resultSessionId: tab.resultSessionId,
      resultClientSessionId: tab.resultClientSessionId,
      resultAccessedAt: tab.resultAccessedAt,
      resultEstimatedBytes: tab.resultEstimatedBytes,
      resultCacheKey: tab.resultCacheKey,
      resultCacheState: tab.resultCacheState,
      resultEvicted: tab.resultEvicted,
      queryAnalysis: tab.queryAnalysis,
      querySourceColumns: tab.querySourceColumns,
      queryWriteTargets: tab.queryWriteTargets,
      resultColumnComments: tab.resultColumnComments,
      resultColumnTypeLabels: tab.resultColumnTypeLabels,
      queryDisplaySourceColumns: tab.queryDisplaySourceColumns,
      queryEditabilityReason: tab.queryEditabilityReason,
      mongoEditTarget: tab.mongoEditTarget,
      tableMeta: tab.tableMeta,
    };
    void persistResultRun(tab, run);
    tab.resultRuns[index] = run;
    releaseReplacedResultLargeValues(tab, previousRun.result, ...(previousRun.results ?? []));
  }

  function syncDisplayedResultRun(tab: QueryTab, sql: string, captureNewRun = false, options: ResultRunCaptureOptions = {}) {
    if (tab.mode !== "query" || !tab.result) return;
    if (captureNewRun) {
      captureDisplayedResultRun(tab, sql, Date.now(), { ...options, reuseResultCacheKey: false });
    } else if (tab.activeResultRunId) {
      syncActiveResultRunFromDisplayed(tab, sql);
    } else if (tab.resultAutoSave) {
      captureDisplayedResultRun(tab, sql);
    }
  }

  function assignDisplayedResult(tab: QueryTab, result: QueryResult) {
    tab.result = markQueryResultRowsRaw(result);
    if (tab.results?.length) {
      const activeIndex = tab.activeResultIndex ?? 0;
      if (activeIndex >= 0 && activeIndex < tab.results.length) {
        tab.results[activeIndex] = tab.result;
      }
    }
  }

  type ResultPublicationOrigin = "execute" | "refresh" | "page" | "sort" | "local-sort" | "append" | "disk-restore";

  /**
   * Single writer of `resultViewGeneration`, the logical-result identity used by
   * the tab-switch view snapshot cache (`dataGridViewStateCache.ts`).
   *
   * New value by default, so a path that forgets to classify itself still fails
   * safe (the old view snapshot stops matching) instead of replaying a stale
   * viewport. `append` extends the current dataset; `disk-restore` inherits, so
   * an evicted-then-restored payload keeps its captured view. No other code path
   * may assign the token directly.
   */
  function publishResultGeneration(tab: QueryTab, origin: ResultPublicationOrigin) {
    if (origin === "disk-restore") return;
    if (origin === "append") {
      tab.resultViewGeneration ??= uuid();
      return;
    }
    tab.resultViewGeneration = uuid();
    if (origin === "refresh" && tab.mode === "query" && tab.result && !isQueryExecutionErrorResult(tab.result)) {
      tab.resultColumnWidthRevision = tab.resultViewGeneration;
    }
  }

  function sortTabResultLocally(id: string, column: string, columnIndex: number, direction: DataGridSortDirection | null) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab?.result) return;

    if (!tab.resultLocalSortOriginalRows) {
      tab.resultLocalSortOriginalRows = tab.result.rows.slice();
      tab.resultLocalSortOriginalLargeValueCells = tab.result.large_value_cells?.map((cell) => ({ ...cell }));
      tab.resultLocalSortOriginalRawKeyCells = tab.result.raw_key_cells?.map((cell) => ({ ...cell }));
      tab.resultLocalSortOriginalMongoDocuments = tab.result.mongo_documents?.slice();
      tab.resultLocalSortOriginalMongoCopyDocuments = tab.result.mongo_copy_documents?.slice();
    }

    // Full-value reads may have resolved previews since the previous sort (or
    // after a disk restore, whose original-order rows are separate objects).
    // Reconcile by original keys so clearing a sort cannot resurrect placeholders.
    const originalOrder = originalResultRowOrder(tab.result, tab.resultLocalSortOriginalRows, tab.resultLocalSortOriginalRawKeyCells);
    if (originalOrder) {
      tab.resultLocalSortOriginalRows = originalOrder.map((index) => tab.result!.rows[index]!);
      tab.resultLocalSortOriginalLargeValueCells = remapLargeValueCells(tab.result.large_value_cells, originalOrder);
    }
    const originalRows = tab.resultLocalSortOriginalRows;
    const columnType = (tab.result.column_types?.[columnIndex]?.trim() || undefined) ?? (tab.tableMeta?.columns?.find((c) => c.name.toLowerCase() === column.toLowerCase())?.data_type?.trim() || undefined) ?? (tab.resultColumnTypeLabels?.[columnIndex]?.trim() || undefined);
    const rowIndexes = direction ? sortDataGridRowIndexes(originalRows, columnIndex, direction, columnType) : originalRows.map((_, index) => index);
    const rows = rowIndexes.map((index) => originalRows[index]!);
    const originalMongoDocuments = tab.resultLocalSortOriginalMongoDocuments;
    const mongo_documents = originalMongoDocuments ? rowIndexes.map((index) => originalMongoDocuments[index]) : undefined;
    const originalMongoCopyDocuments = tab.resultLocalSortOriginalMongoCopyDocuments;
    const mongo_copy_documents = originalMongoCopyDocuments ? rowIndexes.map((index) => originalMongoCopyDocuments[index]) : undefined;
    const large_value_cells = remapLargeValueCells(tab.resultLocalSortOriginalLargeValueCells, rowIndexes);
    const raw_key_cells = remapIndexedResultCells(tab.resultLocalSortOriginalRawKeyCells, rowIndexes);
    assignDisplayedResult(tab, { ...tab.result, rows, large_value_cells, raw_key_cells, mongo_documents, mongo_copy_documents });
    // Reordering rows invalidates source-index view snapshots.
    publishResultGeneration(tab, "local-sort");

    tab.resultSortColumn = direction ? column : undefined;
    tab.resultSortColumnIndex = direction ? columnIndex : undefined;
    tab.resultSortDirection = direction ?? undefined;
    tab.resultSortMode = direction ? "local" : undefined;
    tab.resultSortedSql = undefined;
    if (!direction) {
      tab.resultLocalSortOriginalRows = undefined;
      tab.resultLocalSortOriginalLargeValueCells = undefined;
      tab.resultLocalSortOriginalRawKeyCells = undefined;
      tab.resultLocalSortOriginalMongoDocuments = undefined;
      tab.resultLocalSortOriginalMongoCopyDocuments = undefined;
    }

    // 本地排序只是重排既有行/文档，字节规模不变，可复用估算值
    touchResult(tab, Date.now(), { reuseEstimatedBytes: true });
    syncDisplayedResultRun(tab, tab.resultBaseSql ?? tab.lastExecutedSql ?? tab.sql);
  }

  function resultRunHasPayload(run: NonNullable<QueryTab["resultRuns"]>[number]): boolean {
    return !!run.result || !!run.results?.length;
  }

  function resultSnapshotHasPayload(snapshot: NonNullable<ReturnType<typeof buildTabResultSnapshot>>): boolean {
    return !!snapshot.result || !!snapshot.results?.length || !!snapshot.resultRuns?.some(resultRunHasPayload);
  }

  async function evictCachedResult(tab: QueryTab) {
    await closeResultSession(tab);
    const cacheKey = tabResultCacheKey(tab.id);
    const cached = await writeTabResultSnapshot(cacheKey, buildTabResultSnapshot(tab), tab.connectionId);
    tab.resultCacheKey = cached ? cacheKey : undefined;
    tab.resultCacheState = cached ? "disk" : "missing";
    clearResultPayload(tab, { evicted: true });
  }

  function prepareRestoredOpenTab(tab: QueryTab) {
    const connection = useConnectionStore().getConfig(tab.connectionId);
    if (tab.mode === "query" && tab.autoCommit === undefined) {
      tab.autoCommit = defaultAutoCommitForDbTypeWithSetting(connection?.db_type);
    } else if (tab.mode === "data" && connection) {
      tab.schema = connectionObjectTreeNodeSchema(connection, tab.database, tab.schema);
      repairRestoredDataTabTableIdentity(tab, effectiveDatabaseTypeForConnection(connection));
    }
    initializeResultAutoSave(tab);
  }

  async function applyRestoredOpenTabs(restored: { tabs: QueryTab[]; activeTabId: string | null; workspace?: unknown }, closed: ClosedTabHistoryEntry[] = [], previouslyBlocked: OwnershipBlockedDraft[] = []) {
    const allIds = new Set([...restored.tabs.map((tab) => tab.id), ...closed.map(({ tab }) => tab.id), ...previouslyBlocked.map(({ tab }) => tab.id)]);
    const { blocked, guarded, inFlight, owned } = await restoreTabWindowOwnership([...allIds]);
    const detachedIds = new Set(previouslyBlocked.map(({ tab }) => tab.id));
    // An older workspace snapshot can have a newer document version than an orphan
    // handoff. Preserve its draft while native ownership keeps it out of the UI.
    if (isMainRecoveryWorkspace()) {
      if (guarded.length || blocked.some((id) => !detachedIds.has(id))) {
        const handoffs = await api.listDetachedTabHandoffs().catch(() => null);
        const handoffIds = new Set(handoffs?.filter(isDetachedRecoveryRecord).map((handoff) => handoff.tabId));
        const mayHaveHandoff = (id: string) => handoffs === null || handoffIds.has(id);
        const shouldKeep = (tab: QueryTab) => blocked.includes(tab.id) && !detachedIds.has(tab.id) && mayHaveHandoff(tab.id);
        for (const tab of restored.tabs) if (shouldKeep(tab)) ownershipBlockedDrafts.set(tab.id, { tab, requiresNativeGrant: true });
        for (const entry of closed) if (shouldKeep(entry.tab)) ownershipBlockedDrafts.set(entry.tab.id, { tab: entry.tab, closed: entry, requiresNativeGrant: true });
        for (const id of guarded) {
          if (mayHaveHandoff(id)) unboundNativeTransactions.set(id, { inFlight: inFlight.includes(id) });
        }
      }
      for (const candidate of previouslyBlocked) {
        if (ownershipBlockedDrafts.has(candidate.tab.id)) continue;
        if (owned.includes(candidate.tab.id)) {
          if (!restored.tabs.some((tab) => tab.id === candidate.tab.id) && !closed.some(({ tab }) => tab.id === candidate.tab.id)) {
            if (candidate.closed) closed.push(candidate.closed);
            else restored.tabs.push(candidate.tab);
          }
        } else {
          ownershipBlockedDrafts.set(candidate.tab.id, { ...candidate, requiresNativeGrant: blocked.includes(candidate.tab.id) });
        }
      }
    }
    const availableHere = (tab: QueryTab) => !blocked.includes(tab.id) && !ownershipBlockedDrafts.has(tab.id);
    restored.tabs = restored.tabs.filter(availableHere);
    const availableClosed = closed.filter(({ tab }) => availableHere(tab));
    const available = [...restored.tabs, ...availableClosed.map(({ tab }) => tab)];
    await Promise.all(
      available
        .filter((tab) => guarded.includes(tab.id) && !unboundNativeTransactions.has(tab.id))
        .map(async (tab) => {
          if (await guardRestoredTransactionIfOpen(tab, inFlight.includes(tab.id))) restoredTransactionIndicators.add(tab);
        }),
    );
    restored.tabs.forEach(prepareRestoredOpenTab);
    tabs.value = restored.tabs;
    closedTabsHistory.value = availableClosed;
    for (const tab of tabs.value) {
      if (owned.includes(tab.id)) windowTransferTabs.add(tab);
    }
    for (const tab of restored.tabs) {
      if (tab.mode === "data") {
        void deleteTabResultSnapshot(tabResultCacheKey(tab.id));
      }
    }

    // Restore order (guide §3.9): the persisted global active tab is only a
    // hint for legacy tabs-only payloads. Group membership, group actives and
    // the focused group are repaired first; the global active tab is derived
    // from the focused group last, so a stale payload value can never move
    // focus to a different group.
    const workspace = restored.workspace && typeof restored.workspace === "object" ? (restored.workspace as Record<string, unknown>) : undefined;
    if (!Array.isArray(workspace?.groups) && restored.activeTabId && tabs.value.some((tab) => tab.id === restored.activeTabId)) {
      groups.value = [{ id: "main", tabIds: tabs.value.map((tab) => tab.id), activeTabId: restored.activeTabId }];
      focusedGroupId.value = "main";
    } else if (workspace) {
      if (Array.isArray(workspace.groups)) {
        groups.value = (workspace.groups as Array<Record<string, unknown>>)
          .filter((group) => group && typeof group.id === "string")
          .map((group) => ({
            id: group.id as string,
            tabIds: Array.isArray(group.tabIds) ? (group.tabIds as unknown[]).map(String) : [],
            activeTabId: typeof group.activeTabId === "string" ? group.activeTabId : null,
          }));
      }
      if (typeof workspace.focusedGroupId === "string") {
        focusedGroupId.value = workspace.focusedGroupId;
      }
      if (workspace.orientation === "vertical" || workspace.orientation === "horizontal") {
        orientation.value = workspace.orientation;
      }
      if (Array.isArray(workspace.sizes)) {
        sizes.value = (workspace.sizes as unknown[]).map(Number);
      }
    }
    // Start from no global active so normalization cannot treat the persisted
    // value as authoritative over the restored focused group.
    activeTabId.value = null;
    normalizeGroups();
    activeTabHistory.value = activeTabId.value ? [activeTabId.value] : [];
  }

  function importTransferredTab(savedTab: SavedOpenTab, liveTab?: QueryTab): string | null {
    if (tabs.value.some((tab) => tab.id === savedTab.id)) return null;
    if (savedTab.sqlTruncated || (liveTab && !matchesTransferredDraft(liveTab, savedTab))) return null;
    const restored = restoreOpenTabsPayload({ tabs: [savedTab], activeTabId: savedTab.id });
    const tab = restored.tabs[0];
    if (!tab) return null;

    // Window transfer should preserve the current editor/result state instead of
    // reducing the tab to the restart-safe persisted representation.
    if (liveTab?.id === tab.id) {
      Object.assign(tab, liveTab);
      tab.isExecuting = false;
      tab.isCancelling = false;
      tab.queryExecutionStartedAt = undefined;
      tab.executionId = undefined;
      tab.isExplaining = false;
      tab.explainExecutionId = undefined;
    }

    const connection = useConnectionStore().getConfig(tab.connectionId);
    if (tab.mode === "query" && tab.autoCommit === undefined) {
      tab.autoCommit = defaultAutoCommitForDbType(connection?.db_type);
    } else if (tab.mode === "data" && connection) {
      tab.schema = connectionObjectTreeNodeSchema(connection, tab.database, tab.schema);
    }

    registerOpenTab(tab);
    tabs.value = orderPinnedFirst(tabs.value, (item) => !!item.pinned);
    return tab.id;
  }

  function detachTabForTransfer(id: string, expected?: { tab: SavedOpenTab; liveTab?: QueryTab }): SavedOpenTab | null {
    const index = tabs.value.findIndex((tab) => tab.id === id);
    if (index < 0) return null;
    const tab = tabs.value[index];
    if (expected && !matchesTransferredDraft(tab, expected.tab, expected.liveTab)) return null;
    const savedTab = serializeOpenTabs([tab])[0] ?? null;
    tabs.value.splice(index, 1);
    removeTabsFromGroups(new Set([id]));
    activeTabHistory.value = activeTabHistory.value.filter((historyId) => historyId !== id);
    if (activeTabId.value === id) {
      syncActiveTabFromFocusedGroup();
    }
    return savedTab;
  }

  function detachTabPreservingNewerDraft(id: string, expected: { tab: SavedOpenTab; liveTab?: QueryTab }): SavedOpenTab | null {
    const source = tabs.value.find((tab) => tab.id === id);
    if (source?.mode === "query" && !matchesTransferredDraft(source, expected.tab, expected.liveTab)) {
      // The other window owns the original id. Give any newer editor draft its own tab/client id.
      const draftId = createTab(source.connectionId, source.database, source.title, "query", source.schema, source.sql, source.catalog, { forceNew: true });
      const draft = tabs.value.find((tab) => tab.id === draftId)!;
      draft.originalSql = "";
      draft.editorSelection = source.editorSelection ? { ...source.editorSelection } : undefined;
      draft.editorViewport = source.editorViewport ? { ...source.editorViewport } : undefined;
      draft.editorBookmarks = source.editorBookmarks ? [...source.editorBookmarks] : undefined;
    }
    return detachTabForTransfer(id);
  }

  function importTransferredTabs(entries: readonly { tab: SavedOpenTab; liveTab?: QueryTab }[], activeId?: string): boolean {
    const expectedIds = new Set(entries.map(({ tab }) => tab.id));
    if (!entries.length || expectedIds.size !== entries.length) return false;
    // A duplicate delivery may be retried, but matching ids alone do not prove the target has this draft.
    for (const { tab, liveTab } of entries) {
      if (tab.sqlTruncated || (liveTab && (tabTransactionHandoffBlocked(liveTab) || !matchesTransferredDraft(liveTab, tab)))) return false;
      const current = tabs.value.find((candidate) => candidate.id === tab.id);
      if (current ? !matchesTransferredDraft(current, tab, liveTab) : !restoreOpenTabsPayload({ tabs: [tab], activeTabId: tab.id }).tabs.length) return false;
    }
    for (const entry of entries) {
      importTransferredTab(entry.tab, entry.liveTab);
    }
    activateTab(entries.some((entry) => entry.tab.id === activeId) ? activeId! : entries[0].tab.id);
    return entries.every((entry) => tabs.value.some((tab) => tab.id === entry.tab.id));
  }

  const receivingWindowTabIds = reactive(new Set<string>());

  async function receiveTabWindowTransfer(tabIds: readonly string[], importTabs: () => boolean | Promise<boolean>, persist: () => Promise<void> = flushPendingPersist, claimOwnership: () => Promise<boolean>, versions?: readonly { tab: SavedOpenTab; liveTab?: QueryTab }[]): Promise<boolean> {
    if (workspaceCloseInProgress || !tabIds.length || tabIds.some((id) => receivingWindowTabIds.has(id) || hasRecoveryTransactionForTab(id))) return false;
    const incomingIds = new Set(tabIds);
    if (incomingIds.size !== tabIds.length) return false;
    const expected = new Map(versions?.map((entry) => [entry.tab.id, entry]));
    const existing = tabs.value.filter((tab) => incomingIds.has(tab.id));
    if (existing.length && versions?.some(({ liveTab }) => liveTab?.txnSessionId || liveTab?.autoCommitOpenTransaction)) return false;
    for (const tab of existing) {
      const version = expected.get(tab.id);
      if (!version || tab.txnSessionId || tab.autoCommitOpenTransaction || tabTransactionHandoffBlocked(tab) || !matchesTransferredDraft(tab, version.tab, version.liveTab)) return false;
    }
    const previousActiveTabId = activeTabId.value;
    for (const id of incomingIds) receivingWindowTabIds.add(id);
    let stagedTabs: QueryTab[] = [];
    let ownershipUnknown = false;
    let committed = false;
    try {
      try {
        if (!(await importTabs())) return false;
      } finally {
        stagedTabs = tabs.value.filter((tab) => incomingIds.has(tab.id));
        for (const tab of serializeOpenTabs(stagedTabs)) {
          if (!expected.has(tab.id)) expected.set(tab.id, { tab });
        }
      }
      if (stagedTabs.length !== incomingIds.size) return false;
      for (const [id, version] of expected) {
        const candidate = ownershipBlockedDrafts.get(id);
        if (candidate && !matchesTransferredDraft(candidate.tab, version.tab, version.liveTab)) return false;
      }
      await persist();
      if (
        !stagedTabs.every((tab) => {
          const version = expected.get(tab.id);
          return tabs.value.includes(tab) && !!version && (version.tab.sqlTruncated || matchesTransferredDraft(tab, version.tab, version.liveTab));
        })
      )
        return false;
      try {
        committed = await claimOwnership();
        if (committed) {
          for (const tab of stagedTabs) {
            ownershipBlockedDrafts.delete(tab.id);
            windowTransferTabs.add(tab);
          }
        }
        return committed;
      } catch (error) {
        // The native claim may have taken effect even if its reply was lost.
        ownershipUnknown = true;
        throw error;
      }
    } finally {
      if (!ownershipUnknown) {
        if (!committed) {
          const restoreActiveTab = stagedTabs.some((tab) => tab.id === activeTabId.value && tabs.value.includes(tab));
          let removed = false;
          for (const tab of stagedTabs) {
            if (!tabs.value.includes(tab) || existing.includes(tab)) continue;
            const version = expected.get(tab.id);
            removed = (version && !version.tab.sqlTruncated ? !!detachTabPreservingNewerDraft(tab.id, version) : removeTabAfterDetachedReady(tab.id)) || removed;
          }
          if (restoreActiveTab && previousActiveTabId && tabs.value.some((tab) => tab.id === previousActiveTabId)) activateTab(previousActiveTabId);
          if (removed) await flushPendingPersist().catch((error) => console.warn("[DBX][workspace:receive-restore-error]", error));
        }
        for (const id of incomingIds) receivingWindowTabIds.delete(id);
      }
    }
  }

  function isMainRecoveryWorkspace() {
    return isTauriRuntime() && resolveWindowContext().kind === "main" && !isDetachedTabWindow();
  }

  function isDetachedRecoveryRecord(handoff: DetachedTabHandoff): boolean {
    return handoff?.schemaVersion === 1 && isSavedOpenTab(handoff.tab) && handoff.tabId === handoff.tab.id;
  }

  async function recoverDetachedTabsToMain(options: { validConnectionIds?: Iterable<string> } = {}, lostTabIds?: ReadonlySet<string>) {
    if (!isMainRecoveryWorkspace() || (!lostTabIds && settingsStore.editorSettings.openTabsRestoreMode === "none")) return;
    const validConnectionIds = options.validConnectionIds ? new Set(options.validConnectionIds) : undefined;
    const handoffs = (await api.listDetachedTabHandoffs().catch(() => [])).filter((handoff) => isDetachedRecoveryRecord(handoff) && (!lostTabIds || lostTabIds.has(handoff.tabId)));
    if (!handoffs.length) return;
    let liveLabels: Set<string>;
    let otherWorkspaceTabs: Set<string>;
    try {
      const { getAllWindows } = await import("@tauri-apps/api/window");
      const [liveWindows, snapshots] = await Promise.all([getAllWindows(), listWorkspaceWindows()]);
      liveLabels = new Set(liveWindows.map((window) => window.label));
      otherWorkspaceTabs = new Set(snapshots.filter((window) => window.windowLabel !== "main").flatMap((window) => workspaceSqlDrafts(window.payload).map((tab) => tab.id)));
    } catch {
      return;
    }
    for (const handoff of handoffs) {
      if (receivingWindowTabIds.has(handoff.tabId) || liveLabels.has(detachedWindowLabel(handoff.tabId)) || (handoff.sourceWindowLabel !== "main" && liveLabels.has(handoff.sourceWindowLabel)) || otherWorkspaceTabs.has(handoff.tabId)) continue;
      // 与恢复持久化页签同理：带 detachedConnectionName 的非 SQL 页签是按删除策略特意保留的，
      // 等新建同名连接后重绑，不能因为连接暂时不存在就丢弃。
      if (validConnectionIds && handoff.tab.mode !== "query" && !handoff.tab.detachedConnectionName && !validConnectionIds.has(handoff.tab.connectionId)) continue;
      try {
        const { saved, tab } = await restoreDetachedTabHandoff(handoff, { recovering: true, orphan: true });
        await saveWorkspaceTabs(async (written) => {
          if (tab.txnStatus === "unknown" || hasRecoveryTransactionForTab(handoff.tabId)) return;
          for (const payload of written) {
            const persisted = workspaceSqlDrafts(payload).find((draft) => draft.id === handoff.tabId);
            const restored = persisted && restoreOpenTabsPayload({ tabs: [await restoreOpenTabSql(persisted)] }).tabs[0];
            if (!restored || !matchesTransferredDraft(restored, saved)) return;
          }
          if (written.length === 2) await api.deleteDetachedTabHandoff(handoff.tabId, detachedTabHandoffVersion(handoff), true);
        });
      } catch (error) {
        console.warn("[DBX][detached-tab:restore:error]", error);
      }
    }
  }

  async function receiveDetachedTabHandoff(handoff: DetachedTabHandoff, claimOwnership?: () => Promise<boolean>): Promise<boolean> {
    const context = resolveWindowContext();
    if (context.kind !== "detached-tab" || context.tabId !== handoff.tabId) return false;
    const accepted = await receiveTabWindowTransfer(
      [handoff.tabId],
      async () => {
        await adoptDetachedTab(handoff, { recovering: !claimOwnership });
        return !claimOwnership || !tabs.value.find((tab) => tab.id === handoff.tabId)?.sqlTruncated;
      },
      hydrateSavedSqlTabs,
      claimOwnership ?? (async () => true),
    );
    if (accepted) isOpenTabsLoaded.value = true;
    return accepted;
  }

  const pendingLostDetachedTabs = new Set<string>();
  let lostDetachedRecoveryQueue = Promise.resolve();

  async function recoverPendingLostDetachedTabs(): Promise<void> {
    if (!isOpenTabsLoaded.value || pendingLostDetachedTabs.size === 0) return;
    const tabIds = new Set(pendingLostDetachedTabs);
    pendingLostDetachedTabs.clear();
    lostDetachedRecoveryQueue = lostDetachedRecoveryQueue.catch(() => undefined).then(() => recoverDetachedTabsToMain({}, tabIds));
    await lostDetachedRecoveryQueue;
  }

  async function recoverLostDetachedTab(tabId: string): Promise<void> {
    if (!isMainRecoveryWorkspace()) return;
    pendingLostDetachedTabs.add(tabId);
    await recoverPendingLostDetachedTabs();
  }

  watch(isOpenTabsLoaded, () => void recoverPendingLostDetachedTabs().catch((error) => console.warn("[DBX][detached-tab:queued-restore:error]", error)));

  function scheduleResultCacheMaintenance() {
    const maintain = () => {
      const liveKeys = tabs.value.flatMap((tab) => [tab.resultCacheKey, ...(tab.resultRuns?.map((run) => run.resultCacheKey) ?? [])]).filter((key): key is string => !!key);
      void pruneTabResultSnapshots(liveKeys).catch((error) => console.warn("[DBX][result-cache:maintenance:error]", error));
    };
    if (isTauriRuntime()) {
      void listWorkspaceWindows()
        .then((windows) => {
          // A single-window sweep cannot discard another workspace's result cache.
          if (!windows.some((window) => window.windowLabel !== "main")) maintain();
        })
        .catch(() => {});
    } else if (typeof requestIdleCallback !== "undefined") requestIdleCallback(maintain, { timeout: 5000 });
    else if (typeof window !== "undefined") window.setTimeout(maintain, 0);
    else setTimeout(maintain, 0);
  }

  // Warn when no matching full draft could be restored.
  function notifyTruncatedRestoredTabs(restoredTabs: QueryTab[]) {
    const truncated = restoredTabs.filter((tab) => tab.sqlTruncated);
    if (truncated.length === 0) return;
    const detail = truncated.map((tab) => tab.title).join("\n");
    try {
      useToast().toast(t("tabs.sqlTruncatedOnRestore", { count: truncated.length, detail }), 15000);
    } catch (error) {
      console.warn("[DBX][open-tabs:restore:truncated]", truncated.length, error);
    }
  }

  async function saveWorkspaceTabs(afterSave?: (payloads: readonly OpenTabsStatePayload[]) => Promise<void>): Promise<void> {
    tabs.value.forEach(queueSqlDocumentBookmarks);
    await persistWorkspaceAndBookmarks(() => saveTabs(tabs.value, activeTabId.value, { groups: groups.value, focusedGroupId: focusedGroupId.value, orientation: orientation.value, sizes: sizes.value }, persistedClosedQueryDrafts.value, [...ownershipBlockedDrafts.values()], afterSave));
  }

  async function persistWorkspaceAndBookmarks(saveWorkspace: () => Promise<void>): Promise<void> {
    // Both writes must be attempted: a bookmark error must not starve drafts.
    const results = await Promise.allSettled([Promise.resolve().then(saveWorkspace), flushSqlDocumentBookmarks()]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  async function reconcileDocumentBookmarks(restoredTabs: QueryTab[]): Promise<void> {
    await Promise.all(restoredTabs.map((tab) => restoreSqlDocumentBookmarks(tab, () => true, true).catch((error) => console.warn("[DBX][bookmarks:restore]", error))));
  }

  async function initOpenTabs(options: { validConnectionIds?: Iterable<string>; skipRestore?: boolean } = {}) {
    if (isDetachedWindow()) return;
    if (isOpenTabsLoaded.value) return;
    if (options.skipRestore) {
      isOpenTabsLoaded.value = true;
      return;
    }
    const ownSaved = isTauriRuntime() ? await loadWorkspaceWindow() : null;
    const saved = ownSaved ?? (isDetachedTabWindow() ? null : await api.loadOpenTabsState().catch(() => null));
    if (saved?.tabs && Array.isArray(saved.tabs)) {
      const restoreWorkspace = !!ownSaved && isDetachedTabWindow();
      let recovered = saved;
      if (isTauriRuntime() && workspaceSqlDrafts(saved).some((tab) => tab.sqlTruncated)) {
        const [sibling, handoffs] = await Promise.all([ownSaved && !isDetachedTabWindow() ? api.loadOpenTabsState().catch(() => null) : null, api.listDetachedTabHandoffs().catch(() => [])]);
        recovered = await restoreWorkspaceSql(
          saved,
          sibling,
          handoffs.flatMap((handoff) => (handoff?.schemaVersion === 1 && handoff.tabId === handoff.tab?.id ? [handoff.tab] : [])),
        );
      }
      const restored = restoreSavedTabsFromPayload(recovered, { ...options, restoreWorkspace });
      await reconcileDocumentBookmarks(restored.tabs);
      await applyRestoredOpenTabs(restored, readClosedQueryDrafts(recovered, restored.tabs, options.validConnectionIds), readOwnershipBlockedDrafts(recovered, options.validConnectionIds));
      notifyTruncatedRestoredTabs([...restored.tabs, ...closedTabsHistory.value.map((draft) => draft.tab)]);
      if (!restoreWorkspace && safeLocalStorageGet(UPDATE_RESTORE_KEY) !== "1" && useSettingsStore().editorSettings.openTabsRestoreMode === "none") {
        // Restore is explicitly disabled, so stale saved payloads should not
        // reappear if the user later changes the setting.
        clearLegacySavedTabs();
        await saveWorkspaceTabs().catch(() => undefined);
      }
      await recoverDetachedTabsToMain(options);
      await saveWorkspaceTabs().catch(() => undefined);
      safeLocalStorageRemove(UPDATE_RESTORE_KEY);
      isOpenTabsLoaded.value = true;
      scheduleResultCacheMaintenance();
      return;
    }

    const legacy = loadLegacySavedTabs();
    if (legacy.rawTabs || legacy.rawActiveTabId) {
      const restored = await restoreLegacySavedTabs(options);
      await reconcileDocumentBookmarks(restored.tabs);
      await applyRestoredOpenTabs(restored);
      notifyTruncatedRestoredTabs(restored.tabs);
      if (safeLocalStorageGet(UPDATE_RESTORE_KEY) !== "1" && useSettingsStore().editorSettings.openTabsRestoreMode === "none") {
        // Restore is explicitly disabled, so keeping the legacy startup payload
        // would resurrect old tabs if the user later changes the setting.
        clearLegacySavedTabs();
        isOpenTabsLoaded.value = true;
        scheduleResultCacheMaintenance();
        return;
      }
      await recoverDetachedTabsToMain(options);
      try {
        await saveWorkspaceTabs();
        // Keep old desktop installs readable until the async store has the
        // migrated state; only then remove the synchronous startup payload.
        clearLegacySavedTabs();
      } catch {
        /* keep legacy values for a later migration attempt */
      }
    }
    await recoverDetachedTabsToMain(options);
    await saveWorkspaceTabs().catch(() => undefined);
    isOpenTabsLoaded.value = true;
    scheduleResultCacheMaintenance();
  }

  const _persistSnapshot = computed(() =>
    tabs.value.map((t) => ({
      id: t.id,
      title: t.title,
      titleSuffix: t.titleSuffix,
      connectionId: t.connectionId,
      database: t.database,
      schema: t.schema,
      sql: t.sql,
      editorViewport: t.editorViewport,
      editorViewportUpdatedAt: t.editorViewportUpdatedAt,
      editorSelection: t.editorSelection,
      editorSelectionUpdatedAt: t.editorSelectionUpdatedAt,
      editorBookmarks: t.editorBookmarks,
      editorBookmarksUpdatedAt: t.editorBookmarksUpdatedAt,
      editorFolds: t.savedSqlId ? t.editorFolds : undefined,
      savedSqlId: t.savedSqlId,
      isDefaultQuery: t.isDefaultQuery,
      externalSqlPath: t.externalSqlPath,
      externalSqlCustomTitle: t.externalSqlCustomTitle,
      externalSqlEncoding: t.externalSqlEncoding,
      externalSqlFileVersion: t.externalSqlFileVersion,
      externalSqlIgnoredFileVersion: t.externalSqlIgnoredFileVersion,
      externalSqlFileMissing: t.externalSqlFileMissing,
      lastExecutedSql: t.lastExecutedSql,
      resultInputSql: t.resultInputSql,
      resultExecutedSql: t.resultExecutedSql,
      resultExecutionTarget: t.resultExecutionTarget,
      resultReplayPlan: t.resultReplayPlan,
      resultReplayMetadataSql: t.resultReplayMetadataSql,
      resultSqlRecovery: t.resultSqlRecovery,
      resultBaseSql: t.resultBaseSql,
      resultSortedSql: t.resultSortedSql,
      resultPageSql: t.resultPageSql,
      resultCountSql: t.resultCountSql,
      resultSortColumn: t.resultSortColumn,
      resultSortColumnIndex: t.resultSortColumnIndex,
      resultSortDirection: t.resultSortDirection,
      resultSortMode: t.resultSortMode,
      orderByInput: t.orderByInput,
      structuredOrderByInput: t.structuredOrderByInput,
      whereInput: t.whereInput,
      pinned: t.pinned,
      mode: t.mode,
      detachedConnectionName: t.detachedConnectionName,
      autoCommit: t.autoCommit,
      resultAutoSave: t.resultAutoSave,
      uiState: t.uiState,
      structureTableName: t.structureTableName,
      structureExactIdentity: t.structureExactIdentity,
      structureTableType: t.structureTableType,
      structureDraft: t.structureDraft,
      objectBrowser: t.objectBrowser,
      objectSource: t.objectSource,
      typeManagementDraft: t.typeManagementDraft,
      sourceView: t.sourceView,
      objectDetails: t.objectDetails,
      tableMeta: t.tableMeta,
      mongoEditTarget: t.mongoEditTarget,
      resultEvicted: t.resultEvicted,
      resultCacheKey: t.resultCacheKey,
      // Keep the watch dependency limited to the metadata that is serialized
      // for each result run, without tracking the potentially large payload.
      resultRuns: t.resultRuns?.map((run) => ({
        id: run.id,
        connectionId: run.connectionId,
        title: run.title,
        sequence: run.sequence,
        sql: run.sql,
        resultInputSql: run.resultInputSql,
        resultExecutedSql: run.resultExecutedSql,
        resultExecutionTarget: run.resultExecutionTarget,
        resultReplayPlan: run.resultReplayPlan,
        resultReplayMetadataSql: run.resultReplayMetadataSql,
        resultSqlRecovery: run.resultSqlRecovery,
        resultBaseSql: run.resultBaseSql,
        resultSortedSql: run.resultSortedSql,
        resultPageSql: run.resultPageSql,
        resultCountSql: run.resultCountSql,
        createdAt: run.createdAt,
        pinned: run.pinned,
        customTitle: run.customTitle,
        sourceLabel: run.sourceLabel,
        sourceName: run.sourceName,
        sourceLabelKind: run.sourceLabelKind,
        activeResultIndex: run.activeResultIndex,
        resultCacheKey: run.resultCacheKey,
        resultEvicted: run.resultEvicted,
      })),
      activeResultRunId: t.activeResultRunId,
    })),
  );

  const storePersistGeneration = ++persistGeneration;
  watch(
    [_persistSnapshot, activeTabId, groups, focusedGroupId, orientation, sizes, persistedClosedQueryDrafts],
    () => {
      if (storePersistGeneration !== persistGeneration) return;
      if (isTauriRuntime() && !isOpenTabsLoaded.value) return;
      if (persistTimer) clearTimeout(persistTimer);
      persistTimer = setTimeout(() => {
        if (isDetachedWindow()) {
          void flushDetachedTabPersistence(activeTabId.value ?? undefined).catch(() => {});
        } else {
          void saveWorkspaceTabs().catch(() => {});
        }
        persistTimer = null;
      }, 300);
    },
    { flush: "post", deep: true },
  );

  // Group invariants are maintained by the atomic store operations themselves
  // (registerOpenTab / activateTab / split / move / close); there is
  // deliberately no post-flush watcher repairing them here. Normalization is
  // reserved for the persistence restore boundary.

  onScopeDispose(() => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    void disposeAllSqlServerActivityTraces();
  });

  // Immediately flush any pending debounced persist so the on-disk content
  // reflects the latest in-memory tabs without waiting for the 300ms debounce.
  // Lets callers (e.g. tests that reload the store) read back persisted state
  // deterministically instead of racing the debounce timer.
  async function flushPendingPersist(): Promise<void> {
    await flushDefaultQueries();
    if (isDetachedWindow()) return flushDetachedTabPersistence(activeTabId.value ?? undefined);
    if (storePersistGeneration !== persistGeneration) return Promise.resolve();
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    return saveWorkspaceTabs();
  }

  async function persistTypeManagementDraft(tabId: string, draft: OracleTypeManagementDraft): Promise<void> {
    if (isDetachedWindow() || storePersistGeneration !== persistGeneration || !isOpenTabsLoaded.value) throw new Error("TYPE recovery records must be saved from the loaded main workspace.");
    const tab = tabs.value.find((candidate) => candidate.id === tabId);
    const kind = draft.operation.endsWith("body") ? "TYPE_BODY" : "TYPE";
    if (
      !tab ||
      tab.mode !== "query" ||
      tab.sourceLoad ||
      tab.isDefaultQuery ||
      tab.detachedConnectionName ||
      tab.connectionId !== draft.target.connectionId ||
      tab.database !== draft.target.database ||
      tab.objectSource?.name !== draft.target.name ||
      tab.objectSource.objectType !== kind ||
      (tab.objectSource.schema || tab.schema || tab.database) !== draft.target.owner
    )
      throw new Error("The durable source tab no longer matches this TYPE plan.");
    if (tab.typeManagementDraft && tab.typeManagementDraft.state !== "complete" && tab.typeManagementDraft.planId !== draft.planId) throw new Error("Continue or explicitly discard the existing TYPE recovery plan first.");
    const record = JSON.parse(JSON.stringify(draft)) as OracleTypeManagementDraft;
    if (!restoreOracleTypeManagementDraft(record)) throw new Error("The TYPE recovery record is incomplete.");
    tab.typeManagementDraft = record;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    await saveWorkspaceTabs();
    const payload = await api.loadOpenTabsState();
    const savedTab = payload?.tabs?.find((item: unknown) => !!item && typeof item === "object" && (item as { id?: unknown }).id === tabId) as { typeManagementDraft?: unknown } | undefined;
    const saved = restoreOracleTypeManagementDraft(savedTab?.typeManagementDraft);
    if (
      isDetachedWindow() ||
      storePersistGeneration !== persistGeneration ||
      !tabs.value.includes(tab) ||
      tab.typeManagementDraft?.planId !== record.planId ||
      tab.typeManagementDraft.revision !== record.revision ||
      !saved ||
      saved.planId !== record.planId ||
      saved.revision !== record.revision ||
      saved.target.connectionId !== record.target.connectionId ||
      saved.target.database !== record.target.database ||
      saved.target.owner !== record.target.owner ||
      saved.target.name !== record.target.name ||
      saved.operation !== record.operation ||
      !typeManagementRecordsEqual(savedTab?.typeManagementDraft, record)
    )
      throw new Error("The TYPE recovery revision could not be confirmed in app_state. No further SQL may be sent.");
  }

  async function prepareDetachedTab(tabId: string, runtime: DetachedTabRuntimeState = {}, reservation?: () => void): Promise<DetachedTabHandoff> {
    const tab = tabs.value.find((candidate) => candidate.id === tabId);
    if (!tab) throw new Error("Tab is no longer open");
    if (tab.typeManagementDraft?.state !== undefined && tab.typeManagementDraft.state !== "complete") throw new Error("Keep the unfinished TYPE change in the main workspace for durable recovery.");
    if (tab.mode !== "query" && tab.mode !== "data") throw new Error("Only SQL and data tabs can be detached");
    const ensureTransferReady = () => {
      if (!tabs.value.includes(tab)) throw new Error("Tab is no longer open");
      if (reservation && tabsTransferringToAnotherWindow.get(tab) !== reservation) throw new Error(t("backendErrors.transaction.busy"));
      if (tabTransactionHandoffBlocked(tab, reservation)) throw new Error(tab.txnNotice ?? t("backendErrors.transaction.busy"));
      if (tab.isExecuting || tab.isCancelling || tab.isExplaining) throw new Error("Wait for the current operation to finish before detaching this tab");
      if (!canTransferTabDraft(tab)) throw new Error("Resolve the tab's pending edits before moving it to another window");
    };
    ensureTransferReady();

    if (reservation && isDetachedWindow()) await detachedDraftWrites.catch(() => undefined);
    await flushDefaultQuery(tab);

    const resultCacheKey = tabResultCacheKey(tab.id);
    const snapshot = buildTabResultSnapshot(tab) ?? (tab.resultCacheKey ? await readTabResultSnapshot(tab.resultCacheKey) : undefined);
    if (snapshot) {
      const cached = await writeTabResultSnapshot(resultCacheKey, snapshot, tab.connectionId);
      if (!cached) throw new Error("Unable to cache the tab result for the detached window");
      tab.resultCacheKey = resultCacheKey;
      tab.resultCacheState = "disk";
    }
    const sourceWindowLabel = isTauriRuntime() ? await currentTabWindowLabel() : resolveWindowContext().windowLabel;
    const handoff = buildDetachedTabHandoff(tab, sourceWindowLabel, runtime, snapshot ? resultCacheKey : undefined);
    await spillOpenTabResultSql(handoff.tab);
    ensureTransferReady();
    return handoff;
  }

  function buildDetachedTabHandoff(tab: QueryTab, sourceWindowLabel: string, runtime: DetachedTabRuntimeState, resultCacheKey?: string): DetachedTabHandoff {
    const savedTab = serializeOpenTabs([tab])[0];
    if (!savedTab) throw new Error("Unable to serialize tab");

    const revision = ++detachedHandoffRevision;
    return {
      schemaVersion: 1,
      tabId: tab.id,
      sourceWindowLabel,
      revision,
      tab: savedTab,
      runtime: {
        ...runtime,
        activeOutputView: runtime.activeOutputView ?? savedTab.uiState?.activeOutputView,
        editorViewport: savedTab.editorViewport,
        editorSelection: savedTab.editorSelection,
        txnSessionId: tab.txnSessionId,
        txnAutoRolledBack: tab.txnAutoRolledBack,
        txnPossiblyDirty: tab.txnPossiblyDirty,
        autoCommitOpenTransaction: tab.autoCommitOpenTransaction,
      },
      ...(resultCacheKey ? { resultCacheKey } : {}),
      updatedAt: Date.now(),
    };
  }

  let detachedDraftWrites = Promise.resolve();

  async function flushDetachedTabPersistence(tabId?: string, runtime: DetachedTabRuntimeState = {}): Promise<void> {
    const context = resolveWindowContext();
    if (context.kind !== "detached-tab" || !isOpenTabsLoaded.value || !tabId) return;
    const tab = tabs.value.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    queueSqlDocumentBookmarks(tab);
    // A local draft save must not be blocked by an unsettled database transaction.
    const write = detachedDraftWrites
      .catch(() => undefined)
      .then(async () => {
        if (storePersistGeneration !== persistGeneration || workspaceCloseInProgress || !tabs.value.includes(tab) || isTabWindowTransferPending(tabId)) return;
        const handoff = buildDetachedTabHandoff(tab, context.windowLabel, runtime, tab.resultCacheKey);
        await spillOpenTabResultSql(handoff.tab);
        if (storePersistGeneration !== persistGeneration || workspaceCloseInProgress || !tabs.value.includes(tab) || isTabWindowTransferPending(tabId)) return;
        await api.saveDetachedTabHandoff(tabId, handoff);
      });
    detachedDraftWrites = write;
    await persistWorkspaceAndBookmarks(() => write);
  }

  /**
   * Lands a workspace-adopted tab in the pane layout. The split workspace
   * renders from group membership, so a tab arriving through a detached
   * handoff must belong to a group to be visible at all. A group that still
   * carries the id (a return to a pane that never cleaned up) just gets its
   * active tab repaired; everything else adopts into the first group. Used by
   * detached-window open, return-to-main, and startup recovery alike.
   */
  function ensureTabInWorkspace(tabId: string) {
    const owner = groups.value.find((group) => group.tabIds.includes(tabId));
    if (owner) {
      owner.activeTabId = tabId;
      focusedGroupId.value = owner.id;
      return;
    }
    const main = groups.value[0];
    main.tabIds.push(tabId);
    main.activeTabId = tabId;
    focusedGroupId.value = main.id;
  }

  async function guardRestoredTransactionIfOpen(tab: QueryTab, inFlight: boolean): Promise<boolean> {
    if (!inFlight && !(await api.connectionIsOpen(tab.connectionId).catch(() => true))) return false;
    tab.txnStatus = "unknown";
    tab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
    return true;
  }

  function findDetachedRecoveryTab(id: string, includeClosed: boolean): QueryTab | undefined {
    const active = tabs.value.find((tab) => tab.id === id);
    if (active || !includeClosed) return active;
    return [...closedTabsHistory.value].reverse().find((entry) => entry.tab.id === id)?.tab ?? ownershipBlockedDrafts.get(id)?.tab;
  }

  function matchesDetachedDocument(tab: QueryTab, saved: SavedOpenTab): boolean {
    if (tab.id !== saved.id || (tab.mode ?? "query") !== (saved.mode ?? "query")) return false;
    // A tab can change execution targets without replacing the document. Legacy
    // records without a creation timestamp need the existing connection as evidence.
    return saved.createdAt !== undefined && tab.createdAt !== undefined ? tab.createdAt === saved.createdAt : tab.connectionId === saved.connectionId;
  }

  function reconcileDetachedEditorPosition(current: QueryTab, orphan: QueryTab, handoffUpdatedAt: number) {
    const handoffTime = Number.isSafeInteger(handoffUpdatedAt) && handoffUpdatedAt >= 0 ? handoffUpdatedAt : undefined;
    const selectionTime = orphan.editorSelectionUpdatedAt ?? handoffTime;
    if (orphan.editorSelection && (!current.editorSelection || (selectionTime !== undefined && selectionTime > (current.editorSelectionUpdatedAt ?? -1)))) {
      current.editorSelection = orphan.editorSelection;
      current.editorSelectionUpdatedAt = selectionTime;
    }
    const viewportTime = orphan.editorViewportUpdatedAt ?? handoffTime;
    if (orphan.editorViewport && (!current.editorViewport || (viewportTime !== undefined && viewportTime > (current.editorViewportUpdatedAt ?? -1)))) {
      current.editorViewport = orphan.editorViewport;
      current.editorViewportUpdatedAt = viewportTime;
    }
  }

  interface OrphanTransactionGuard {
    tabId: string;
    connectionId: string;
    database: string;
    catalog?: string;
    schema?: string;
    sessionId: string;
    inFlight: boolean;
    legacyHandoff?: DetachedTabHandoff;
  }

  // Closed draft history may be pruned or the editor may have another target.
  // The physical transaction remains unresolved until there is separate proof.
  const orphanTransactionGuards = reactive(new Map<string, OrphanTransactionGuard>());
  // The native arbiter identifies the owner by tab ID. Until recovery identifies
  // a physical target, the editor cannot use that ID and release must wait.
  const unboundNativeTransactions = reactive(new Map<string, { inFlight: boolean; possibleConnections?: string[] }>());
  const restoredTransactionIndicators = new WeakSet<QueryTab>();

  function hasRecoveryTransactionForTab(tabId: string): boolean {
    return unboundNativeTransactions.has(tabId) || (orphanTransactionGuards.size > 0 && [...orphanTransactionGuards.values()].some((guard) => guard.tabId === tabId));
  }

  function hasUnboundTransactionForConnection(connectionId: string): boolean {
    return [...unboundNativeTransactions.values()].some((guard) => !guard.possibleConnections || guard.possibleConnections.includes(connectionId));
  }

  function orphanTransactionMatchesConnection(guard: OrphanTransactionGuard, connectionId: string, database?: string): boolean {
    return guard.connectionId === connectionId && (database === undefined || guard.database === database);
  }

  function matchesOrphanTransactionTarget(tab: QueryTab, target: Pick<OrphanTransactionGuard, "connectionId" | "database" | "catalog" | "schema">): boolean {
    return tab.connectionId === target.connectionId && tab.database === target.database && (tab.catalog ?? "") === (target.catalog ?? "") && (tab.schema ?? "") === (target.schema ?? "");
  }

  function applyOrphanTransactionGuard(tab: QueryTab, confirmedEnded = false) {
    const guarded = [...orphanTransactionGuards.values()].some((guard) => guard.tabId === tab.id && matchesOrphanTransactionTarget(tab, guard) && (!tab.txnSessionId || tab.txnSessionId === guard.sessionId));
    const draft = toRaw(tab);
    if (guarded && tab.txnStatus !== "unknown") {
      restoredTransactionIndicators.add(draft);
      tab.txnStatus = "unknown";
      tab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
    } else if (!guarded && confirmedEnded && restoredTransactionIndicators.delete(draft) && tab.txnStatus === "unknown") {
      tab.txnStatus = undefined;
      tab.txnNotice = undefined;
    }
  }

  async function refreshOrphanTransactionGuards(matches: (guard: OrphanTransactionGuard) => boolean = () => true): Promise<void> {
    const candidates = [...orphanTransactionGuards].filter(([, guard]) => !guard.inFlight && matches(guard));
    if (!candidates.length) return;
    const connections = [...new Set(candidates.map(([, guard]) => guard.connectionId))];
    const liveness = new Map(await Promise.all(connections.map(async (connectionId) => [connectionId, await api.connectionIsOpen(connectionId).catch(() => true)] as const)));
    for (const [key, guard] of candidates) {
      if (liveness.get(guard.connectionId) !== false || orphanTransactionGuards.get(key) !== guard) continue;
      if (guard.legacyHandoff && !(await api.clearDetachedHandoffTransaction(toRaw(guard.legacyHandoff)).catch(() => false))) continue;
      if (orphanTransactionGuards.get(key) !== guard) continue;
      orphanTransactionGuards.delete(key);
      const tab = findDetachedRecoveryTab(guard.tabId, true);
      if (tab && matchesOrphanTransactionTarget(tab, guard)) applyOrphanTransactionGuard(tab, true);
    }
  }

  async function refreshUnboundNativeTransactions(): Promise<void> {
    const pending = [...unboundNativeTransactions];
    if (!pending.length) return;
    const ownership = await restoreTabWindowOwnership(pending.map(([id]) => id)).catch(() => null);
    for (const [id, previous] of pending) {
      if (unboundNativeTransactions.get(id) !== previous) continue;
      const owned = ownership?.owned.includes(id);
      if (owned && !ownership?.guarded.includes(id)) {
        unboundNativeTransactions.delete(id);
        continue;
      }
      const inFlight = owned ? !!ownership?.inFlight.includes(id) : previous.inFlight;
      if (inFlight || !previous.possibleConnections?.length) continue;
      const stillOpen = await Promise.all(previous.possibleConnections.map((connectionId) => api.connectionIsOpen(connectionId).catch(() => true)));
      if (!stillOpen.some(Boolean) && unboundNativeTransactions.get(id) === previous) unboundNativeTransactions.delete(id);
    }
  }

  function restoreOwnershipBlockedDraft(id: string): QueryTab | undefined {
    const candidate = ownershipBlockedDrafts.get(id);
    if (!candidate) return undefined;
    if (candidate.closed) {
      closedTabsHistory.value.push(candidate.closed);
      if (closedTabsHistory.value.length > MAX_CLOSED_TABS_HISTORY) closedTabsHistory.value.shift();
      ownershipBlockedDrafts.delete(id);
      return closedTabsHistory.value[closedTabsHistory.value.length - 1].tab;
    }
    prepareRestoredOpenTab(candidate.tab);
    tabs.value.push(candidate.tab);
    ensureTabInWorkspace(id);
    activeTabId.value = id;
    ownershipBlockedDrafts.delete(id);
    return tabs.value.find((tab) => tab.id === id);
  }

  async function adoptDetachedTab(handoff: DetachedTabHandoff, options: { recovering?: boolean } = {}): Promise<string> {
    return (await restoreDetachedTabHandoff(handoff, options)).tab.id;
  }

  async function restoreDetachedTabHandoff(handoff: DetachedTabHandoff, options: { recovering?: boolean; orphan?: boolean }): Promise<{ tab: QueryTab; saved: SavedOpenTab }> {
    if (!handoff || handoff.schemaVersion !== 1 || !handoff.tab || typeof handoff.tab.id !== "string" || handoff.tab.id !== handoff.tabId) throw new Error("Unsupported detached tab state");
    const { editorViewport, editorSelection, ...runtime } = normalizeDetachedTabRuntime(handoff.runtime ?? {});
    const saved = await restoreOpenTabSql(handoff.tab);
    const canReconcile = (tab: QueryTab) => (options.orphan ? matchesDetachedDocument(tab, saved) : matchesTransferredDraft(tab, saved));
    const existingBeforeRestore = findDetachedRecoveryTab(handoff.tabId, !!options.orphan);
    if (existingBeforeRestore && !canReconcile(existingBeforeRestore)) throw new Error("A different tab or session already uses this SQL draft id");
    const restored = restoreOpenTabsPayload({ tabs: [{ ...saved, editorViewport: editorViewport ?? saved.editorViewport, editorSelection: editorSelection ?? saved.editorSelection }], activeTabId: handoff.tabId });
    const restoredTab = restored.tabs[0];
    if (!restoredTab) throw new Error("Unable to restore detached tab");
    if (restoredTab.sqlTruncated) notifyTruncatedRestoredTabs([restoredTab]);
    await reconcileDocumentBookmarks([restoredTab]);
    // serializeOpenTabs() blanks `sql` for a clean saved-SQL-library tab to avoid
    // duplicating on-disk state across app restarts, relying on hydrateSavedSqlTabs()
    // to refill it afterwards. The detach handoff goes through the same serialization
    // but skips that hydration step, so do it here too or the new window opens empty.
    // A freshly created detached window never runs the main-window bootstrap that
    // populates savedSqlStore's local file index, so useSavedSqlStore().ensureFileContent()
    // can't find the file locally either — go straight to the backend instead.
    const savedSqlIdToLoad = restoredTab.mode === "query" && !restoredTab.sql && restoredTab.originalSql === undefined ? restoredTab.savedSqlId : undefined;
    const savedSqlFile = savedSqlIdToLoad ? await api.loadSavedSqlFile(savedSqlIdToLoad).catch(() => undefined) : undefined;
    if (savedSqlFile) {
      const folds = restoreSavedSqlEditorFoldSnapshot(restoredTab.editorFolds, savedSqlFile.sql);
      restoredTab.title = restoredTab.customTitle ? restoredTab.title : savedSqlFile.name;
      setTabSql(restoredTab, savedSqlFile.sql);
      restoredTab.originalSql = savedSqlFile.sql;
      restoredTab.editorFolds = folds;
    }
    let ownsNativeTab = false;
    let transactionConfirmedEnded = false;
    const sessionId = runtime.txnSessionId ?? tabClientSessionId(restoredTab);
    const legacyHandoff = options.orphan && (runtime.txnSessionId || runtime.autoCommitOpenTransaction) ? handoff : undefined;
    let originalInFlight = false;
    if (options.recovering) {
      const { blocked, guarded, inFlight, owned } = await restoreTabWindowOwnership([handoff.tabId], detachedWindowLabel(handoff.tabId));
      ownsNativeTab = owned.includes(handoff.tabId);
      const requiresNativeGrant = ownershipBlockedDrafts.get(handoff.tabId)?.requiresNativeGrant === true;
      if (blocked.length > 0 || (requiresNativeGrant && !ownsNativeTab)) throw new Error(t("backendErrors.transaction.busy"));
      // The grant identifies the tab. A different workspace target leaves the native transaction unbound.
      const nativeEvidenceBelongsToHandoff = !existingBeforeRestore || matchesOrphanTransactionTarget(existingBeforeRestore, saved);
      const nativeGuarded = guarded.includes(handoff.tabId);
      const nativeInFlight = inFlight.includes(handoff.tabId);
      if (options.orphan && ownsNativeTab) {
        if (!nativeGuarded || nativeEvidenceBelongsToHandoff) {
          unboundNativeTransactions.delete(handoff.tabId);
        } else {
          const currentConnection = existingBeforeRestore?.connectionId ?? saved.connectionId;
          unboundNativeTransactions.set(handoff.tabId, { inFlight: nativeInFlight, possibleConnections: [...new Set([saved.connectionId, currentConnection])] });
        }
      }
      originalInFlight = nativeEvidenceBelongsToHandoff && nativeInFlight;
      // Losing a renderer can leave the original backend and transaction alive.
      // A disk snapshot cannot prove whether that renderer's last action settled it.
      const mayHaveLiveTransaction = (nativeEvidenceBelongsToHandoff && nativeGuarded) || runtime.txnSessionId || runtime.autoCommitOpenTransaction;
      const confirmedEnded = nativeEvidenceBelongsToHandoff && ownsNativeTab && !nativeGuarded;
      transactionConfirmedEnded = confirmedEnded || (!!mayHaveLiveTransaction && !(await guardRestoredTransactionIfOpen(restoredTab, originalInFlight)));
      if (transactionConfirmedEnded && legacyHandoff && !(await api.clearDetachedHandoffTransaction(legacyHandoff).catch(() => false))) {
        transactionConfirmedEnded = false;
        restoredTab.txnStatus = "unknown";
        restoredTab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
      }
      // The orphan guard retains the legacy session identity until it can be cleared durably.
      if (transactionConfirmedEnded || (options.orphan && restoredTab.txnStatus === "unknown")) {
        delete runtime.txnSessionId;
        delete runtime.txnAutoRolledBack;
        delete runtime.txnPossiblyDirty;
        delete runtime.autoCommitOpenTransaction;
      }
    }
    const { sql: restoredSql, editorFolds: restoredEditorFolds } = restoredTab;
    Object.assign(restoredTab, runtime);
    if (handoff.resultCacheKey) {
      restoredTab.resultCacheKey = handoff.resultCacheKey;
      const restoredResult = restoreCachedResultPayload(restoredTab, await readTabResultSnapshot(handoff.resultCacheKey));
      if (!restoredResult) restoredTab.resultCacheState = "missing";
    }
    initializeResultAutoSave(restoredTab);
    const recoveryTab = findDetachedRecoveryTab(handoff.tabId, !!options.orphan);
    if (recoveryTab && !canReconcile(recoveryTab)) throw new Error("A different tab or session already uses this SQL draft id");
    if (options.orphan && receivingWindowTabIds.has(handoff.tabId)) throw new Error(t("backendErrors.transaction.busy"));
    if (options.orphan) {
      const guard: OrphanTransactionGuard = {
        tabId: handoff.tabId,
        connectionId: saved.connectionId,
        database: saved.database,
        catalog: saved.catalog,
        schema: saved.schema,
        sessionId,
        inFlight: originalInFlight,
        legacyHandoff,
      };
      const key = JSON.stringify([guard.tabId, guard.connectionId, guard.database, guard.catalog ?? "", guard.schema ?? "", guard.sessionId]);
      if (restoredTab.txnStatus === "unknown") orphanTransactionGuards.set(key, guard);
      else if (transactionConfirmedEnded) orphanTransactionGuards.delete(key);
    }
    const existing = (options.orphan ? restoreOwnershipBlockedDraft(handoff.tabId) : undefined) ?? recoveryTab;
    if (existing) {
      if (options.orphan) {
        applyOrphanTransactionGuard(existing, transactionConfirmedEnded && matchesOrphanTransactionTarget(existing, saved));
        if (matchesTransferredDraft(existing, saved)) reconcileDetachedEditorPosition(existing, restoredTab, handoff.updatedAt);
        if (ownsNativeTab && tabs.value.includes(existing)) windowTransferTabs.add(existing);
        return { tab: existing, saved };
      }
      if (savedSqlFile && existing.sql === (existing.originalSql ?? "") && existing.originalSql !== savedSqlFile.sql) {
        setTabSql(existing, savedSqlFile.sql);
        existing.originalSql = savedSqlFile.sql;
      }
      if (existing.savedSqlId && (!savedSqlIdToLoad || savedSqlFile) && existing.sql === restoredSql) {
        existing.editorFolds = restoredEditorFolds;
      }
      if (restoredTab.txnStatus === "unknown") {
        existing.txnStatus = restoredTab.txnStatus;
        existing.txnNotice = restoredTab.txnNotice;
      }
    } else {
      if (options.orphan && restoredTab.txnStatus === "unknown") restoredTransactionIndicators.add(restoredTab);
      tabs.value.push(restoredTab);
    }
    if (ownsNativeTab) windowTransferTabs.add(tabs.value.find((tab) => tab.id === handoff.tabId)!);
    ensureTabInWorkspace(handoff.tabId);
    activeTabId.value = handoff.tabId;
    return { tab: tabs.value.find((tab) => tab.id === handoff.tabId)!, saved };
  }

  function removeTabAfterDetachedReady(tabId: string, expected?: SavedOpenTab): boolean {
    const index = tabs.value.findIndex((tab) => tab.id === tabId);
    if (index < 0) return false;
    if (expected && !matchesTransferredDraft(tabs.value[index], expected)) return false;
    // Group-aware removal: the split workspace renders from group membership,
    // so the tab must leave its pane too. The emptied pane is pruned exactly
    // like a bulk close, and a dangling pane (group entry without a tab) is
    // never left behind for the return trip to trip over.
    tabs.value.splice(index, 1);
    removeTabsFromGroups(new Set([tabId]));
    if (activeTabId.value === tabId) syncActiveTabFromFocusedGroup();
    return true;
  }

  function findTabByIdentity(connectionId: string, database: string, title: string, mode: QueryTab["mode"], schema?: string, catalog?: string) {
    if (mode === "meilisearch-system") {
      return tabs.value.find((tab) => tab.connectionId === connectionId && tab.mode === mode);
    }
    return tabs.value.find((tab) => tab.connectionId === connectionId && tab.database === database && tab.title === title && tab.mode === mode && (tab.schema || "") === (schema || "") && (tab.catalog || "") === (catalog || ""));
  }

  function createTab(
    connectionId: string,
    database: string,
    title?: string,
    mode: QueryTab["mode"] = "query",
    schema?: string,
    initialSql?: string,
    catalog?: string,
    options: { forceNew?: boolean; activate?: boolean; forceWordWrap?: boolean; insertAfterActive?: boolean; sourceView?: boolean; reuseQueryTabByScope?: boolean; schemaQualifiesSql?: boolean } = {},
  ) {
    if (title && !options.forceNew) {
      const existing = findTabByIdentity(connectionId, database, title, mode, schema, catalog);
      if (existing) {
        if (options.sourceView) existing.sourceView = true;
        if (options.schemaQualifiesSql && existing.schema) existing.schemaQualifiesSql = true;
        switchTab(existing.id);
        return existing.id;
      }
    }
    if (options.reuseQueryTabByScope && !options.forceNew && mode === "query") {
      // Sidebar activation opens "the" query page for this connection scope:
      // focus an existing plain query tab instead of stacking duplicates on
      // repeated clicks (and on the click that precedes every dblclick).
      // Saved SQL, external SQL files, and object-source tabs are documents
      // in their own right and never take over the activation slot.
      const existing = tabs.value.find((tab) => tab.mode === "query" && !tab.savedSqlId && !tab.externalSqlPath && !tab.objectSource && tab.connectionId === connectionId && tab.database === database && (tab.schema || "") === (schema || "") && (tab.catalog || "") === (catalog || ""));
      if (existing) {
        if (options.schemaQualifiesSql && existing.schema) existing.schemaQualifiesSql = true;
        switchTab(existing.id);
        return existing.id;
      }
    }

    const id = uuid();
    const connection = useConnectionStore().getConfig(connectionId);
    const dbType = connection?.db_type;
    const tab: QueryTab = {
      id,
      title: title || `query_${tabs.value.length + 1}`,
      customTitle: mode === "query" && title ? true : undefined,
      forceWordWrap: options.forceWordWrap,
      sourceView: options.sourceView,
      connectionId,
      database,
      schema,
      schemaQualifiesSql: schema && options.schemaQualifiesSql ? true : undefined,
      catalog,
      sql: initialSql ?? "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode,
      ...(mode === "query" ? { autoCommit: defaultAutoCommitForDbTypeWithSetting(dbType) } : {}),
    };
    if (mode === "query") tab.originalSql = initialSql ?? "";
    if (mode === "data") {
      const identity = resultReplayTargetIdentity(connection, { connectionId, database, catalog, schema });
      if (identity) openedDataTabTargets.set(tab, identity);
    }
    // Keep newly opened definitions beside the current session, while allowing
    // callers to explicitly retain append-at-end placement.
    const insertAfterActive = options.insertAfterActive ?? options.sourceView;
    return registerOpenTab(tab, {
      ...(options.activate === false ? { activate: false } : {}),
      ...(insertAfterActive && activeTabId.value ? { insertAfterTabId: activeTabId.value } : {}),
    });
  }

  /**
   * 对象源码 tab 的判重键。裁决点是**解析后**的 objectSource.objectType：
   * routine fallback 会把 PROCEDURE↔FUNCTION、PACKAGE↔PACKAGE_BODY 归一，
   * 因此「PROCEDURE foo」与「FUNCTION foo」应当共用一个 tab。pending 阶段
   * 拿不到解析结果，只能做请求身份去重（见 openObjectSourceTabPending），
   * 解析完成后再回到这里落定，避免改变既有语义。
   */
  function findMatchingObjectSourceTab(options: OpenObjectSourceTabOptions, excludeTabId?: string): QueryTab | undefined {
    return tabs.value.find(
      (tab) =>
        tab.id !== excludeTabId &&
        tab.mode === "query" &&
        tab.connectionId === options.connectionId &&
        tab.database === options.database &&
        (tab.schema || "") === (options.schema || "") &&
        (tab.catalog || "") === (options.catalog || "") &&
        tab.objectSource?.name === options.objectSource.name &&
        tab.objectSource.objectType === options.objectSource.objectType &&
        (tab.objectSource.schema || "") === (options.objectSource.schema || "") &&
        (tab.objectSource.signature || "") === (options.objectSource.signature || ""),
    );
  }

  function openObjectSourceTab(options: OpenObjectSourceTabOptions) {
    const existing = findMatchingObjectSourceTab(options);
    if (existing) {
      existing.sourceView = true;
      existing.objectDetails = sourceDetails(options, options.objectSource);
      switchTab(existing.id);
      if (!isTabDirty(existing)) {
        const snapshot = getObjectSourceIdentitySnapshot(existing);
        if (snapshot) assertSourceIdentity(snapshot);
        updateSql(existing.id, options.sql);
        markTabClean(existing);
      }
      return existing.id;
    }

    const id = createTab(options.connectionId, options.database, options.title, "query", options.schema, options.sql, options.catalog, { forceNew: true, sourceView: true, schemaQualifiesSql: true });
    setObjectSource(id, options.objectSource);
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (tab) tab.objectDetails = sourceDetails(options, options.objectSource);
    return id;
  }

  /**
   * 正在后台重新校验源码的 tab。非响应式：仅用于避免同一个 tab 上叠起多次
   * 取源请求（Oracle 的 GET_DDL 正是慢的那一步）。
   */
  const sourceRevalidateInFlight = new Set<string>();

  function sourceDetails(context: Pick<QueryTab, "connectionId" | "database" | "schema" | "catalog">, source: ObjectSourceRequestIdentity, section: NonNullable<QueryTab["objectDetails"]>["section"] = "source"): NonNullable<QueryTab["objectDetails"]> {
    return { connectionId: context.connectionId, database: context.database, schema: context.schema || context.database, catalog: context.catalog, name: source.name, objectType: source.objectType, section };
  }

  /**
   * 只读源码 tab（MySQL 触发器、序列等）加载完成后不挂 objectSource，
   * findMatchingObjectSourceTab 永远匹配不到，只能靠 objectDetails 判重
   * （issue #14517：否则每次双击触发器都新开一个 tab）。
   * 查看态 SEQUENCE 展示 CREATE、编辑态才是 ALTER，编辑请求不能复用只读查看 tab。
   */
  function findLoadedReadOnlySourceTab(options: OpenPendingObjectSourceTabOptions): QueryTab | undefined {
    if (options.request.objectType === "SEQUENCE" && options.initialEditing !== false) return undefined;
    return tabs.value.find(
      (tab) =>
        tab.mode === "query" &&
        !!tab.sourceView &&
        !tab.objectSource &&
        !tab.sourceLoad &&
        tab.connectionId === options.connectionId &&
        tab.database === options.database &&
        (tab.schema || "") === (options.schema || "") &&
        (tab.catalog || "") === (options.catalog || "") &&
        tab.objectDetails?.name === options.request.name &&
        tab.objectDetails.objectType === options.request.objectType,
    );
  }

  function findPendingObjectSourceTab(options: OpenPendingObjectSourceTabOptions): QueryTab | undefined {
    return tabs.value.find(
      (tab) =>
        !!tab.sourceLoad &&
        tab.connectionId === options.connectionId &&
        tab.database === options.database &&
        (tab.schema || "") === (options.schema || "") &&
        (tab.catalog || "") === (options.catalog || "") &&
        (tab.sourceLoad.initialEditing ?? true) === (options.initialEditing ?? true) &&
        tab.sourceLoad.request.name === options.request.name &&
        tab.sourceLoad.request.objectType === options.request.objectType &&
        (tab.sourceLoad.request.signature || "") === (options.request.signature || ""),
    );
  }

  /**
   * 立即建出源码 tab 并挂上加载态，再异步取源码（issue #9035）。
   * 此前是「等连接 + 等源码都完成才建 tab」，等待期间没有任何可见 UI，
   * 用户看到的是点击后毫无反应。
   */
  function openObjectSourceTabPending(options: OpenPendingObjectSourceTabOptions): string {
    // 这个对象已经打开过：立刻切过去，再在后台重新校验源码。
    // 两条弯路都要避开 —— 再建一个 pending tab 会让界面上多出一个转圈 tab，
    // 随后又被交接逻辑关掉；而只切过去不校验，会让重开看到的是旧 DDL
    // （改动前每次打开都会重新取源，源码 tab 没有其它刷新入口）。
    const loaded = isViewOnlySourceWithoutEditablePayload(options.initialEditing, options.request.objectType)
      ? undefined
      : findMatchingObjectSourceTab({
          connectionId: options.connectionId,
          database: options.database,
          title: options.title,
          schema: options.schema,
          catalog: options.catalog,
          sql: "",
          objectSource: { schema: options.schema, name: options.request.name, objectType: options.request.objectType, signature: options.request.signature },
        });
    if (loaded) {
      loaded.sourceView = true;
      loaded.objectDetails = sourceDetails(options, options.request, options.initialSection);
      loaded.objectSourceFocusMember = options.focusMember;
      revealPendingPackageMember(loaded.id);
      switchTab(loaded.id);
      // 这条路径不经过 ensureConnected，但树上的动作会把该连接设为当前连接
      useConnectionStore().activeConnectionId = options.connectionId;
      void revalidateObjectSourceTab(loaded.id);
      return loaded.id;
    }

    const existing = findPendingObjectSourceTab(options);
    if (existing) {
      existing.objectDetails = sourceDetails(options, options.request, options.initialSection);
      existing.objectSourceFocusMember = options.focusMember;
      switchTab(existing.id);
      // 再次点击同一对象 = 再试一次，不新开 tab、不重复占用一个 tab 位
      if (existing.sourceLoad?.error) retryObjectSourceTab(existing.id);
      return existing.id;
    }

    const readOnlyLoaded = findLoadedReadOnlySourceTab(options);
    if (readOnlyLoaded) {
      readOnlyLoaded.objectDetails = sourceDetails(options, options.request, options.initialSection);
      readOnlyLoaded.objectSourceFocusMember = options.focusMember;
      revealPendingPackageMember(readOnlyLoaded.id);
      switchTab(readOnlyLoaded.id);
      useConnectionStore().activeConnectionId = options.connectionId;
      // 复用即刷新；有未保存修改时只切换，不覆盖用户内容
      if (!isTabDirty(readOnlyLoaded)) {
        readOnlyLoaded.sourceLoad = { startedAt: Date.now(), initialEditing: options.initialEditing, request: { ...options.request } };
        void loadObjectSourceIntoTab(readOnlyLoaded.id);
      }
      return readOnlyLoaded.id;
    }

    const id = createTab(options.connectionId, options.database, options.title, "query", options.schema, "", options.catalog, { forceNew: true, sourceView: true, schemaQualifiesSql: true });
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (tab) {
      tab.sourceLoad = { startedAt: Date.now(), initialEditing: options.initialEditing, request: { ...options.request } };
      tab.objectDetails = sourceDetails(options, options.request, options.initialSection);
      tab.objectSourceFocusMember = options.focusMember;
    }
    void loadObjectSourceIntoTab(id);
    return id;
  }

  /** 把光标移到指定行列（1-based），走编辑器既有的 reveal 通道。 */
  function revealEditorPosition(id: string, position: { line: number; column?: number }) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return;
    tab.editorRevealRequest = { id: ++contentRevealSeq, line: position.line, column: position.column ?? 1 };
  }

  /**
   * 记录/清除上一次保存该对象时数据库报回的编译错误。写入时带上对象标识，tab 被复用
   * 去看别的对象时就能丢弃，避免把错误行指到无关的源码上。
   */
  function setObjectSourceCompileErrors(id: string, errors: QueryTab["objectSourceCompileErrors"]) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return;
    tab.objectSourceCompileErrors = errors?.messages.length ? errors : undefined;
  }

  /**
   * 对象源码保存的进行态。保存串了校验、提交、读回三段后端往返，期间编辑器照常可见，
   * 没有这个状态就只能干等；`stage` 为 undefined 表示保存结束（成功或失败都清掉）。
   */
  function setObjectSourceSaveStage(id: string, stage: NonNullable<QueryTab["objectSourceSave"]>["stage"] | undefined) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return;
    if (!stage) {
      tab.objectSourceSave = undefined;
      return;
    }
    tab.objectSourceSave = { startedAt: tab.objectSourceSave?.startedAt ?? Date.now(), stage };
  }

  /**
   * 把光标放到源码里那个包成员的子程序头上（树上选中包成员时才有定位意图）。
   * 走编辑器既有的 reveal 通道，和全局搜索跳转同一条路。
   *
   * 一次性消费：定位发生后意图就清掉，否则这个 tab 之后的每次刷新、每次重新
   * 挂载都会把用户自己挪开的光标重新拽回子程序头。源码还没到（`sql` 为空）时
   * 保留意图，等取源落地后由 `applyLoadedObjectSource` 再调一次。
   */
  function revealPendingPackageMember(id: string) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    const focus = tab?.objectSourceFocusMember;
    if (!tab || !focus || !tab.sql) return;
    tab.objectSourceFocusMember = undefined;
    const member = findOraclePackageMember(tab.sql, focus);
    // 包里没有这个子程序（例如只拿到了包头、或者包体里是另一个重载）：停在文件
    // 开头，不要把光标丢到一个猜出来的位置上——跳错比不跳更难发现。
    if (!member) return;
    tab.editorRevealRequest = { id: ++contentRevealSeq, line: member.line, column: 1 };
  }

  /**
   * 后台重新校验一个已加载源码 tab 的 DDL：不占用加载态、不打断编辑，
   * 失败就保持原内容（用户并没有在等这次请求）。
   */
  async function revalidateObjectSourceTab(id: string) {
    if (sourceRevalidateInFlight.has(id)) return;
    const tab = tabs.value.find((candidate) => candidate.id === id);
    const objectSource = tab?.objectSource;
    if (!tab || !objectSource) return;
    const { connectionId } = tab;
    const { database } = tab;
    const schema = objectSource.schema || tab.schema || database;
    sourceRevalidateInFlight.add(id);
    try {
      const identity = getObjectSourceIdentitySnapshot(tab)!;
      assertSourceIdentity(identity);
      const connectionStore = useConnectionStore();
      await connectionStore.ensureConnected(connectionId);
      const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(connectionId));
      if (!databaseType) return;
      if (objectSource.objectType === "TRIGGER" && oracleTriggerReadOptions(databaseType)) return; // Only explicit reads may renew an exact trigger baseline.
      const {
        raw,
        editableSource,
        objectType: resolvedType,
      } = await loadEditableObjectSourceForEditor(api.getObjectSource, buildEditableObjectSource, {
        connectionId,
        database,
        schema,
        name: objectSource.name,
        objectType: objectSource.objectType,
        databaseType,
        sqlFormatter: settingsStore.editorSettings.sqlFormatter,
        signature: objectSource.signature,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(connectionId),
      });
      // 期间 tab 可能被关闭、被复用或已被编辑：身份没变且用户没改过内容时才回填
      const current = tabs.value.find((candidate) => candidate.id === id);
      assertSourceIdentity(identity);
      if (current?.objectSource !== objectSource || resolvedType !== objectSource.objectType) return;
      if (current.connectionId !== connectionId || current.database !== database || (current.objectSource.schema || current.schema || current.database) !== schema) return;
      if (raw.editable === false || (OBJECT_SOURCE_READ_ONLY_TYPES.includes(resolvedType) && !(databaseType === "oceanbase-oracle" && resolvedType === "SEQUENCE") && !isOracleFamilyTypeSource(databaseType, resolvedType) && !(resolvedType === "TRIGGER" && isTriggerSourceSaveSupported(databaseType))))
        return;
      if (isTabDirty(current)) return;
      updateSql(id, editableSource);
      markTabClean(current);
    } catch {
      // 已有的源码依然可用，静默保留
    } finally {
      sourceRevalidateInFlight.delete(id);
    }
  }

  function retryObjectSourceTab(id: string) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.sourceLoad) return;
    tab.sourceLoad.error = undefined;
    tab.sourceLoad.startedAt = Date.now();
    void loadObjectSourceIntoTab(id);
  }

  /**
   * Force-reload an object-source tab from the database (user-triggered refresh).
   * Callers should confirm before discarding dirty edits.
   */
  function refreshObjectSourceTab(id: string): boolean {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return false;
    if (tab.sourceLoad && !tab.sourceLoad.error) return true;
    const request = tab.sourceLoad?.request ? { ...tab.sourceLoad.request } : tab.objectSource ? { name: tab.objectSource.name, objectType: tab.objectSource.objectType, signature: tab.objectSource.signature } : null;
    if (!request) return false;
    if (request.objectType === "TRIGGER" && oracleTriggerSources[id]) {
      oracleTriggerSources[id].readVersion = ++triggerSourceReadVersion;
    }
    sourceRevalidateInFlight.delete(id);
    tab.sourceLoad = {
      startedAt: Date.now(),
      initialEditing: tab.sourceLoad?.initialEditing ?? tab.typeSourceEditing ?? !!tab.objectSource,
      request,
    };
    void loadObjectSourceIntoTab(id);
    return true;
  }

  function clearObjectSourceLoad(tab: QueryTab) {
    tab.sourceLoad = undefined;
  }

  async function runOracleTriggerSourceAction(id: string, action: OracleTriggerAction = "replace", submittedSource?: string): Promise<boolean> {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    const sourceObject = tab?.objectSource;
    if (!tab || sourceObject?.objectType !== "TRIGGER") return false;
    const state = oracleTriggerSources[id] ?? (oracleTriggerSources[id] = {});
    if (state.busy) return false;
    const baseline = state.baseline;
    if (!baseline) {
      state.error = t("oracleTrigger.reloadBaseline");
      return false;
    }
    if (action === "replace" && (submittedSource ?? tab.sql).trim() !== tab.sql.trim()) {
      state.error = t("oracleTrigger.runFullDefinition");
      return false;
    }
    const draft = tab.sql;
    const readVersion = state.readVersion;
    const current = () =>
      tabs.value.includes(tab) &&
      state.readVersion === readVersion &&
      activeTabId.value === id &&
      tab.objectSource === sourceObject &&
      tab.connectionId === baseline.target.connectionId &&
      tab.database === baseline.target.database &&
      tab.catalog === baseline.target.catalog &&
      (sourceObject.schema || tab.schema || tab.database) === baseline.target.owner &&
      (tab.schema || tab.database) === baseline.target.executionSchema &&
      (action !== "replace" || tab.sql === draft);
    state.busy = true;
    state.error = "";
    try {
      const plan = await prepareOracleTriggerPlan({ target: baseline.target, action, expectedObjectId: baseline.metadata.objectId ?? undefined, ...(action === "replace" ? { baseline, source: draft } : {}) });
      if (!current()) return false;
      const result = await confirmOracleTriggerPlan(plan, { isCurrent: current });
      const saved = !result.cancelled && result.steps.every((step) => step.state === "committed");
      if (oracleTriggerSources[id] !== state || state.readVersion !== readVersion || !tabs.value.includes(tab) || tab.objectSource !== sourceObject) return saved;
      // The result remains attached to the original tab; merely switching UI
      // does not discard the fixed target's already-dispatched readback.
      state.result = result;
      if (saved && result.snapshot && result.snapshot.metadata.objectId === baseline.metadata.objectId && (action === "replace" || baseline.raw.source === plan.before.raw.source)) {
        state.baseline = result.snapshot;
        sourceIdentities.set(sourceObject, result.snapshot.identity);
      } else if (result.snapshot) state.error = t("oracleTrigger.reloadBaseline");
      if (saved && action === "replace" && tab.sql === draft) markTabClean(tab);
      return saved;
    } catch (error) {
      state.error = formatError(error);
      return false;
    } finally {
      state.busy = false;
    }
  }

  async function loadObjectSourceIntoTab(id: string) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.sourceLoad || !tab.connectionId) return;
    const { connectionId } = tab;
    const { database } = tab;
    const schema = tab.schema || database;
    const { request, initialEditing } = tab.sourceLoad;
    const sourceLoad = tab.sourceLoad;
    const identity = captureSourceIdentity({ connectionId, database, schema, name: request.name, objectType: request.objectType });
    try {
      const connectionStore = useConnectionStore();
      await connectionStore.ensureConnected(connectionId);
      connectionStore.activeConnectionId = connectionId;
      const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(connectionId));
      if (!databaseType) throw new Error("Connection type is unavailable.");
      const triggerOptions = request.objectType === "TRIGGER" ? oracleTriggerReadOptions(databaseType, tab.catalog) : undefined;
      const triggerLoaded = triggerOptions ? await readOracleTriggerSource({ connectionId, database, catalog: tab.catalog, owner: schema, name: request.name, executionSchema: tab.schema || database }) : undefined;
      const {
        raw,
        editableSource,
        objectType: resolvedType,
      } = await loadEditableObjectSourceForEditor(triggerLoaded ? async () => triggerLoaded.raw : api.getObjectSource, buildEditableObjectSource, {
        connectionId,
        database,
        schema,
        name: request.name,
        objectType: request.objectType,
        databaseType,
        sqlFormatter: settingsStore.editorSettings.sqlFormatter,
        signature: request.signature,
        metadataReadOptions: triggerOptions,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(connectionId),
      });
      if (tabs.value.find((candidate) => candidate.id === id)?.sourceLoad !== sourceLoad) return;
      if (tab.connectionId !== connectionId || tab.database !== database || (tab.schema || tab.database) !== schema) throw new Error(i18n.global.t("objects.sourceIdentityChanged"));
      const renewedIdentity = triggerLoaded?.snapshot?.identity ?? renewSourceIdentity(identity);
      // Fallback can resolve another kind; never activate a frozen resolved object.
      const resolvedIdentity = resolvedType === request.objectType ? renewedIdentity : captureSourceIdentity({ ...identity, objectType: resolvedType });
      assertSourceIdentity(resolvedIdentity);
      applyLoadedObjectSource(id, { connectionId, database, schema, catalog: tab.catalog, title: tab.title, request, initialEditing, databaseType, editableSource, raw, resolvedType, triggerBaseline: triggerLoaded?.snapshot, triggerError: triggerLoaded?.identityError });
      const loadedTab = tabs.value.find((candidate) => candidate.id === id);
      if (loadedTab?.objectSource) sourceIdentities.set(loadedTab.objectSource, resolvedIdentity);
    } catch (e: any) {
      // 就地显示错误 + Retry：用户此刻正看着这个 tab，比 toast 更可发现
      const failed = tabs.value.find((candidate) => candidate.id === id);
      if (failed?.sourceLoad === sourceLoad) failed.sourceLoad.error = e?.message || String(e);
    }
  }

  function applyLoadedObjectSource(
    id: string,
    loaded: {
      connectionId: string;
      database: string;
      schema?: string;
      catalog?: string;
      title: string;
      request: ObjectSourceRequestIdentity;
      initialEditing?: boolean;
      databaseType: DatabaseType;
      editableSource: string;
      raw: ObjectSource;
      resolvedType: ObjectSourceKind;
      triggerBaseline?: OracleTriggerSnapshot;
      triggerError?: string;
    },
  ) {
    // 加载期间 tab 被关掉（用户放弃）或连接被断开：静默丢弃，不重建、不写库
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.sourceLoad) return;
    const keptTriggerDraft = loaded.resolvedType === "TRIGGER" && tab.objectSource?.objectType === "TRIGGER" && isTabDirty(tab) ? tab.sql : undefined;
    const details = sourceDetails(loaded, { ...loaded.request, objectType: loaded.resolvedType }, tab.objectDetails?.section);
    const exactTrigger = loaded.resolvedType === "TRIGGER" && loaded.triggerBaseline?.exists === true;
    const managedType = isOracleFamilyTypeSource(loaded.databaseType, loaded.resolvedType);
    const sourceIsEditable =
      exactTrigger ||
      (!isViewOnlySourceWithoutEditablePayload(loaded.initialEditing, loaded.resolvedType) &&
        loaded.raw.editable !== false &&
        (!OBJECT_SOURCE_READ_ONLY_TYPES.includes(loaded.resolvedType) || (loaded.databaseType === "oceanbase-oracle" && loaded.resolvedType === "SEQUENCE") || managedType || (loaded.resolvedType === "TRIGGER" && isTriggerSourceSaveSupported(loaded.databaseType))));
    if (loaded.resolvedType === "TRIGGER" && (loaded.triggerBaseline || loaded.triggerError))
      oracleTriggerSources[id] = { baseline: loaded.triggerBaseline, profile: loaded.triggerBaseline?.raw.trigger ?? oracleTriggerSources[id]?.profile, error: loaded.triggerError, readVersion: ++triggerSourceReadVersion };
    if (sourceIsEditable) {
      const options: OpenObjectSourceTabOptions = {
        connectionId: loaded.connectionId,
        database: loaded.database,
        title: loaded.title,
        schema: loaded.schema,
        catalog: loaded.catalog,
        sql: loaded.editableSource,
        objectSource: { schema: loaded.schema, name: loaded.request.name, objectType: loaded.resolvedType, signature: loaded.request.signature },
      };
      // 解析后的身份可能命中已存在的 tab（例：先按 FUNCTION 打开过，这次请求的是 PROCEDURE）。
      // 有则交接给它并关掉 pending 占位，避免同一个对象出现两个 tab。
      // 已有源码页签的显式刷新原地完成，不向另一个旧身份交接或丢失本页的恢复记录。
      const existing = tab.objectSource ? undefined : findMatchingObjectSourceTab(options, id);
      if (existing) {
        const snapshot = getObjectSourceIdentitySnapshot(existing);
        if (snapshot) assertSourceIdentity(snapshot);
        clearObjectSourceLoad(tab);
        // 定位意图跟着内容走：占位 tab 马上就被关掉，光标该落在接手的那个 tab 上。
        if (tab.objectSourceFocusMember) existing.objectSourceFocusMember = tab.objectSourceFocusMember;
        closeTab(id);
        existing.sourceView = true;
        if (managedType && loaded.initialEditing === true) existing.typeSourceEditing = true;
        existing.objectDetails = details;
        switchTab(existing.id);
        if (!isTabDirty(existing)) {
          updateSql(existing.id, loaded.editableSource);
          markTabClean(existing);
        }
        revealPendingPackageMember(existing.id);
        return;
      }
      updateSql(id, loaded.editableSource);
      setObjectSource(id, options.objectSource);
      if (managedType) tab.typeSourceEditing = loaded.initialEditing === true;
    } else {
      updateSql(id, loaded.raw.source);
    }
    tab.sourceView = true;
    tab.objectDetails = details;
    if (loaded.resolvedType === "TRIGGER" && oracleTriggerReadOptions(loaded.databaseType) && keptTriggerDraft !== undefined) {
      // Rebase authority, not the user's unfinished correction. Explicit refresh
      // after unknown/permission repair must not turn into a destructive reload.
      updateSql(id, keptTriggerDraft);
    } else markTabClean(tab);
    clearObjectSourceLoad(tab);
    revealPendingPackageMember(id);
  }

  /**
   * 「先出 tab 再加载」（issue #9387）：为 pending 的 DDL 新标签取回 DDL 并回填。
   * 加载在 store 侧进行，不依赖该 tab 是否处于激活状态；失败就地写入
   * `ddlLoad.error`，由编辑区渲染错误 + Retry，而不是弹 toast。
   */
  async function loadDdlViewerTab(id: string, force?: boolean) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    const request = tab?.ddlLoad;
    const ddlViewer = tab?.ddlViewer;
    if (!tab || !request || !ddlViewer || !tab.connectionId) return;
    const { connectionId } = tab;
    const { database } = tab;
    const catalog = tab.catalog;
    const schema = ddlViewer.schema;
    const explicitOwner = ddlViewer.explicitOwner;
    const tableName = ddlViewer.tableName;
    const objectType = ddlViewer.objectType;
    const settingsStore = useSettingsStore();
    const connectionStore = useConnectionStore();
    const isCurrent = () => {
      const current = tabs.value.find((candidate) => candidate.id === id);
      return (
        current?.ddlLoad === request &&
        current.ddlViewer === ddlViewer &&
        current.connectionId === connectionId &&
        current.database === database &&
        current.catalog === catalog &&
        ddlViewer.schema === schema &&
        ddlViewer.explicitOwner === explicitOwner &&
        ddlViewer.tableName === tableName &&
        ddlViewer.objectType === objectType
      );
    };
    const currentSeparateIndexes = () => {
      const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(connectionId));
      // #16698: the surface that opened the tab seeds its own switches; the editor settings are the fallback.
      return (databaseType === "oracle" || databaseType === "oceanbase-oracle") && (ddlViewer.preferences?.separateDdlIndexes ?? settingsStore.editorSettings.separateDdlIndexes);
    };
    let refresh = force ?? settingsStore.editorSettings.refreshDdlOnOpen;
    while (isCurrent()) {
      const separateIndexes = currentSeparateIndexes();
      try {
        const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(connectionId));
        const formatOptions = {
          dialect: ddlViewer.formatDialect ?? ("generic" as const),
          databaseType,
          database,
          catalog: tab.catalog,
          includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
          quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
        };
        const { ddl } = await loadObjectDdl(
          {
            connectionId,
            queryTimeoutSecs: connectionStore.getConfig(connectionId)?.query_timeout_secs,
            database,
            schema: ddlViewer.schema || database,
            explicitOwner,
            tableName: ddlViewer.tableName,
            objectType: ddlViewer.objectType,
            catalog: tab.catalog,
            separateIndexes,
          },
          // 与弹框打开一致：默认优先使用缓存，开启「每次打开时刷新」才强制重查
          { force: refresh },
        );
        if (!isCurrent()) return;
        if (separateIndexes !== currentSeparateIndexes()) {
          refresh = false;
          continue;
        }
        const displaySource = await formatDdlForDisplay(ddl, formatOptions, settingsStore.editorSettings.sqlFormatter);
        // 加载期间 tab 被关掉，或 pending 状态已被一次重试取代：静默丢弃这次结果
        const current = tabs.value.find((candidate) => candidate.id === id);
        if (!isCurrent() || !current) return;
        if (separateIndexes !== currentSeparateIndexes()) {
          refresh = false;
          continue;
        }
        const displayed = applyDdlTextPreferences(displaySource, databaseType, ddlViewer.preferences ?? settingsStore.editorSettings);
        ddlViewer.displaySource = displaySource;
        ddlViewer.separateIndexes = separateIndexes;
        updateSql(id, displayed);
        markTabClean(current);
        current.ddlLoad = undefined;
        return;
      } catch (e: any) {
        if (!isCurrent()) return;
        if (separateIndexes !== currentSeparateIndexes()) {
          refresh = false;
          continue;
        }
        const failed = tabs.value.find((candidate) => candidate.id === id);
        if (failed?.ddlLoad === request) failed.ddlLoad = { startedAt: Date.now(), error: e?.message || String(e) };
        return;
      }
    }
  }

  /** 就地重试失败的 DDL 加载；已完成加载的 DDL 标签走编辑区工具栏的刷新。 */
  function retryDdlViewerTab(id: string) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.ddlLoad) return;
    tab.ddlLoad = { startedAt: Date.now() };
    void loadDdlViewerTab(id);
  }

  function showExecutedQueryResults(connectionId: string, database: string, sql: string, queryResults: QueryResult[]) {
    const id = createTab(connectionId, database, undefined, "query", undefined, sql);
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab) return id;

    const results = markQueryResultsRowsRaw(queryResults);
    const firstDataResult = results.findIndex((result) => result.columns.length > 0);
    const activeIndex = firstDataResult >= 0 ? firstDataResult : 0;
    clearResultReplay(tab);
    tab.lastExecutedSql = sql;
    tab.resultBaseSql = sql;
    tab.results = results.length > 1 ? results : undefined;
    tab.activeResultIndex = results.length > 1 ? activeIndex : undefined;
    tab.result = results[activeIndex];
    tab.isExecuting = false;
    tab.isCancelling = false;
    tab.executionId = undefined;
    tab.executingResultRunId = undefined;
    tab.queryExecutionStartedAt = undefined;
    // An externally-supplied result is a brand-new dataset, not the previous
    // one: publish a fresh generation so the tab can capture a view snapshot.
    publishResultGeneration(tab, "execute");
    if (tab.result) touchResult(tab);
    return id;
  }

  function refreshExternalSqlFileTitles() {
    const externalTabs = tabs.value.filter((tab) => tab.mode === "query" && tab.externalSqlPath);
    const titles = externalSqlFileDisplayTitles(externalTabs.map((tab) => tab.externalSqlPath!));
    externalTabs.forEach((tab, index) => {
      if (tab.externalSqlCustomTitle) return;
      tab.title = titles[index];
      tab.customTitle = true;
    });
  }

  function openExternalSqlFile(connectionId: string, database: string, path: string, sql: string, version?: QueryTab["externalSqlFileVersion"], catalog?: string, schema?: string, reveal?: { line: number; column?: number }, encoding: QueryTab["externalSqlEncoding"] = "auto") {
    const normalizedPath = normalizeExternalSqlPath(path);
    const existing = tabs.value.find((tab) => tab.mode === "query" && tab.externalSqlPath && normalizeExternalSqlPath(tab.externalSqlPath) === normalizedPath);
    if (existing) {
      if (reveal) existing.editorRevealRequest = { id: ++contentRevealSeq, line: reveal.line, column: reveal.column };
      switchTab(existing.id);
      return existing.id;
    }

    // File-backed tabs are identified by their full path, not their basename.
    // Bypassing createTab avoids overwriting another file with the same name.
    const id = uuid();
    const dbType = useConnectionStore().getConfig(connectionId)?.db_type;
    const tab: QueryTab = {
      id,
      title: "",
      customTitle: true,
      connectionId,
      database,
      catalog,
      // Restoring the schema keeps the reopened file on the namespace it was
      // saved from. Without it the tab has no schema, so sidebar locate and the
      // metadata paths fall back to the connection default (issue #7648).
      schema,
      sql,
      originalSql: sql,
      externalSqlPath: path,
      externalSqlEncoding: encoding,
      externalSqlFileVersion: version,
      editorRevealRequest: reveal ? { id: ++contentRevealSeq, line: reveal.line, column: reveal.column } : undefined,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "query",
      autoCommit: defaultAutoCommitForDbTypeWithSetting(dbType),
    };
    registerOpenTab(tab);
    refreshExternalSqlFileTitles();
    restoreDocumentBookmarks(id);
    return id;
  }

  function openObjectProperties(target: Omit<NonNullable<QueryTab["objectPropertiesRequest"]>, "requestId">) {
    const id = openObjectBrowser(target.connectionId, target.database, target.schema, target.catalog);
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (tab) tab.objectPropertiesRequest = { ...target, requestId: uuid() };
    return id;
  }

  function openObjectBrowser(
    connectionId: string,
    database: string,
    schema?: string,
    catalog?: string,
    eventName?: string,
    eventReadOnly = false,
    initialObjectFilter?: import("@/types/database").ObjectBrowserFilter,
    eventCreateRequestId?: number,
    indexRequest?: { create?: boolean; view?: import("@/types/database").SchemaIndexIdentity },
  ) {
    const title = catalog ? `${catalog}.${database} objects` : schema ? `${schema} objects` : `${database} objects`;
    const existing = tabs.value.find((tab) => tab.mode === "objects" && tab.connectionId === connectionId && tab.database === database && (tab.objectBrowser?.catalog || "") === (catalog || "") && (tab.objectBrowser?.schema || "") === (schema || ""));
    if (existing) {
      if (eventCreateRequestId !== undefined) {
        // 新建事件：显式 CREATE 请求优先，并清掉可能残留的"编辑已有事件"状态，
        // 保证同一 tab 被复用时每次点击都能重新进入 CREATE 编辑器（请求号单调递增）。
        existing.objectBrowser = {
          ...existing.objectBrowser,
          eventName: undefined,
          eventReadOnly: false,
          eventOpenRequestId: undefined,
          eventCreateRequestId,
          initialObjectFilter: initialObjectFilter ?? "events",
        };
      } else if (eventName) {
        existing.objectBrowser = {
          ...existing.objectBrowser,
          eventName,
          eventReadOnly,
          eventCreateRequestId: undefined,
          initialObjectFilter: initialObjectFilter ?? (eventName ? "events" : existing.objectBrowser?.initialObjectFilter),
          eventOpenRequestId: (existing.objectBrowser?.eventOpenRequestId ?? 0) + 1,
        };
      }
      if (initialObjectFilter === "indexes" || indexRequest) {
        const requestId = Math.max(existing.objectBrowser?.indexRequestSequence ?? 0, existing.objectBrowser?.indexCreateRequestId ?? 0, existing.objectBrowser?.initialViewRequestId ?? 0) + 1;
        existing.objectBrowser = {
          ...existing.objectBrowser,
          initialObjectFilter: "indexes",
          filter: "indexes",
          ...(indexRequest?.create || indexRequest?.view ? { indexRequestSequence: requestId } : {}),
          ...(indexRequest?.create ? { indexCreateRequestId: requestId, initialViewTarget: undefined, initialViewRequestId: undefined } : {}),
          ...(indexRequest?.view ? { initialViewTarget: indexRequest.view, initialViewRequestId: requestId, indexCreateRequestId: undefined } : {}),
        };
      } else if (initialObjectFilter) {
        // 双击分组行复用同一个对象浏览器标签：改写入参并清掉已选分类，
        // 让 ObjectBrowser 重新按 initialObjectFilter 选中目标分类。
        existing.objectBrowser = { ...existing.objectBrowser, initialObjectFilter, filter: undefined };
      }
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    const tab: QueryTab = {
      id,
      title,
      connectionId,
      database,
      schema,
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "objects",
      objectBrowser: {
        catalog,
        schema,
        objectType: "tables",
        eventName: eventCreateRequestId !== undefined ? undefined : eventName,
        eventReadOnly: eventCreateRequestId !== undefined ? false : eventReadOnly,
        initialObjectFilter: initialObjectFilter ?? (eventName || eventCreateRequestId !== undefined ? "events" : undefined),
        eventOpenRequestId: eventName ? 1 : undefined,
        eventCreateRequestId,
        ...(indexRequest?.create || indexRequest?.view ? { indexRequestSequence: 1 } : {}),
        ...(indexRequest?.create ? { indexCreateRequestId: 1 } : {}),
        ...(indexRequest?.view ? { initialViewTarget: indexRequest.view, initialViewRequestId: 1 } : {}),
      },
    };
    return registerOpenTab(tab);
  }

  function openDatabaseSearch(connectionId: string, database: string, schema?: string, initialState?: DatabaseSearchTabState) {
    const existing = tabs.value.find((tab) => tab.mode === "database-search" && tab.connectionId === connectionId && tab.database === database && (tab.schema || "") === (schema || ""));
    if (existing) {
      if (initialState) {
        existing.databaseSearchState = {
          ...existing.databaseSearchState,
          ...initialState,
        };
      }
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    const tab: QueryTab = {
      id,
      title: "Database Search",
      connectionId,
      database,
      schema,
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "database-search",
      databaseSearchState: initialState,
    };
    return registerOpenTab(tab);
  }

  function openDatabaseBrowser(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "databases" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    return registerOpenTab({
      id,
      title: "Databases",
      connectionId,
      database: "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "databases",
    });
  }

  function openDriverProfileWorkspace(connectionId: string, database: string, title: string, mode: QueryTab["mode"], tabScope: DriverProfileWorkspaceScope = "database", workspaceBranch?: string) {
    const existing = tabs.value.find((tab) => tab.mode === mode && tab.connectionId === connectionId && (tabScope === "connection" || tab.database === database));
    if (existing) {
      if (existing.database !== database) updateDatabase(existing.id, database);
      existing.workspaceBranch = workspaceBranch;
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    return registerOpenTab({
      id,
      title,
      connectionId,
      database,
      workspaceBranch,
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode,
    });
  }

  function switchTab(tabId: string) {
    const owner = groupForTab(tabId);
    if (owner) {
      activateTabInGroup(owner.id, tabId);
      return;
    }
    activeTabId.value = tabId;
    settingsStore.settingsPageActive = false;
    if (typeof window !== "undefined") window.dispatchEvent(new Event(QUERY_SURFACE_ACTIVATION_EVENT));
  }

  function requestGridRevealColumn(tabId: string, columnName: string) {
    const tab = tabs.value.find((t) => t.id === tabId);
    if (!tab) return;
    tab.gridRevealColumnRequest = { id: ++gridRevealColumnSeq, columnName };
  }

  function revealColumnInDataGrid(tabId: string, columnName: string) {
    requestGridRevealColumn(tabId, columnName);
    switchTab(tabId);
  }

  function openUserAdmin(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "users" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: t("userAdmin.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "users",
    };
    return registerOpenTab(tab);
  }

  function openXuguUserAdmin(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "xugu-users" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: t("xuguUserPermissions.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "xugu-users",
    };
    return registerOpenTab(tab);
  }

  function openProcessList(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "processlist" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t(effectiveDatabaseTypeForConnection(conn) === "xugu" ? "processList.transactionTitle" : "processList.title")}` : t("processList.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "processlist",
    };
    return registerOpenTab(tab);
  }

  function openSqlServerActivityTrace(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "sqlserver-trace" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t("sqlServerTrace.title")}` : t("sqlServerTrace.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "sqlserver-trace",
    };
    return registerOpenTab(tab);
  }

  function openPlDebugTab(options: { connectionId: string; database: string; schema?: string; title: string }): string {
    const existing = tabs.value.find((tab) => tab.mode === "pl-debug");
    const debug = usePlDebugStore();
    const original = debug.publicSnapshot ?? debug.pendingStart;
    const context = original ? { connectionId: original.connectionId, database: original.database, schema: debug.target?.schema ?? options.schema } : options;
    const title = debug.target ? (debug.target.objectType === "ANONYMOUS" ? t("plDebug.launch.anonymousTitle") : `${debug.target.packageName ? `${debug.target.packageName}.` : ""}${debug.target.objectName ?? ""}`) : options.title;
    if (existing) {
      Object.assign(existing, context, { title });
      switchTab(existing.id);
      return existing.id;
    }
    return registerOpenTab({ id: uuid(), title, connectionId: context.connectionId, database: context.database, schema: context.schema, sql: "", isExecuting: false, isCancelling: false, isExplaining: false, mode: "pl-debug" });
  }

  function openRoutineExecution(target: RoutineExecutionTarget): string {
    const existing = tabs.value.find((tab) => tab.mode === "pl-routine" && JSON.stringify(tab.routineExecutionTarget) === JSON.stringify(target));
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }
    const id = uuid();
    useRoutineExecutionStore().open(id, target);
    return registerOpenTab({
      id,
      title: `${target.packageName ? `${target.packageName}.` : ""}${target.objectName}`,
      connectionId: target.connectionId,
      database: target.database,
      schema: target.schema ?? undefined,
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "pl-routine",
      autoCommit: !isTauriRuntime() || defaultAutoCommitForDbTypeWithSetting(useConnectionStore().getConfig(target.connectionId)?.db_type),
      routineExecutionTarget: { ...target },
    });
  }

  function openMysqlDashboard(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "mysql-dashboard" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t("serverDashboard.title")}` : t("serverDashboard.title"),
      connectionId,
      database: "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "mysql-dashboard",
    };
    return registerOpenTab(tab);
  }

  function openPostgresDashboard(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "postgres-dashboard" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t("serverDashboard.title")}` : t("serverDashboard.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "postgres-dashboard",
    };
    return registerOpenTab(tab);
  }

  function openXuguDashboard(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "xugu-dashboard" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t("xuguServerDashboard.title")}` : t("xuguServerDashboard.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "xugu-dashboard",
    };
    return registerOpenTab(tab);
  }

  function openNacosDashboard(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "nacos-dashboard" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t("serverDashboard.title")}` : t("serverDashboard.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "nacos-dashboard",
    };
    return registerOpenTab(tab);
  }

  function openSolrAdmin(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "solr-admin" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: conn?.name ? `${conn.name} - ${t("solrAdmin.title")}` : t("solrAdmin.title"),
      connectionId,
      database: "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "solr-admin",
    };
    return registerOpenTab(tab);
  }

  function openDamengJobAdmin(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "dameng-jobs" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: t("damengJobAdmin.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "dameng-jobs",
    };
    return registerOpenTab(tab);
  }

  function openDatabaseJobAdmin(connectionId: string, selection?: NativeJobAdminSelection) {
    const config = useConnectionStore().getConfig(connectionId);
    if (!nativeJobAdminSupported(config)) return;
    const existing = tabs.value.find((tab) => (tab.mode === "database-jobs" || tab.mode === "dameng-jobs") && tab.connectionId === connectionId);
    if (existing) {
      if (selection) existing.nativeJobAdmin = nativeJobAdminSelection(selection);
      switchTab(existing.id);
      return existing.id;
    }
    if (nativeJobAdminEngine(config) === "dameng") {
      const id = openDamengJobAdmin(connectionId);
      if (selection) tabs.value.find((tab) => tab.id === id)!.nativeJobAdmin = nativeJobAdminSelection(selection);
      return id;
    }
    return registerOpenTab({ id: uuid(), title: t("nativeJobs.title"), connectionId, database: "", sql: "", isExecuting: false, isCancelling: false, isExplaining: false, mode: "database-jobs", ...(selection ? { nativeJobAdmin: nativeJobAdminSelection(selection) } : {}) });
  }

  function openDamengUsers(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "dameng-users" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: t("damengUserAdmin.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "dameng-users",
    };
    return registerOpenTab(tab);
  }

  function openDamengRoles(connectionId: string) {
    const existing = tabs.value.find((tab) => tab.mode === "dameng-roles" && tab.connectionId === connectionId);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: t("damengRoleAdmin.title"),
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "dameng-roles",
    };
    return registerOpenTab(tab);
  }

  function openMongoBucket(connectionId: string, database: string, bucketName: string) {
    const title = `${database}.${bucketName}`;
    const existing = tabs.value.find((tab) => tab.mode === "mongo-bucket" && tab.connectionId === connectionId && tab.database === database && tab.mongoBucket?.bucketName === bucketName);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    const tab: QueryTab = {
      id,
      title,
      connectionId,
      database,
      sql: bucketName,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "mongo-bucket",
      mongoBucket: {
        bucketName,
      },
    };
    return registerOpenTab(tab);
  }

  function openMongoGridFs(connectionId: string, database: string) {
    const existing = tabs.value.find((tab) => tab.mode === "mongo-gridfs" && tab.connectionId === connectionId && tab.database === database);
    if (existing) {
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    const tab: QueryTab = {
      id,
      title: "GridFS",
      connectionId,
      database,
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "mongo-gridfs",
    };
    return registerOpenTab(tab);
  }

  function openMqAdmin(connectionId: string, target?: { tenant?: string; initialTab?: QueryTab["mqInitialTab"] }) {
    const existing = tabs.value.find((tab) => tab.mode === "mq" && tab.connectionId === connectionId);
    if (existing) {
      if (target?.tenant) existing.mqTenant = target.tenant;
      if (target?.initialTab) existing.mqInitialTab = target.initialTab;
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: `${conn?.name || "Message Queue"} Admin`,
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "mq",
      mqTenant: target?.tenant,
      mqInitialTab: target?.initialTab,
    };
    return registerOpenTab(tab);
  }

  function openNacosAdmin(connectionId: string, target?: { namespace?: string; namespaceName?: string; dataId?: string; group?: string; keyword?: string }) {
    const namespace = target?.namespace ?? "";
    const namespaceName = target?.namespaceName || (namespace ? namespace : "public");
    const existing = tabs.value.find((tab) => tab.mode === "nacos" && tab.connectionId === connectionId && (tab.nacosNamespace || "") === namespace);
    if (existing) {
      existing.nacosNamespaceName = namespaceName;
      if (target?.dataId) {
        existing.nacosTargetDataId = target.dataId;
        existing.nacosTargetGroup = target.group || "DEFAULT_GROUP";
        existing.nacosTargetKeyword = target.keyword;
        existing.nacosTargetRequestId = (existing.nacosTargetRequestId ?? 0) + 1;
      }
      if (!existing.customTitle) existing.title = `${useConnectionStore().getConfig(connectionId)?.name || "Nacos"}:${namespaceName}`;
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: `${conn?.name || "Nacos"}:${namespaceName}`,
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "nacos",
      nacosNamespace: namespace,
      nacosNamespaceName: namespaceName,
      nacosTargetDataId: target?.dataId,
      nacosTargetGroup: target?.group,
      nacosTargetKeyword: target?.keyword,
      nacosTargetRequestId: target?.dataId ? 1 : undefined,
    };
    return registerOpenTab(tab);
  }

  function openMqttAdmin(connectionId: string, target?: { initialTopic?: string }) {
    const existing = tabs.value.find((tab) => tab.mode === "mqtt" && tab.connectionId === connectionId);
    if (existing) {
      if (target?.initialTopic) existing.mqttInitialTopic = target.initialTopic;
      switchTab(existing.id);
      return existing.id;
    }

    const conn = useConnectionStore().getConfig(connectionId);
    const id = uuid();
    const tab: QueryTab = {
      id,
      title: "connection.mqttConsoleTitle",
      connectionId,
      database: conn?.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "mqtt",
      mqttInitialTopic: target?.initialTopic,
    };
    return registerOpenTab(tab);
  }

  function clearNacosNavigationTarget(connectionId: string, namespace: string, requestId?: number) {
    const tab = tabs.value.find((candidate) => candidate.mode === "nacos" && candidate.connectionId === connectionId && (candidate.nacosNamespace || "") === namespace);
    if (!tab || (requestId !== undefined && tab.nacosTargetRequestId !== requestId)) return;
    tab.nacosTargetDataId = undefined;
    tab.nacosTargetGroup = undefined;
    tab.nacosTargetKeyword = undefined;
  }

  /**
   * Effective connection binding of a plugin tab: bridge-created tabs carry
   * the connection only inside context (tab-level connectionId is ""), so
   * read both. New tabs normalize the context value up to the tab level at
   * creation, but restored/legacy tabs still need the fallback.
   */
  function pluginTabConnectionId(tab: QueryTab): string {
    if (tab.connectionId) return tab.connectionId;
    const contextConnectionId = tab.pluginWorkbench?.context?.connectionId;
    return typeof contextConnectionId === "string" ? contextConnectionId : "";
  }

  function pluginTabPluginId(tab: QueryTab): string | undefined {
    if (tab.mode === "plugin-workbench") return tab.pluginWorkbench?.pluginId;
    if (tab.mode === "plugin-filesystem") return tab.pluginFilesystem?.pluginId;
    return undefined;
  }

  function openPluginWorkbench(pluginId: string, contributionId: string, options: { commandId?: string; title?: string; connectionId?: string; database?: string; context?: Record<string, unknown>; forceNew?: boolean; refreshContextOnReuse?: boolean } = {}) {
    const contextConnectionId = typeof options.context?.connectionId === "string" ? options.context.connectionId : "";
    const connectionId = options.connectionId || contextConnectionId;
    if (!options.forceNew) {
      const existing = tabs.value.find((tab) => tab.mode === "plugin-workbench" && tab.pluginWorkbench?.pluginId === pluginId && tab.pluginWorkbench?.contributionId === contributionId && pluginTabConnectionId(tab) === connectionId);
      if (existing) {
        // Adopt legacy/bridge-created tabs without changing their live context.
        // A shared workbench keeps an existing command's provenance on reuse.
        if (existing.pluginWorkbench!.commandId == null && options.commandId) {
          existing.pluginWorkbench!.commandId = options.commandId;
        }
        if (options.refreshContextOnReuse && options.context) {
          existing.pluginWorkbench = {
            ...existing.pluginWorkbench!,
            context: snapshotPluginWorkbenchContext(options.context),
          };
        }
        // Reopening normally surfaces the existing tab as-is. Replacing the
        // context here by default (openPluginConnection mints a fresh
        // workbenchId per click) would deep-reload the plugin webview — a full
        // flash plus losing the sidecar session binding on the old workbench
        // id. Stateless surfaces such as result-view can explicitly opt into
        // a context refresh without changing the tab identity.
        // A tab created by an older build (or otherwise unregistered) may
        // still be ownerless; land it in the workspace or the group-rendered
        // tab strips can never show it.
        if (!groupForTab(existing.id)) {
          ensureTabInWorkspace(existing.id);
        }
        const wasAlreadyActive = activeTabId.value === existing.id;
        switchTab(existing.id);
        if (wasAlreadyActive && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(QUERY_TAB_REVEAL_EVENT, { detail: { tabId: existing.id } }));
        }
        return existing.id;
      }
    }

    // Termius-style session numbering: the first same-plugin + same-connection
    // tab keeps the bare connection name; each additional one gets " (n)"
    // where n advances beyond the highest live suffix (second tab → (1)).
    // Numbers are assigned at creation and never backfilled after a close —
    // stable titles beat dense numbering, while live titles stay unique.
    const siblingTabs = tabs.value.filter((tab) => tab.mode === "plugin-workbench" && tab.pluginWorkbench?.pluginId === pluginId && pluginTabConnectionId(tab) === connectionId);
    const nextSessionNumber =
      siblingTabs.reduce((highest, tab) => {
        const suffix = / \((\d+)\)$/.exec(tab.title);
        return suffix ? Math.max(highest, Number(suffix[1])) : highest;
      }, 0) + 1;
    const baseTitle = options.title || contributionId;
    const title = siblingTabs.length >= 1 ? `${baseTitle} (${nextSessionNumber})` : baseTitle;
    const id = uuid();
    const tab: QueryTab = {
      id,
      title,
      connectionId,
      database: options.database || "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "plugin-workbench",
      pluginWorkbench: {
        commandId: options.commandId,
        pluginId,
        contributionId,
        defaultTitle: title,
        context: options.context ? snapshotPluginWorkbenchContext(options.context) : undefined,
      },
    };
    // The split workspace renders strips from group membership — always go
    // through registerOpenTab so the tab joins the focused group (raw push
    // left it ownerless and invisible in every tab strip).
    return registerOpenTab(tab);
  }

  // Connectionless plugin tabs inherit their title from the localized
  // contribution label (sidebar/webview workbench opens and filesystem
  // browse), so a locale switch leaves them showing the previous language.
  // Re-resolve them on locale change: connection-bound tabs keep the
  // connection name, explicit renames (customTitle) win, and a missing
  // localized label leaves the current title untouched.
  function localizePluginTabTitles(resolveTitle: (pluginId: string, contributionId: string, surface: "ui" | "filesystem") => string | undefined): void {
    for (const tab of tabs.value) {
      const target =
        tab.mode === "plugin-workbench" && tab.pluginWorkbench
          ? { pluginId: tab.pluginWorkbench.pluginId, contributionId: tab.pluginWorkbench.contributionId, surface: "ui" as const }
          : tab.mode === "plugin-filesystem" && tab.pluginFilesystem
            ? { pluginId: tab.pluginFilesystem.pluginId, contributionId: tab.pluginFilesystem.providerId, surface: "filesystem" as const }
            : undefined;
      if (!target || tab.customTitle || pluginTabConnectionId(tab)) continue;
      const localizedTitle = resolveTitle(target.pluginId, target.contributionId, target.surface)?.trim();
      if (!localizedTitle) continue;
      const suffix = / \((\d+)\)$/.exec(tab.title)?.[0] || "";
      tab.title = `${localizedTitle}${suffix}`;
      if (tab.pluginWorkbench) {
        tab.pluginWorkbench.defaultTitle = tab.title;
      }
    }
  }

  function setPluginWorkbenchTabTitle(id: string, title: string | null): boolean {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "plugin-workbench" || !tab.pluginWorkbench) return false;
    const trimmed = typeof title === "string" ? title.trim().slice(0, 256) : "";
    if (trimmed) {
      tab.title = trimmed;
      tab.customTitle = true;
    } else {
      tab.title = tab.pluginWorkbench.defaultTitle || tab.pluginWorkbench.contributionId;
      tab.customTitle = false;
    }
    return true;
  }

  function getPluginWorkbenchTabTitle(id: string): string | undefined {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "plugin-workbench") return undefined;
    return tab.title;
  }

  function openPluginFilesystem(pluginId: string, providerId: string, options: { title?: string; connectionId?: string; rootUri?: string; currentUri?: string; forceNew?: boolean } = {}) {
    if (!options.forceNew) {
      const existing = tabs.value.find((tab) => tab.mode === "plugin-filesystem" && tab.pluginFilesystem?.pluginId === pluginId && tab.pluginFilesystem?.providerId === providerId && tab.connectionId === (options.connectionId || ""));
      if (existing) {
        if (options.currentUri) existing.pluginFilesystem = { ...existing.pluginFilesystem!, currentUri: options.currentUri };
        if (!groupForTab(existing.id)) {
          ensureTabInWorkspace(existing.id);
        }
        switchTab(existing.id);
        return existing.id;
      }
    }

    const id = uuid();
    const tab: QueryTab = {
      id,
      title: options.title || providerId,
      connectionId: options.connectionId || "",
      database: "",
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "plugin-filesystem",
      pluginFilesystem: {
        pluginId,
        providerId,
        rootUri: options.rootUri,
        currentUri: options.currentUri,
      },
    };
    return registerOpenTab(tab);
  }

  async function openPluginConnection(connectionId: string, options: { forceNew?: boolean; sourceWorkbenchId?: string } = {}) {
    const connectionStore = useConnectionStore();
    const connection = connectionStore.getConfig(connectionId);
    if (!connection || connection.db_type !== "plugin") throw new Error("Plugin connection config not found");
    const pluginId = connection.plugin_id;
    const providerId = connection.plugin_connection_provider;
    if (!pluginId || !providerId) throw new Error("Plugin connection binding is incomplete");
    const registry = createFrontendPluginRegistry(await api.listPlugins(), currentLocale());
    const provider = registry.listConnectionProviders().find((entry) => entry.plugin.manifest.id === pluginId && entry.contribution.id === providerId);
    if (!provider) throw new Error(`Plugin connection provider '${pluginId}/${providerId}' is unavailable`);
    const workbench = provider.contribution.workbench ? registry.findWorkbench(pluginId, provider.contribution.workbench) : undefined;
    await connectionStore.ensureConnected(connectionId);
    if (workbench) {
      return openPluginWorkbench(pluginId, workbench.contribution.id, {
        title: connection.name,
        connectionId,
        forceNew: options.forceNew,
        context: {
          connectionId,
          providerId,
          connectionType: connection.plugin_connection_type,
          workbenchId: uuid(),
          // An explicit New Query creates a blank, independent workspace.
          // Plugins may resolve their own current scope from the source id;
          // never copy arbitrary source context (results, drafts or secrets).
          ...(options.forceNew ? { newQuery: true, ...(options.sourceWorkbenchId ? { sourceWorkbenchId: options.sourceWorkbenchId } : {}) } : {}),
          connection: {
            id: connection.id,
            name: connection.name,
            host: connection.host,
            port: connection.port,
            username: connection.username,
            readOnly: false,
          },
        },
      });
    }
    const filesystemProviderId = provider.contribution.filesystem_provider;
    const filesystem = filesystemProviderId ? registry.listFilesystemProviders().find((entry) => entry.plugin.manifest.id === pluginId && entry.contribution.id === filesystemProviderId) : undefined;
    if (!filesystem) throw new Error(`Plugin connection provider '${pluginId}/${providerId}' does not declare a workbench or filesystem provider`);
    return openPluginFilesystem(pluginId, filesystem.contribution.id, {
      title: `${connection.name} · SFTP`,
      connectionId,
      forceNew: options.forceNew,
      rootUri: filesystem.contribution.root_uri,
    });
  }

  /**
   * Boot-time tab restore only replays tab metadata: after a host restart the
   * sidecar's in-memory connection registry starts empty (credentials are
   * injected per connect via `connection/connect`), so a restored plugin
   * workbench/filesystem tab fails its first session/open with "Connection is
   * not active" until the user reopens the connection from the sidebar. Replay
   * the connect lifecycle for every distinct restored plugin connection —
   * fire-and-forget so an interactive password prompt or a slow sidecar spawn
   * never blocks startup; per-connection failures surface in the tab's own UI.
   */
  async function reconnectRestoredPluginTabs() {
    const connectionStore = useConnectionStore();
    const activeConnectionId = tabs.value.find((tab) => tab.id === activeTabId.value)?.connectionId;
    const orderedIds: string[] = [];
    for (const tab of tabs.value) {
      if (tab.mode !== "plugin-workbench" && tab.mode !== "plugin-filesystem") continue;
      if (!tab.connectionId || orderedIds.includes(tab.connectionId)) continue;
      if (tab.connectionId === activeConnectionId) orderedIds.unshift(tab.connectionId);
      else orderedIds.push(tab.connectionId);
    }
    for (const connectionId of orderedIds) {
      if (connectionStore.getConfig(connectionId)?.db_type !== "plugin") continue;
      try {
        // activate:false keeps the boot restore from overriding the last
        // active connection already chosen by restoreActiveConnectionContext().
        await connectionStore.ensureConnected(connectionId, { activate: false });
      } catch (error) {
        console.warn("[DBX][plugin-tab-restore:reconnect]", connectionId, error);
      }
    }
  }

  function applyTableStructureInitialTab(tab: QueryTab, initialTab?: TableInfoTab, initialTarget?: TableStructureEditorTarget) {
    const hasTarget = !!initialTarget?.name || initialTarget?.action === "create";
    if (!initialTab && !hasTarget) return;
    if (initialTab) tab.structureInitialTab = initialTab;
    tab.structureInitialTarget = hasTarget ? initialTarget : undefined;
    tab.structureInitialTabRequestId = (tab.structureInitialTabRequestId ?? 0) + 1;
  }

  function openTableStructure(connectionId: string, database: string, schema?: string, tableName?: string, initialTab?: TableInfoTab, initialTarget?: TableStructureEditorTarget, catalog?: string, tableType?: "table" | "view" | "materialized_view", exactIdentity = false) {
    const resolvedTableName = tableName || "";
    if (resolvedTableName) {
      const existing = tabs.value.find(
        (tab) =>
          tab.mode === "structure" && tab.connectionId === connectionId && tab.database === database && (tab.catalog || "") === (catalog || "") && (tab.schema || "") === (schema || "") && (tab.structureTableName || "") === resolvedTableName && (tab.structureExactIdentity === true) === exactIdentity,
      );
      if (existing) {
        applyTableStructureInitialTab(existing, initialTab, initialTarget);
        switchTab(existing.id);
        return existing.id;
      }
    }

    const title = resolvedTableName ? t("structureEditor.editTabTitle", { tableName: resolvedTableName }) : t("structureEditor.createTitle");
    const id = uuid();
    const tab: QueryTab = {
      id,
      title,
      connectionId,
      database,
      schema,
      catalog,
      sql: "",
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "structure",
      structureTableName: resolvedTableName,
      ...(exactIdentity ? { structureExactIdentity: true } : {}),
      structureTableType: tableType,
      structureInitialTab: initialTab,
      structureInitialTabRequestId: initialTab || initialTarget?.name || initialTarget?.action === "create" ? 1 : undefined,
      structureInitialTarget: initialTarget?.name || initialTarget?.action === "create" ? initialTarget : undefined,
    };
    return registerOpenTab(tab);
  }

  const defaultQuerySaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const defaultQuerySaves = new Map<string, Promise<void>>();

  function needsDefaultQuerySave(tab: QueryTab): boolean {
    return !!tab.isDefaultQuery && !!tab.savedSqlId && tab.originalSql !== undefined && tab.sql !== tab.originalSql;
  }

  function reportDefaultQuerySaveError(error: unknown) {
    useToast().toast(i18n.global.t("savedSql.saveFailed", { message: savedSqlErrorMessage(error, i18n.global.t) }), 8000);
  }

  function flushDefaultQuery(tab: QueryTab): Promise<void> {
    const timer = defaultQuerySaveTimers.get(tab.id);
    if (timer) clearTimeout(timer);
    defaultQuerySaveTimers.delete(tab.id);
    const pending = defaultQuerySaves.get(tab.id);
    if (pending) return pending;
    if (!needsDefaultQuerySave(tab)) return Promise.resolve();
    const save = (async () => {
      while (tabs.value.includes(tab) && needsDefaultQuerySave(tab)) {
        const fileId = tab.savedSqlId!;
        const sql = tab.sql;
        await useSavedSqlStore().saveDefaultQueryContent(fileId, sql);
        // Only acknowledge the snapshot actually saved, never newer edits.
        if (tab.savedSqlId !== fileId) return;
        tab.originalSql = sql;
      }
    })();
    defaultQuerySaves.set(tab.id, save);
    const cleanup = () => {
      if (defaultQuerySaves.get(tab.id) === save) defaultQuerySaves.delete(tab.id);
    };
    void save.then(cleanup, cleanup);
    return save;
  }

  async function flushDefaultQueries(ids?: readonly string[]): Promise<void> {
    await Promise.all(tabs.value.filter((tab) => tab.isDefaultQuery && (!ids || ids.includes(tab.id))).map(flushDefaultQuery));
  }

  // Watch content rather than only updateSql: formatting, history restoration
  // and clearing the editor can also replace a tab's document directly.
  watch(
    () => tabs.value.filter(needsDefaultQuerySave).map((tab) => ({ id: tab.id, sql: tab.sql })),
    (drafts) => {
      const ids = new Set(drafts.map((draft) => draft.id));
      for (const [id, timer] of defaultQuerySaveTimers) {
        if (!ids.has(id)) {
          clearTimeout(timer);
          defaultQuerySaveTimers.delete(id);
        }
      }
      for (const { id } of drafts) {
        const previous = defaultQuerySaveTimers.get(id);
        if (previous) clearTimeout(previous);
        defaultQuerySaveTimers.set(
          id,
          setTimeout(() => {
            defaultQuerySaveTimers.delete(id);
            const tab = tabs.value.find((item) => item.id === id);
            if (tab) void flushDefaultQuery(tab).catch(reportDefaultQuerySaveError);
          }, 500),
        );
      }
    },
    { deep: true },
  );
  onScopeDispose(() => {
    for (const timer of defaultQuerySaveTimers.values()) clearTimeout(timer);
    defaultQuerySaveTimers.clear();
  });

  function isTabDirty(tab: QueryTab): boolean {
    if (tab.typeManagementDraft && tab.typeManagementDraft.state !== "complete") return true;
    if (tab.mode === "structure") {
      // Legacy persisted structure drafts predate the dirty flag; treat them as dirty until the editor rehydrates them.
      return !!tab.structureDraft && tab.structureDraft.dirty !== false;
    }
    if (tab.mode !== "query") return false;
    if (tab.sqlTruncated) return true;
    if (!tab.externalSqlPath && !tab.sql.trim() && !(tab.savedSqlId && tab.originalSql !== undefined)) return false;
    const original = tab.originalSql;
    if (original === undefined) return !!tab.savedSqlId;
    return tab.sql !== original;
  }

  const hasDirtyTabs = computed(() => tabs.value.some((tab) => isTabDirty(tab)));
  // Dirtiness compares the full SQL text, so a render that calls isTabDirty() re-runs on every keystroke.
  // Joining the dirty ids into a string gives the set a stable identity: it only changes when some tab's
  // dirty state actually flips, which is all the tab strip needs to know while typing.
  const dirtyTabIdsKey = computed(() =>
    tabs.value
      .filter((tab) => isTabDirty(tab))
      .map((tab) => tab.id)
      .join("\n"),
  );
  const dirtyTabIds = computed(() => new Set(dirtyTabIdsKey.value ? dirtyTabIdsKey.value.split("\n") : []));
  const shouldConfirmUnsavedSqlClose = computed(() => useSettingsStore().editorSettings.confirmUnsavedSqlClose);
  const keepUnsavedTabsDraftsOnAppClose = computed(() => useSettingsStore().editorSettings.appCloseUnsavedTabsMode === "keep-drafts");
  const isConfirmingWindowClose = ref(false);
  const stagedWorkspaceDraftIds = shallowRef<ReadonlySet<string>>(new Set());
  const requiresAppCloseDraftPersist = computed(
    () => tabs.value.some((tab) => tab.isDefaultQuery || (tab.typeManagementDraft && tab.typeManagementDraft.state !== "complete")) || (shouldConfirmUnsavedSqlClose.value && keepUnsavedTabsDraftsOnAppClose.value && tabs.value.some((tab) => tab.mode === "query" && isTabDirty(tab))),
  );

  function shouldConfirmTabOnAppClose(tab: QueryTab): boolean {
    if (tab.typeManagementDraft && tab.typeManagementDraft.state !== "complete") return false;
    if (tab.isDefaultQuery) return false;
    if (!shouldConfirmTabClose(tab)) return false;
    return !keepUnsavedTabsDraftsOnAppClose.value || tab.mode !== "query";
  }

  function shouldConfirmTabOnWindowClose(tab: QueryTab): boolean {
    if (isTabDirty(tab)) return true;
    // A scratch query with SQL but no saved-SQL/file backing is still unsaved,
    // even if another flow has already refreshed its in-memory SQL baseline.
    return tab.mode === "query" && !tab.savedSqlId && !tab.externalSqlPath && !!tab.sql.trim();
  }

  function isTabUnsavedForWindowClose(tab: QueryTab): boolean {
    return shouldConfirmTabOnWindowClose(tab);
  }

  const hasUnsavedWindowTabs = computed(() => tabs.value.some((tab) => shouldConfirmTabOnWindowClose(tab)));

  const closeConfirmDirtyTabIds = computed(() => {
    if (isConfirmingAppClose.value) {
      const shouldConfirm = isConfirmingWindowClose.value ? shouldConfirmTabOnWindowClose : shouldConfirmTabOnAppClose;
      return tabs.value.filter((tab) => !stagedWorkspaceDraftIds.value.has(tab.id) && shouldConfirm(tab)).map((tab) => tab.id);
    }
    if (pendingBatchCloseTabIds.value) {
      return pendingBatchCloseTabIds.value
        .map((id) => tabs.value.find((tab) => tab.id === id))
        .filter((tab): tab is QueryTab => !!tab && shouldConfirmTabClose(tab))
        .map((tab) => tab.id);
    }
    const pendingTab = pendingCloseTabId.value ? tabs.value.find((tab) => tab.id === pendingCloseTabId.value) : undefined;
    return pendingTab && isTabDirty(pendingTab) ? [pendingTab.id] : [];
  });

  function showDirtyTabCloseConfirm(tab: QueryTab, context: CloseConfirmContext) {
    pendingCloseTabId.value = tab.id;
    closeConfirmContext.value = context;
    // Move focus through the atomic activate so the confirming dialog, the
    // shared result area, and the dirty tab's owner group stay coherent.
    if (!activateTab(tab.id)) {
      activeTabId.value = tab.id;
    }
    showCloseConfirm.value = true;
  }

  function recordTabSavedSql(tab: QueryTab, savedSql: string) {
    tab.originalSql = savedSql;
    if (tab.sql === savedSql) queueSqlDocumentBookmarks(tab);
  }

  function markTabClean(tab: QueryTab | undefined) {
    if (tab) recordTabSavedSql(tab, tab.sql);
  }

  function applyExternalSqlFileSnapshot(id: string, sql: string, version: NonNullable<QueryTab["externalSqlFileVersion"]>) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.externalSqlPath) return;
    setTabSql(tab, sql);
    tab.originalSql = sql;
    tab.externalSqlFileVersion = version;
    tab.externalSqlIgnoredFileVersion = undefined;
    tab.externalSqlFileMissing = undefined;
  }

  function markExternalSqlFileSaved(id: string, version: NonNullable<QueryTab["externalSqlFileVersion"]>) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.externalSqlPath) return;
    tab.originalSql = tab.sql;
    tab.externalSqlFileVersion = version;
    tab.externalSqlIgnoredFileVersion = undefined;
    tab.externalSqlFileMissing = undefined;
  }

  function updateExternalSqlFileVersion(id: string, version: NonNullable<QueryTab["externalSqlFileVersion"]>) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.externalSqlPath) return;
    tab.externalSqlFileVersion = version;
    tab.externalSqlIgnoredFileVersion = undefined;
    tab.externalSqlFileMissing = undefined;
  }

  function ignoreExternalSqlFileVersion(id: string, version: NonNullable<QueryTab["externalSqlFileVersion"]>) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.externalSqlPath) return;
    tab.externalSqlIgnoredFileVersion = version;
    tab.externalSqlFileMissing = undefined;
  }

  function acknowledgeExternalSqlFileMissing(id: string) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.externalSqlPath) return;
    tab.externalSqlFileMissing = true;
  }

  function relocateExternalSqlFilePath(previousPath: string, nextPath: string, version?: QueryTab["externalSqlFileVersion"]) {
    const previous = normalizeExternalSqlPath(previousPath);
    if (!previous) return;
    for (const tab of tabs.value) {
      if (tab.mode !== "query" || !tab.externalSqlPath || normalizeExternalSqlPath(tab.externalSqlPath) !== previous) continue;
      tab.externalSqlPath = nextPath;
      if (version) tab.externalSqlFileVersion = version;
      tab.externalSqlIgnoredFileVersion = undefined;
      tab.externalSqlFileMissing = undefined;
    }
    refreshExternalSqlFileTitles();
  }

  function relocateExternalSqlFolderPath(previousPath: string, nextPath: string) {
    const previous = normalizeExternalSqlPath(previousPath);
    const next = normalizeExternalSqlPath(nextPath);
    if (!previous || !next || previous === next) return;
    for (const tab of tabs.value) {
      if (tab.mode !== "query" || !tab.externalSqlPath) continue;
      const relocated = relocateExternalSqlPathWithinFolder(tab.externalSqlPath, previousPath, nextPath);
      if (relocated) tab.externalSqlPath = relocated;
    }
    refreshExternalSqlFileTitles();
  }

  function markExternalSqlFileMissingForPath(path: string) {
    const normalizedPath = normalizeExternalSqlPath(path);
    if (!normalizedPath) return;
    for (const tab of tabs.value) {
      if (tab.mode === "query" && tab.externalSqlPath && normalizeExternalSqlPath(tab.externalSqlPath) === normalizedPath) {
        tab.externalSqlFileMissing = true;
      }
    }
  }

  function markExternalSqlFolderMissingForPath(path: string) {
    const normalized = normalizeExternalSqlPath(path);
    if (!normalized) return;
    const prefix = `${normalized}/`;
    for (const tab of tabs.value) {
      if (tab.mode === "query" && tab.externalSqlPath) {
        const tabPath = normalizeExternalSqlPath(tab.externalSqlPath);
        if (tabPath === normalized || tabPath.startsWith(prefix)) tab.externalSqlFileMissing = true;
      }
    }
  }

  function persistSavedSqlEditorPosition(tab: QueryTab | undefined) {
    if (!tab?.savedSqlId || tab.mode !== "query") return;
    // A restored session tab may still be waiting for its SQL library file.
    if (!tab.sql && tab.originalSql === undefined) return;
    const pending = savedSqlEditorPositionTimers.get(tab.savedSqlId);
    if (!pending) return;
    clearTimeout(pending);
    savedSqlEditorPositionTimers.delete(tab.savedSqlId);
    return saveSavedSqlEditorPosition(
      createSavedSqlEditorPosition({
        savedSqlId: tab.savedSqlId,
        sql: tab.sql,
        selection: tab.editorSelection,
        viewport: tab.editorViewport,
        folds: tab.editorFolds,
      }),
    );
  }

  async function flushEditorState(id: string): Promise<void> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab) return;
    await Promise.all([persistSavedSqlEditorPosition(tab), flushPendingPersist()]);
  }

  function queueSavedSqlEditorPositionPersist(tab: QueryTab | undefined) {
    if (!tab?.savedSqlId || tab.mode !== "query") return;
    const pending = savedSqlEditorPositionTimers.get(tab.savedSqlId);
    if (pending) clearTimeout(pending);
    const tabId = tab.id;
    const savedSqlId = tab.savedSqlId;
    const timer = setTimeout(() => {
      const current = tabs.value.find((item) => item.id === tabId);
      if (current?.savedSqlId === savedSqlId) persistSavedSqlEditorPosition(current);
      savedSqlEditorPositionTimers.delete(savedSqlId);
    }, SAVED_SQL_EDITOR_POSITION_PERSIST_DELAY_MS);
    savedSqlEditorPositionTimers.set(savedSqlId, timer);
  }

  function discardTabChanges(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab) return false;
    if (tab.mode === "structure") {
      tab.structureDraft = undefined;
      return true;
    }
    if (tab.mode !== "query") return false;
    if (tab.originalSql !== undefined) {
      setTabSql(tab, tab.originalSql);
      return true;
    }
    if (tab.savedSqlId) {
      setTabSql(tab, "");
      return true;
    }
    setTabSql(tab, "");
    tab.originalSql = "";
    return true;
  }

  function discardScratchTabForWindowClose(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    // Unlike app close, a detached workspace is destroyed after confirmation.
    // Its unbacked scratch SQL must be cleared too; restoring its original SQL
    // would make it look unsaved again and reopen the same confirmation loop.
    if (tab?.mode === "query" && !tab.savedSqlId && !tab.externalSqlPath && !tab.objectSource) {
      setTabSql(tab, "");
      tab.originalSql = "";
    }
  }

  function finishPendingBatchClose() {
    const finalActiveTabId = pendingBatchCloseFinalActiveTabId.value;
    const onComplete = pendingBatchCloseComplete;
    pendingBatchCloseTabIds.value = null;
    batchRoutineClosePlan = [];
    batchDebugCloseConsent = undefined;
    pendingBatchCloseFinalActiveTabId.value = undefined;
    pendingBatchCloseComplete = null;
    if (finalActiveTabId !== undefined) {
      commitBatchCloseActiveTab(finalActiveTabId);
    }
    return onComplete;
  }

  /**
   * Applies a batch close's chosen active tab while keeping the group
   * invariants: the surviving tab becomes its owner group's active tab and the
   * focused group. Falls back to the focused group when the choice no longer
   * exists.
   */
  function commitBatchCloseActiveTab(finalActiveTabId: string | null) {
    if (finalActiveTabId && tabs.value.some((tab) => tab.id === finalActiveTabId)) {
      if (!activateTab(finalActiveTabId)) {
        syncActiveTabFromFocusedGroup();
      }
      return;
    }
    syncActiveTabFromFocusedGroup();
  }

  function continuePendingBatchClose() {
    const pendingIds = pendingBatchCloseTabIds.value;
    if (!pendingIds) return;

    const remainingIds = pendingIds.filter((id) => tabs.value.some((tab) => tab.id === id));
    pendingBatchCloseTabIds.value = remainingIds;
    if (remainingIds.length === 0) {
      finishPendingBatchClose()?.();
      return;
    }

    const debugTab = remainingIds.map((id) => tabs.value.find((tab) => tab.id === id)).find((tab) => tab?.mode === "pl-debug");
    if (debugTab) {
      const consent = confirmPlDebugClose(debugTab, batchDebugCloseConsent);
      if (!consent) {
        cancelClosePendingTab();
        return;
      }
      batchDebugCloseConsent = consent;
    }

    if (
      remainingIds.some((id) => {
        const tab = tabs.value.find((item) => item.id === id);
        return tab && (needsDefaultQuerySave(tab) || defaultQuerySaves.has(id));
      })
    ) {
      void flushDefaultQueries(remainingIds)
        .then(() => continuePendingBatchClose())
        .catch((error) => {
          cancelClosePendingTab();
          reportDefaultQuerySaveError(error);
        });
      return;
    }

    const dirtyTab = remainingIds.map((id) => tabs.value.find((tab) => tab.id === id)).find((tab): tab is QueryTab => !!tab && shouldConfirmTabClose(tab));
    if (dirtyTab) {
      // Batch close must pause before dropping dirty tabs so the shared save/discard dialog protects every editable surface.
      showDirtyTabCloseConfirm(dirtyTab, "batch");
      return;
    }

    const routineTab = remainingIds.map((id) => tabs.value.find((tab) => tab.id === id)).find((tab) => tab && hasRoutineWorkspace(tab));
    if (routineTab) {
      const intent = batchRoutineClosePlan.find((entry) => entry.tab === routineTab);
      if (!intent) {
        cancelClosePendingTab();
        activateTab(routineTab.id);
        useToast().toast(t("routineExecution.transactionBusy"), 5000);
      } else {
        const isCurrent = () => batchRoutineClosePlan.includes(intent) && pendingBatchCloseTabIds.value?.includes(routineTab.id) === true;
        void settleRoutineClosePlan([intent], isCurrent, false).then((settled) => {
          if (!settled && isCurrent()) cancelClosePendingTab();
        });
      }
      return;
    }
    if (debugTab && waitForPlDebugRelease(debugTab, continuePendingBatchClose)) return;

    const debugConsent = batchDebugCloseConsent;
    const onComplete = finishPendingBatchClose();
    for (const id of remainingIds) closeTab(id, { force: true, debugConsent: id === debugTab?.id ? debugConsent : undefined });
    if (!debugTab || !tabs.value.includes(debugTab)) onComplete?.();
  }

  function hasRoutineWorkspace(tab: QueryTab) {
    return tab.mode === "pl-routine" && !!useRoutineExecutionStore().workspaces[tab.id];
  }

  function hasRoutineWorkspaces() {
    return tabs.value.some(hasRoutineWorkspace);
  }

  function captureRoutineWorkspaceClose(source: readonly QueryTab[] = tabs.value): readonly RoutineCloseIntent[] {
    const routine = useRoutineExecutionStore();
    return Object.freeze(
      source.filter(hasRoutineWorkspace).flatMap((tab) => {
        const intent = routine.captureClose(tab.id);
        return intent ? [intent] : [];
      }),
    );
  }

  async function settleRoutineClosePlan(plan: readonly RoutineCloseIntent[], isCurrent: () => boolean, skipHistory: boolean): Promise<boolean> {
    const routine = useRoutineExecutionStore();
    for (const intent of plan) {
      if (!isCurrent()) return false;
      const tab = intent.tab;
      if (!tab || !tabs.value.includes(tab)) continue;
      const ownsClose = () => isCurrent() && tabs.value.includes(tab);
      const settled = await routine.close(tab.id, intent, ownsClose, () => closeTab(tab.id, { force: true, skipHistory }));
      if (!isCurrent()) return false;
      if (!settled || routine.workspaces[tab.id]) {
        if (ownsClose()) {
          activateTab(tab.id);
          useToast().toast(t("routineExecution.transactionBusy"), 5000);
        }
        return false;
      }
    }
    return true;
  }

  async function settleRoutineWorkspaceClose(isCurrent: () => boolean, plan = captureRoutineWorkspaceClose()): Promise<boolean> {
    return (await settleRoutineClosePlan(plan, isCurrent, true)) && isCurrent() && !hasRoutineWorkspaces();
  }

  function waitForRoutineRelease(tab: QueryTab, onReleased: () => void): boolean {
    if (tab.mode !== "pl-routine") return false;
    const routine = useRoutineExecutionStore();
    const intent = routine.captureClose(tab.id);
    if (!intent) return false;
    if (routine.isClosing(tab.id)) return true;
    const ownsClose = () => tabs.value.includes(tab);
    void routine.close(tab.id, intent, ownsClose, onReleased).then((released) => {
      if (!released && ownsClose()) {
        cancelClosePendingTab();
        activateTab(tab.id);
        useToast().toast(t("routineExecution.transactionBusy"), 5000);
      }
    });
    return true;
  }

  type PlDebugCloseConsent = { tab: QueryTab; stillCurrent: () => boolean };

  function confirmPlDebugClose(tab: QueryTab, previous?: PlDebugCloseConsent): PlDebugCloseConsent | null {
    if (previous) return previous.tab === tab && previous.stillCurrent() ? previous : null;
    const debug = usePlDebugStore();
    const workspace = debug.workspaceTarget;
    const source = workspace?.source;
    const dirty = debug.workspaceSourceDirty;
    const owner = debug.clientSessionId;
    const revision = debug.workspaceIntentRevision;
    const stillCurrent = () => {
      if (!tabs.value.includes(tab) || debug.clientSessionId !== owner || debug.workspaceIntentRevision !== revision) return false;
      if (!dirty) return !debug.workspaceSourceDirty;
      return debug.workspaceTarget === workspace && workspace?.source === source;
    };
    if (dirty && !window.confirm(t("oracleTrigger.discardSourceConfirm"))) return null;
    return stillCurrent() ? { tab, stillCurrent } : null;
  }

  let debugTabRelease: Promise<void> | null = null;
  function waitForPlDebugRelease(tab: QueryTab, onReleased: () => void): boolean {
    if (tab.mode !== "pl-debug") return false;
    const debug = usePlDebugStore();
    if (debug.compilationBusy || debug.compilationUnresolved || (!debug.sessionRef && !debug.pendingStart && !debug.pendingClose && debug.workspaceProtected)) {
      useToast().toast(t("plDebug.operation.unconfirmed"), 5000);
      return true;
    }
    if (!debug.sessionRef && !debug.pendingStart && !debug.pendingClose) return false;
    if (debug.publicSnapshot?.releaseState === "released" && debug.publicSnapshot.runtimeExited && !debug.recoveryRequired && !debug.pendingStart && !debug.pendingClose) {
      if (debug.workspaceProtected) {
        useToast().toast(t("plDebug.operation.unconfirmed"), 5000);
        return true;
      }
      return false;
    }
    if (!debugTabRelease) {
      debugTabRelease = debug
        .close()
        .then(() => {
          if (debug.recoveryRequired || debug.publicSnapshot?.releaseState !== "released" || !debug.publicSnapshot.runtimeExited) throw new Error(debug.error || "The original debugger has not confirmed resource release");
        })
        .finally(() => {
          debugTabRelease = null;
        });
    }
    void debugTabRelease.then(onReleased).catch((error) => {
      cancelClosePendingTab();
      activateTab(tab.id);
      useToast().toast(String(error), 5000);
    });
    return true;
  }

  function beginBatchClose(ids: string[], finalActiveTabId?: string | null, onComplete?: () => void) {
    const uniqueIds = [...new Set(ids)].filter((id) => tabs.value.some((tab) => tab.id === id));
    if (uniqueIds.length === 0) {
      onComplete?.();
      return;
    }
    // Live routine workspaces settle their captured transaction in the routine close plan.
    const otherTabs = tabs.value.filter((tab) => uniqueIds.includes(tab.id) && !hasRoutineWorkspace(tab));
    if (otherTabs.some((tab) => manualTransactionRequiresSettlement(tab))) {
      void settleManualTransactions(otherTabs).then((allowed) => {
        if (allowed) beginBatchClose(uniqueIds, finalActiveTabId, onComplete);
      });
      return;
    }

    const existingIds = pendingBatchCloseTabIds.value;
    const addedTabs = tabs.value.filter((tab) => uniqueIds.includes(tab.id) && !existingIds?.includes(tab.id));
    const addedIntents = captureRoutineWorkspaceClose(addedTabs);
    batchRoutineClosePlan = Object.freeze(existingIds ? [...batchRoutineClosePlan, ...addedIntents] : [...addedIntents]);
    if (existingIds) {
      // Sidebar bulk disconnects settle independently, so later scopes must join the open dialog instead of replacing it.
      const combinedIds = [...new Set([...existingIds, ...uniqueIds])];
      const preferredFinalActiveTabId = finalActiveTabId !== undefined ? finalActiveTabId : pendingBatchCloseFinalActiveTabId.value;
      pendingBatchCloseTabIds.value = combinedIds;
      pendingBatchCloseFinalActiveTabId.value = preferredFinalActiveTabId && combinedIds.includes(preferredFinalActiveTabId) ? activeTabAfterClosing(combinedIds, preferredFinalActiveTabId) : preferredFinalActiveTabId;
      if (onComplete) {
        const previousComplete = pendingBatchCloseComplete;
        pendingBatchCloseComplete = previousComplete
          ? () => {
              try {
                previousComplete();
              } finally {
                onComplete();
              }
            }
          : onComplete;
      }
    } else {
      batchDebugCloseConsent = undefined;
      pendingBatchCloseTabIds.value = uniqueIds;
      pendingBatchCloseFinalActiveTabId.value = finalActiveTabId;
      pendingBatchCloseComplete = onComplete ?? null;
    }
    continuePendingBatchClose();
  }

  function resumePendingBatchCloseAfter(id: string) {
    const pendingIds = pendingBatchCloseTabIds.value;
    if (!pendingIds?.includes(id)) return;
    pendingBatchCloseTabIds.value = pendingIds.filter((pendingId) => pendingId !== id);
    continuePendingBatchClose();
  }

  const pluginReleaseInFlight = new Set<string>();
  /**
   * Closing the last plugin tab only releases a connection explicitly owned by
   * the plugin that closed it. Workbench/filesystem tabs can borrow a Host-owned
   * connection, so a connectionId reference alone is never enough to disconnect.
   * Fire-and-forget; concurrent releases for the same connection coalesce, and
   * a reopen racing the release wins.
   */
  /**
   * #193b — display titles of plugin surfaces bound to the connection, exposed
   * to plugins via host.listConnections(workbenchTitles). Dock terminal
   * entries come first (the user-renamable terminals a batch-send panel should
   * follow), then workbench tabs.
   */
  function pluginWorkbenchTitles(connectionId: string): string[] {
    return pluginWorkbenchTitlesForConnection(tabs.value, usePluginBottomDock().entries.value, connectionId);
  }

  function releasePluginConnectionsAfterClose(closedTabs: ReadonlyArray<QueryTab>) {
    const closedPluginTabsByConnection = new Map<string, Set<string>>();
    for (const tab of closedTabs) {
      if (tab.mode !== "plugin-workbench" && tab.mode !== "plugin-filesystem") continue;
      const connectionId = pluginTabConnectionId(tab);
      const pluginId = pluginTabPluginId(tab);
      if (!connectionId || !pluginId) continue;
      const pluginIds = closedPluginTabsByConnection.get(connectionId) ?? new Set<string>();
      pluginIds.add(pluginId);
      closedPluginTabsByConnection.set(connectionId, pluginIds);
    }

    for (const [connectionId, closedPluginIds] of closedPluginTabsByConnection) {
      if (pluginReleaseInFlight.has(connectionId)) continue;
      pluginReleaseInFlight.add(connectionId);
      void (async () => {
        try {
          // Yield one microtask so a same-tick reopen registers its
          // replacement plugin tab before we tear the connection down.
          await Promise.resolve();
          // #193: dock terminal entries live outside `tabs` — closing the last
          // tab while a dock terminal still holds the connection must not tear
          // it down under the surviving terminals. Floating windows (surface
          // "window", reserved) have no synchronous registry yet and remain a
          // known blind spot on this path.
          if (anySurfaceReferencesPluginConnection(tabs.value, usePluginBottomDock().entries.value, connectionId)) return;
          const connectionStore = useConnectionStore();
          const config = connectionStore.getConfig(connectionId);
          // A connection reference is not ownership: only a plugin-backed
          // connection closed by its owning plugin may be auto-released.
          if (config?.db_type !== "plugin" || !config.plugin_id || !closedPluginIds.has(config.plugin_id)) return;
          // A user-initiated disconnect that closed these tabs already owns
          // the teardown — don't stack a second one on top of it.
          if (connectionStore.hasDisconnectInFlight(connectionId)) return;
          // 系统侧释放（页签关闭触发的回收）不算用户关闭：写标记会让用户重新打开
          // 这个插件页签时连不上。
          await connectionStore.disconnect(connectionId, { markClosedByUser: false });
        } catch (error) {
          console.warn("[DBX][plugin-tab-close:disconnect]", connectionId, error);
        } finally {
          pluginReleaseInFlight.delete(connectionId);
        }
      })();
    }
  }

  function closeTab(id: string, { force = false, skipHistory = false, discardDraft = false, debugConsent }: { force?: boolean; skipHistory?: boolean; discardDraft?: boolean; debugConsent?: PlDebugCloseConsent } = {}) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    if (tab.typeManagementDraft?.state === "running") {
      useToast().toast(t("objects.typeManagementRunningClose"), 5000);
      return;
    }
    if (waitForRoutineRelease(tab, () => closeTab(id, { force, skipHistory, discardDraft }))) return;
    if (tab.mode === "pl-debug") {
      const consent = confirmPlDebugClose(tab, debugConsent);
      if (!consent) return;
      debugConsent = consent;
      if (waitForPlDebugRelease(tab, () => closeTab(id, { force, skipHistory, discardDraft, debugConsent: consent }))) return;
    }
    if (needsDefaultQuerySave(tab) || (tab.isDefaultQuery && defaultQuerySaves.has(id))) {
      void flushDefaultQuery(tab)
        .then(() => closeTab(id, { force, skipHistory, discardDraft, debugConsent }))
        .catch(reportDefaultQuerySaveError);
      return;
    }
    if (!force && shouldConfirmTabClose(tab)) {
      showDirtyTabCloseConfirm(tab, "tab");
      return;
    }
    if (manualTransactionRequiresSettlement(tab)) {
      void settleManualTransactions([tab]).then((allowed) => {
        if (allowed && tabs.value.includes(tab)) closeTab(id, { force, skipHistory, discardDraft });
        else if (!allowed && pendingBatchCloseTabIds.value?.includes(id)) cancelClosePendingTab();
      });
      return;
    }
    const idx = tabs.value.findIndex((t) => t.id === id);
    if (idx < 0) return;
    if (tab.mode === "pl-debug" && usePlDebugStore().workspaceTarget) {
      usePlDebugStore().reset();
    }
    queueSqlDocumentBookmarks(tabs.value[idx]);
    persistSavedSqlEditorPosition(tabs.value[idx]);
    if (tab.mode === "sqlserver-trace") void disposeSqlServerActivityTrace(tab.id);
    clearDataGridPendingSnapshotsForTab(id);
    beginClosingDataGridViewSnapshotsForTab(id);
    beginClosingBrowserState(id);
    clearDataGridStructuredFilterStatesForTab(id);
    clearDataGridSearchStatesForTab(id);
    if (tabs.value[idx].txnSessionId) void rollbackTransaction(id, true);
    if (tabs.value[idx].isExecuting) void cancelTabExecution(id);
    if (tabs.value[idx].isExplaining) void cancelTabExplain(id);
    if (tab.mode !== "pl-debug") {
      void closeResultSession(tabs.value[idx]);
      void closeClientConnectionSession(tabs.value[idx]);
    }
    clearResultRunSnapshots(tabs.value[idx]);
    void deleteTabResultSnapshot(tabResultCacheKey(id));
    releaseTabResultObjectPayloads(tabs.value[idx]);
    clearResultRuns(tabs.value[idx]);
    clearResultPayload(tabs.value[idx]);
    const owner = groupForTab(id);
    const ownerIndexInGroup = owner ? owner.tabIds.indexOf(id) : -1;
    const wasOwnerActive = owner?.activeTabId === id;
    const wasGlobalActive = activeTabId.value === id;

    if (!skipHistory) {
      recordClosedTabHistory(tabs.value[idx], owner?.id, ownerIndexInGroup >= 0 ? ownerIndexInGroup : undefined, discardDraft);
    }

    tabs.value.splice(idx, 1);
    releasePluginConnectionsAfterClose([tab]);
    if (tab.externalSqlPath) refreshExternalSqlFileTitles();

    if (owner) {
      owner.tabIds = owner.tabIds.filter((tabId) => tabId !== id);
      if (wasOwnerActive) {
        const groupHistory = activeTabHistory.value.filter((tabId) => tabId !== id && owner.tabIds.includes(tabId));
        owner.activeTabId = groupHistory[groupHistory.length - 1] ?? owner.tabIds[Math.min(ownerIndexInGroup, owner.tabIds.length - 1)] ?? null;
      }
      if (owner.tabIds.length === 0 && groups.value.length > 1) {
        const removedIndex = groups.value.findIndex((group) => group.id === owner.id);
        groups.value.splice(removedIndex, 1);
        if (focusedGroupId.value === owner.id) {
          focusedGroupId.value = groups.value[0]?.id ?? "main";
        }
        repairGroupSizes();
      }
    }

    if (wasGlobalActive) {
      const nextGroup = focusedGroup();
      activeTabId.value = nextGroup?.activeTabId ?? null;
    }
    if (force) resumePendingBatchCloseAfter(id);
  }

  function shouldConfirmTabClose(tab: QueryTab): boolean {
    if (tab.typeManagementDraft && tab.typeManagementDraft.state !== "complete") return true;
    if (tab.isDefaultQuery) return false;
    if (tab.mode === "structure") return isTabDirty(tab);
    return shouldConfirmUnsavedSqlClose.value && isTabDirty(tab);
  }

  function forceClosePendingTab() {
    const id = pendingCloseTabId.value;
    const confirmingAppClose = isConfirmingAppClose.value;
    const confirmingWindowClose = isConfirmingWindowClose.value;
    pendingCloseTabId.value = null;
    showCloseConfirm.value = false;
    closeConfirmContext.value = "tab";
    if (confirmingAppClose) {
      if (id) {
        discardTabChanges(id);
        if (confirmingWindowClose) discardScratchTabForWindowClose(id);
      }
      isConfirmingAppClose.value = false;
      isConfirmingWindowClose.value = false;
      return;
    }
    if (id) closeTab(id, { force: true, discardDraft: true });
  }

  function forceCloseAllPendingTabs() {
    const dirtyIds = closeConfirmDirtyTabIds.value;
    const pendingId = pendingCloseTabId.value;
    const batchIds = pendingBatchCloseTabIds.value?.filter((id) => tabs.value.some((tab) => tab.id === id)) ?? null;
    const confirmingAppClose = isConfirmingAppClose.value;
    const confirmingWindowClose = isConfirmingWindowClose.value;

    pendingCloseTabId.value = null;
    showCloseConfirm.value = false;
    if (!batchIds || confirmingAppClose) {
      pendingBatchCloseTabIds.value = null;
      batchRoutineClosePlan = [];
      pendingBatchCloseFinalActiveTabId.value = undefined;
      pendingBatchCloseComplete = null;
    }
    isConfirmingAppClose.value = false;
    isConfirmingWindowClose.value = false;
    closeConfirmContext.value = "tab";

    for (const id of dirtyIds) {
      discardTabChanges(id);
      if (confirmingWindowClose) discardScratchTabForWindowClose(id);
    }
    if (confirmingAppClose) return;

    if (batchIds) continuePendingBatchClose();
    else if (pendingId) closeTab(pendingId, { force: true });
  }

  function cancelClosePendingTab() {
    pendingCloseTabId.value = null;
    showCloseConfirm.value = false;
    pendingBatchCloseTabIds.value = null;
    batchRoutineClosePlan = [];
    batchDebugCloseConsent = undefined;
    pendingBatchCloseFinalActiveTabId.value = undefined;
    pendingBatchCloseComplete = null;
    isConfirmingAppClose.value = false;
    isConfirmingWindowClose.value = false;
    closeConfirmContext.value = "tab";
  }

  function saveAndClosePendingTab() {
    const id = pendingCloseTabId.value;
    pendingCloseTabId.value = null;
    showCloseConfirm.value = false;
    isConfirmingAppClose.value = false;
    isConfirmingWindowClose.value = false;
    closeConfirmContext.value = "tab";
    if (id) return id;
    return null;
  }

  function suspendCloseConfirm() {
    showCloseConfirm.value = false;
  }

  function stageWorkspaceDraftDiscard(all: boolean): WorkspaceDraftDiscard | undefined {
    if (!isConfirmingAppClose.value) return;
    const windowClose = isConfirmingWindowClose.value;
    const ids = new Set(all ? closeConfirmDirtyTabIds.value : [pendingCloseTabId.value]);
    const drafts = tabs.value
      .filter((tab) => ids.has(tab.id))
      .map((tab) => ({
        tab,
        sql: tab.sql,
        originalSql: tab.originalSql,
        structureDraft: tab.structureDraft,
        bookmarks: tab.editorBookmarks,
        bookmarkDocument: tab.editorBookmarksDocument,
      }));
    cancelClosePendingTab();
    function apply() {
      if (drafts.some(({ tab, sql, originalSql, structureDraft }) => !tabs.value.includes(tab) || tab.sql !== sql || tab.originalSql !== originalSql || tab.structureDraft !== structureDraft)) {
        throw new Error(t("editor.unsavedChangesTitle"));
      }
      for (const { tab } of drafts) {
        discardTabChanges(tab.id);
        if (windowClose) discardScratchTabForWindowClose(tab.id);
      }
      return () => {
        for (const { tab, sql, originalSql, structureDraft, bookmarks, bookmarkDocument } of drafts) {
          if (!tabs.value.includes(tab)) continue;
          if (tab.mode === "query") {
            tab.editorBookmarks = bookmarks;
            tab.editorBookmarksDocument = bookmarkDocument;
            setTabSql(tab, sql, "editor");
            tab.originalSql = originalSql;
          } else if (tab.mode === "structure") {
            tab.structureDraft = structureDraft;
          }
        }
      };
    }
    return { tabIds: drafts.map(({ tab }) => tab.id), apply };
  }

  function resumeCloseConfirm() {
    const dirtyId = closeConfirmDirtyTabIds.value[0];
    const dirtyTab = dirtyId ? tabs.value.find((tab) => tab.id === dirtyId) : undefined;
    if (!dirtyTab) return false;
    pendingCloseTabId.value = dirtyTab.id;
    activateTab(dirtyTab.id);
    showCloseConfirm.value = true;
    return true;
  }

  function completePendingCloseAfterSaveAll() {
    const pendingId = pendingCloseTabId.value;
    const batchIds = pendingBatchCloseTabIds.value?.filter((id) => tabs.value.some((tab) => tab.id === id)) ?? null;
    const confirmingAppClose = isConfirmingAppClose.value;

    pendingCloseTabId.value = null;
    showCloseConfirm.value = false;
    if (!batchIds || confirmingAppClose) {
      pendingBatchCloseTabIds.value = null;
      batchRoutineClosePlan = [];
      pendingBatchCloseFinalActiveTabId.value = undefined;
      pendingBatchCloseComplete = null;
    }
    isConfirmingAppClose.value = false;
    isConfirmingWindowClose.value = false;
    closeConfirmContext.value = "tab";

    if (confirmingAppClose) return "app" as const;

    if (batchIds) continuePendingBatchClose();
    else if (pendingId) closeTab(pendingId, { force: true });
    return "tabs" as const;
  }

  function closeOtherTabs(id: string) {
    if (!tabs.value.some((tab) => tab.id === id)) return;
    beginBatchClose(
      tabs.value.filter((tab) => tab.id !== id).map((tab) => tab.id),
      id,
    );
  }

  function closeOtherTabsInGroup(groupId: string, id: string) {
    const group = findGroup(groupId);
    const target = tabs.value.find((tab) => tab.id === id);
    if (!group || !target) return;
    const ids = group.tabIds.filter((tabId) => {
      const tab = tabs.value.find((item) => item.id === tabId);
      return tab && tabId !== id && Boolean(tab.pinned) === Boolean(target.pinned);
    });
    beginBatchClose(ids, id);
  }

  function closeAllTabsInGroup(groupId: string, id: string) {
    const group = findGroup(groupId);
    const target = tabs.value.find((tab) => tab.id === id);
    if (!group || !target) return;
    const ids = group.tabIds.filter((tabId) => {
      const tab = tabs.value.find((item) => item.id === tabId);
      return tab && Boolean(tab.pinned) === Boolean(target.pinned);
    });
    if (ids.length === 0) return;
    const finalActiveTabId = group.activeTabId && !ids.includes(group.activeTabId) ? group.activeTabId : id;
    beginBatchClose(ids, finalActiveTabId);
  }

  function closeTabsByIds(ids: Iterable<string>, finalActiveTabId?: string | null, onComplete?: () => void) {
    beginBatchClose([...ids], finalActiveTabId, onComplete);
  }

  function closeRightTabs(id: string, onComplete?: () => void) {
    const target = tabs.value.find((tab) => tab.id === id);
    if (!target) return;

    const groupedTabs = tabs.value.filter((tab) => Boolean(tab.pinned) === Boolean(target.pinned));
    const targetIndex = groupedTabs.findIndex((tab) => tab.id === id);
    const ids = groupedTabs.slice(targetIndex + 1).map((tab) => tab.id);
    if (ids.length === 0) {
      onComplete?.();
      return;
    }

    const finalActiveTabId = activeTabId.value && !ids.includes(activeTabId.value) ? activeTabId.value : id;
    closeTabsByIds(ids, finalActiveTabId, onComplete);
  }

  function finalActiveTabAfterClosing(ids: string[]) {
    const closingIds = new Set(ids);
    const activeTab = activeTabId.value ? tabs.value.find((tab) => tab.id === activeTabId.value) : undefined;
    if (activeTab && !closingIds.has(activeTab.id)) return activeTab.id;
    return tabs.value.find((tab) => !closingIds.has(tab.id))?.id ?? null;
  }

  function activeTabAfterClosing(ids: string[], preferredActiveTabId = activeTabId.value) {
    const closingIds = new Set(ids);
    if (preferredActiveTabId && !closingIds.has(preferredActiveTabId) && tabs.value.some((tab) => tab.id === preferredActiveTabId)) {
      return preferredActiveTabId;
    }
    const preferredIndex = preferredActiveTabId ? tabs.value.findIndex((tab) => tab.id === preferredActiveTabId) : -1;
    const remainingTabs = tabs.value.filter((tab) => !closingIds.has(tab.id));
    if (preferredIndex < 0) return remainingTabs[0]?.id ?? null;
    return remainingTabs[Math.min(preferredIndex, remainingTabs.length - 1)]?.id ?? null;
  }

  function closeOtherRegularTabs(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.pinned) return;
    beginBatchClose(
      tabs.value.filter((item) => !item.pinned && item.id !== id).map((item) => item.id),
      id,
    );
  }

  function closeRegularTabs() {
    const ids = tabs.value.filter((tab) => !tab.pinned).map((tab) => tab.id);
    beginBatchClose(ids, finalActiveTabAfterClosing(ids));
  }

  function closeOtherFixedTabs(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || !tab.pinned) return;
    beginBatchClose(
      tabs.value.filter((item) => item.pinned && item.id !== id).map((item) => item.id),
      id,
    );
  }

  function closeFixedTabs() {
    const ids = tabs.value.filter((tab) => tab.pinned).map((tab) => tab.id);
    beginBatchClose(ids, finalActiveTabAfterClosing(ids));
  }

  function closeAllTabs() {
    beginBatchClose(
      tabs.value.map((tab) => tab.id),
      null,
    );
  }

  function requestAppCloseConfirmation(excludeTabs: ReadonlySet<string> = new Set()) {
    isConfirmingWindowClose.value = false;
    stagedWorkspaceDraftIds.value = excludeTabs;
    const dirtyTab = tabs.value.find((tab) => !excludeTabs.has(tab.id) && shouldConfirmTabOnAppClose(tab));
    if (!dirtyTab) return false;
    isConfirmingAppClose.value = true;
    showDirtyTabCloseConfirm(dirtyTab, "app");
    return true;
  }

  function requestWindowCloseConfirmation(excludeTabs: ReadonlySet<string> = new Set()) {
    stagedWorkspaceDraftIds.value = excludeTabs;
    const dirtyTab = tabs.value.find((tab) => !excludeTabs.has(tab.id) && shouldConfirmTabOnWindowClose(tab));
    if (!dirtyTab) return false;
    isConfirmingAppClose.value = true;
    isConfirmingWindowClose.value = true;
    showDirtyTabCloseConfirm(dirtyTab, "app");
    return true;
  }

  function duplicateTab(id: string) {
    const idx = tabs.value.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const original = tabs.value[idx];
    if (original.mode === "pl-debug") {
      switchTab(id);
      return;
    }
    const newId = uuid();
    const newTab: QueryTab = {
      id: newId,
      title: original.title,
      customTitle: original.customTitle,
      connectionId: original.connectionId,
      database: original.database,
      schema: original.schema,
      schemaQualifiesSql: original.schemaQualifiesSql,
      catalog: original.catalog,
      sql: original.sql,
      originalSql: "",
      savedSqlId: undefined,
      externalSqlPath: undefined,
      externalSqlEncoding: undefined,
      lastExecutedSql: undefined,
      resultBaseSql: original.resultBaseSql,
      resultSqlRecovery: original.resultSqlRecovery?.resultBaseSql !== undefined ? { resultBaseSql: original.resultSqlRecovery.resultBaseSql } : undefined,
      resultSortedSql: undefined,
      resultSortColumn: original.mode === "data" && original.resultSortMode === "database" ? original.resultSortColumn : undefined,
      resultSortColumnIndex: original.mode === "data" && original.resultSortMode === "database" ? original.resultSortColumnIndex : undefined,
      resultSortDirection: original.mode === "data" && original.resultSortMode === "database" ? original.resultSortDirection : undefined,
      resultSortMode: original.mode === "data" && original.resultSortMode === "database" ? original.resultSortMode : undefined,
      resultLocalSortOriginalRows: undefined,
      resultLocalSortOriginalLargeValueCells: undefined,
      resultLocalSortOriginalRawKeyCells: undefined,
      resultLocalSortOriginalMongoDocuments: undefined,
      resultLocalSortOriginalMongoCopyDocuments: undefined,
      orderByInput: original.mode === "data" ? original.orderByInput : undefined,
      structuredOrderByInput: original.mode === "data" ? original.structuredOrderByInput : undefined,
      resultPageSql: undefined,
      resultPageLimit: original.mode === "data" ? original.resultPageLimit : undefined,
      resultPageOffset: original.mode === "data" ? original.resultPageOffset : undefined,
      resultExecutedPageLimit: undefined,
      resultExecutedPageOffset: undefined,
      resultCountSql: undefined,
      resultTotalRowCount: undefined,
      resultTotalRowCountLoading: undefined,
      resultSessionId: undefined,
      resultClientSessionId: undefined,
      resultAccessedAt: undefined,
      resultCacheKey: undefined,
      resultCacheState: undefined,
      pinned: false,
      result: undefined,
      results: undefined,
      activeResultIndex: undefined,
      explainPlan: undefined,
      explainError: undefined,
      explainSql: undefined,
      lastExplainedSql: undefined,
      isExecuting: false,
      isCancelling: false,
      queryExecutionStartedAt: undefined,
      editorViewport: undefined,
      editorSelection: undefined,
      editorFolds: undefined,
      executionId: undefined,
      executingResultRunId: undefined,
      isExplaining: false,
      explainExecutionId: undefined,
      mode: original.mode,
      mqTenant: original.mqTenant,
      mqInitialTab: original.mqInitialTab,
      nacosNamespace: original.nacosNamespace,
      nacosNamespaceName: original.nacosNamespaceName,
      structureTableName: original.structureTableName,
      structureExactIdentity: original.structureExactIdentity,
      structureTableType: original.structureTableType,
      structureDraft: original.structureDraft ? cloneTabDraft(original.structureDraft) : undefined,
      objectBrowser: original.objectBrowser ? { ...original.objectBrowser } : undefined,
      objectSource: original.objectSource ? { ...original.objectSource } : undefined,
      sourceView: original.sourceView,
      objectDetails: original.objectDetails ? { ...original.objectDetails } : undefined,
      tableMeta: original.tableMeta
        ? {
            ...original.tableMeta,
            columns: [...original.tableMeta.columns],
            primaryKeys: [...original.tableMeta.primaryKeys],
            ...(original.tableMeta.virtualPrimaryKeys ? { virtualPrimaryKeys: [...original.tableMeta.virtualPrimaryKeys] } : {}),
          }
        : undefined,
      tableMetaGeneration: original.mode === "data" ? original.tableMetaGeneration : undefined,
      tableMetaUpdatedAt: original.mode === "data" ? original.tableMetaUpdatedAt : undefined,
      queryAnalysis: original.queryAnalysis ? { ...original.queryAnalysis, sources: original.queryAnalysis.sources?.map((source) => ({ ...source })), columns: original.queryAnalysis.columns.map((c) => ({ ...c })) } : undefined,
      querySourceColumns: original.querySourceColumns ? [...original.querySourceColumns] : undefined,
      queryWriteTargets: original.queryWriteTargets?.map((target) => ({ ...target, sourceColumns: [...target.sourceColumns] })),
      resultColumnComments: original.resultColumnComments ? [...original.resultColumnComments] : undefined,
      resultColumnTypeLabels: original.resultColumnTypeLabels ? [...original.resultColumnTypeLabels] : undefined,
      queryDisplaySourceColumns: original.queryDisplaySourceColumns ? [...original.queryDisplaySourceColumns] : undefined,
      queryEditabilityReason: original.queryEditabilityReason,
      resultEvicted: undefined,
      whereInput: original.whereInput,
      previewSql: original.previewSql,
    };
    initializeResultAutoSave(newTab);
    if (newTab.mode === "data") {
      // Seed builder state before the new grid mounts; the combined WHERE alone
      // cannot recover which conditions belong to the manual input or quick UI.
      copyDataGridStructuredFilterStatesForTab(id, newId);
      copyDataGridSortBuilderStatesForTab(id, newId);
    } else if (newTab.mode === "mongo") {
      const state = restoreDocumentBrowserState(id);
      // Copy query conditions before mounting the new browser so it can load its own rows.
      if (state) saveDocumentBrowserState(newId, cloneTabDraft({ ...state, data: undefined }));
    }
    tabs.value.splice(idx + 1, 0, newTab);

    const owner = groupForTab(id);
    if (owner) {
      const ownerIndex = owner.tabIds.indexOf(id);
      owner.tabIds.splice(ownerIndex + 1, 0, newId);
      owner.activeTabId = newId;
      focusedGroupId.value = owner.id;
    }
    activeTabId.value = newId;
    if (newTab.mode === "data") void refreshDataTab(newId);
  }

  function reopenClosedTabEntry(entry: ClosedTabHistoryEntry): string | null {
    assertUpdateAllowsInteraction();
    const index = closedTabsHistory.value.indexOf(entry);
    if (index < 0) return null;
    closedTabsHistory.value.splice(index, 1);
    closedTabsHistory.value.push(entry);
    return reopenClosedTab();
  }

  function reopenClosedTab(): string | null {
    assertUpdateAllowsInteraction();
    const entry = closedTabsHistory.value.pop();
    if (!entry) return null;

    const restoredTab = snapshotClosedTab(entry.tab);
    if (restoredTransactionIndicators.has(toRaw(entry.tab))) restoredTransactionIndicators.add(restoredTab);
    if (restoredTab.mode === "pl-debug") return openPlDebugTab(restoredTab);
    if (restoredTab.mode === "pl-routine") return restoredTab.routineExecutionTarget ? openRoutineExecution(restoredTab.routineExecutionTarget) : null;
    if (restoredTab.isDefaultQuery) {
      const existing = tabs.value.find((tab) => tab.savedSqlId === restoredTab.savedSqlId);
      if (existing) {
        switchTab(existing.id);
        return existing.id;
      }
      // Reopen the current document, not an old closed-tab SQL snapshot.
      void openDefaultQuery(savedSqlExecutionTargetFromTab(restoredTab)!, restoredTab).catch(reportDefaultQuerySaveError);
      return null;
    }
    if (tabs.value.some((t) => t.id === restoredTab.id)) {
      restoredTab.id = uuid();
    }

    initializeResultAutoSave(restoredTab);

    let targetGroup = entry.groupId ? groups.value.find((g) => g.id === entry.groupId) : undefined;
    if (!targetGroup) {
      targetGroup = focusedGroup() ?? groups.value[0];
    }
    if (!targetGroup) {
      targetGroup = { id: "main", tabIds: [], activeTabId: null };
      groups.value.push(targetGroup);
      focusedGroupId.value = "main";
    }

    const pinnedCount = targetGroup.tabIds.filter((id) => tabs.value.find((item) => item.id === id)?.pinned).length;
    let insertIndex = entry.indexInGroup !== undefined ? Math.max(0, Math.min(entry.indexInGroup, targetGroup.tabIds.length)) : targetGroup.tabIds.length;

    if (restoredTab.pinned) {
      insertIndex = Math.min(insertIndex, pinnedCount);
    } else {
      insertIndex = Math.max(insertIndex, pinnedCount);
    }

    targetGroup.tabIds.splice(insertIndex, 0, restoredTab.id);
    tabs.value.push(restoredTab);

    if (restoredTab.externalSqlPath) {
      refreshExternalSqlFileTitles();
    }

    activateTab(restoredTab.id);
    if (entry.keepQueryDraft) notifyTruncatedRestoredTabs([restoredTab]);

    if (restoredTab.mode === "data") {
      void refreshDataTab(restoredTab.id);
    }

    return restoredTab.id;
  }

  function closeTabsWhere(predicate: (tab: QueryTab) => boolean, previousDebugConsent?: PlDebugCloseConsent) {
    const closingIds = new Set(tabs.value.filter((tab) => predicate(tab)).map((tab) => tab.id));
    if (closingIds.size === 0) return;

    const closingTabs = tabs.value.filter((tab) => closingIds.has(tab.id));
    const debugTab = closingTabs.find((tab) => tab.mode === "pl-debug");
    const debugConsent = debugTab ? confirmPlDebugClose(debugTab, previousDebugConsent) : undefined;
    if (debugTab && !debugConsent) return;
    const closingRoutines = captureRoutineWorkspaceClose(closingTabs);
    if (closingRoutines.length) {
      void settleRoutineClosePlan(closingRoutines, () => true, true).then((settled) => {
        if (settled) closeTabsWhere((tab) => closingTabs.includes(tab) && !hasRoutineWorkspace(tab), debugConsent ?? undefined);
      });
      return;
    }
    if (debugTab && waitForPlDebugRelease(debugTab, () => closeTabsWhere((tab) => closingIds.has(tab.id), debugConsent ?? undefined))) return;
    if (closingTabs.some((tab) => needsDefaultQuerySave(tab) || (tab.isDefaultQuery && defaultQuerySaves.has(tab.id)))) {
      void flushDefaultQueries([...closingIds])
        .then(() => closeTabsWhere((tab) => closingIds.has(tab.id), debugConsent ?? undefined))
        .catch(reportDefaultQuerySaveError);
      return;
    }
    if (debugTab && usePlDebugStore().workspaceTarget) {
      usePlDebugStore().reset();
    }
    closingTabs.forEach((tab) => {
      if (tab.mode === "sqlserver-trace") void disposeSqlServerActivityTrace(tab.id);
      clearDataGridPendingSnapshotsForTab(tab.id);
      beginClosingDataGridViewSnapshotsForTab(tab.id);
      beginClosingBrowserState(tab.id);
      clearDataGridStructuredFilterStatesForTab(tab.id);
      clearDataGridSearchStatesForTab(tab.id);
      if (tab.txnSessionId) void rollbackTransaction(tab.id, true);
      if (tab.isExecuting) void cancelTabExecution(tab.id);
      if (tab.isExplaining) void cancelTabExplain(tab.id);
      if (tab.mode !== "pl-debug") {
        void closeResultSession(tab);
        void closeClientConnectionSession(tab);
      }
      clearResultRunSnapshots(tab);
      void deleteTabResultSnapshot(tabResultCacheKey(tab.id));
      releaseTabResultObjectPayloads(tab);
      clearResultRuns(tab);
      clearResultPayload(tab);
    });

    const activeClosingIndex = tabs.value.findIndex((tab) => tab.id === activeTabId.value && closingIds.has(tab.id));
    tabs.value = tabs.value.filter((tab) => !closingIds.has(tab.id));
    releasePluginConnectionsAfterClose(closingTabs);
    // Resolve the fallback against the POST-filter array: the survivor at the
    // closing tab's index, not the closing tab itself.
    const fallbackTabId = activeClosingIndex >= 0 ? tabs.value[Math.min(activeClosingIndex, tabs.value.length - 1)]?.id : undefined;
    // Drop the closed ids from their owning groups, repair each group's
    // active tab, and remove groups emptied by this close.
    removeTabsFromGroups(closingIds);
    if (fallbackTabId && tabs.value.some((tab) => tab.id === fallbackTabId)) {
      activateTab(fallbackTabId);
    } else {
      syncActiveTabFromFocusedGroup();
    }
  }

  /**
   * Removes a set of tab ids from whichever groups own them, repairs each
   * group's active tab (MRU first, then adjacent), and prunes groups emptied
   * by the removal. Used by bulk close paths so group state stays consistent
   * without a normalization pass.
   */
  function removeTabsFromGroups(closingIds: Set<string>) {
    if (closingIds.size === 0) return;
    for (const group of groups.value) {
      if (!group.tabIds.some((tabId) => closingIds.has(tabId))) continue;
      const ownerIndexInGroup = group.activeTabId ? group.tabIds.indexOf(group.activeTabId) : -1;
      const wasOwnerActive = group.activeTabId != null && closingIds.has(group.activeTabId);
      group.tabIds = group.tabIds.filter((tabId) => !closingIds.has(tabId));
      if (wasOwnerActive) {
        const groupHistory = activeTabHistory.value.filter((tabId) => !closingIds.has(tabId) && group.tabIds.includes(tabId));
        group.activeTabId = groupHistory[groupHistory.length - 1] ?? group.tabIds[Math.min(Math.max(ownerIndexInGroup, 0), group.tabIds.length - 1)] ?? null;
      }
    }
    pruneEmptyGroups();
  }

  function closeScopedTabsWhere(predicate: (tab: QueryTab) => boolean, options: { force?: boolean } = {}) {
    const ids = tabs.value.filter((tab) => predicate(tab)).map((tab) => tab.id);
    if (options.force) {
      closeTabsWhere(predicate);
      return;
    }
    beginBatchClose(ids, activeTabAfterClosing(ids));
  }

  function closeConnectionTabs(connectionId: string, options?: { force?: boolean }) {
    closeScopedTabsWhere((tab) => tab.connectionId === connectionId, options);
  }

  function closeDatabaseTabs(connectionId: string, database: string) {
    closeScopedTabsWhere((tab) => tab.connectionId === connectionId && tab.database === database);
  }

  function tabMatchesDroppedTableObject(tab: QueryTab, target: DroppedTableObjectTarget): boolean {
    if (tab.connectionId !== target.connectionId || tab.database !== target.database) return false;
    const targetSchemas = droppedTableObjectSchemaCandidates(target);

    if ((target.objectType ?? "TABLE") === "TABLE" && tab.mode === "hbase") {
      return tab.sql === target.name;
    }

    if (tab.mode === "data") {
      const tableMeta = tableMetaForDataTab(tab);
      if (!tableMeta || tableMeta.tableName !== target.name) return false;
      return targetSchemas.has(normalizeOptionalSchema(tableMeta.schema ?? tab.schema));
    }

    if ((target.objectType ?? "TABLE") === "TABLE" && tab.mode === "structure") {
      if ((tab.structureTableName || "") !== target.name) return false;
      return targetSchemas.has(normalizeOptionalSchema(tab.schema));
    }

    return false;
  }

  function tabMatchesTableDataRefreshTarget(tab: QueryTab, target: TableDataRefreshTarget): boolean {
    if (tab.mode !== "data" || tab.connectionId !== target.connectionId || tab.database !== target.database) return false;
    const tableMeta = tableMetaForDataTab(tab);
    if (!tableMeta || tableMeta.tableName !== target.name) return false;
    if ((tableMeta.catalog || "") !== (target.catalog || "")) return false;
    const targetSchemas = droppedTableObjectSchemaCandidates(target);
    return targetSchemas.has(normalizeOptionalSchema(tableMeta.schema ?? tab.schema));
  }

  function closeDroppedTableObjectTabs(target: DroppedTableObjectTarget) {
    // A dropped table-like object makes existing data/structure tabs stale; close
    // them immediately instead of letting the next refresh fail against a missing object.
    closeTabsWhere((tab) => tabMatchesDroppedTableObject(tab, target));
  }

  async function refreshDataTabInternal(id: string, options?: { supersedeBusy?: boolean; propagateBuildError?: boolean; restore?: { ownsTarget: () => boolean; validatesSql: (sql: string) => boolean } }): Promise<boolean> {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab || tab.mode !== "data" || (tab.isExecuting && !options?.supersedeBusy)) return false;

    const connStore = useConnectionStore();
    const conn = connStore.getConfig(tab.connectionId);
    const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
    const identifierQuote = connStore.connectionIdentifierQuote?.(tab.connectionId);
    const refreshPreparationId = uuid();

    // Reserve the tab synchronously before SQL construction yields so repeated
    // refresh requests cannot build and execute duplicate queries.
    setExecutingWithId(tab.id, refreshPreparationId);
    try {
      let tableMeta = tableMetaForDataTab(tab);
      if (!tableMeta?.tableName) return false;

      // 生命周期代次校验：disconnect / 关库 / 死池重连后的首次刷新必须先从
      // 新连接源头重建结构，否则旧显式列列表会生成错误 SELECT（issue #6623 /
      // PR #6640 review blocker 2）。reload 路径不读 tableMetaUpdatedAt 风干
      // 判定、只读 tableMeta 本身，因此在这里显式强制重建。
      const connectionGeneration = connStore.metadataGenerationFor(tab.connectionId, tab.database);
      if (isDataTabMetadataLifecycleStale(tab, connectionGeneration)) {
        const metadataGenerationAtStart = connectionGeneration;
        const reloadedMetadata = await loadTableMetadata({
          connectionId: tab.connectionId,
          database: tableMeta.database ?? tab.database,
          schema: tableMeta.schema,
          tableName: tableMeta.tableName,
          tableType: tableMeta.tableType,
          catalog: tableMeta.catalog,
          databaseType: effectiveDbType ?? conn?.db_type ?? "",
          driverProfile: conn?.driver_profile,
          force: true,
        });
        // 重建期间又跨越了一次连接生命周期边界 → 放弃本次刷新，避免旧结果
        // 二次写回 tab（PR #6640 review blocker 1 的 tab-local 半边）
        if (connStore.metadataGenerationFor(tab.connectionId, tab.database) !== metadataGenerationAtStart) return false;
        const current = tabs.value.find((candidate) => candidate.id === id);
        if (!current || current.executionId !== refreshPreparationId) return false;
        setTableMeta(tab.id, tableMetadataToDataTabMeta(reloadedMetadata.metadata, { schema: tableMeta.schema }));
        tableMeta = tableMetaForDataTab(tab) ?? tableMeta;
      }

      clearInvalidDataTabSortState(tab, tableMeta.columns);
      const primaryKeys = tab.tableMeta ? tab.tableMeta.primaryKeys : tableMeta.primaryKeys;
      const sortOrder = tab.resultSortColumn && tab.resultSortDirection ? `${quoteTableDataIdentifier(effectiveDbType, tab.resultSortColumn, identifierQuote)} ${tab.resultSortDirection.toUpperCase()}` : undefined;
      const orderBy = combineDataGridOrderByInputs(tab.orderByInput, tab.structuredOrderByInput) || sortOrder;
      const limit = tab.resultPageLimit ?? tableOpenPageLimit(settingsStore.editorSettings.tableOpenPageSize);
      const offset = tab.resultPageOffset ?? 0;
      const useDriverRowOffset = jdbcConnectionUsesDriverRowOffset(conn, effectiveDbType);

      // #12647：首开路径同样尊重"该连接的行定位器已被引擎拒绝"的记忆，否则
      // 被降级过的连接每次重新单击表都会再发一次注定失败的定位器查询。
      const locatorTableKey = rowIdLocatorTableKey(tab.connectionId, tableMeta.database, tableMeta.schema, tableMeta.catalog, tableMeta.tableName);
      const useRowId = shouldIncludeSyntheticRowId(effectiveDbType, primaryKeys, tableMeta.tableType, tableMeta.accessMethod) && !rowIdLocatorUnsupported(tab.connectionId, locatorTableKey) && !postgresTupleLocatorUnsupportedEngine(useConnectionStore().getConfig(tab.connectionId));
      const buildRefreshSql = (includeRowId: boolean) =>
        buildTableSelectSql({
          databaseType: effectiveDbType,
          driverProfile: conn?.driver_profile,
          serverVersion: conn?.database_info?.productVersion,
          identifierQuote,
          database: tableMeta.database,
          schema: tableMeta.schema,
          tableName: tableMeta.tableName,
          tableType: tableMeta.tableType,
          catalog: tableMeta.catalog,
          columns: tableMeta.columns.map((column) => column.name),
          primaryKeys,
          ...tableDataLargeValuePreviewOptions(effectiveDbType, tableMeta.columns, primaryKeys, limit, conn?.db_type === "jdbc"),
          includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
          includeRowId,
          whereInput: tab.whereInput,
          guardUnboundedScan: true,
          orderBy,
          limit,
          offset,
          ...(useDriverRowOffset ? { useDriverRowOffset: true } : {}),
        });
      const sql = await buildRefreshSql(useRowId);
      if (!sql.trim()) throw new Error("Failed to build table refresh SQL");
      const current = tabs.value.find((candidate) => candidate.id === id);
      if (!current || current.executionId !== refreshPreparationId) return false;
      if (options?.restore && (!options.restore.ownsTarget() || !options.restore.validatesSql(sql))) return false;
      updateSql(tab.id, sql);
      const executeOptions = {
        pagination: { limit, offset },
        preserveResultDuringExecution: true,
        publicationOrigin: "refresh" as const,
        dataRestoreOwnsTarget: options?.restore?.ownsTarget,
      };
      let refreshExecuteError: unknown = undefined;
      let refreshExecutePublished: boolean | undefined;
      try {
        refreshExecutePublished = await executeTabSql(tab.id, sql, executeOptions);
      } catch (error) {
        refreshExecuteError = error;
      }
      const executedTab = tabs.value.find((candidate) => candidate.id === id);
      if (refreshExecuteError !== undefined && executedTab === tab && !executedTab.isExecuting && !executedTab.result) {
        // 执行失败以异常上抛且尚未落结果时，先转成标准错误结果再统一判定。
        setErrorResult(id, refreshExecuteError);
      }
      if (refreshExecutePublished === false || executedTab !== tab || executedTab.isExecuting) return false;
      const failedResult = executedTab.result;
      const failedResultGeneration = executedTab.resultViewGeneration;
      const stillOwnsFailedResult = () => {
        const current = tabs.value.find((candidate) => candidate.id === id);
        return current === executedTab && !current.isExecuting && current.executionId === undefined && current.result === failedResult && current.resultViewGeneration === failedResultGeneration;
      };
      // 行定位器被引擎拒绝时的降级（#12647）：首开/刷新路径与 reload 路径保持
      // 同一降级语义——去掉定位器重试一次，成功后才记住该连接；失败不更新
      // 能力标记，让真实的服务端错误可见。
      if (shouldRetryWithoutRowIdLocator(sql, failedResult)) {
        try {
          const fallbackSql = await buildRefreshSql(false);
          if (!stillOwnsFailedResult()) return false;
          if (options?.restore && (!options.restore.ownsTarget() || !options.restore.validatesSql(fallbackSql))) return false;
          updateSql(tab.id, fallbackSql);
          const fallbackPublished = await executeTabSql(tab.id, fallbackSql, executeOptions);
          const retryTab = tabs.value.find((candidate) => candidate.id === id);
          if (fallbackPublished === false || retryTab !== tab || retryTab.isExecuting) {
            return false;
          }
          if (shouldKeepRowIdLocatorDisabled(retryTab.result)) markRowIdLocatorUnsupported(tab.connectionId, locatorTableKey);
        } catch {
          // Fallback execution keeps its own error result visible and must not
          // change the connection capability memory.
        }
      } else if (refreshExecuteError !== undefined) {
        throw refreshExecuteError;
      }
      return true;
    } catch (error) {
      const current = tabs.value.find((candidate) => candidate.id === id);
      if (current?.executionId === refreshPreparationId && (!options?.restore || options.restore.ownsTarget())) setErrorResult(id, error);
      if (options?.propagateBuildError) throw error;
      return false;
    } finally {
      if (options?.restore && tab.executionId === refreshPreparationId && tabs.value.find((candidate) => candidate.id === id) === tab) setExecuting(id, false);
    }
  }

  function refreshDataTab(id: string): Promise<boolean> {
    return refreshDataTabInternal(id);
  }

  async function refreshDataTabsForTable(target: TableDataRefreshTarget, options?: { skipPendingChanges?: boolean }): Promise<number> {
    const matchingTabs = tabs.value.filter((tab) => tabMatchesTableDataRefreshTarget(tab, target));
    if (matchingTabs.length === 0) return 0;

    let refreshed = 0;
    for (const tab of matchingTabs) {
      // Background imports must preserve unsaved grid edits and cell drafts.
      if (options?.skipPendingChanges && ((tab.pendingDataChangeCount ?? 0) > 0 || tab.hasPendingDataEditorDraft)) continue;
      if (await refreshDataTabInternal(tab.id, { supersedeBusy: true, propagateBuildError: true })) refreshed += 1;
    }

    return refreshed;
  }

  /** 释放单个页签的运行期状态：回滚事务、清空结果与执行态，但保留页签本身。 */
  function releaseTabRuntimeState(tab: QueryTab) {
    rollbackTabTransaction(tab, { resetAutoCommit: true });
    clearDataGridPendingSnapshotsForTab(tab.id);
    beginClosingDataGridViewSnapshotsForTab(tab.id);
    beginClosingBrowserState(tab.id);
    clearDataGridStructuredFilterStatesForTab(tab.id);
    clearDataGridSearchStatesForTab(tab.id);
    if (tab.isExecuting) void cancelTabExecution(tab.id);
    if (tab.isExplaining) void cancelTabExplain(tab.id);
    void closeResultSession(tab);
    void closeClientConnectionSession(tab);
    clearResultRunSnapshots(tab);
    void deleteTabResultSnapshot(tabResultCacheKey(tab.id));
    releaseTabResultObjectPayloads(tab);
    clearResultRuns(tab);
    clearResultPayload(tab);
  }

  /**
   * 释放匹配的页签：关闭非 SQL 页签，并清空 SQL 页签的运行期状态（保留页签本身）。
   */
  function releaseTabsWhere(predicate: (tab: QueryTab) => boolean) {
    closeTabsWhere((tab) => predicate(tab) && tab.mode !== "query");
    tabs.value.filter((tab) => predicate(tab) && tab.mode === "query").forEach(releaseTabRuntimeState);
  }

  function releaseConnectionTabs(connectionId: string) {
    releaseTabsWhere((tab) => tab.connectionId === connectionId);
  }

  /**
   * 删除连接时的页签处理：连接配置已从磁盘移除、无法再重连，因此策略与断开连接分开。
   * - `none`：关闭该连接的全部页签（默认）
   * - `sql`：保留全部 SQL 页签（`mode === "query"`），其余关闭
   * - `pinned-sql`：只保留固定的 SQL 页签，其余关闭
   * - `all`：不关闭任何页签，保留 SQL 文本与当前结果（与断开设置的「不关闭相关页签」一致）
   *
   * 关闭一律走非 force 路径（`closeScopedTabsWhere` → `beginBatchClose`）：干净页签立即关闭，
   * 未保存的 SQL 草稿与表结构草稿都要经保存/放弃确认，删除连接不能静默丢改动。
   *
   * 该连接下的**所有**页签都会记录原连接名（`detachedConnectionName`），便于新建同名连接后
   * 重新绑定；包括因用户在确认框中选择取消而残留的页签。数据/结构等非 SQL 页签同样要标记：
   * `keep-all-tabs` 会把它们一并保留，不标记就会一直指向已删除的连接
   * （"Connection config not found"）。
   */
  function detachConnectionTabsForDelete(connectionId: string, options: { keep?: DeletedConnectionTabKeepMode; connectionName?: string } = {}) {
    const keepMode = options.keep ?? "none";
    const keep = keepMode === "all" ? () => true : keepMode === "pinned-sql" ? (tab: QueryTab) => tab.mode === "query" && tab.pinned === true : keepMode === "sql" ? (tab: QueryTab) => tab.mode === "query" : () => false;
    const connectionName = options.connectionName?.trim();
    // 先给该连接下的页签打上脱离标记。关闭流程可能因为「未保存」确认被用户取消，
    // 取消后残留的页签同样需要能按连接名重绑到新建的同名连接。
    if (connectionName) {
      for (const tab of tabs.value) {
        if (tab.connectionId !== connectionId) continue;
        tab.detachedConnectionName = connectionName;
      }
    }
    if (keepMode === "all") {
      // 连接已消失，任何未结束的事务都不可能再提交，但仍保留页签与已加载的结果。
      rollbackConnectionTransactions(connectionId);
      return;
    }
    closeScopedTabsWhere((tab) => tab.connectionId === connectionId && !keep(tab));
    tabs.value.filter((tab) => tab.connectionId === connectionId && keep(tab)).forEach(releaseTabRuntimeState);
  }

  /**
   * 新建同名连接后，把因删除连接而保留下来的 SQL 页签重新绑定到新连接。
   * 返回重新绑定的页签数量；同名页签已指向该连接时只清除脱离标记。
   *
   * 页签自身记录的库优先——它可能指向该连接下的另一个库；只有页签没有库时才回落到
   * 新连接的默认库，避免重绑把页签的执行上下文改掉。
   */
  function rebindDetachedTabs(connectionName: string, connectionId: string, database?: string): number {
    const name = connectionName.trim();
    if (!name) return 0;
    const fallbackDatabase = database?.trim();
    let rebound = 0;
    for (const tab of tabs.value) {
      if (tab.detachedConnectionName !== name) continue;
      tab.detachedConnectionName = undefined;
      if (tab.connectionId === connectionId) continue;
      tab.connectionId = connectionId;
      if (fallbackDatabase && !tab.database?.trim()) tab.database = fallbackDatabase;
      rebound += 1;
    }
    return rebound;
  }

  function releaseDatabaseTabs(connectionId: string, database: string) {
    releaseTabsWhere((tab) => tab.connectionId === connectionId && tab.database === database);
  }

  /**
   * 连接生命周期边界（断开连接 / 关闭数据库连接 / 后端连接池失效重连）。
   * 数据标签页的 tableMeta 为展示/编辑保留（不清除 UI、主键与编辑安全门控），
   * 但清掉 freshness 戳：此后 openData 的 tab-local 暖缓存判定、激活路径的
   * stale 判定、以及网格 reload 的 metadata age 判定全部按"冷缓存"处理，
   * 即使位于 30s TTL 窗口内也会重新拉取结构（issue #6623）。
   */
  function staleConnectionDataTabMetadata(connectionId: string, database?: string) {
    for (const tab of tabs.value) {
      if (tab.mode !== "data" || tab.connectionId !== connectionId) continue;
      if (database != null && tab.database !== database) continue;
      tab.tableMetaUpdatedAt = undefined;
    }
  }

  function isDatabaseOpen(connectionId: string, database: string) {
    return openDatabaseKeys.value.has(`${connectionId}\x00${database}`);
  }

  function rollbackTabsWhere(predicate: (tab: QueryTab) => boolean, options?: { resetAutoCommit?: boolean }) {
    tabs.value.filter((tab) => predicate(tab)).forEach((tab) => rollbackTabTransaction(tab, options));
  }

  function rollbackConnectionTransactions(connectionId: string) {
    rollbackTabsWhere((tab) => tab.connectionId === connectionId, { resetAutoCommit: true });
  }

  function rollbackDatabaseTransactions(connectionId: string, database: string) {
    rollbackTabsWhere((tab) => tab.connectionId === connectionId && tab.database === database, { resetAutoCommit: true });
  }

  function setTabSql(tab: QueryTab, sql: string, source: "replacement" | "editor" = "replacement") {
    const changed = tab.sql !== sql && !!tab.editorBookmarks?.length && !(tab.savedSqlId && tab.sql === "" && tab.originalSql === undefined);
    // Store-driven replacements must update inactive panel/reveal positions too.
    // CodeMirror transactions already map markers and publish bookmarksChange
    // immediately after the SQL event; diffing those again is both redundant
    // and ambiguous for edits amongst repeated lines.
    if (source === "replacement" && tab.editorBookmarks !== undefined) {
      if (tab.editorBookmarks.length && tab.sql !== sql) tab.editorBookmarks = mapPersistedBookmarks(tab.sql, sql, tab.editorBookmarks);
      tab.editorBookmarksDocument = sql;
    }
    if (tab.sql !== sql) tab.editorFolds = undefined;
    if (tab.sqlTruncated && tab.sql !== sql) {
      tab.sqlTruncated = undefined;
      tab.sqlTruncatedChars = undefined;
      tab.sqlRecoveryPath = undefined;
      tab.sqlRecoveryFingerprint = undefined;
      tab.sqlRecoverySelection = undefined;
    }
    if (tab.objectSource && tab.sql !== sql) {
      tab.objectSourceEditorRevision = (tab.objectSourceEditorRevision ?? 0) + 1;
    }
    tab.sql = sql;
    if (changed) markSqlDocumentBookmarksChanged(tab);
    else queueSqlDocumentBookmarks(tab);
  }

  function updateSql(id: string, sql: string, source: "replacement" | "editor" = "replacement") {
    const tab = tabs.value.find((t) => t.id === id);
    if (tab) {
      if (tab.isDefaultQuery && tab.originalSql === undefined) tab.originalSql = "";
      setTabSql(tab, sql, source);
      queueSavedSqlEditorPositionPersist(tab);
    }
  }

  function updateEditorBookmarks(id: string, lines: number[], source: "explicit" | "editor" = "explicit") {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab) return;
    // QueryEditor also emits [] on ordinary typing before async restoration.
    if (source === "editor" && tab.editorBookmarks === undefined && lines.length === 0) return;
    tab.editorBookmarksDocument = tab.sql;
    if (tab.editorBookmarks?.length === lines.length && tab.editorBookmarks.every((line, index) => line === lines[index])) return;
    tab.editorBookmarks = [...lines];
    markSqlDocumentBookmarksChanged(tab);
  }

  function revealBookmark(id: string, line: number): boolean {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.editorBookmarks?.includes(line) || !activateTab(id)) return false;
    tab.editorRevealRequest = { id: ++contentRevealSeq, line, column: 1 };
    return true;
  }

  function updateDataGridLocalColumnFilters(id: string, filters: Record<string, string[]>) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.result) return;
    if (Object.keys(filters).length === 0) {
      delete tab.result.local_column_filters;
    } else {
      tab.result.local_column_filters = Object.fromEntries(Object.entries(filters).map(([columnIndex, values]) => [columnIndex, [...values]]));
    }
  }

  function updateDataGridHiddenColumnKeys(id: string, keys: string[]) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.result) return;
    if (keys.length === 0) {
      delete tab.result.local_hidden_column_keys;
    } else {
      tab.result.local_hidden_column_keys = [...keys];
    }
  }

  const manualTransactionTargetEpochs = new WeakMap<QueryTab, number>();
  const pendingManualTransactionStarts = new Map<string, { epoch: number; promise: Promise<string> }>();

  function manualTransactionTargetEpoch(tab: QueryTab): number {
    return manualTransactionTargetEpochs.get(tab) ?? 0;
  }

  function invalidateManualTransactionTarget(tab: QueryTab) {
    manualTransactionTargetEpochs.set(tab, manualTransactionTargetEpoch(tab) + 1);
  }

  function pendingManualTransactionStart(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    const pending = pendingManualTransactionStarts.get(id);
    return tab && pending?.epoch === manualTransactionTargetEpoch(tab) ? pending : undefined;
  }

  const pendingSqlServerTransactionEnds = new Map<string, Promise<void>>();
  const pendingManualSettlements = new WeakSet<QueryTab>();
  const pendingManualTransactionCommits = new WeakMap<QueryTab, { sessionId: string; promise: Promise<void> }>();
  const tabsTransferringToAnotherWindow = reactive(new WeakMap<QueryTab, () => void>());
  const windowTransferTabs = new WeakSet<QueryTab>();
  const windowTransactionReceiptWrites = new WeakMap<QueryTab, Promise<void>>();
  const explicitSettlement = Symbol("settle original client transaction");
  const mysqlClientSessionEpochs = new WeakMap<QueryTab, number>();
  interface MysqlTransactionOperation {
    executionId: string;
    dispatched: boolean;
    timedOut: boolean;
    receipt?: MysqlSessionState;
  }
  const pendingMysqlTransactionOperations = new WeakMap<QueryTab, MysqlTransactionOperation>();
  const transactionReceiptWaitSecs = 3;
  let workspaceCloseInProgress = false;

  function invalidateMysqlClientSession(tab: QueryTab) {
    mysqlClientSessionEpochs.set(tab, (mysqlClientSessionEpochs.get(tab) ?? 0) + 1);
  }

  function writeTransferredTransactionState(tab: QueryTab, transaction: TabWindowTransactionState): Promise<TabWindowTransactionState> | undefined {
    if (!windowTransferTabs.has(tab)) return;
    const previous = windowTransactionReceiptWrites.get(tab) ?? Promise.resolve();
    const write = previous.then(() => reportTabWindowTransactionState(tab.id, transaction));
    const tail = write.then(
      () => {},
      () => {},
    );
    windowTransactionReceiptWrites.set(tab, tail);
    return write;
  }

  function reportTransferredTransactionState(tab: QueryTab, state: TabWindowTransactionState) {
    void writeTransferredTransactionState(tab, state)?.catch((error) => console.warn("[DBX][workspace:transaction-state-error]", error));
  }

  async function waitForTabWindowTransactionReports(tabIds: readonly string[]): Promise<void> {
    await Promise.all(tabs.value.filter((tab) => tabIds.includes(tab.id)).map((tab) => windowTransactionReceiptWrites.get(tab)));
  }

  function transactionInteractionBlocked(tab: QueryTab, ownReservation?: () => void, checkOrphanGuard = true): boolean {
    const reservation = tabsTransferringToAnotherWindow.get(tab);
    const mysqlOperation = pendingMysqlTransactionOperations.get(tab);
    const detachedMysqlOperation = !!mysqlOperation && (mysqlOperation.timedOut || mysqlOperation.executionId !== tab.executionId);
    return (!!reservation && reservation !== ownReservation) || isReceivingWindowTab(tab) || pendingManualSettlements.has(tab) || detachedMysqlOperation || tab.txnStatus === "ending" || tab.txnStatus === "unknown" || (checkOrphanGuard && hasRecoveryTransactionForTab(tab.id));
  }

  function isReceivingWindowTab(tab: QueryTab): boolean {
    return receivingWindowTabIds.has(tab.id) && tabs.value.includes(tab);
  }

  function isTabWindowTransferPending(id: string): boolean {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    return !!tab && (isReceivingWindowTab(tab) || tabsTransferringToAnotherWindow.has(tab));
  }

  function tabTransactionHandoffBlocked(tab: QueryTab, reservation?: () => void): boolean {
    const executingInTransaction = !!(tab.txnSessionId || tab.autoCommitOpenTransaction) && !!(tab.isExecuting || tab.isCancelling || tab.isExplaining);
    return transactionInteractionBlocked(tab, reservation) || manualTransactionStarting(tab) || explicitTransactionMayBeStarting(tab) || pendingManualTransactionCommits.has(tab) || pendingSqlServerTransactionEnds.has(tab.id) || executingInTransaction;
  }

  function reserveTabWindowTransfer(affectedTabs: readonly QueryTab[]): (() => void) | undefined {
    const sourceTabs = [...affectedTabs];
    if (workspaceCloseInProgress || !sourceTabs.length || sourceTabs.some((tab) => !tabs.value.includes(tab) || !canTransferTabDraft(tab) || tab.isExecuting || tab.isCancelling || tab.isExplaining || tabTransactionHandoffBlocked(tab))) return;
    const release = () => {
      for (const tab of sourceTabs) {
        if (tabsTransferringToAnotherWindow.get(tab) !== release) continue;
        tabsTransferringToAnotherWindow.delete(tab);
        if (isDetachedWindow() && tabs.value.includes(tab)) void flushDetachedTabPersistence(tab.id).catch(() => undefined);
      }
    };
    for (const tab of sourceTabs) {
      tabsTransferringToAnotherWindow.set(tab, release);
      windowTransferTabs.add(tab);
    }
    return release;
  }

  function manualTransactionRequiresSettlement(tab: QueryTab, checkOrphanGuard = true): boolean {
    if (explicitTransactionMayBeStarting(tab)) return true;
    if (transactionInteractionBlocked(tab, undefined, checkOrphanGuard) || tab.txnStatus === "ending") return true;
    if (!tab.txnSessionId) return tab.autoCommitOpenTransaction === true;
    if (pendingManualTransactionCommits.get(tab)?.sessionId === tab.txnSessionId) return true;
    const databaseType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId));
    return tab.isExecuting || !usesProvenReadOnlyStickyTransactionState(databaseType) || tab.txnPossiblyDirty === true;
  }

  function settlementDidNotStart(error: unknown): boolean {
    return normalizeBackendError(error)?.operationOutcome === "not_started" && !isManualTransactionSessionExpired(error);
  }

  async function settleCapturedManualTransaction(tab: QueryTab, sessionId: string, action: "commit" | "rollback", ownsSession: () => boolean, propagateError = false): Promise<boolean> {
    const previousStatus = tab.txnStatus;
    tab.txnStatus = "ending";
    function handleFailure(error: unknown, dispatched: boolean): boolean {
      if (!ownsSession()) return false;
      const backend = normalizeBackendError(error);
      const outcome = backend?.transactionOutcome;
      if (outcome === "committed" || outcome === "rolled_back") {
        if (outcome === "committed") flushTransactionIndexRefresh(tab);
        clearManualTransactionSession(tab, true);
        const confirmation = t(outcome === "committed" ? "toolbar.txnCommitConfirmed" : "toolbar.txnRollbackConfirmed");
        tab.txnNotice = `${translateBackendError(i18n.global.t, error)} ${confirmation}`;
        useToast().toast(tab.txnNotice, 5000);
        return outcome === (action === "commit" ? "committed" : "rolled_back");
      }
      const notStarted = !dispatched || settlementDidNotStart(error);
      const message = notStarted ? translateBackendError(i18n.global.t, error) : t("toolbar.sqlserverTxnStatus.unknown");
      if (backend?.diagnostics?.sessionEnded === true) clearManualTransactionSession(tab, true);
      else tab.txnStatus = notStarted ? previousStatus : "unknown";
      tab.txnNotice = message;
      useToast().toast(message, 5000);
      return false;
    }
    const settle = async () => {
      let dispatched = false;
      try {
        const receipt = action === "commit" ? api.commitManualTransaction(sessionId) : api.rollbackManualTransaction(sessionId);
        dispatched = true;
        await receipt;
      } catch (error) {
        const confirmed = handleFailure(error, dispatched);
        if (propagateError && !confirmed) throw error;
        return confirmed;
      }
      if (!ownsSession()) return false;
      if (action === "commit") flushTransactionIndexRefresh(tab);
      clearManualTransactionSession(tab, true);
      tab.txnNotice = undefined;
      return true;
    };
    return waitForTransactionReceipt(tab, settle(), ownsSession);
  }

  async function waitForTransactionReceipt(tab: QueryTab, request: Promise<boolean>, ownsSession: () => boolean): Promise<boolean> {
    const unknown = t("toolbar.sqlserverTxnStatus.unknown");
    let timedOut = false;
    try {
      // Limit the local wait. The original request owns its eventual receipt.
      return await withFrontendQueryTimeout(request, transactionReceiptWaitSecs, unknown, () => {
        timedOut = true;
      });
    } catch (error) {
      if (!timedOut) throw error;
      if (ownsSession()) {
        tab.txnStatus = "unknown";
        tab.txnNotice = unknown;
        useToast().toast(unknown, 5000);
      }
      return false;
    }
  }

  async function settleManualTransactions(affectedTabs: readonly QueryTab[], isScopeCurrent: () => boolean = () => true): Promise<boolean> {
    for (const tab of affectedTabs) {
      if (!manualTransactionRequiresSettlement(tab)) continue;
      if (!isScopeCurrent() || !tabs.value.includes(tab)) return false;
      const sessionId = tab.txnSessionId;
      if (tab.txnStatus === "unknown" || hasRecoveryTransactionForTab(tab.id)) {
        useToast().toast(t("toolbar.sqlserverTxnStatus.unknown"), 5000);
        return false;
      }
      const explicit = !sessionId && tab.autoCommit !== false && tab.autoCommitOpenTransaction === true;
      const isBusy = () =>
        tab.isExecuting ||
        tab.isCancelling ||
        tab.isExplaining ||
        tab.txnStatus === "ending" ||
        pendingMysqlTransactionOperations.has(tab) ||
        pendingManualTransactionStarts.has(tab.id) ||
        (!!sessionId && pendingManualTransactionCommits.get(tab)?.sessionId === sessionId) ||
        pendingSqlServerTransactionEnds.has(tab.id);
      if ((!sessionId && !explicit) || tabsTransferringToAnotherWindow.has(tab) || isReceivingWindowTab(tab) || pendingManualSettlements.has(tab) || isBusy()) {
        useToast().toast(t("backendErrors.transaction.busy"), 5000);
        return false;
      }
      const epoch = manualTransactionTargetEpoch(tab);
      const target = JSON.stringify([tab.connectionId, tab.database, tab.schema, tab.catalog]);
      const ownsSession = () => tabs.value.includes(tab) && tab.txnSessionId === sessionId && manualTransactionTargetEpoch(tab) === epoch && JSON.stringify([tab.connectionId, tab.database, tab.schema, tab.catalog]) === target;
      pendingManualSettlements.add(tab);
      try {
        const choice = await useTransactionChoiceStore().requestChoice({ transactionId: sessionId ?? tabClientSessionId(tab), targetName: tab.title || tab.database });
        if (choice === "cancel" || !isScopeCurrent() || !ownsSession() || isBusy()) return false;
        if (sessionId) {
          if (!(await settleCapturedManualTransaction(tab, sessionId, choice, ownsSession))) return false;
        } else {
          if (!tab.autoCommitOpenTransaction || tab.autoCommit === false) return false;
          const sql = choice === "commit" ? "COMMIT" : "ROLLBACK";
          const receipt = executeTabSql(tab.id, sql, { [explicitSettlement]: true }).then((completed) => {
            if (!ownsSession() || completed === false || tab.result?.execution_error || tab.autoCommitOpenTransaction) return false;
            tab.txnStatus = undefined;
            tab.txnNotice = undefined;
            return true;
          });
          if (!(await waitForTransactionReceipt(tab, receipt, ownsSession))) return false;
        }
      } finally {
        pendingManualSettlements.delete(tab);
      }
    }
    return isScopeCurrent() && affectedTabs.every((tab) => !manualTransactionRequiresSettlement(tab));
  }

  function settleConnectionTransactions(connectionId: string, isScopeCurrent: () => boolean, database?: string): boolean | Promise<boolean> {
    const matchesOrphan = (guard: OrphanTransactionGuard) => orphanTransactionMatchesConnection(guard, connectionId, database);
    const hasRecoveryGuard = () => hasUnboundTransactionForConnection(connectionId) || [...orphanTransactionGuards.values()].some(matchesOrphan);
    if (hasRecoveryGuard()) {
      return Promise.all([refreshOrphanTransactionGuards(matchesOrphan), refreshUnboundNativeTransactions()]).then(() => {
        if (!isScopeCurrent()) return false;
        if (!hasRecoveryGuard()) return settleConnectionTransactions(connectionId, isScopeCurrent, database);
        useToast().toast(t("toolbar.sqlserverTxnStatus.unknown"), 5000);
        return false;
      });
    }
    const affectedTabs = tabs.value.filter((tab) => tab.connectionId === connectionId && (database === undefined || tab.database === database));
    if (affectedTabs.some(manualTransactionStarting)) {
      useToast().toast(t("backendErrors.transaction.busy"), 5000);
      return false;
    }
    if (!affectedTabs.some((tab) => tab.txnSessionId || manualTransactionRequiresSettlement(tab, false))) return true;
    return (async () => {
      if (!(await settleManualTransactions(affectedTabs, isScopeCurrent))) return false;
      // The backend protects every remaining transaction, including another window's
      // read-only session. Release this window's proven read-only sessions here.
      for (const tab of affectedTabs) {
        if (!isScopeCurrent() || !(await releaseReadOnlyTransaction(tab))) return false;
      }
      return isScopeCurrent();
    })();
  }

  async function releaseReadOnlyTransaction(tab: QueryTab): Promise<boolean> {
    const sessionId = tab.txnSessionId;
    if (!sessionId) return true;
    const epoch = manualTransactionTargetEpoch(tab);
    const ownsSession = () => tabs.value.includes(tab) && tab.txnSessionId === sessionId && manualTransactionTargetEpoch(tab) === epoch;
    if (!ownsSession() || manualTransactionRequiresSettlement(tab)) return false;
    pendingManualSettlements.add(tab);
    try {
      return await settleCapturedManualTransaction(tab, sessionId, "rollback", ownsSession);
    } finally {
      pendingManualSettlements.delete(tab);
    }
  }

  function manualTransactionStarting(tab: QueryTab) {
    return tab.autoCommit === false && !tab.txnSessionId && (tab.isExecuting || pendingManualTransactionStarts.has(tab.id));
  }

  function explicitTransactionMayBeStarting(tab: QueryTab): boolean {
    if (pendingMysqlTransactionOperations.has(tab)) return true;
    if (!tab.isExecuting || tab.autoCommit === false || tab.autoCommitOpenTransaction || !useSettingsStore().editorSettings.keepExplicitTransactionInAutoCommit) return false;
    return useConnectionStore().getConfig(tab.connectionId)?.db_type === "mysql";
  }

  function hasUnsettledConnectionTransactions(connectionId: string, database?: string, { includeUnbound = false } = {}) {
    const matchesConnection = (tab: QueryTab) => tab.connectionId === connectionId && (database === undefined || tab.database === database);
    return (
      [...orphanTransactionGuards.values()].some((guard) => orphanTransactionMatchesConnection(guard, connectionId, database)) ||
      (includeUnbound && hasUnboundTransactionForConnection(connectionId)) ||
      tabs.value.some((tab) => matchesConnection(tab) && (manualTransactionStarting(tab) || manualTransactionRequiresSettlement(tab, false))) ||
      closedTabsHistory.value.some(({ tab }) => matchesConnection(tab) && tab.txnStatus === "unknown")
    );
  }

  function isSqlServerTransactionTab(tab: QueryTab): boolean {
    return tab.txnSessionId?.startsWith("sqlserver-txn-") === true || useConnectionStore().getConfig(tab.connectionId)?.db_type === "sqlserver";
  }

  async function settleWorkspaceTransactions(isScopeCurrent: () => boolean = () => true): Promise<boolean> {
    if (orphanTransactionGuards.size || unboundNativeTransactions.size) {
      await Promise.all([refreshOrphanTransactionGuards(), refreshUnboundNativeTransactions()]);
    }
    if (tabs.value.some(manualTransactionStarting)) {
      useToast().toast(t("backendErrors.transaction.busy"), 5000);
      return false;
    }
    return (await settleManualTransactions([...tabs.value], isScopeCurrent)) && isScopeCurrent() && !hasPendingWorkspaceTransaction();
  }

  function hasPendingWorkspaceTransaction(): boolean {
    return orphanTransactionGuards.size > 0 || unboundNativeTransactions.size > 0 || tabs.value.some((tab) => manualTransactionStarting(tab) || manualTransactionRequiresSettlement(tab)) || closedTabsHistory.value.some(({ tab }) => tab.txnStatus === "unknown");
  }

  function canReleaseWorkspaceSessions(): boolean {
    if (!tabs.value.some((tab) => (tab.pendingDataChangeCount ?? 0) > 0 || tab.hasPendingDataEditorDraft)) return true;
    useToast().toast(t("editor.unsavedChangesTitle"), 5000);
    return false;
  }

  async function finishWorkspaceClose(close: () => Promise<void>, { releaseSessions = false } = {}): Promise<boolean> {
    if (orphanTransactionGuards.size || unboundNativeTransactions.size) {
      await Promise.all([refreshOrphanTransactionGuards(), refreshUnboundNativeTransactions()]);
    }
    if (workspaceCloseInProgress || hasPendingWorkspaceTransaction()) {
      useToast().toast(t("backendErrors.transaction.busy"), 5000);
      return false;
    }
    if (releaseSessions && !canReleaseWorkspaceSessions()) return false;
    workspaceCloseInProgress = true;
    try {
      if (isDetachedWindow()) await detachedDraftWrites.catch(() => undefined);
      if (releaseSessions) {
        const ownedTabs = tabs.value.filter((tab) => tab.mode !== "pl-debug");
        const releases = await Promise.allSettled(
          ownedTabs.map(async (tab) => {
            if (tab.isExecuting) await cancelTabExecution(tab.id);
            if (tab.isExplaining) await cancelTabExplain(tab.id);
            if (!(await releaseReadOnlyTransaction(tab))) return false;
            await closeResultSession(tab, undefined, true, true);
            await closeClientConnectionSession(tab, true, true);
            return true;
          }),
        );
        for (const release of releases) {
          if (release.status === "rejected") throw release.reason;
          if (!release.value) return false;
        }
      }
      await close();
      return true;
    } finally {
      workspaceCloseInProgress = false;
    }
  }

  function reportSqlServerTransactionError(tab: QueryTab, error: unknown, settlement?: "commit" | "rollback") {
    const backend = normalizeBackendError(error);
    if (settlement && (!backend || (backend.operationOutcome === "unknown" && backend.transactionOutcome !== "committed" && backend.transactionOutcome !== "rolled_back"))) {
      tab.txnStatus = "unknown";
      const key = settlement === "commit" ? "backendErrors.transaction.commitUnknown" : "backendErrors.transaction.rollbackFailed";
      tab.txnNotice = backend ? translateBackendError(i18n.global.t, error) : i18n.global.t(key) + " " + formatError(error);
      return;
    }
    const recoverable = backend?.code === "DBX-TXN-1003" || backend?.code === "DBX-TXN-1008";
    if (!recoverable) clearManualTransactionSession(tab, backend?.diagnostics?.sessionEnded === true || backend?.transactionOutcome === "committed" || backend?.transactionOutcome === "rolled_back");
    tab.txnStatus = recoverable ? (tab.txnSessionId ? "active" : undefined) : backend?.code === "DBX-TXN-1007" ? "unknown" : "lost";
    tab.txnNotice = translateBackendError(i18n.global.t, error);
    if (backend?.transactionOutcome === "rolled_back") tab.txnNotice += " " + i18n.global.t("toolbar.txnRollbackConfirmed");
    if (backend?.transactionOutcome === "committed") tab.txnNotice += " " + i18n.global.t("toolbar.txnCommitConfirmed");
  }

  async function ensureManualTransactionSession(id: string, database: string, schema?: string, catalog?: string, ownsReplay?: () => boolean): Promise<string> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || (tab.mode !== "query" && tab.mode !== "pl-routine") || tab.autoCommit !== false || !tab.connectionId) {
      throw new Error("Manual transaction mode is no longer active for this query tab");
    }
    if (workspaceCloseInProgress || transactionInteractionBlocked(tab)) throw new Error(tab.txnNotice ?? t("backendErrors.transaction.busy"));
    const epoch = manualTransactionTargetEpoch(tab);
    const connectionId = tab.connectionId;
    const mode = tab.mode;
    const originalDatabase = tab.database;
    const originalCatalog = tab.catalog;
    const originalSchema = tab.schema;
    const ownsTabTarget = () => tabs.value.find((item) => item.id === id) === tab && tab.autoCommit === false && manualTransactionTargetEpoch(tab) === epoch && tab.connectionId === connectionId && tab.database === originalDatabase && tab.catalog === originalCatalog && tab.schema === originalSchema;
    const ownsStartTarget = () => ownsTabTarget() && (ownsReplay?.() ?? true);
    const sqlserver = isSqlServerTransactionTab(tab);
    if (sqlserver && pendingSqlServerTransactionEnds.has(id)) {
      await pendingSqlServerTransactionEnds.get(id);
      if (!ownsStartTarget()) throw new Error("Query tab changed while the manual transaction was starting");
      return ensureManualTransactionSession(id, database, schema, catalog, ownsReplay);
    }
    const pending = pendingManualTransactionStarts.get(id);
    if (pending?.epoch === epoch) return pending.promise;
    if (tab.txnSessionId) return tab.txnSessionId;

    if (sqlserver) {
      tab.txnStatus = "opening";
      if (!tab.txnIndependentConnectionExplained) {
        tab.txnNotice = i18n.global.t("toolbar.sqlserverIndependentTransaction");
        tab.txnIndependentConnectionExplained = true;
      }
    }
    let previousTransaction: TabWindowTransactionState | undefined;
    let inFlightReceipt: Promise<void> | undefined;
    let beginMayHaveOpened = false;
    const rollbackUnclaimedSession = async (sessionId: string) => {
      try {
        await api.rollbackManualTransaction(sessionId);
        beginMayHaveOpened = false;
      } catch (error) {
        if (ownsReplay && ownsTabTarget() && (!tab.txnSessionId || tab.txnSessionId === sessionId)) {
          tab.txnSessionId = sessionId;
          tab.txnStatus = "unknown";
          tab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
        }
        throw error;
      }
    };
    const start = (async () => {
      const guard = writeTransferredTransactionState(tab, "inFlight");
      if (guard) {
        inFlightReceipt = windowTransactionReceiptWrites.get(tab);
        previousTransaction = await guard;
      }
      if (!ownsStartTarget()) throw new Error("Query tab changed while the manual transaction was starting");
      beginMayHaveOpened = true;
      const sessionId = await (mode === "pl-routine" ? api.beginManualTransaction(connectionId, database, schema, catalog, id) : api.beginManualTransaction(connectionId, database, schema, catalog));
      if (!ownsStartTarget()) {
        await rollbackUnclaimedSession(sessionId);
        throw new Error("Query tab changed while the manual transaction was starting");
      }
      tab.txnSessionId = sessionId;
      reportTransferredTransactionState(tab, "open");
      await windowTransactionReceiptWrites.get(tab);
      if (!ownsStartTarget() || tab.txnSessionId !== sessionId) {
        if (ownsReplay && ownsTabTarget() && tab.txnSessionId === sessionId) {
          await rollbackUnclaimedSession(sessionId);
          if (ownsTabTarget() && tab.txnSessionId === sessionId) clearManualTransactionSession(tab, true);
        }
        throw new Error("Query tab changed while the manual transaction was starting");
      }
      if (sqlserver || mode === "pl-routine") tab.txnStatus = "active";
      else if (tab.txnStatus === "lost") {
        tab.txnStatus = undefined;
        tab.txnNotice = undefined;
      }
      if (mode === "pl-routine") tab.txnNotice = undefined;
      return sessionId;
    })()
      .catch(async (error) => {
        if (tabs.value.includes(tab) && pendingManualTransactionStarts.get(id)?.promise === start) {
          const notStarted = !beginMayHaveOpened || settlementDidNotStart(error) || isUnsupportedManualTransactionMethod(error);
          if (notStarted) {
            if (previousTransaction !== undefined && windowTransactionReceiptWrites.get(tab) === inFlightReceipt) {
              reportTransferredTransactionState(tab, previousTransaction);
              await windowTransactionReceiptWrites.get(tab);
            }
            if (sqlserver && ownsTabTarget()) {
              if (ownsStartTarget()) reportSqlServerTransactionError(tab, error);
              else if (tab.txnStatus === "opening") tab.txnStatus = undefined;
            }
          } else if (ownsStartTarget()) {
            tab.txnStatus = "unknown";
            tab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
          }
        }
        throw error;
      })
      .finally(() => {
        if (pendingManualTransactionStarts.get(id)?.promise === start) pendingManualTransactionStarts.delete(id);
      });
    pendingManualTransactionStarts.set(id, { epoch, promise: start });
    return start;
  }

  async function ensureActiveResultManualTransactionSession(id: string): Promise<string> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab) throw new Error(t("backendErrors.transaction.contextChanged"));
    const frozenTarget = activeResultExecutionTarget(id);
    if (!frozenTarget) return ensureManualTransactionSession(id, tab.database, tab.schema);

    const target = queryResultExecutionLocation(tab);
    const connection = useConnectionStore().getConfig(tab.connectionId);
    const schema = connectionQueryExecutionSchema(connection, target.database, target.schema, false);
    if (!matchesManualTransactionTarget(tab, { ...target, schema }, connection)) throw new Error(t("backendErrors.transaction.contextChanged"));
    return ensureManualTransactionSession(id, target.database, schema, target.catalog);
  }

  function setMongoQueryLanguage(id: string, language: MongoQueryLanguage) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mongoQueryLanguage === language) return;
    tab.mongoQueryLanguage = language === "sql" ? "sql" : undefined;
  }

  function setAutoCommit(id: string, autoCommit: boolean) {
    const tab = tabs.value.find((t) => t.id === id);
    if (tab) {
      if (tab.autoCommit !== autoCommit && manualTransactionRequiresSettlement(tab)) {
        void settleManualTransactions([tab]).then((allowed) => {
          if (allowed && tabs.value.includes(tab) && tab.autoCommit !== autoCommit) setAutoCommit(id, autoCommit);
        });
        return;
      }
      if (tab.autoCommit !== autoCommit) invalidateManualTransactionTarget(tab);
      const wasManual = tab.autoCommit === false;
      if (autoCommit && wasManual && isSqlServerTransactionTab(tab) && tab.txnSessionId) {
        void rollbackTransaction(id).then(() => {
          if (!tab.txnSessionId && tab.txnStatus !== "lost" && tab.txnStatus !== "unknown") tab.autoCommit = true;
        });
        return;
      }
      tab.autoCommit = autoCommit;
      if (autoCommit && wasManual) {
        if (tab.txnSessionId) {
          void rollbackTransaction(id, true).catch((error) => {
            if (isSqlServerTransactionTab(tab)) reportSqlServerTransactionError(tab, error);
          });
        } else {
          clearManualTransactionSession(tab);
        }
      }
    }
  }

  function markManualTransactionDirty(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.txnSessionId) return;
    const dbType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId));
    if (usesProvenReadOnlyStickyTransactionState(dbType)) tab.txnPossiblyDirty = true;
  }

  /** Reset only the sticky proven-read-only dirty bit while the session stays active. */
  function clearTxnPossiblyDirty(tab: { txnPossiblyDirty?: boolean }) {
    if (tab.txnPossiblyDirty !== undefined) tab.txnPossiblyDirty = false;
  }

  /** Whether an expired manual transaction still owes the user the
   *  `toolbar.txnAutoRolledBack` notice.
   *
   *  Sticky proven-read-only dialects (Oracle / OceanBase-Oracle / MySQL /
   *  PostgreSQL) track whether the session ever ran a statement that is not
   *  proven read-only: `txnPossiblyDirty` stays unset while every batch was
   *  proven read-only, so an idle expiry discarded no uncommitted work and the
   *  session can be rebuilt silently (#9831). Dialects without that tracking
   *  cannot tell a clean session from a dirty one, so they keep the notice. */
  function manualTransactionRollbackNoticeRequired(tab: { txnPossiblyDirty?: boolean }, dbType?: string): boolean {
    if (!usesProvenReadOnlyStickyTransactionState(dbType)) return true;
    return tab.txnPossiblyDirty === true;
  }

  /** Auto-commit tabs mirror the backend's report of an open explicit
   *  transaction. The flag is dropped whenever the tab stops pointing at the
   *  connection that reported it (target switch, tab close), so a stale badge
   *  can never outlive the session it describes. */
  function clearAutoCommitOpenTransaction(tab: QueryTab, sessionLost = false) {
    if (sessionLost) reportTransferredTransactionState(tab, tab.txnSessionId ? "open" : "idle");
    if (tab.autoCommitOpenTransaction !== undefined) tab.autoCommitOpenTransaction = false;
    tab.autoCommitSessionTxnRolledBack = undefined;
    tab.autoCommitSessionTxnRolledBackNotified = undefined;
  }

  function recordAutoCommitTransactionReport(tab: QueryTab, results: QueryResult[], ownsMysqlClient: boolean) {
    applyAutoCommitTransactionReport(tab, results);
    if (ownsMysqlClient && mysqlOpenTransactionReceipt(results) !== undefined) {
      reportTransferredTransactionState(tab, tab.txnSessionId || tab.autoCommitOpenTransaction ? "open" : "idle");
    }
  }

  /** Centralized manual-session cleanup. Clears every field tied to a manual
   *  transaction session exactly when that session is conclusively ended or
   *  discarded. Callers must not assign these fields individually. */
  function clearManualTransactionSession(tab: QueryTab, confirmedEnded = false) {
    if (confirmedEnded && tab.txnSessionId) reportTransferredTransactionState(tab, tab.autoCommitOpenTransaction ? "open" : "idle");
    tab.txnSessionId = undefined;
    tab.txnStatus = undefined;
    tab.txnAutoRolledBack = false;
    if (tab.txnPossiblyDirty !== undefined) tab.txnPossiblyDirty = false;
    transactionIndexRefreshTargets.delete(tab);
    postgresIndexRefreshTransactions.delete(tab);
  }

  /** Backend session was removed and rolled back after idle expiry: clear the
   *  sticky dirty state together with the session. A session proven read-only
   *  reports no lost work, so it gets no auto-rollback notice (#9831). */
  function markManualTransactionIdleExpired(tab: QueryTab) {
    const rollbackNoticeRequired = manualTransactionRollbackNoticeRequired(tab, effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId)));
    if (tab.txnSessionId) reportTransferredTransactionState(tab, tab.autoCommitOpenTransaction ? "open" : "idle");
    clearTxnPossiblyDirty(tab);
    tab.txnSessionId = undefined;
    tab.txnAutoRolledBack = rollbackNoticeRequired;
    transactionIndexRefreshTargets.delete(tab);
    postgresIndexRefreshTransactions.delete(tab);
  }

  /** An export observed the backend's idle-expiry error for the transaction it
   *  was reading through. Drop the dead session from its source tab so a retry
   *  stops sending the stale id. Returns false when no open tab owns it. */
  function noteExpiredManualTransaction(txnSessionId: string, error: unknown): boolean {
    const tab = tabs.value.find((item) => item.txnSessionId === txnSessionId);
    if (!tab) return false;
    if (isSqlServerTransactionTab(tab)) reportSqlServerTransactionError(tab, error);
    else markManualTransactionIdleExpired(tab);
    return true;
  }

  function rollbackTabTransaction(tab: QueryTab, options?: { resetAutoCommit?: boolean; resetAutoCommitDbType?: string }) {
    invalidateManualTransactionTarget(tab);
    invalidateMysqlClientSession(tab);
    if (tab.txnSessionId) void rollbackTransaction(tab.id, true);
    if (options?.resetAutoCommit) {
      // Callers switching a tab to another connection pass the target db type
      // explicitly: the tab still carries the previous connectionId at reset
      // time, and unbound file/saved-SQL tabs have none at all (which would
      // force auto-commit even when the default mode is manual, #8863).
      const dbType = options.resetAutoCommitDbType ?? useConnectionStore().getConfig(tab.connectionId)?.db_type;
      tab.autoCommit = defaultAutoCommitForDbTypeWithSetting(dbType);
    }
    clearTxnPossiblyDirty(tab);
    tab.txnAutoRolledBack = false;
    clearAutoCommitOpenTransaction(tab);
  }

  const pendingManualTransactionFinishes = new WeakMap<QueryTab, { sessionId: string; promise: Promise<void> }>();

  function isManualTransactionFinishing(id: string) {
    const tab = tabs.value.find((item) => item.id === id);
    return tab !== undefined && pendingManualTransactionFinishes.has(tab);
  }

  function finishTrackedManualTransaction(tab: QueryTab, sessionId: string, commit: boolean): Promise<void> {
    const pending = pendingManualTransactionFinishes.get(tab);
    if (pending?.sessionId === sessionId) return pending.promise;
    const routine = tab.mode === "pl-routine";
    const routineStore = routine && !commit ? useRoutineExecutionStore() : undefined;
    const originalWorkspace = routineStore?.workspaces[tab.id];
    const originalExecutionId = originalWorkspace?.executionId;
    let resolveFinish!: () => void;
    let rejectFinish!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFinish = resolve;
      rejectFinish = reject;
    });
    const entry = { sessionId, promise };
    pendingManualTransactionFinishes.set(tab, entry);
    void (async () => {
      let keepSession = false;
      try {
        if (commit) {
          await api.commitManualTransaction(sessionId);
          if (tab.txnSessionId === sessionId) flushTransactionIndexRefresh(tab);
        } else {
          await api.rollbackManualTransaction(sessionId);
          if (routineStore && originalExecutionId && routineStore.workspaces[tab.id] === originalWorkspace && tab.txnSessionId === sessionId && tabs.value.includes(tab)) {
            routineStore.acknowledgeTransactionRollback(tab.id, originalExecutionId, sessionId);
          }
        }
      } catch (error) {
        if (routine) {
          const backend = normalizeBackendError(error);
          const knownEnded = backend?.code === "DBX-TXN-1001" || backend?.transactionOutcome === "rolled_back" || backend?.transactionOutcome === "committed";
          const busy = backend?.operationOutcome === "not_started" && (backend.code === "DBX-TXN-1003" || backend.code === "DBX-TXN-1008");
          keepSession = !knownEnded;
          if (keepSession && !busy && tab.txnSessionId === sessionId) tab.txnStatus = "unknown";
        }
        throw error;
      } finally {
        // A mode or target switch may have started a replacement transaction.
        if (!keepSession && tab.txnSessionId === sessionId) clearManualTransactionSession(tab);
        if (pendingManualTransactionFinishes.get(tab) === entry) pendingManualTransactionFinishes.delete(tab);
      }
    })().then(resolveFinish, rejectFinish);
    return promise;
  }

  async function commitTransaction(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    const pending = pendingManualTransactionCommits.get(tab);
    if (pending && pending.sessionId === tab.txnSessionId) return pending.promise;
    if (transactionInteractionBlocked(tab) || tab.isExecuting || tab.isCancelling || tab.isExplaining) return;
    if (tab.mode === "pl-routine" && tab.txnSessionId && tab.txnStatus === "unknown") return;
    if (!tab.txnSessionId) {
      // Auto-commit tab (`Tx:A`) that keeps explicit user transactions: the
      // transaction lives on the tab's own connection, so COMMIT is an ordinary
      // statement on that connection.
      if (tab.autoCommitOpenTransaction) await executeCurrentSql("COMMIT", { tabId: tab.id });
      return;
    }
    if (isSqlServerTransactionTab(tab)) {
      if (tab.isExecuting || pendingSqlServerTransactionEnds.has(id)) return;
      const sessionId = tab.txnSessionId;
      const epoch = manualTransactionTargetEpoch(tab);
      tab.txnStatus = "ending";
      const ending = (async () => {
        try {
          await api.commitManualTransaction(sessionId);
          if (tab.txnSessionId === sessionId) {
            flushTransactionIndexRefresh(tab);
            clearManualTransactionSession(tab, true);
            if (manualTransactionTargetEpoch(tab) === epoch) tab.txnNotice = undefined;
          }
        } catch (error) {
          if (tab.txnSessionId === sessionId) {
            if (manualTransactionTargetEpoch(tab) === epoch) {
              reportSqlServerTransactionError(tab, error, "commit");
            } else clearManualTransactionSession(tab);
          }
        } finally {
          pendingSqlServerTransactionEnds.delete(id);
        }
      })();
      pendingSqlServerTransactionEnds.set(id, ending);
      return ending;
    }
    if (tab.mode === "pl-routine") return finishTrackedManualTransaction(tab, tab.txnSessionId, true);
    const sessionId = tab.txnSessionId;
    let resolveCommit!: () => void;
    let rejectCommit!: (error: unknown) => void;
    const committing = new Promise<void>((resolve, reject) => {
      resolveCommit = resolve;
      rejectCommit = reject;
    });
    const entry = { sessionId, promise: committing };
    pendingManualTransactionCommits.set(tab, entry);
    void (async () => {
      const databaseType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId));
      const oracleSettlement = databaseType === "oracle" || databaseType === "oceanbase-oracle";
      let dispatched = false;
      try {
        if (oracleSettlement) {
          const isTargetCurrent = createExecutionTargetGuard(tab.id);
          const ownsSession = () => tab.txnSessionId === sessionId && isTargetCurrent();
          await settleCapturedManualTransaction(tab, sessionId, "commit", ownsSession, true);
          return;
        }
        const request = api.commitManualTransaction(sessionId);
        dispatched = true;
        await request;
        if (tab.txnSessionId === sessionId) {
          flushTransactionIndexRefresh(tab);
          clearManualTransactionSession(tab, true);
        }
      } catch (error) {
        if (!oracleSettlement && tab.txnSessionId === sessionId) {
          const outcome = normalizeBackendError(error)?.transactionOutcome;
          if (!dispatched || outcome === "rolled_back" || outcome === "committed") {
            if (outcome === "committed") flushTransactionIndexRefresh(tab);
            clearManualTransactionSession(tab, outcome === "committed" || outcome === "rolled_back");
            if (dispatched) tab.txnNotice = t(outcome === "committed" ? "toolbar.txnCommitConfirmed" : "toolbar.txnRollbackConfirmed");
          } else if (settlementDidNotStart(error)) {
            tab.txnNotice = translateBackendError(i18n.global.t, error);
          } else {
            tab.txnStatus = "unknown";
            tab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
          }
        }
        throw error;
      } finally {
        if (pendingManualTransactionCommits.get(tab) === entry) pendingManualTransactionCommits.delete(tab);
      }
    })().then(resolveCommit, rejectCommit);
    return committing;
  }

  async function rollbackTransaction(id: string, detach = false) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || transactionInteractionBlocked(tab)) return;
    if (!tab.txnSessionId) {
      if (tab.autoCommitOpenTransaction) await executeCurrentSql("ROLLBACK", { tabId: tab.id });
      return;
    }
    if (isSqlServerTransactionTab(tab)) {
      const pending = pendingSqlServerTransactionEnds.get(id);
      if (pending) return pending;
      const sessionId = tab.txnSessionId;
      const epoch = manualTransactionTargetEpoch(tab);
      tab.txnStatus = "ending";
      const ending = (async () => {
        let rollbackRequested = false;
        try {
          if (tab.isExecuting && tab.executionId) {
            const cancellation = await api.cancelQueryAndWait(tab.executionId);
            if (!cancellation.terminal) {
              tab.txnStatus = "executing";
              tab.txnNotice = i18n.global.t("backendErrors.transaction.busy");
              return;
            }
          }
          if (tab.txnSessionId !== sessionId) return;
          rollbackRequested = true;
          await api.rollbackManualTransaction(sessionId);
          if (tab.txnSessionId === sessionId) {
            clearManualTransactionSession(tab, true);
            if (manualTransactionTargetEpoch(tab) === epoch) tab.txnNotice = undefined;
          }
        } catch (error) {
          if (tab.txnSessionId === sessionId) {
            if (manualTransactionTargetEpoch(tab) === epoch) reportSqlServerTransactionError(tab, error, rollbackRequested ? "rollback" : undefined);
            else {
              clearManualTransactionSession(tab);
              tab.txnNotice = translateBackendError(i18n.global.t, error);
            }
          }
        } finally {
          pendingSqlServerTransactionEnds.delete(id);
        }
      })();
      pendingSqlServerTransactionEnds.set(id, ending);
      return ending;
    }
    const sessionId = tab.txnSessionId;
    const commitPending = pendingManualTransactionCommits.get(tab)?.sessionId === sessionId;
    if (detach) {
      // Internal cleanup can detach an already replaced target, but a submitted
      // commit always keeps its original action on that session.
      clearManualTransactionSession(tab);
      if (!commitPending) {
        await api.rollbackManualTransaction(sessionId);
        reportTransferredTransactionState(tab, tab.txnSessionId || tab.autoCommitOpenTransaction ? "open" : "idle");
      }
      return;
    }
    if (commitPending || tab.isExecuting || tab.isCancelling || tab.isExplaining) return;
    if (tab.mode === "pl-routine") return finishTrackedManualTransaction(tab, sessionId, false);
    const epoch = manualTransactionTargetEpoch(tab);
    const ownsSession = () => tabs.value.includes(tab) && tab.txnSessionId === sessionId && manualTransactionTargetEpoch(tab) === epoch;
    pendingManualSettlements.add(tab);
    try {
      await settleCapturedManualTransaction(tab, sessionId, "rollback", ownsSession);
    } finally {
      pendingManualSettlements.delete(tab);
    }
  }

  function noteDiscardedRoutineTransaction(id: string, sessionId: string, reason?: PlRoutineTransactionEndReason) {
    const tab = tabs.value.find((item) => item.mode === "pl-routine" && item.id === id);
    if (!tab || tab.txnSessionId !== sessionId) return;
    clearManualTransactionSession(tab);
    const expiredOrClosed = reason === "expired_or_closed";
    tab.txnStatus = expiredOrClosed ? "lost" : "unknown";
    tab.txnNotice = expiredOrClosed ? undefined : i18n.global.t("routineExecution.unknown");
  }

  function updateEditorViewport(id: string, viewport: { scrollTop: number; scrollLeft: number }) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    const previous = tab.editorViewport;
    if (previous?.scrollTop === viewport.scrollTop && previous.scrollLeft === viewport.scrollLeft) return;
    tab.editorViewport = viewport;
    tab.editorViewportUpdatedAt = Date.now();
    if (previous || viewport.scrollTop !== 0 || viewport.scrollLeft !== 0) queueSavedSqlEditorPositionPersist(tab);
  }

  function updateTabUiState(id: string, patch: Partial<NonNullable<QueryTab["uiState"]>>) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return;
    tab.uiState = { ...tab.uiState, ...patch };
  }

  function updateTabPageUiState(id: string, mode: string, patch: Record<string, unknown>, owner?: QueryTab) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab || tab.mode !== mode || (owner && owner !== tab)) return;
    const nextPageState = sanitizeTabPageUiState({ ...(tab.uiState?.page?.[mode] ?? {}), ...patch });
    if (!nextPageState) return;
    const page = sanitizeTabPageUiState({ ...(tab.uiState?.page ?? {}), [mode]: nextPageState });
    if (!page) return;
    tab.uiState = { ...tab.uiState, page: page as NonNullable<QueryTab["uiState"]>["page"] };
  }

  function updateTabPageResult(id: string, mode: string, result: QueryResult | undefined, owner?: QueryTab) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab || tab.mode !== mode || (owner && owner !== tab)) return;
    if (!result) {
      clearResultPayload(tab);
      return;
    }
    tab.results = undefined;
    tab.activeResultIndex = undefined;
    assignDisplayedResult(tab, result);
    touchResult(tab);
    scheduleResultCacheTrim();
  }

  function updateEditorSelection(id: string, selection: { anchor: number; head: number }) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    const previous = tab.editorSelection;
    if (previous?.anchor === selection.anchor && previous.head === selection.head) return;
    tab.editorSelection = selection;
    tab.editorSelectionUpdatedAt = Date.now();
    if (previous || selection.anchor !== 0 || selection.head !== 0) queueSavedSqlEditorPositionPersist(tab);
  }

  function updateEditorFolds(id: string, folds: SavedSqlEditorFold[], document: string) {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab || tab.mode !== "query") return;
    if (!tab.savedSqlId && (tab.ddlViewer || tab.objectSource || tab.externalSqlPath)) return;
    if (savedSqlFoldDocument(tab.sql) !== document) return;
    const previous = tab.editorFolds?.ranges ?? [];
    if (previous.length === folds.length && previous.every((range, index) => range.from === folds[index].from && range.to === folds[index].to)) return;
    tab.editorFolds = createSavedSqlEditorFoldSnapshot(document, folds);
    queueSavedSqlEditorPositionPersist(tab);
  }

  function updateObjectBrowserViewport(id: string, viewport: ObjectBrowserViewport) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "objects") return;
    const previous = tab.objectBrowser?.viewport;
    if (previous?.scrollTop === viewport.scrollTop && previous.viewMode === viewport.viewMode) return;
    tab.objectBrowser = { ...tab.objectBrowser, viewport };
  }

  function updateObjectBrowserSearch(id: string, query: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "objects") return;
    if (tab.objectBrowser?.searchQuery === query) return;
    tab.objectBrowser = { ...tab.objectBrowser, searchQuery: query };
  }

  function updateObjectBrowserFilter(id: string, filter: ObjectBrowserFilter) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "objects" || tab.objectBrowser?.filter === filter) return;
    tab.objectBrowser = { ...tab.objectBrowser, filter };
  }

  function updateDatabaseSearchState(id: string, state: DatabaseSearchTabState) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "database-search") return;
    tab.databaseSearchState = state;
  }

  function updateNacosConfigEditorViewport(connectionId: string, namespace: string, viewport: NacosConfigEditorViewport) {
    if (!Number.isFinite(viewport.scrollTop) || !Number.isFinite(viewport.scrollLeft)) return;
    const tab = tabs.value.find((candidate) => candidate.mode === "nacos" && candidate.connectionId === connectionId && (candidate.nacosNamespace || "") === namespace);
    if (!tab) return;
    const next = {
      ...viewport,
      scrollTop: Math.max(0, Math.round(viewport.scrollTop)),
      scrollLeft: Math.max(0, Math.round(viewport.scrollLeft)),
    };
    const previous = tab.nacosConfigEditorViewport;
    if (previous?.namespace === next.namespace && previous.dataId === next.dataId && previous.group === next.group && previous.scrollTop === next.scrollTop && previous.scrollLeft === next.scrollLeft) {
      return;
    }
    tab.nacosConfigEditorViewport = next;
  }

  async function renameTab(id: string, title: string) {
    const trimmed = title.trim();
    if (!trimmed) return false;
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "query") return false;
    const previousTitle = tab.title;
    tab.title = trimmed;
    tab.customTitle = true;
    if (tab.externalSqlPath) tab.externalSqlCustomTitle = true;
    if (tab.savedSqlId) {
      try {
        const saved = await useSavedSqlStore().renameFile(tab.savedSqlId, trimmed);
        if (saved) {
          tab.title = saved.name;
        }
      } catch (error) {
        tab.title = previousTitle;
        useToast().toast(i18n.global.t("savedSql.renameFailed", { message: savedSqlErrorMessage(error, i18n.global.t) }), 5000);
        return false;
      }
    }
    return true;
  }

  /**
   * Sets (or clears, with an empty string) the user-chosen suffix shown after a
   * tab's title. The suffix replaces the automatic number for that tab only.
   */
  function setTabTitleSuffix(id: string, suffix: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return false;
    const trimmed = suffix.trim().slice(0, TAB_TITLE_SUFFIX_MAX_LENGTH);
    if (trimmed) tab.titleSuffix = trimmed;
    else delete tab.titleSuffix;
    return true;
  }

  function linkSavedSql(id: string, savedSqlId: string, title?: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    const wasLinkedToSameFile = tab.savedSqlId === savedSqlId;
    tab.savedSqlId = savedSqlId;
    tab.isDefaultQuery = useSavedSqlStore().getFile(savedSqlId)?.isDefaultQuery === true;
    tab.externalSqlPath = undefined;
    tab.externalSqlCustomTitle = undefined;
    tab.externalSqlEncoding = undefined;
    tab.externalSqlFileVersion = undefined;
    tab.externalSqlIgnoredFileVersion = undefined;
    tab.externalSqlFileMissing = undefined;
    if (title) {
      tab.title = title;
      tab.customTitle = true;
    }
    queueSqlDocumentBookmarks(tab);
    if (!wasLinkedToSameFile && tab.editorFolds?.ranges.length) {
      queueSavedSqlEditorPositionPersist(tab);
    }
  }

  function linkExternalSqlPath(id: string, path: string, title?: string, version?: QueryTab["externalSqlFileVersion"], encoding: QueryTab["externalSqlEncoding"] = "auto") {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    tab.externalSqlPath = path;
    tab.externalSqlEncoding = encoding;
    tab.externalSqlFileVersion = version;
    tab.externalSqlIgnoredFileVersion = undefined;
    tab.externalSqlFileMissing = undefined;
    tab.savedSqlId = undefined;
    tab.isDefaultQuery = false;
    tab.editorFolds = undefined;
    if (title && !tab.externalSqlCustomTitle) {
      tab.title = title;
      tab.customTitle = true;
    }
    markTabClean(tab);
    refreshExternalSqlFileTitles();
  }

  function currentSavedSqlExecutionTarget(): SavedSqlExecutionTarget | undefined {
    const activeTab = tabs.value.find((tab) => tab.id === activeTabId.value);
    const target = savedSqlExecutionTargetFromTab(activeTab);
    if (!target || !useConnectionStore().getConfig(target.connectionId)) return undefined;
    return target;
  }

  function applySavedSqlExecutionTarget(tab: QueryTab, target: SavedSqlExecutionTarget) {
    if (executionTargetMatches(tab, target)) return true;
    const preserveMysqlSession = tab.connectionId === target.connectionId && tab.database !== target.database && tab.catalog === undefined && target.catalog === undefined && target.schema === undefined && keepsMysqlClientSession(tab);
    return changeExecutionTarget(tab, () => writeExecutionTarget(tab, target, { persistSavedSqlTarget: false }, preserveMysqlSession), preserveMysqlSession);
  }

  function executionTargetMatches(tab: SavedSqlExecutionTarget, target: SavedSqlExecutionTarget) {
    return tab.connectionId === target.connectionId && tab.database === target.database && tab.catalog === target.catalog && tab.schema === target.schema;
  }

  async function saveAndSyncSavedSqlExecutionTarget(fileId: string, target: SavedSqlExecutionTarget, isFileCurrent: () => boolean, save: () => Promise<SavedSqlFile | undefined>) {
    const linkedTabs = () => tabs.value.filter((tab) => tab.savedSqlId === fileId);
    const linked = linkedTabs();
    const affected = linked.filter((tab) => !executionTargetMatches(tab, target));
    const guards = new Map(linked.map((tab) => [tab, createExecutionTargetGuard(tab.id)]));
    const isCurrent = () => {
      const current = linkedTabs();
      return !workspaceCloseInProgress && isFileCurrent() && current.length === linked.length && current.every((tab) => guards.get(tab)?.());
    };
    // Ordinary SQL can change the tab's database too, even without a transaction.
    const isBusy = (tab: QueryTab) => tab.isExecuting || tab.isCancelling || tab.isExplaining || manualTransactionStarting(tab) || transactionInteractionBlocked(tab);
    if (!isCurrent()) throw new Error(t("multiDbExecute.notExecuted"));
    if (linked.some(isBusy)) throw new Error(t("backendErrors.transaction.busy"));
    if (affected.some((tab) => manualTransactionRequiresSettlement(tab)) && !(await settleManualTransactions(affected, isCurrent))) throw new Error(t("multiDbExecute.notExecuted"));
    if (!isCurrent() || affected.some((tab) => manualTransactionRequiresSettlement(tab))) throw new Error(t("multiDbExecute.notExecuted"));
    if (linked.some(isBusy)) throw new Error(t("backendErrors.transaction.busy"));

    // Keep these tabs on the settled target until the saved file has been written.
    for (const tab of linked) pendingManualSettlements.add(tab);
    let saved: SavedSqlFile | undefined;
    try {
      saved = await save();
    } finally {
      for (const tab of linked) pendingManualSettlements.delete(tab);
    }
    if (!saved || saved.id !== fileId || !executionTargetMatches(saved, target)) throw new Error(t("multiDbExecute.notExecuted"));
    const options = { persistSavedSqlTarget: false };
    for (const tab of affected) {
      if (guards.get(tab)?.() && !isBusy(tab) && !manualTransactionRequiresSettlement(tab)) writeExecutionTarget(tab, target, options);
    }
    const syncError = linkedTabs().some((tab) => !executionTargetMatches(tab, target)) ? new Error(t("sqlLibrary.changeTargetTabSyncFailed")) : undefined;
    return { saved, syncError };
  }

  async function openDefaultQuery(target: SavedSqlExecutionTarget, bookmarkSnapshot?: Pick<QueryTab, "savedSqlId" | "sql" | "editorBookmarks">) {
    const file = await useSavedSqlStore().ensureDefaultQuery({ ...target, schema: undefined });
    // Another action may have opened this file while loading it. Its live
    // bookmarks take precedence over a recently closed snapshot.
    if (!tabs.value.some((tab) => tab.savedSqlId === file.id)) await refreshSavedSqlEditorPositions();
    const alreadyOpen = tabs.value.some((tab) => tab.savedSqlId === file.id);
    const id = openSavedSql(file);
    if (!alreadyOpen && bookmarkSnapshot?.savedSqlId === file.id && bookmarkSnapshot.editorBookmarks !== undefined) {
      updateEditorBookmarks(id, mapPersistedBookmarks(bookmarkSnapshot.sql, file.sql, bookmarkSnapshot.editorBookmarks));
    }
    return id;
  }

  function restoreDocumentBookmarks(id: string) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return;
    void restoreSqlDocumentBookmarks(tab, () => tabs.value.includes(tab)).catch((error) => {
      console.warn("[DBX][bookmarks:restore]", error);
    });
  }

  function openSavedSql(file: SavedSqlFile, options: OpenSavedSqlOptions = {}) {
    const targetMode = file.isDefaultQuery ? "saved" : (options.targetMode ?? useSettingsStore().editorSettings.savedSqlOpenTargetMode);
    const currentTarget = currentSavedSqlExecutionTarget();
    const resolvedCurrent = targetMode === "current" ? currentTarget : undefined;
    const effectiveConnectionId = file.connectionId || resolvedCurrent?.connectionId || currentTarget?.connectionId || "";
    const connection = effectiveConnectionId ? useConnectionStore().getConfig(effectiveConnectionId) : undefined;
    const fallbackDb = connection ? targetDefaultDatabase(connection) || connection.database : undefined;
    const target = file.isDefaultQuery ? savedSqlExecutionTargetFromFile(file) : resolveSavedSqlExecutionTarget(file, targetMode, resolvedCurrent ?? currentTarget, fallbackDb);
    const existing = tabs.value.find((tab) => tab.savedSqlId === file.id);
    if (existing) {
      existing.isDefaultQuery = file.isDefaultQuery === true;
      persistSavedSqlEditorPosition(existing);
      if (!existing.sql && existing.originalSql === undefined && file.sqlLoaded !== false) {
        hydrateSavedSqlTab(existing, file);
      }
      applySavedSqlExecutionTarget(existing, target);
      if (options.reveal) {
        existing.editorRevealRequest = { id: ++contentRevealSeq, line: options.reveal.line, column: options.reveal.column };
      }
      switchTab(existing.id);
      return existing.id;
    }

    const id = uuid();
    const restoredPosition = restoreSavedSqlEditorPosition(file.id, file.sql);
    const dbType = useConnectionStore().getConfig(target.connectionId)?.db_type;
    const tab: QueryTab = {
      id,
      title: file.name,
      customTitle: true,
      connectionId: target.connectionId,
      database: target.database,
      schema: target.schema,
      catalog: target.catalog,
      sql: file.sql,
      savedSqlId: file.id,
      isDefaultQuery: file.isDefaultQuery === true,
      originalSql: file.sql,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "query",
      autoCommit: defaultAutoCommitForDbTypeWithSetting(dbType),
      editorRevealRequest: options.reveal ? { id: ++contentRevealSeq, line: options.reveal.line, column: options.reveal.column } : undefined,
      editorSelection: restoredPosition.selection,
      editorViewport: restoredPosition.viewport,
      editorFolds: restoredPosition.folds,
    };
    registerOpenTab(tab);
    restoreDocumentBookmarks(id);
    return id;
  }

  function hydrateSavedSqlTab(tab: QueryTab, file: SavedSqlFile) {
    const restored = restoreSavedSqlEditorPosition(file.id, file.sql);
    const folds = restoreSavedSqlEditorFoldSnapshot(tab.editorFolds, file.sql) ?? restored.folds;
    setTabSql(tab, file.sql);
    tab.originalSql = file.sql;
    queueSqlDocumentBookmarks(tab);
    restoreDocumentBookmarks(tab.id);
    tab.editorSelection = restored.selection;
    tab.editorViewport = restored.viewport;
    tab.editorFolds = folds;
  }

  async function hydrateSavedSqlTabs() {
    await initSavedSqlEditorPositions();
    const savedSqlStore = useSavedSqlStore();
    const linkedTabs = tabs.value.filter((tab) => tab.savedSqlId && tab.sql === "" && tab.originalSql === undefined);
    const hasUnindexedSavedSqlTab = tabs.value.some((tab) => tab.savedSqlId && !savedSqlStore.getFile(tab.savedSqlId));
    if (linkedTabs.length > 0 && hasUnindexedSavedSqlTab) await savedSqlStore.initFromStorage();
    for (const tab of tabs.value) {
      if (tab.savedSqlId) tab.isDefaultQuery = savedSqlStore.getFile(tab.savedSqlId)?.isDefaultQuery === true;
    }
    for (const tab of linkedTabs) {
      const savedSqlId = tab.savedSqlId!;
      const file = await savedSqlStore.ensureFileContent(savedSqlId);
      // Loading can yield to typing, an AI replacement, relinking or tab close.
      // Only hydrate the same still-empty snapshot selected above.
      if (!file || !tabs.value.includes(tab) || tab.savedSqlId !== savedSqlId || tab.sql !== "" || tab.originalSql !== undefined) continue;
      tab.title = tab.customTitle ? tab.title : file.name;
      hydrateSavedSqlTab(tab, file);
    }
  }

  function togglePinnedTab(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    tab.pinned = !tab.pinned;
    tabs.value = orderPinnedFirst(tabs.value, (item) => !!item.pinned);

    const owner = groupForTab(id);
    if (owner) {
      const pinned = owner.tabIds.filter((tabId) => tabs.value.find((item) => item.id === tabId)?.pinned);
      const regular = owner.tabIds.filter((tabId) => !tabs.value.find((item) => item.id === tabId)?.pinned);
      owner.tabIds = [...pinned, ...regular];
    }
  }

  function reorderTab(id: string, targetId: string, position: "before" | "after") {
    const fromIdx = tabs.value.findIndex((t) => t.id === id);
    const toIdx = tabs.value.findIndex((t) => t.id === targetId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return false;

    const reordered = [...tabs.value];
    const [tab] = reordered.splice(fromIdx, 1);
    const newToIdx = reordered.findIndex((t) => t.id === targetId);
    reordered.splice(newToIdx + (position === "after" ? 1 : 0), 0, tab);
    const nextTabs = orderPinnedFirst(reordered, (item) => !!item.pinned);
    if (nextTabs.every((item, index) => item.id === tabs.value[index]?.id)) return false;
    tabs.value = nextTabs;

    const owner = groupForTab(id);
    if (owner) {
      const order = new Map(tabs.value.map((tab, index) => [tab.id, index]));
      owner.tabIds = [...owner.tabIds].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    }
    return true;
  }

  const savedSqlTargetRequests = new WeakMap<QueryTab, number>();
  let savedSqlTargetPersistenceActive = true;
  onScopeDispose(() => {
    savedSqlTargetPersistenceActive = false;
  });

  function createExecutionTargetGuard(id: string): () => boolean {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return () => false;
    const target = savedSqlExecutionTargetFromFile(tab);
    const revision = savedSqlTargetRequests.get(tab);
    const savedSqlId = tab.savedSqlId;
    const epoch = manualTransactionTargetEpoch(tab);
    return () => savedSqlTargetPersistenceActive && tabs.value.includes(tab) && savedSqlTargetRequests.get(tab) === revision && manualTransactionTargetEpoch(tab) === epoch && tab.savedSqlId === savedSqlId && executionTargetMatches(tab, target);
  }

  function persistSavedSqlExecutionTarget(tab: QueryTab, options: UpdateExecutionTargetOptions) {
    const revision = (savedSqlTargetRequests.get(tab) ?? 0) + 1;
    savedSqlTargetRequests.set(tab, revision);
    if (options.persistSavedSqlTarget === false || tab.mode !== "query" || !tab.savedSqlId) return;
    const savedSqlStore = useSavedSqlStore();
    const savedSqlId = tab.savedSqlId;
    const file = savedSqlStore.getFile(savedSqlId);
    if (file?.isDefaultQuery && (file.connectionId !== tab.connectionId || file.database !== tab.database || (file.catalog || "") !== (tab.catalog || ""))) {
      const target = savedSqlExecutionTargetFromTab(tab)!;
      applySavedSqlExecutionTarget(tab, savedSqlExecutionTargetFromFile(file));
      void flushDefaultQuery(tab)
        .then(() => openDefaultQuery(target))
        .catch(reportDefaultQuerySaveError);
      return;
    }
    void savedSqlStore
      .updateFileExecutionTarget(savedSqlId, {
        connectionId: tab.connectionId,
        database: tab.database,
        catalog: tab.catalog,
        schema: tab.schema,
      })
      .catch((error) => {
        console.warn("[DBX][saved-sql:target:error]", error);
        // A failed older request must not undo a newer target selection.
        if (!savedSqlTargetPersistenceActive || savedSqlTargetRequests.get(tab) !== revision || tab.savedSqlId !== savedSqlId || !tabs.value.includes(tab)) return;
        const saved = savedSqlStore.getFile(savedSqlId);
        if (saved) applySavedSqlExecutionTarget(tab, saved);
        useToast().toast(i18n.global.t("savedSql.saveFailed", { message: savedSqlErrorMessage(error, i18n.global.t) }), 5000);
      });
  }

  function changeExecutionTarget(tab: QueryTab, apply: () => void, preserveExplicitSession = false): boolean | Promise<boolean> {
    if (workspaceCloseInProgress || manualTransactionStarting(tab)) {
      useToast().toast(t("backendErrors.transaction.busy"), 5000);
      return false;
    }
    if (transactionInteractionBlocked(tab)) return false;
    if (!manualTransactionRequiresSettlement(tab) || (preserveExplicitSession && !tab.txnSessionId)) {
      apply();
      return true;
    }

    const isTargetCurrent = createExecutionTargetGuard(tab.id);
    const isCurrent = () => !workspaceCloseInProgress && isTargetCurrent();
    return settleManualTransactions([tab], isCurrent).then((settled) => {
      if (!settled || !isCurrent() || manualTransactionStarting(tab) || manualTransactionRequiresSettlement(tab)) return false;
      apply();
      return true;
    });
  }

  function keepsMysqlClientSession(tab: QueryTab) {
    const connection = useConnectionStore().getConfig(tab.connectionId);
    return tab.mode === "query" && tab.autoCommit !== false && connection?.db_type === "mysql" && effectiveDatabaseTypeForConnection(connection) === "mysql";
  }

  function writeExecutionTarget(tab: QueryTab, target: SavedSqlExecutionTarget, options: UpdateExecutionTargetOptions, preserveMysqlSession = false) {
    const connectionChanged = tab.connectionId !== target.connectionId;
    const namespaceChanged = connectionChanged || tab.database !== target.database || tab.catalog !== target.catalog;
    const clearsQuerySchema = !namespaceChanged && tab.mode === "query" && tab.schema && !target.schema && supportsClearableQuerySchema(useConnectionStore().getConfig(tab.connectionId)?.db_type);
    const wasExplaining = tab.isExplaining;
    if (wasExplaining) void cancelTabExplain(tab.id);
    if (preserveMysqlSession) invalidateManualTransactionTarget(tab);
    else rollbackTabTransaction(tab, connectionChanged ? { resetAutoCommit: true, resetAutoCommitDbType: useConnectionStore().getConfig(target.connectionId)?.db_type } : undefined);
    if (namespaceChanged) {
      void closeResultSession(tab);
      if (!preserveMysqlSession) void closeClientConnectionSession(tab);
    } else if (clearsQuerySchema) {
      queueTabSessionReset(tab);
    }
    tab.connectionId = target.connectionId;
    tab.database = target.database;
    tab.catalog = target.catalog;
    tab.schema = target.schema;
    // Only an explicit schema selection qualifies unqualified SQL Server names.
    tab.schemaQualifiesSql = target.schema !== undefined && options.schemaQualifiesSql === true ? true : undefined;
    if (namespaceChanged) {
      tab.objectBrowser = undefined;
      tab.tableMeta = undefined;
    } else if (tab.mode === "objects") {
      tab.objectBrowser = { ...tab.objectBrowser, schema: target.schema, filter: undefined, viewport: undefined };
    }
    if (namespaceChanged || clearsQuerySchema) {
      clearResultPayload(tab);
      tab.lastExecutedSql = undefined;
      tab.resultBaseSql = undefined;
      tab.resultSortedSql = undefined;
      clearResultReplay(tab);
    }
    if (namespaceChanged || clearsQuerySchema || wasExplaining) clearExplain(tab);
    persistSavedSqlExecutionTarget(tab, options);
  }

  function updateDatabase(id: string, database: string, options: UpdateExecutionTargetOptions = {}) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return false;
    if (tab.database === database) return true;
    const preserveMysqlSession = keepsMysqlClientSession(tab);
    return changeExecutionTarget(tab, () => writeExecutionTarget(tab, { connectionId: tab.connectionId, database, catalog: tab.catalog }, options, preserveMysqlSession), preserveMysqlSession);
  }

  /**
   * Editing a saved connection's default database (Connection dialog Save) only
   * updates the connection record — tabs opened before the edit keep whatever
   * database was snapshotted onto them at creation time (issue #7905). Re-point
   * every open tab that was still on the connection's old default over to the
   * new one, same as if the tab had just been created fresh.
   */
  function syncTabsDatabaseForConnectionEdit(connectionId: string, previousDatabase: string, nextDatabase: string) {
    if (previousDatabase === nextDatabase) return;
    for (const tab of tabs.value) {
      if (tab.connectionId === connectionId && tab.database === previousDatabase) updateDatabase(tab.id, nextDatabase);
    }
  }

  function updateCatalog(id: string, catalog: string | undefined, database: string, options: UpdateExecutionTargetOptions = {}) {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab) return false;
    if (tab.catalog === catalog && tab.database === database) return true;
    return changeExecutionTarget(tab, () => writeExecutionTarget(tab, { connectionId: tab.connectionId, database, catalog }, options));
  }

  function updateSchema(id: string, schema: string | undefined, options: UpdateExecutionTargetOptions = {}) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || transactionInteractionBlocked(tab)) return false;
    if (tab.schema === schema) {
      // 同一个 Schema 再次被显式选择时，也要把它提升为执行作用域。
      if (schema !== undefined && options.schemaQualifiesSql) tab.schemaQualifiesSql = true;
      return true;
    }
    return changeExecutionTarget(tab, () => writeExecutionTarget(tab, { ...savedSqlExecutionTargetFromFile(tab), schema }, options));
  }

  function updateConnection(id: string, connectionId: string, database = "", options: UpdateExecutionTargetOptions = {}) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return false;
    if (tab.connectionId === connectionId) return true;
    return changeExecutionTarget(tab, () => writeExecutionTarget(tab, { connectionId, database }, options));
  }

  function clearInvalidDataTabSortState(tab: QueryTab, columns: NonNullable<QueryTab["tableMeta"]>["columns"]): boolean {
    if (tab.mode !== "data") return false;
    const hasColumn = (name: string) => columns.some((column) => column.name === name);
    const structuredSortMissing = !!tab.resultSortColumn && !hasColumn(tab.resultSortColumn);
    const simpleOrderMissing = simpleDataGridOrderByReferencesMissingColumn(
      tab.orderByInput,
      columns.map((column) => column.name),
    );
    const structuredOrderMissing = simpleDataGridOrderByReferencesMissingColumn(
      tab.structuredOrderByInput,
      columns.map((column) => column.name),
    );
    if (!structuredSortMissing && !simpleOrderMissing && !structuredOrderMissing) return false;
    if (structuredSortMissing) {
      tab.resultSortColumn = undefined;
      tab.resultSortColumnIndex = undefined;
      tab.resultSortDirection = undefined;
      tab.resultSortMode = undefined;
      tab.resultSortedSql = undefined;
      tab.resultLocalSortOriginalRows = undefined;
      tab.resultLocalSortOriginalLargeValueCells = undefined;
      tab.resultLocalSortOriginalRawKeyCells = undefined;
      tab.resultLocalSortOriginalMongoDocuments = undefined;
      tab.resultLocalSortOriginalMongoCopyDocuments = undefined;
    }
    if (simpleOrderMissing) tab.orderByInput = undefined;
    if (structuredOrderMissing) tab.structuredOrderByInput = undefined;
    return true;
  }

  function clearInvalidDataTabSort(id: string): boolean {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.tableMeta?.columns.length) return false;
    return clearInvalidDataTabSortState(tab, tab.tableMeta.columns);
  }

  function setTableMeta(id: string, meta: NonNullable<QueryTab["tableMeta"]>, options: { rowIdentityPending?: boolean } = {}) {
    const tab = tabs.value.find((t) => t.id === id);
    if (tab) {
      if (options.rowIdentityPending) tab.tableMetaPending = true;
      tab.tableMeta = meta;
      // 记录写入时的连接元数据代次：disconnect/关库/死池重连会使该代次递增，
      // 代次失配视同冷缓存，即使位于 30s TTL 窗口内也会重建结构（issue #6623 /
      // PR #6640）。同一代次内的多次写入与连接Store保持一致，无需额外入参。
      tab.tableMetaGeneration = useConnectionStore().metadataGenerationFor(tab.connectionId, tab.database) ?? 0;
      tab.tableMetaUpdatedAt = Date.now();
      if (meta.columns.length > 0) clearInvalidDataTabSortState(tab, meta.columns);
      // 只有真实元数据（columns 非空）落地才结束行标识等待；多处调用方会先写
      // columns/primaryKeys 为空的占位身份（如 useNavigationTargets），不得
      // 借此提前解除编辑门控。失败/中止路径不清除——标签页保持只读是安全
      // 兜底，刷新或重开表会重新加载元数据恢复
      if (meta.columns.length > 0 && !options.rowIdentityPending) tab.tableMetaPending = false;
    }
  }

  function setObjectSource(id: string, objectSource: NonNullable<QueryTab["objectSource"]>) {
    const tab = tabs.value.find((t) => t.id === id);
    if (tab) {
      tab.objectSource = objectSource;
      tab.objectDetails = sourceDetails(tab, objectSource, tab.objectDetails?.section);
    }
  }

  function setExecuting(id: string, isExecuting: boolean) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    tab.isExecuting = isExecuting;
    tab.executingResultRunId = isExecuting ? null : undefined;
    tab.queryExecutionStartedAt = isExecuting ? Date.now() : undefined;
    if (!isExecuting) {
      tab.isCancelling = false;
      tab.executionId = undefined;
    }
  }

  function setExecutingWithId(id: string, executionId: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    tab.isExecuting = true;
    tab.executingResultRunId = null;
    tab.executionId = executionId;
    tab.isCancelling = false;
    tab.queryExecutionStartedAt = Date.now();
  }

  function clearExplain(tab: QueryTab) {
    tab.explainPlan = undefined;
    tab.explainTableResult = undefined;
    tab.explainError = undefined;
    tab.explainTableError = undefined;
    tab.explainSql = undefined;
    tab.explainTableSql = undefined;
    tab.lastExplainedSql = undefined;
    tab.isExplaining = false;
    tab.explainExecutionId = undefined;
    tab.explainClientSessionId = undefined;
  }

  function toErrorResult(e: any): NonNullable<QueryTab["result"]> {
    // Single funnel for every query execution failure, so backend messages DBX
    // knows about are shown in the active locale rather than as raw English.
    const error = normalizeBackendError(e) ?? undefined;
    const message = translateBackendError(i18n.global.t, e, e instanceof Error ? e.message : undefined);
    return markQueryResultRowsRaw({
      columns: ["Error"],
      execution_error: true,
      error,
      rows: [[message]],
      affected_rows: 0,
      execution_time_ms: 0,
    });
  }

  function setErrorResult(id: string, e: any) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return;
    clearResultReplay(tab);
    tab.resultSqlRecovery = { resultInputSql: null };
    const previousDisplayedResults = [tab.result, ...(tab.results ?? [])];
    tab.result = toErrorResult(e);
    tab.results = undefined;
    tab.activeResultIndex = undefined;
    if (previousDisplayedResults.some(Boolean)) {
      releaseReplacedResultLargeValues(tab, ...previousDisplayedResults);
    }
    // An error result is a replacement, not the previous dataset.
    publishResultGeneration(tab, "execute");
    tab.resultSessionId = undefined;
    tab.resultClientSessionId = undefined;
    tab.isExecuting = false;
    tab.isCancelling = false;
    tab.queryExecutionStartedAt = undefined;
    tab.executionId = undefined;
    tab.executingResultRunId = undefined;
    touchResult(tab);
  }

  function clearAcknowledgedCancelIfStillRunning(id: string, executionId: string) {
    setTimeout(() => {
      const current = tabs.value.find((t) => t.id === id);
      if (!current || current.executionId !== executionId || !current.isCancelling) {
        pendingResultRunRestores.delete(executionId);
        return;
      }
      finishBatchSqlExecution(current, executionId, true);
      current.isExecuting = false;
      current.isCancelling = false;
      current.executionId = undefined;
      current.executingResultRunId = undefined;
      current.queryExecutionStartedAt = undefined;
      if (!restorePendingResultRun(current, executionId)) {
        current.result = toErrorResult(new Error("Query canceled"));
        current.results = undefined;
        current.activeResultIndex = undefined;
        current.resultSessionId = undefined;
        current.resultClientSessionId = undefined;
        publishResultGeneration(current, "execute");
        touchResult(current);
      }
      clearLiveBatchSqlExecution(current, executionId);
    }, CANCEL_ACK_SETTLE_TIMEOUT_MS);
  }

  async function executeCurrentTab() {
    assertUpdateAllowsInteraction();
    const tab = tabs.value.find((t) => t.id === activeTabId.value);
    if (!tab || !tab.sql.trim()) return;

    await executeCurrentSql(tab.sql);
  }

  async function executeCurrentSql(sql: string, options?: { tabId?: string; skipRedisSafetyCheck?: boolean; sourceOffset?: number; openInNewResultTab?: boolean; syntaxDialect?: SqlParameterOptions["syntaxDialect"]; onExecutionStarted?: () => void; timeoutSecsOverride?: number }) {
    // Execution targets the requesting tab; only fall back to the global
    // active tab when the caller did not (or could not) capture one.
    const executionTabId = options?.tabId ?? activeTabId.value;
    if (!executionTabId) return;
    const tab = tabs.value.find((item) => item.id === executionTabId);
    if (tab && (tab.isExecuting || pendingResultRunPreparations.has(tab))) return false;
    const previousGridKey = tab ? resultGridInstanceKey(tab) : undefined;
    if (tab?.mode === "query") {
      tab.resultSortColumn = undefined;
      tab.resultSortColumnIndex = undefined;
      tab.resultSortDirection = undefined;
      tab.resultSortMode = undefined;
      tab.resultSortedSql = undefined;
    }
    const producedResult = await executeTabSql(executionTabId, sql, { resultBaseSql: sql, resultSortedSql: undefined, ...options });
    if (producedResult !== false) {
      const current = tabs.value.find((item) => item.id === executionTabId);
      if (current?.result) {
        current.resultGridRevision = uuid();
        if (current.activeResultRunId) syncActiveResultRunFromDisplayed(current);
        await nextTick();
        if (previousGridKey && options?.openInNewResultTab !== true) {
          clearDataGridPendingSnapshot(previousGridKey);
          clearDataGridViewSnapshot(previousGridKey);
        }
      }
    }
    return producedResult;
  }

  type LoadedEditableSource = {
    source: EditableQuerySource;
    analysis: EditableQueryInfo;
    tableMeta: NonNullable<QueryTab["tableMeta"]>;
  };

  type EditableSourceMetadataTarget = {
    source: EditableQuerySource;
    analysis: EditableQueryInfo;
    request: TableMetadataRequest;
    writeSchema?: string;
  };

  /**
   * Resolve result columns (by projection ordinal) back to exactly one base
   * column per source, then surface the resolved column comments and a
   * result->source mapping. Reuses the same database-aware binder
   * as the editability analysis, so `name AS username` (uniquely resolvable
   * unqualified alias) maps back to its physical column and quoted mixed-case
   * identifiers keep exact casing. Ambiguous or unresolved columns yield
   * `undefined` (no comment) instead of first-source-wins on a shared name.
   */
  function resolveResultColumnInfo(
    dbType: string,
    analysis: EditableQueryInfo,
    resultColumns: string[],
    loadedSources: LoadedEditableSource[],
    tableSources?: Array<{ source: EditableQuerySource; columns: readonly { name: string }[] }>,
  ): { comments: Array<string | undefined>; typeLabels: Array<string | undefined>; mapping: Array<QueryResultSourceColumnRef | undefined> } {
    const refs = resolveSourceColumnsByOrdinal(dbType, analysis, tableSources ?? loadedSources.map((loaded) => ({ source: loaded.source, columns: loaded.tableMeta.columns })), resultColumns.length);
    const comments: Array<string | undefined> = [];
    const typeLabels: Array<string | undefined> = [];
    const mapping: Array<QueryResultSourceColumnRef | undefined> = [];
    for (let index = 0; index < refs.length; index++) {
      const ref = refs[index];
      const loaded = ref ? loadedSources.find((entry) => entry.source.key === ref.sourceKey) : undefined;
      let column = ref ? loaded?.tableMeta.columns.find((candidate) => candidate.name === ref.sourceColumn) : undefined;
      if (!ref) {
        // Aggregates keep the base column's label (e.g. MAX(updated_at) AS
        // updated_at) but contain no direct column reference, so ordinal
        // binding intentionally leaves them unresolved. With a single source
        // there is no other table whose comment could leak, so resolve the
        // label/expression back to that source column for display only.
        column = singleSourceFallbackColumn(analysis, resultColumns[index], index, loadedSources, refs.length);
      }
      const comment = column?.comment?.trim();
      comments.push(comment || undefined);
      typeLabels.push(
        column
          ? formatMetadataColumnTypeLabel({
              dataType: column.data_type,
              characterMaximumLength: column.character_maximum_length,
              numericPrecision: column.numeric_precision,
              numericScale: column.numeric_scale,
              databaseType: dbType,
            }) || undefined
          : undefined,
      );
      if (ref && loaded) {
        mapping.push({
          ...ref,
          database: loaded.tableMeta.database,
          schema: loaded.tableMeta.schema,
          tableName: loaded.tableMeta.tableName,
        });
      } else {
        // A name-based display fallback is not proof of source identity; leave
        // the ordinal unmapped so writes/attribution never use a guess.
        mapping.push(undefined);
      }
    }
    return { comments, typeLabels, mapping };
  }

  /**
   * Resolve an otherwise unmapped result ordinal to a unique column of a single
   * source table. Used only for display metadata (comments/declared types).
   */
  function singleSourceFallbackColumn(analysis: EditableQueryInfo, resultColumn: string | undefined, index: number, loadedSources: LoadedEditableSource[], resultColumnCount: number) {
    if (loadedSources.length !== 1) return undefined;
    const source = loadedSources[0]!;
    const projection = !analysis.selectStar && analysis.columns.length === resultColumnCount ? analysis.columns[index] : undefined;
    const label = resultColumn?.trim();
    // A projection that aliases another expression must keep its exact bound
    // column when one exists; otherwise only use the label when the projection
    // expression actually refers to that identifier (MAX(updated_at)).
    const expressionReferencesLabel = !!projection?.expression && !!label && projectionExpressionReferencesIdentifier(projection.expression, label);
    const candidateName = projection?.sourceName ?? (expressionReferencesLabel || (analysis.selectStar && label) ? label : undefined);
    if (!candidateName) return undefined;
    const matches = source.tableMeta.columns.filter((column) => column.name.toLowerCase() === candidateName.toLowerCase());
    return matches.length === 1 ? matches[0] : undefined;
  }

  function projectionExpressionReferencesIdentifier(expression: string, identifier: string): boolean {
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^A-Za-z0-9_$])${escaped}([^A-Za-z0-9_$]|$)`, "i").test(expression);
  }

  function mysqlColumnIsGenerated(column: { extra: string | null }): boolean {
    const extra = column.extra?.trim().toLowerCase() ?? "";
    return extra.includes("virtual generated") || extra.includes("stored generated");
  }

  function groupedByExactlyOneSourcePrimaryKey(loaded: LoadedEditableSource, groupByRefs: Array<QueryResultSourceColumnRef | undefined>): boolean {
    const primaryKeys = loaded.tableMeta.primaryKeys;
    if (!primaryKeys.length || groupByRefs.length !== primaryKeys.length) return false;
    const groupedColumns = groupByRefs.flatMap((ref) => (ref?.sourceKey === loaded.source.key ? [ref.sourceColumn] : []));
    return groupedColumns.length === primaryKeys.length && new Set(groupedColumns).size === primaryKeys.length && primaryKeys.every((primaryKey) => groupedColumns.includes(primaryKey));
  }

  function canInsertIntoEditableQuerySource(tab: QueryTab, databaseType: DatabaseType | undefined, loaded: LoadedEditableSource, sourceColumns: readonly (string | undefined)[] | undefined): boolean {
    if (!canInsertTableRows(databaseType) || !sourceColumns?.length || !sourceColumns.every(Boolean)) return false;
    const knownTableType = knownEditableQuerySourceTableType(tab, loaded);
    return !knownTableType?.toUpperCase().includes("VIEW");
  }

  function knownEditableQuerySourceTableType(tab: QueryTab, loaded: LoadedEditableSource): string | undefined {
    return (
      loaded.tableMeta.tableType ??
      useConnectionStore()
        .lookupLocalCompletionTables(tab.connectionId!, loaded.tableMeta.database ?? tab.database, loaded.tableMeta.tableName, 20, loaded.tableMeta.schema, loaded.tableMeta.catalog)
        .find((table) => table.name.toLowerCase() === loaded.tableMeta.tableName.toLowerCase())?.type
    );
  }

  interface EditableQueryExecutionPreparation {
    sql: string;
    metadataSql: string;
    hiddenPrimaryKeys: HiddenPrimaryKeyProjection[];
    largeValuePreview: boolean;
  }

  /**
   * Pending "retry the original SQL once" state for query-mode executions whose
   * hidden PostgreSQL locator projection was rejected by the server (#12647).
   * Keyed by executionId: only the still-current execution may consume it.
   */
  const pendingQueryLocatorRetries = new Map<string, { connectionId: string; originalSql: string; tableKey: string }>();
  // External tables can reject system columns on a server whose regular tables support them.
  const queryTablesWithoutTupleLocator = new Set<string>();

  /**
   * Registers the original SQL behind a locator-bearing query rewrite so the
   * result-publication path can replay it once if the engine rejects the
   * rewrite (#12647). Keyed by executionId; consumed or dropped when that
   * execution finishes.
   */
  function registerEditableQueryLocatorRetry(tab: QueryTab, originalSql: string, tableKey: string) {
    if (!tab.executionId) return;
    pendingQueryLocatorRetries.set(tab.executionId, { connectionId: tab.connectionId!, originalSql, tableKey });
  }

  /**
   * Re-runs the untouched user SQL after the engine rejected its locator-bearing
   * rewrite. Deferred to the next tick so the failed rewrite's error result is
   * published (and observed) before the retry replaces it; the retry runs as an
   * ordinary query execution, so its own publication path stays untouched.
   */
  function scheduleQueryLocatorRetry(tab: QueryTab, originalSql: string, options: Parameters<typeof executeTabSql>[2]) {
    const epoch = manualTransactionTargetEpoch(tab);
    const cancelRequestCount = tab.cancelRequestCount;
    setTimeout(() => {
      if (tab.executionId || tab.cancelRequestCount !== cancelRequestCount || manualTransactionTargetEpoch(tab) !== epoch || findExecutionTab(tab.id) !== tab) return;
      void executeTabSql(tab.id, originalSql, { ...options, resultBaseSql: originalSql }).catch(() => undefined);
    }, 0);
  }

  function oracleCompletionTableType(tab: QueryTab, metadataDbType: string, database: string, schema: string, tableName: string, catalog?: string): string | undefined {
    if (metadataDbType !== "oracle" && metadataDbType !== "oceanbase-oracle" && metadataDbType !== "postgres") return undefined;
    const resolvedSchema = schema.trim() || tab.schema?.trim() || (metadataDbType === "postgres" ? "public" : "");
    if (!resolvedSchema) return undefined;
    const normalizeIdentifier = (value: string | undefined) => value?.trim().toLowerCase() ?? "";
    const targetName = normalizeIdentifier(tableName);
    const targetSchema = normalizeIdentifier(resolvedSchema);
    const targetCatalog = catalog?.trim() ? normalizeIdentifier(catalog) : undefined;
    const matches = useConnectionStore()
      .lookupLocalCompletionTables(tab.connectionId!, database, tableName, 20, resolvedSchema, catalog)
      .filter((table) => normalizeIdentifier(table.name) === targetName && normalizeIdentifier(table.schema) === targetSchema && (!targetCatalog || normalizeIdentifier(table.catalog) === targetCatalog));
    if (matches.length !== 1) return undefined;
    const match = matches[0]!;
    return match.tableType?.trim() || match.type?.toUpperCase();
  }

  function canUseQueryKeylessRowPredicate(databaseType: DatabaseType, loaded: LoadedEditableSource): boolean {
    // The hidden locator path is view-safe by construction: `resolveOracleRowIdSafety`
    // only stamps BASE TABLE, and PostgreSQL's own check below requires the known
    // type. Unknown/empty types keep main's keyless whole-row fallback (with its
    // warning banner) for auto-updatable views it cannot distinguish (#14596 review).
    if (isViewTableType(loaded.tableMeta.tableType) && (databaseType !== "postgres" || loaded.tableMeta.tableType?.trim().toUpperCase() === "VIEW")) return false;
    if (databaseType === "postgres" && loaded.tableMeta.tableType?.trim() && loaded.tableMeta.tableType?.trim().toUpperCase() !== "BASE TABLE") return false;
    if (loaded.tableMeta.columns.some((column) => column.resolved_table) && loaded.tableMeta.tableType?.trim().toUpperCase() !== "TABLE") return false;
    if (!canUseKeylessRowPredicate(databaseType, loaded.tableMeta.primaryKeys)) return false;
    if (databaseType === "oceanbase-oracle" && loaded.tableMeta.tableType?.trim().toUpperCase() !== "TABLE") return false;
    // Oracle: only a *known* view keeps the result read-only, matching the
    // table-data tab. A direct base table carries no stamped type — blocking on
    // an empty table type locked those tables out of the same keyless
    // whole-row fallback (with its warning banner) the data tab already
    // offers. ROWID injection stays separately guarded by
    // `shouldIncludeSyntheticRowId`, which still refuses unknown types (#14270).
    return databaseType !== "oracle" || !isViewTableType(loaded.tableMeta.tableType);
  }

  function applyQueryDisplayMetadata(tab: QueryTab, display: QueryDisplayMetadataReady) {
    if (display.resultColumnComments !== undefined) tab.resultColumnComments = display.resultColumnComments;
    if (display.resultColumnTypeLabels !== undefined) tab.resultColumnTypeLabels = display.resultColumnTypeLabels;
    if (display.queryDisplaySourceColumns !== undefined) tab.queryDisplaySourceColumns = display.queryDisplaySourceColumns;
  }

  function applyQueryMetadataPatch(tab: QueryTab, patch: QueryMetadataPatch, databaseType?: DatabaseType, database?: string) {
    tab.queryAnalysis = patch.queryAnalysis;
    tab.querySourceColumns = patch.querySourceColumns;
    tab.queryWriteTargets = patch.queryWriteTargets;
    tab.queryEditabilityReason = patch.queryEditabilityReason;
    tab.mongoEditTarget = undefined;
    tab.tableMeta = patch.tableMeta;
    tab.resultColumnComments = patch.resultColumnComments;
    tab.resultColumnTypeLabels = patch.resultColumnTypeLabels;
    tab.queryDisplaySourceColumns = patch.queryDisplaySourceColumns;

    if (patch.tableMeta?.tableName && tab.result?.sourceStatement && tab.result.sourceLabel) {
      const nextLabel = canonicalizeQueryResultSourceLabel(tab.result.sourceLabel, tab.result.sourceStatement, patch.tableMeta, {
        database: database ?? tab.database,
        databaseType,
      });
      if (nextLabel) {
        tab.result.sourceLabel = nextLabel;
        tab.result.sourceLabelKind = "source";
        const matching = tab.results?.find((result) => result === tab.result);
        if (matching) {
          matching.sourceLabel = nextLabel;
          matching.sourceLabelKind = "source";
        }
      }
    }
  }

  function resolveEditableSourceMetadataTarget(tab: QueryTab, analysis: EditableQueryInfo, source: EditableQuerySource, conn: ConnectionConfig | undefined, dbType: string, executionDatabase: string): EditableSourceMetadataTarget {
    // Oracle-family metadata rules (schema-less resolution + uppercase folding)
    // must follow the connection's effective database type. Callers built from
    // the raw connection db_type pass "jdbc" for a JDBC Oracle connection,
    // which would keep the service-name schema fallback and the query's
    // lowercase table spelling, so the write targets a non-existent table.
    const metadataDbType = effectiveDatabaseTypeForConnection(conn) || dbType;
    // Metadata must resolve in the same namespace as the query execution. An
    // empty query-tab database still executes in the connection's default DB,
    // while database-tree dialects and SQL Server 3-part names may override it
    // with a qualified source.
    const qualifiedSourceDatabase = dbType === "sqlserver" ? source.catalog : connectionUsesDatabaseObjectTreeMode(conn) ? source.schema : undefined;
    const metadataDatabase = qualifiedSourceDatabase || executionDatabase || conn?.database || tab.database;
    // SQL Server does not apply the query tab's selected schema to an
    // unqualified object reference. Resolve metadata through the login's
    // default schema (with the driver's dbo fallback) so metadata and writes
    // target the same object as the original SELECT.
    // PostgreSQL-compatible engines resolve an unquoted identifier by folding
    // it to lower case, so the query's original spelling is not addressable:
    // quoting it (grid saves) fails with `relation ... does not exist`
    // (issue #10567). Fold the SQL-text schema, not a tab-selected one — the
    // object tree already reports the stored spelling.
    const foldedSourceSchema = foldUnquotedPostgresMetadataIdentifier(metadataDbType, source.schema, source.schemaQuoted);
    // An OceanBase public synonym is eligible only for an unqualified name.
    // Keep the selected CURRENT_SCHEMA separate from an explicit SQL owner.
    const resolveInCurrentOceanbaseSchema = metadataDbType === "oceanbase-oracle" && !source.schema;
    const schema = foldedSourceSchema || (dbType === "sqlserver" || resolveInCurrentOceanbaseSchema ? "" : tab.schema) || "";
    // Oracle-family connection databases are service names, not schemas. When
    // the query does not qualify a schema, let the driver resolve the current
    // login user's schema instead of looking up metadata under the service name.
    // Unqualified agent-backed PostgreSQL-family queries run in the
    // connection's current search_path. Do not reinterpret the selected
    // database as a schema; the agent reports the visible relation's actual
    // namespace with the columns.
    const resolveAgentSearchPathSchema = (dbType === "vastbase" || dbType === "kingbase") && !source.schema && !tab.schema;
    // PostgreSQL-compatible unqualified names also resolve through the
    // connection's search_path. Keep the metadata request unqualified when no
    // schema was selected instead of assuming public (or the database name).
    const useCurrentPostgresSchema = (dbType === "postgres" || dbType === "kwdb") && !source.schema && !tab.schema;
    const resolvedSchema = (dbType === "sqlserver" && !source.schema) || (ORACLE_LIKE_METADATA_TYPES.has(metadataDbType) && !schema) || resolveAgentSearchPathSchema || useCurrentPostgresSchema ? "" : metadataSchemaForConnection(conn, metadataDatabase, schema || undefined);
    // DB2 and Dameng execution contexts already name a physical schema.
    // Only an explicit SQL schema token can require identifier folding.
    const preserveSchemaCase = source.schema ? source.schemaQuoted : metadataDbType === "db2" || metadataDbType === "dameng";
    const metadataSchema = normalizeUppercaseFoldedMetadataIdentifier(metadataDbType, resolvedSchema || undefined, preserveSchemaCase) || "";
    const metadataTableName = normalizeUppercaseFoldedMetadataIdentifier(metadataDbType, foldUnquotedPostgresMetadataIdentifier(metadataDbType, source.tableName, source.tableNameQuoted)!, source.tableNameQuoted)!;
    // An unqualified source resolves in the tab's current external catalog on
    // Doris-family federation: the statement executed there through the
    // catalog execution context, so the column lookup must carry the same
    // catalog or it searches the engine's internal catalog and finds no such
    // database/table. Qualified sources keep the catalog parsed from the SQL.
    const unqualifiedExecutionCatalog = !source.catalog && connectionIsDorisFamilyCatalogCapable(conn) ? tab.catalog : undefined;
    const metadataCatalog = normalizeUppercaseFoldedMetadataIdentifier(metadataDbType, source.catalog ?? unqualifiedExecutionCatalog, source.catalogQuoted);
    const metadataSource: EditableQuerySource = {
      ...source,
      catalog: metadataCatalog,
      schema: metadataSchema || undefined,
      tableName: metadataTableName,
    };
    // Keep SQL Server writes unqualified unless the SELECT source explicitly
    // named a schema, so SELECT and UPDATE resolve the same object.
    const writeSchema = dbType === "sqlserver" && !source.schema ? undefined : metadataSchema || undefined;
    const localTableType = oracleCompletionTableType(tab, metadataDbType, metadataDatabase, metadataSchema || (resolveInCurrentOceanbaseSchema ? tab.schema : undefined) || conn?.default_schema || "", metadataTableName, metadataCatalog);
    const knownTableType = localTableType ?? (tab.tableMeta?.tableName.toLowerCase() === metadataTableName.toLowerCase() && normalizeOptionalSchema(tab.tableMeta.schema) === normalizeOptionalSchema(metadataSchema) ? tab.tableMeta.tableType : undefined);
    return {
      source: metadataSource,
      analysis: normalizeUppercaseFoldedQueryAnalysis(metadataDbType, cloneAnalysisForSource(analysis, metadataSource), metadataSchema || undefined, metadataTableName),
      writeSchema,
      request: {
        connectionId: tab.connectionId!,
        database: metadataDatabase,
        schema: metadataSchema,
        ...(resolveInCurrentOceanbaseSchema && tab.schema ? { currentSchema: tab.schema } : {}),
        tableName: metadataTableName,
        tableType: knownTableType,
        databaseType: dbType,
        driverProfile: conn?.driver_profile || conn?.db_type,
        catalog: metadataCatalog,
      },
    };
  }

  function loadedEditableSourceFromMetadata(target: EditableSourceMetadataTarget, metadata: Awaited<ReturnType<typeof loadTableMetadata>>["metadata"]): LoadedEditableSource {
    const usesReportedSchema = target.request.databaseType === "vastbase" || target.request.databaseType === "kingbase";
    const resolvedTarget = metadata.columns.find((column) => column.resolved_table);
    const writeSchema = resolvedTarget?.resolved_schema ?? (usesReportedSchema && !target.writeSchema ? metadata.schema : target.writeSchema || target.request.currentSchema);
    return {
      source: target.source,
      analysis: target.analysis,
      tableMeta: {
        catalog: target.request.catalog,
        database: target.request.database,
        schema: writeSchema,
        tableName: resolvedTarget?.resolved_table ?? target.request.tableName,
        tableType: metadata.tableType,
        columns: metadata.columns,
        primaryKeys: metadata.primaryKeys,
        ...(metadata.accessMethod ? { accessMethod: metadata.accessMethod } : {}),
        ...(metadata.virtualPrimaryKeys?.length ? { virtualPrimaryKeys: metadata.virtualPrimaryKeys } : {}),
      },
    };
  }

  function loadedEditableSourceFromColumns(target: EditableSourceMetadataTarget, loadedColumns: Awaited<ReturnType<typeof loadTableColumns>>): LoadedEditableSource {
    const usesReportedSchema = target.request.databaseType === "vastbase" || target.request.databaseType === "kingbase";
    const writeSchema = usesReportedSchema && !target.writeSchema ? loadedColumns.schema : target.writeSchema;
    return {
      source: target.source,
      analysis: target.analysis,
      tableMeta: {
        catalog: target.request.catalog,
        database: target.request.database,
        schema: writeSchema,
        tableName: target.request.tableName,
        tableType: loadedColumns.tableType,
        columns: loadedColumns.columns,
        // MySQL getColumns already marks declared primary-key columns. Keep the
        // columns-only path free of index discovery while allowing grouped
        // results to prove that one physical row is uniquely identifiable.
        primaryKeys: target.request.databaseType === "mysql" && target.request.driverProfile === "mysql" ? loadedColumns.columns.filter((column) => column.is_primary_key).map((column) => column.name) : [],
      },
    };
  }

  async function loadEditableQuerySource(tab: QueryTab, analysis: EditableQueryInfo, source: EditableQuerySource, conn: ConnectionConfig | undefined, dbType: string, executionDatabase: string, traceId?: string, elapsed?: () => string): Promise<LoadedEditableSource> {
    const target = resolveEditableSourceMetadataTarget(tab, analysis, source, conn, dbType, executionDatabase);
    queryExecutionLog("info", "metadata:table:start", {
      traceId,
      schema: target.request.schema,
      table: target.request.tableName,
      alias: source.alias,
      elapsed: elapsed?.(),
    });
    const loadedMetadata = await loadTableMetadata({
      ...target.request,
      traceLogger: (event) => queryExecutionLog("debug", "metadata:table-trace", { sourceTraceId: traceId, ...event }),
    });
    const columns = loadedMetadata.metadata.columns;
    const primaryKeys = loadedMetadata.metadata.primaryKeys;
    queryExecutionLog("info", "metadata:table:done", {
      traceId,
      columnCount: columns.length,
      primaryKeyCount: primaryKeys.length,
      cacheStatus: loadedMetadata.cacheStatus,
      ageMs: Math.round(loadedMetadata.ageMs),
      elapsed: elapsed?.(),
    });
    return loadedEditableSourceFromMetadata(target, loadedMetadata.metadata);
  }

  /**
   * Load JOIN/source table metadata in two phases so result headers can show
   * comments and declared type lengths as soon as columns return, without
   * waiting for index discovery / editability.
   */
  async function loadEditableSourcesWithEarlyDisplay(
    tab: QueryTab,
    analysis: EditableQueryInfo,
    sources: EditableQuerySource[],
    conn: ConnectionConfig | undefined,
    dbType: string,
    executionDatabase: string,
    traceId: string | undefined,
    elapsed: (() => string) | undefined,
    onDisplayReady?: (display: QueryDisplayMetadataReady) => void,
  ): Promise<LoadedEditableSource[]> {
    const targets = sources.map((source) => resolveEditableSourceMetadataTarget(tab, analysis, source, conn, dbType, executionDatabase));
    const limiterScope = `${GROUPED_DISPLAY_LIMITER_SCOPE_PREFIX}${tab.connectionId}`;

    const columnSources = await Promise.all(
      targets.map((target) =>
        groupedDisplayMetadataLimiter.run(limiterScope, "query-column-comments", async () => {
          const loadedColumns = await loadTableColumns({
            ...target.request,
            traceLogger: (event) => queryExecutionLog("debug", "metadata:table-columns-trace", { sourceTraceId: traceId, ...event }),
          });
          return loadedEditableSourceFromColumns(target, loadedColumns);
        }),
      ),
    );

    if (onDisplayReady && tab.result?.columns.length) {
      const displayInfo = resolveResultColumnInfo(dbType, analysis, tab.result.columns, columnSources);
      onDisplayReady({
        resultColumnComments: displayInfo.comments,
        resultColumnTypeLabels: displayInfo.typeLabels,
        queryDisplaySourceColumns: displayInfo.mapping,
      });
    }

    // Columns are warm in the shared cache; full loads only pay for indexes /
    // primary-key resolution needed by editability. Multi-source stays bounded.
    return Promise.all(sources.map((source) => groupedDisplayMetadataLimiter.run(limiterScope, "query-table-metadata", async () => loadEditableQuerySource(tab, analysis, source, conn, dbType, executionDatabase, traceId, elapsed))));
  }

  function missingPrimaryKeysForSource(databaseType: DatabaseType, primaryKeys: string[], analysis: EditableQueryInfo, sourceKey: string): string[] {
    if (analysis.selectStar) return [];
    const selectedColumns = new Set(
      analysis.columns.flatMap((column) => {
        if (!column.sourceName || column.sourceKey !== sourceKey) return [];
        if ((databaseType === "oracle" || databaseType === "oceanbase-oracle") && !column.sourceNameQuoted && column.sourceName.toUpperCase() === "ROWID") return [DBX_ROWID_COLUMN, column.sourceName];
        return [column.sourceName];
      }),
    );
    return primaryKeys.filter((primaryKey) => !selectedColumns.has(primaryKey));
  }

  function oracleRowIdIsSafeForQuery(tab: QueryTab, loaded: LoadedEditableSource, databaseType?: DatabaseType): boolean {
    const knownType = loaded.tableMeta.tableType?.trim().toUpperCase();
    if (knownType) return knownType === "TABLE" || (databaseType === "postgres" && knownType === "BASE TABLE");
    const connectionStore = useConnectionStore();
    const normalizeIdentifier = (value: string | undefined) => value?.trim().toLowerCase() ?? "";
    const targetName = normalizeIdentifier(loaded.tableMeta.tableName);
    const resolvedSchema = loaded.tableMeta.schema?.trim() || tab.schema?.trim() || connectionStore.getConfig(tab.connectionId!)?.default_schema?.trim() || (databaseType === "postgres" ? "public" : "");
    // PostgreSQL resolves unqualified names through the session search_path, not
    // always `public`: the tab's schema and the connection's default schema come
    // first, and `public` only remains the last-resort assumption when neither is
    // known. `tableoid` still pins the physical relation, so a wrong guess here
    // can only cost the fast path, never write correctness.
    if (!resolvedSchema) return false;
    const targetSchema = normalizeIdentifier(resolvedSchema);
    const targetCatalog = loaded.tableMeta.catalog?.trim() ? normalizeIdentifier(loaded.tableMeta.catalog) : undefined;
    const matches = connectionStore
      .lookupLocalCompletionTables(tab.connectionId!, loaded.tableMeta.database ?? tab.database, loaded.tableMeta.tableName, 20, resolvedSchema, loaded.tableMeta.catalog)
      .filter((table) => normalizeIdentifier(table.name) === targetName && normalizeIdentifier(table.schema) === targetSchema && (!targetCatalog || normalizeIdentifier(table.catalog) === targetCatalog));
    return matches.length === 1 && matches[0]?.type === "table";
  }

  async function resolveOracleRowIdSafety(tab: QueryTab, loaded: LoadedEditableSource, databaseType: DatabaseType): Promise<boolean> {
    if (oracleRowIdIsSafeForQuery(tab, loaded, databaseType)) return true;
    if (loaded.tableMeta.tableType?.trim()) return false;
    // Never enumerate an Oracle/OB schema on the query execution path: large
    // schemas can make this optional editability check take minutes (#8462).
    if (databaseType === "oracle" || databaseType === "oceanbase-oracle") return false;

    const connection = useConnectionStore().getConfig(tab.connectionId!);
    const schema = loaded.tableMeta.schema?.trim() || tab.schema?.trim() || connection?.default_schema?.trim() || "";
    const tables = await api.listTables(tab.connectionId!, loaded.tableMeta.database ?? tab.database, schema, loaded.tableMeta.tableName);
    const exactMatches = tables.filter((table) => table.name === loaded.tableMeta.tableName);
    if (exactMatches.length !== 1) return false;

    loaded.tableMeta.tableType = exactMatches[0]!.table_type;
    updateCachedTableMetadataType(
      {
        connectionId: tab.connectionId!,
        database: loaded.tableMeta.database ?? tab.database,
        schema: loaded.tableMeta.schema,
        tableName: loaded.tableMeta.tableName,
        databaseType,
        driverProfile: connection?.driver_profile || connection?.db_type,
        catalog: loaded.tableMeta.catalog,
      },
      loaded.tableMeta.tableType,
    );
    return oracleRowIdIsSafeForQuery(tab, loaded, databaseType);
  }

  function primaryKeyIndex(indexes: IndexInfo[]): IndexInfo | undefined {
    return indexes.find((index) => !index.filter && index.columns.length > 0 && index.is_primary);
  }

  function buildHiddenPrimaryKeyPreparation(tab: QueryTab, sql: string, databaseType: DatabaseType, loaded: LoadedEditableSource, primaryKeys: string[], declaredPrimaryKeys: string[], traceId: string, elapsed: () => string): EditableQueryExecutionPreparation {
    const metadataAnalysis = expandStarProjectionColumnsForSource(bindColumnsForSource(databaseType, loaded.analysis, loaded.source, loaded.tableMeta.columns), loaded.source, loaded.tableMeta.columns);
    const stableLobSource = databaseType === "oracle" || databaseType === "oceanbase-oracle" ? oracleRowIdIsSafeForQuery(tab, loaded, databaseType) : databaseType === "db2";
    const largeValuePreview =
      (databaseType === "oracle" || databaseType === "oceanbase-oracle" || databaseType === "db2") &&
      primaryKeys.length > 0 &&
      stableLobSource &&
      columnsAllowDeferredLobMarkers(loaded.tableMeta.columns) &&
      queryProjectsDeferredLob(databaseType, metadataAnalysis, loaded.source.key, loaded.tableMeta.columns);
    const unchanged = { sql, metadataSql: sql, hiddenPrimaryKeys: [], largeValuePreview };
    if (hasTopLevelKeyword(sql, ["GROUP", "HAVING"], databaseType)) return unchanged;
    const missingPrimaryKeys =
      declaredPrimaryKeys.length === 0
        ? primaryKeys.filter(
            (primaryKey) => !((databaseType === "oracle" || databaseType === "oceanbase-oracle") && primaryKey === DBX_ROWID_COLUMN && metadataAnalysis.columns.some((column) => column.sourceKey === loaded.source.key && !column.sourceNameQuoted && column.sourceName?.toUpperCase() === "ROWID")),
          )
        : missingPrimaryKeysForSource(databaseType, primaryKeys, metadataAnalysis, loaded.source.key);
    if (missingPrimaryKeys.length === 0) return unchanged;
    const primaryKeySet = new Set(primaryKeys);
    const hasWritableProjection = metadataAnalysis.selectStar ? loaded.tableMeta.columns.some((column) => !primaryKeySet.has(column.name)) : metadataAnalysis.columns.some((column) => column.sourceName && column.sourceKey === loaded.source.key && !primaryKeySet.has(column.sourceName));
    if (!hasWritableProjection) return unchanged;

    const rewritten = buildQueryWithHiddenPrimaryKeys({
      sql,
      databaseType,
      primaryKeys: missingPrimaryKeys,
      existingResultNames: metadataAnalysis.selectStar ? loaded.tableMeta.columns.map((column) => column.name) : metadataAnalysis.columns.map((column) => column.resultName),
      sourceExpressions:
        missingPrimaryKeys.includes(DBX_ROWID_COLUMN) && (databaseType === "oracle" || databaseType === "oceanbase-oracle" || databaseType === "xugu" || databaseType === "postgres")
          ? {
              [DBX_ROWID_COLUMN]: databaseType === "xugu" ? "ROWID" : databaseType === "postgres" ? "tableoid::text || ':' || ctid::text || ':' || xmin::text" : "ROWIDTOCHAR(ROWID)",
            }
          : undefined,
    });
    if (!rewritten) return unchanged;
    queryExecutionLog("info", "hidden-primary-keys", {
      traceId,
      table: loaded.tableMeta.tableName,
      keyCount: rewritten.projections.length,
      elapsed: elapsed(),
    });
    return { sql: rewritten.sql, metadataSql: rewritten.sql, hiddenPrimaryKeys: rewritten.projections, largeValuePreview };
  }

  async function prepareEditableQueryExecution(tab: QueryTab, sql: string, conn: ConnectionConfig | undefined, databaseType: DatabaseType | undefined, executionDatabase: string, traceId: string, elapsed: () => string): Promise<EditableQueryExecutionPreparation> {
    const unchanged = { sql, metadataSql: sql, hiddenPrimaryKeys: [], largeValuePreview: false };
    if (!databaseType || !HIDDEN_QUERY_KEY_DATABASE_TYPES.has(databaseType) || !tab.connectionId) return unchanged;

    try {
      if (hasTopLevelKeyword(sql, ["GROUP", "HAVING"], databaseType)) return unchanged;
      const editability = analyzeEditableQueryEditability(sql);
      if (!editability.editable || !editability.analysis) return unchanged;
      const analysis = editability.analysis;
      if (analysis.groupByColumns?.length || analysis.hasHavingClause) return unchanged;
      const sources = editableQuerySources(analysis);
      if (sources.length !== 1 || analysis.distinct) return unchanged;
      const source = sources[0]!;
      const wholeSourceProjected = projectsAllColumnsForSource(analysis, source.key);
      const hasDirectSourceProjection = analysis.columns.some((column) => Boolean(column.sourceName) && (!column.sourceKey || column.sourceKey === source.key));
      if (!wholeSourceProjected && !hasDirectSourceProjection) return unchanged;
      // Whole-source projections already include declared primary keys. Oracle, OceanBase Oracle,
      // Xugu, and PostgreSQL may need a synthetic key, while DB2 needs column metadata to
      // decide whether LOB materialization can be deferred safely.
      if (databaseType !== "oracle" && databaseType !== "oceanbase-oracle" && databaseType !== "xugu" && databaseType !== "db2" && databaseType !== "postgres" && wholeSourceProjected) return unchanged;

      const target = resolveEditableSourceMetadataTarget(tab, analysis, source, conn, databaseType, executionDatabase);
      const cached = getCachedTableMetadata(target.request);
      // Dameng dictionary reads can be much slower than the user's SELECT.
      // Cold metadata only enriches editing: dispatch the original SQL first,
      // then let analyzeQueryMetadataInBackground populate the shared cache.
      // Do not start a competing dictionary request before the result arrives.
      if (databaseType === "dameng" && !cached) {
        queryExecutionLog("info", "metadata:preflight:deferred", { traceId, table: target.request.tableName, databaseType, elapsed: elapsed() });
        return unchanged;
      }
      let loaded = cached ? loadedEditableSourceFromMetadata(target, cached.metadata) : undefined;
      if (!cached && (databaseType === "oracle" || databaseType === "xugu")) {
        // Oracle column discovery can be slow. A star projection over a table
        // with a declared primary key already returns the complete row identity,
        // so SQL can start while the full metadata needed for editing loads.
        const fullMetadataPromise = loadTableMetadata({
          ...target.request,
          traceLogger: (event) => queryExecutionLog("debug", "metadata:table-trace", { sourceTraceId: traceId, ...event }),
        });
        void fullMetadataPromise.catch((error) => queryExecutionLog("warn", "metadata:table-prefetch:failed", { traceId, error, elapsed: elapsed() }));
        // Synonyms and views often have no directly reported primary index.
        // Bound the full metadata wait as well, including named projections,
        // and start its deadline before waiting for indexes so both share it.
        // Manual transactions still need their first-run type/LOB metadata.
        const preparedMetadata = tab.autoCommit !== false ? waitForQueryMetadataPreflight(fullMetadataPromise) : fullMetadataPromise;
        // The primary-index shortcut can return before this promise is awaited;
        // the original prefetch already records errors in that background path.
        void preparedMetadata.catch(() => undefined);
        const wholeSourceAutoCommit = projectsAllColumnsForSource(target.analysis, target.source.key) && tab.autoCommit !== false;
        if (wholeSourceAutoCommit) {
          const indexes = await waitForQueryMetadataPreflight(loadTableIndexes(target.request));
          if (indexes === QUERY_METADATA_PREFLIGHT_TIMEOUT) {
            queryExecutionLog("info", "metadata:preflight:timeout", {
              traceId,
              table: target.request.tableName,
              budgetMs: QUERY_METADATA_PREFLIGHT_BUDGET_MS,
              elapsed: elapsed(),
            });
            return unchanged;
          }
          if (primaryKeyIndex(indexes)) return unchanged;
        }
        const metadata = await preparedMetadata;
        if (metadata === QUERY_METADATA_PREFLIGHT_TIMEOUT) {
          queryExecutionLog("info", "metadata:preflight:timeout", {
            traceId,
            table: target.request.tableName,
            budgetMs: QUERY_METADATA_PREFLIGHT_BUDGET_MS,
            elapsed: elapsed(),
          });
          return unchanged;
        }
        loaded = loadedEditableSourceFromMetadata(target, metadata.metadata);
      }

      if (!loaded) {
        // 可编辑性所需的源表元数据加载，对所有数据库统一施加预算上限：慢元数据
        // （如 SQLServer 只读账号、宽表、跨 schema 同义词）超时则先显示查询结果、
        // 放弃本次结果可编辑；loadEditableQuerySource 仍在后台完成加载并写入缓存，
        // 下次打开同一查询即可编辑（原先仅 Oracle/Xugu 有预算，其它库会被慢元数据阻塞）。
        const loadedOrTimeout = await waitForQueryMetadataPreflight(loadEditableQuerySource(tab, analysis, source, conn, databaseType, executionDatabase, traceId, elapsed));
        if (loadedOrTimeout === QUERY_METADATA_PREFLIGHT_TIMEOUT) {
          queryExecutionLog("info", "metadata:preflight:timeout", {
            traceId,
            table: target.request.tableName,
            budgetMs: QUERY_METADATA_PREFLIGHT_BUDGET_MS,
            elapsed: elapsed(),
          });
          return unchanged;
        }
        loaded = loadedOrTimeout;
      }
      if (loaded.tableMeta.columns.length === 0) return unchanged;
      if (loaded.tableMeta.tableType?.toUpperCase().includes("VIEW")) return unchanged;
      const primaryKeys = loaded.tableMeta.primaryKeys;
      const { connectionId, database, schema, catalog, tableName } = target.request;
      const tableKey = JSON.stringify([connectionId, database, schema || "public", catalog, tableName]);
      const postgresCtidRowId =
        databaseType === "postgres" && primaryKeys.length === 0 && postgresAccessMethodSupportsTupleLocator(loaded.tableMeta.accessMethod) && !postgresTupleLocatorUnsupportedEngine(conn) && !rowIdLocatorUnsupported(tab.connectionId, tableKey) && !queryTablesWithoutTupleLocator.has(tableKey);
      const syntheticRowId = postgresCtidRowId || ((databaseType === "oracle" || databaseType === "oceanbase-oracle" || databaseType === "xugu") && usesSyntheticRowIdKey(databaseType, primaryKeys, loaded.tableMeta.tableType));
      // Base tables without a natural identifier use the same physical row locator
      // as table-data tabs (Oracle, OceanBase Oracle, Xugu, and PostgreSQL). Confirm
      // the object is a base table because views cannot select ROWID / tableoid+ctid+xmin.
      if (syntheticRowId && !(await resolveOracleRowIdSafety(tab, loaded, databaseType))) return unchanged;
      const effectivePrimaryKeys = postgresCtidRowId ? [DBX_ROWID_COLUMN] : primaryKeys;
      const declaredPrimaryKeys = syntheticRowId ? [] : primaryKeys;
      const preparation = buildHiddenPrimaryKeyPreparation(tab, sql, databaseType, loaded, effectivePrimaryKeys, declaredPrimaryKeys, traceId, elapsed);
      if (postgresCtidRowId && preparation.hiddenPrimaryKeys.length > 0) {
        // PostgreSQL-compatible engines without system-column support (Hologres rejects
        // `tableoid`, #12647) fail every locator-bearing rewrite at the server. Query-mode
        // results have no reload entry point like the data-tab flows, so register the
        // original SQL now: when this execution lands as an error result, the publication
        // path replays it once and marks the connection, and the next execution skips the
        // locator up front (rowIdLocatorUnsupported above).
        registerEditableQueryLocatorRetry(tab, sql, tableKey);
      }
      return preparation;
    } catch (error) {
      // Metadata enrichment is optional. Query execution must retain its prior
      // behavior when metadata is unavailable or the SQL cannot be rewritten.
      queryExecutionLog("warn", "hidden-primary-keys:skip", { traceId, error, elapsed: elapsed() });
      return unchanged;
    }
  }

  /**
   * Resolve read-only query result columns by projection ordinal. All databases
   * use the mapping for comments. MySQL aggregation may additionally edit
   * direct columns from one uniquely identifiable base table.
   */
  async function resolveQueryDisplayMetadata(
    tab: QueryTab,
    sql: string,
    executionDatabase: string,
    traceId: string | undefined,
    connection: ConnectionConfig | undefined,
    allowMysqlEditing = true,
    readOnlyReason: "aggregation" | "complex-source" = "aggregation",
  ): Promise<QueryMetadataPatch | undefined> {
    if (tab.mode !== "query" || !tab.connectionId || !tab.result || !tab.result.columns.length) return undefined;
    const conn = connection ?? useConnectionStore().getConfig(tab.connectionId);
    const dbType = effectiveDatabaseTypeForConnection(conn) || conn?.db_type || "";
    const flattenedSql = flattenSimpleDerivedTablesForDisplay(sql);
    let analysis = analyzeSelectStructureForDisplay(flattenedSql);
    // Derived tables the plain parse cannot handle (e.g. UNION ALL branches
    // with explicit projections) fall back to the derived-aware display parse.
    let displayStructure: QueryDisplayStructure | undefined;
    if (!analysis) {
      displayStructure = analyzeQueryDisplayStructure(flattenedSql) ?? undefined;
      if (!displayStructure) return undefined;
      analysis = displayStructure.analysis;
    }
    const sources = editableQuerySources(analysis);
    if (!sources.length) return undefined;
    try {
      // Resolve every source's metadata target up front, then load *columns
      // only* (display payload — no index discovery) under a connection-scoped
      // bounded-concurrency limiter. The shared table-column cache/in-flight
      // coordinator deduplicates identical tables across concurrent callers,
      // so this path issues no indexes requests and never loads full editable
      // metadata.
      // A derived placeholder has no physical table, so it is never loaded.
      const metadataSources = displayStructure ? sources.filter((source) => !displayStructure!.derivedOutputColumns.has(source.tableName)) : sources;
      const targets = metadataSources.map((source) => resolveEditableSourceMetadataTarget(tab, analysis!, source, conn, dbType, executionDatabase));
      const limiterScope = `${GROUPED_DISPLAY_LIMITER_SCOPE_PREFIX}${tab.connectionId}`;
      const loadedSources = await Promise.all(
        targets.map((target) =>
          groupedDisplayMetadataLimiter.run(limiterScope, "query-column-comments", async () => {
            const loadedColumns = await loadTableColumns({
              ...target.request,
              traceLogger: (event) => queryExecutionLog("debug", "metadata:table-columns-trace", { sourceTraceId: traceId, ...event }),
            });
            return loadedEditableSourceFromColumns(target, loadedColumns);
          }),
        ),
      );
      // Derived placeholders contribute their static output labels so result
      // ordinals stay aligned; they carry no physical columns, so nothing
      // resolves to them and their columns simply show no comment.
      const loadedByKey = new Map(loadedSources.map((loaded) => [loaded.source.key, loaded]));
      const tableSources = displayStructure
        ? sources.map((source) => {
            const derived = displayStructure!.derivedOutputColumns.get(source.tableName);
            return {
              source,
              columns: derived ? derived.map((name) => ({ name })) : (loadedByKey.get(source.key)?.tableMeta.columns ?? []),
            };
          })
        : undefined;
      const displayInfo = resolveResultColumnInfo(dbType, analysis!, tab.result.columns, loadedSources, tableSources);
      const readOnlyPatch: QueryMetadataPatch = {
        queryAnalysis: undefined,
        querySourceColumns: undefined,
        queryEditabilityReason: readOnlyReason,
        tableMeta: undefined,
        resultColumnComments: displayInfo.comments,
        resultColumnTypeLabels: displayInfo.typeLabels,
        queryDisplaySourceColumns: displayInfo.mapping,
      };
      // Derived-source structures stay display-only regardless of dialect:
      // comments resolve through the base tables, never the editing surface.
      if (displayStructure) return readOnlyPatch;
      // Flattened derived-table queries are display-only: comments resolve
      // through the base tables, but the editing surface must stay unchanged.
      if (!allowMysqlEditing || flattenedSql !== sql || conn?.db_type !== "mysql" || (conn?.driver_profile || conn?.db_type) !== "mysql") return readOnlyPatch;
      // Mutation safety boundary: the FROM root must remain on the preserved
      // side of the join tree, and GROUP BY must resolve to exactly that table's
      // declared primary key. This makes every editable result row identify one
      // physical root row even when joined rows are collapsed by aggregation.
      if (analysis.distinct || analysis.hasHavingClause || analysis.hasWindowClause || analysis.hasRightJoinClause || !analysis.groupByColumns?.length) return readOnlyPatch;

      const groupByRefs = resolveSourceColumnsByOrdinal(
        dbType,
        { ...analysis, selectStar: false, columns: analysis.groupByColumns },
        loadedSources.map((loaded) => ({ source: loaded.source, columns: loaded.tableMeta.columns })),
        analysis.groupByColumns.length,
      );

      const candidates = loadedSources
        .map((loaded) => {
          const sourceColumns = displayInfo.mapping.map((ref) => {
            if (ref?.sourceKey !== loaded.source.key) return undefined;
            const column = loaded.tableMeta.columns.find((candidate) => candidate.name === ref.sourceColumn);
            return column && !mysqlColumnIsGenerated(column) ? ref.sourceColumn : undefined;
          });
          const primaryKeySet = new Set(loaded.tableMeta.primaryKeys);
          const hasCompletePrimaryKey = loaded.tableMeta.primaryKeys.length > 0 && loaded.tableMeta.primaryKeys.every((primaryKey) => sourceColumns.includes(primaryKey));
          const editableSourceColumnCount = sourceColumns.filter((column) => column && !primaryKeySet.has(column)).length;
          const hasExactPrimaryKeyGrouping = groupedByExactlyOneSourcePrimaryKey(loaded, groupByRefs);
          return { ...loaded, sourceColumns, isRootSource: loaded.source.key === sources[0]!.key, hasCompletePrimaryKey, hasExactPrimaryKeyGrouping, editableSourceColumnCount };
        })
        .filter((loaded) => loaded.isRootSource && loaded.hasCompletePrimaryKey && loaded.hasExactPrimaryKeyGrouping && loaded.editableSourceColumnCount > 0 && !knownEditableQuerySourceTableType(tab, loaded)?.toUpperCase().includes("VIEW"));

      // More than one writable source is ambiguous. Refuse the entire result
      // instead of guessing which table an edit should mutate.
      if (candidates.length !== 1) return readOnlyPatch;

      const target = candidates[0]!;
      return {
        queryAnalysis: {
          ...target.analysis,
          editableSourceKey: target.source.key,
          allowInsert: false,
          allowInsertDelete: false,
          multiSource: sources.length > 1,
        },
        querySourceColumns: target.sourceColumns,
        queryEditabilityReason: undefined,
        tableMeta: target.tableMeta,
        resultColumnComments: displayInfo.comments,
        resultColumnTypeLabels: displayInfo.typeLabels,
        queryDisplaySourceColumns: displayInfo.mapping,
      };
    } catch (err) {
      // Display enrichment stays silent for the user, but a swallowed lookup
      // failure must stay diagnosable: record it with the trace id and the
      // execution database/catalog so namespace mismatches can be traced.
      queryExecutionLog("warn", "metadata:display-columns:failed", { traceId, database: executionDatabase, catalog: tab.catalog, error: err });
      return undefined;
    }
  }

  async function buildQueryMetadataPatch(
    tab: QueryTab,
    sql: string,
    executionDatabase: string,
    traceId?: string,
    elapsed?: () => string,
    hiddenPrimaryKeys: HiddenPrimaryKeyProjection[] = [],
    connection?: ConnectionConfig,
    onDisplayReady?: (display: QueryDisplayMetadataReady) => void,
  ): Promise<QueryMetadataPatch | undefined> {
    if (tab.mode !== "query") return;
    if (!tab.result || !tab.result.columns.length) {
      return {
        queryAnalysis: undefined,
        querySourceColumns: undefined,
        queryEditabilityReason: undefined,
        tableMeta: undefined,
      };
    }

    queryExecutionLog("info", "metadata:editability:start", { traceId, elapsed: elapsed?.() });
    // Sources the display parse cannot account for (neither plain tables nor
    // structurally parseable derived tables) skip comment loading entirely.
    const flattenedForGate = flattenSimpleDerivedTablesForDisplay(sql);
    if (hasUnparsedQuerySource(flattenedForGate) && !analyzeQueryDisplayStructure(flattenedForGate)) {
      return {
        queryAnalysis: undefined,
        querySourceColumns: undefined,
        queryEditabilityReason: "complex-source",
        tableMeta: undefined,
      };
    }
    const editability = await api.analyzeEditableQueryEditability(sql);
    queryExecutionLog("info", "metadata:editability:done", {
      traceId,
      editable: editability.editable,
      reason: editability.editable ? undefined : editability.reason,
      elapsed: elapsed?.(),
    });
    if (!editability.editable) {
      let displayPatch: QueryMetadataPatch | undefined;
      if (editability.reason === "aggregation") {
        displayPatch = await resolveQueryDisplayMetadata(tab, sql, executionDatabase, traceId, connection);
      } else if (editability.reason === "complex-source") {
        displayPatch = await resolveQueryDisplayMetadata(tab, sql, executionDatabase, traceId, connection, false, "complex-source");
      }
      if (displayPatch) return displayPatch;
      return {
        queryAnalysis: undefined,
        querySourceColumns: undefined,
        queryEditabilityReason: editability.reason,
        tableMeta: undefined,
      };
    }
    const analysis = editability.analysis;

    if (!tab.connectionId) {
      return {
        queryAnalysis: undefined,
        querySourceColumns: undefined,
        queryEditabilityReason: "metadata-unavailable",
        tableMeta: undefined,
      };
    }

    const conn = connection ?? useConnectionStore().getConfig(tab.connectionId);
    const dbType = effectiveDatabaseTypeForConnection(conn) || conn?.db_type || "";
    const sources = editableQuerySources(analysis);
    try {
      const loadedSources = await loadEditableSourcesWithEarlyDisplay(tab, analysis, sources, conn, dbType, executionDatabase, traceId, elapsed, onDisplayReady);

      const allSourceColumns = loadedSources.map((source) => ({ source: source.source, columns: source.tableMeta.columns }));
      // Match DBeaver's safety model: a joined result is writable only when one
      // source table has a complete row identifier and at least one writable column.
      // A keyless source has no row identifier: allPrimaryKeysPresent is vacuously
      // true for an empty key set, so joined results must exclude such sources.
      const candidates = loadedSources
        .map((loaded) => {
          const metadataAnalysis = expandStarProjectionColumnsForSource(bindColumnsForSource(dbType, loaded.analysis, loaded.source, loaded.tableMeta.columns, allSourceColumns), loaded.source, loaded.tableMeta.columns);
          const primaryKeys = loaded.tableMeta.primaryKeys;
          const sourceColumns = sourceColumnsForResult(metadataAnalysis, tab.result!.columns, loaded.source.key, dbType as DatabaseType, primaryKeys);
          const primaryKeysPresent = primaryKeysPresentForSource(dbType, primaryKeys, tab.result!.columns, metadataAnalysis, loaded.source.key, loaded.tableMeta.columns);
          const keylessAllowed = sources.length === 1 && canUseQueryKeylessRowPredicate(dbType as DatabaseType, loaded);
          const primaryKeySet = new Set(primaryKeys);
          const editableSourceColumnCount = (sourceColumns ?? []).filter((column) => column && !primaryKeySet.has(column)).length;
          return {
            ...loaded,
            analysis: metadataAnalysis,
            sourceColumns,
            primaryKeysPresent,
            keylessAllowed,
            editableSourceColumnCount,
          };
        })
        .filter((loaded) => ((loaded.primaryKeysPresent && loaded.tableMeta.primaryKeys.length > 0) || loaded.keylessAllowed) && !!loaded.sourceColumns && loaded.editableSourceColumnCount > 0);

      if (loadedSources.length === 1) {
        const loaded = loadedSources[0]!;
        const metadataAnalysis = expandStarProjectionColumnsForSource(bindColumnsForSource(dbType, loaded.analysis, loaded.source, loaded.tableMeta.columns, allSourceColumns), loaded.source, loaded.tableMeta.columns);
        const syntheticRowIdProjection = hiddenPrimaryKeys.find((projection) => projection.sourceName.toUpperCase() === DBX_ROWID_COLUMN);
        const primaryKeys = loaded.tableMeta.primaryKeys.length === 0 && syntheticRowIdProjection ? [DBX_ROWID_COLUMN] : loaded.tableMeta.primaryKeys;
        const displaySourceInfo = resolveResultColumnInfo(dbType, analysis, tab.result.columns, loadedSources);
        const sourceColumns = sourceColumnsForResult(metadataAnalysis, tab.result.columns, loaded.source.key, dbType as DatabaseType, primaryKeys);
        if (sourceColumns && syntheticRowIdProjection) {
          const resultIndex = tab.result.columns.findIndex((column) => column.toLowerCase() === syntheticRowIdProjection.alias.toLowerCase());
          if (resultIndex >= 0) sourceColumns[resultIndex] = DBX_ROWID_COLUMN;
        }
        if (primaryKeys.length === 0 && !canUseQueryKeylessRowPredicate(dbType as DatabaseType, loaded)) {
          return {
            queryAnalysis: undefined,
            querySourceColumns: undefined,
            queryEditabilityReason: "no-primary-key",
            tableMeta: loaded.tableMeta,
            resultColumnComments: displaySourceInfo.comments,
            resultColumnTypeLabels: displaySourceInfo.typeLabels,
            queryDisplaySourceColumns: displaySourceInfo.mapping,
          };
        }

        const primaryKeysPresent = syntheticRowIdProjection ? sourceColumns?.some((column) => column?.toUpperCase() === DBX_ROWID_COLUMN) === true : primaryKeysPresentForSource(dbType, primaryKeys, tab.result.columns, metadataAnalysis, loaded.source.key, loaded.tableMeta.columns);
        if (!primaryKeysPresent) {
          return {
            queryAnalysis: undefined,
            querySourceColumns: undefined,
            queryEditabilityReason: "primary-key-not-returned",
            tableMeta: loaded.tableMeta,
            resultColumnTypeLabels: displaySourceInfo.typeLabels,
            queryDisplaySourceColumns: displaySourceInfo.mapping,
          };
        }

        if (!allEditableColumnsWriteable(metadataAnalysis, tab.result.columns, undefined, dbType)) {
          return {
            queryAnalysis: undefined,
            querySourceColumns: undefined,
            queryEditabilityReason: "aliased-columns",
            tableMeta: loaded.tableMeta,
            resultColumnTypeLabels: displaySourceInfo.typeLabels,
            queryDisplaySourceColumns: displaySourceInfo.mapping,
          };
        }

        return {
          queryAnalysis: metadataAnalysis.distinct && canInsertIntoEditableQuerySource(tab, dbType as DatabaseType, loaded, sourceColumns) ? { ...metadataAnalysis, allowInsert: true } : metadataAnalysis,
          querySourceColumns: sourceColumns,
          queryEditabilityReason: undefined,
          tableMeta: primaryKeys === loaded.tableMeta.primaryKeys ? loaded.tableMeta : { ...loaded.tableMeta, primaryKeys },
          resultColumnComments: primaryKeys.length === 0 ? displaySourceInfo.comments : undefined,
          // Single-table editable results already expose declared types via
          // tableMeta; keep ordinal labels only when comments also use that path.
          resultColumnTypeLabels: primaryKeys.length === 0 ? displaySourceInfo.typeLabels : undefined,
          queryDisplaySourceColumns: displaySourceInfo.mapping,
        };
      }

      // Multi-source results cannot carry a single tableMeta, but every source
      // table's metadata is already loaded. Surface per-ordinal column comments
      // and a display-only result->source mapping so the data grid can still
      // show comments for joined results (fixes #2129 / #6352).
      const multiSourceInfo = loadedSources.length > 1 ? resolveResultColumnInfo(dbType, analysis, tab.result.columns, loadedSources) : undefined;

      if (candidates.length === 0) {
        return {
          queryAnalysis: undefined,
          querySourceColumns: undefined,
          queryEditabilityReason: loadedSources.some((loaded) => loaded.tableMeta.primaryKeys.length > 0) ? "primary-key-not-returned" : "no-primary-key",
          tableMeta: undefined,
          resultColumnComments: multiSourceInfo?.comments,
          resultColumnTypeLabels: multiSourceInfo?.typeLabels,
          queryDisplaySourceColumns: multiSourceInfo?.mapping,
        };
      }

      if (candidates.length > 1) {
        const target = candidates[0]!;
        return {
          queryAnalysis: { ...target.analysis, multiSource: true, allowInsert: false, allowDelete: false, allowInsertDelete: false },
          querySourceColumns: tab.result.columns.map((_, index) => {
            const owners = candidates.filter((candidate) => candidate.sourceColumns?.[index] !== undefined);
            return owners.length === 1 ? owners[0]!.sourceColumns![index] : undefined;
          }),
          queryWriteTargets: candidates.map((candidate) => ({ tableMeta: candidate.tableMeta, sourceColumns: candidate.sourceColumns! })),
          queryEditabilityReason: undefined,
          tableMeta: target.tableMeta,
          resultColumnComments: multiSourceInfo?.comments,
          resultColumnTypeLabels: multiSourceInfo?.typeLabels,
          queryDisplaySourceColumns: multiSourceInfo?.mapping,
        };
      }

      const target = candidates[0]!;
      const queryAnalysis = {
        ...target.analysis,
        ...(target.analysis.distinct && canInsertIntoEditableQuerySource(tab, dbType as DatabaseType, target, target.sourceColumns) ? { allowInsert: true } : {}),
        // A DISTINCT result is still one-to-one with the selected source row
        // when that source's complete primary key is present in the projection.
        // The candidate filter above guarantees that identity before enabling
        // the primary-key based delete SQL.
        allowDelete: true,
        allowInsertDelete: false,
        multiSource: true,
      };
      return {
        queryAnalysis,
        querySourceColumns: target.sourceColumns,
        queryEditabilityReason: undefined,
        tableMeta: target.tableMeta,
        resultColumnComments: multiSourceInfo?.comments,
        resultColumnTypeLabels: multiSourceInfo?.typeLabels,
        queryDisplaySourceColumns: multiSourceInfo?.mapping,
      };
    } catch (err) {
      // Metadata stays optional for the result grid, but the failure was
      // previously only a bare console error with no trace context. Record the
      // execution database/catalog so a lost catalog shows up in the debug log.
      queryExecutionLog("warn", "metadata:columns:failed", { traceId, database: executionDatabase, catalog: tab.catalog, error: err });
      return {
        queryAnalysis: undefined,
        querySourceColumns: undefined,
        queryEditabilityReason: "metadata-unavailable",
        tableMeta: undefined,
      };
    }
  }

  const pendingQueryMetadata = new WeakMap<QueryResult, Promise<QueryMetadataPatch | undefined>>();
  const pendingQueryDisplayMetadata = new WeakMap<QueryResult, Promise<void>>();

  async function waitForQueryDisplayMetadata(result: QueryResult): Promise<void> {
    await pendingQueryDisplayMetadata.get(result);
  }

  function analyzeQueryMetadataInBackground(tabId: string, sql: string, result: QueryResult, executionDatabase: string, traceId: string, elapsed: () => string, databaseType: DatabaseType | undefined, hiddenPrimaryKeys: HiddenPrimaryKeyProjection[] = [], connection?: ConnectionConfig) {
    void (async () => {
      const tab = tabs.value.find((t) => t.id === tabId);
      if (!tab || tab.result !== result) return;
      queryExecutionLog("info", "metadata:start", { traceId, elapsed: elapsed() });
      let finishDisplay!: () => void;
      const pendingDisplay = new Promise<void>((resolve) => {
        finishDisplay = resolve;
      });
      pendingQueryDisplayMetadata.set(result, pendingDisplay);
      const applyDisplayReady = (display: QueryDisplayMetadataReady) => {
        const current = tabs.value.find((t) => t.id === tabId);
        if (current?.result === result) {
          applyQueryDisplayMetadata(current, display);
          if (activeResultRunOwnsDisplayedResult(current)) syncActiveResultRunFromDisplayed(current);
          queryExecutionLog("info", "metadata:display-ready", { traceId, elapsed: elapsed() });
        }
        finishDisplay();
      };
      // Metadata requests outlive the displayed result when another query starts
      // or a retained run is selected. Analyze this result, not the live tab.
      const schema = queryResultSchema(tab, result);
      const pending = buildQueryMetadataPatch({ ...tab, ...(databaseType === "dameng" && { schema }), result }, sql, executionDatabase, traceId, elapsed, hiddenPrimaryKeys, connection, applyDisplayReady);
      pendingQueryMetadata.set(result, pending);
      try {
        const patch = await pending;
        if (patch?.queryAnalysis && hasHiddenPhysicalRowKey(databaseType, hiddenPrimaryKeys)) {
          patch.queryAnalysis = { ...patch.queryAnalysis, allowInsert: false };
        }
        const current = tabs.value.find((t) => t.id === tabId);
        if (patch && current?.result === result) {
          applyQueryMetadataPatch(current, patch, databaseType, executionDatabase);
          if (activeResultRunOwnsDisplayedResult(current)) syncActiveResultRunFromDisplayed(current);
          queryExecutionLog("info", "metadata:done", { traceId, elapsed: elapsed() });
        } else {
          queryExecutionLog("warn", "metadata:stale", { traceId, elapsed: elapsed() });
        }
      } catch (error) {
        queryExecutionLog("warn", "metadata:failed", { traceId, elapsed: elapsed(), error });
      } finally {
        if (pendingQueryMetadata.get(result) === pending) pendingQueryMetadata.delete(result);
        finishDisplay();
        if (pendingQueryDisplayMetadata.get(result) === pendingDisplay) pendingQueryDisplayMetadata.delete(result);
      }
    })();
  }

  function setQueryTotalRowCountIfCurrent(tabId: string, executionId: string, result: QueryResult, totalRowCount: number | undefined) {
    const current = tabs.value.find((t) => t.id === tabId);
    if (!current || (current.mode !== "query" && current.mode !== "data")) return;
    if (current.executionId !== executionId && current.result !== result) return;
    current.resultTotalRowCount = totalRowCount;
    current.resultTotalRowCountLoading = false;
    if (activeResultRunOwnsDisplayedResult(current)) syncActiveResultRunFromDisplayed(current);
  }

  type TotalRowCountSqlTarget = { sql: string; schema?: string };

  function countQueryTotalRowsInBackground(options: {
    tabId: string;
    connectionId: string;
    database: string;
    schema?: string;
    catalog?: string;
    countSql?: string;
    countSqlTarget?: () => Promise<TotalRowCountSqlTarget | undefined>;
    result: QueryResult;
    pageLimit?: number;
    pageOffset?: number;
    useAgentResultSession?: boolean;
    executionId: string;
    traceId: string;
    elapsed: () => string;
    timeoutSecs: number;
    txnSessionId?: string;
    preserveTotalRowCountDuringExecution?: boolean;
  }) {
    const resultRowCount = options.result.rows.length;
    if (resultRowCount <= 0) {
      setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, undefined);
      return;
    }
    const exactIncompletePageTotal = exactTotalFromIncompletePage(options.result, options.pageLimit, options.pageOffset, options.useAgentResultSession);
    if (typeof exactIncompletePageTotal === "number") {
      setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, exactIncompletePageTotal);
      return;
    }

    // A full page was returned, so more rows may exist and determining the true
    // total requires a potentially expensive COUNT(*) over the user's query.
    // Only run it automatically when the user opted in; otherwise leave the
    // total unknown and let them trigger it on demand from the result grid
    // (matches DBeaver's default of not counting large result sets).
    if (!useSettingsStore().editorSettings.autoCalculateTotalRows) {
      setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, undefined);
      return;
    }

    const countExecutionId = `${options.executionId}:count`;
    const countKey = options.countSql ? [options.connectionId, options.database, options.schema ?? "", options.catalog ?? "", options.countSql].join("\u0000") : undefined;
    const pendingCount = pendingQueryTotalCounts.get(options.tabId);
    if (countKey && options.preserveTotalRowCountDuringExecution && pendingCount?.key === countKey) return;
    // The promise's own branches compare themselves with the pending entry for this
    // tab, so they need a reference that exists before the async body can run.
    const countHandle: { promise?: Promise<void> } = {};
    const countPromise = (async () => {
      let isolatedClientSessionId: string | undefined;
      let countTargetSql: string | undefined;
      try {
        const countTarget = options.countSql ? { sql: options.countSql, schema: options.schema } : await options.countSqlTarget?.();
        countTargetSql = countTarget?.sql;
        if (!countTarget?.sql) {
          setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, undefined);
          return;
        }
        queryExecutionLog("info", "count:start", { traceId: options.traceId, elapsed: options.elapsed() });
        let countResult: QueryResult | undefined;
        if (options.txnSessionId) {
          const txnResults = await api.executeInManualTransaction(options.txnSessionId, countTarget.sql, options.database, countTarget.schema, 1);
          countResult = txnResults.find((result) => result.columns.length > 0) ?? txnResults[txnResults.length - 1];
        } else {
          const connection = useConnectionStore().getConfig(options.connectionId);
          const databaseType = effectiveDatabaseTypeForConnection(connection);
          const usesQuerySession = sqlServerCountUsesLocalTempTable(databaseType, countTarget.sql);
          const clientSessionId = usesQuerySession ? tabClientSessionId({ id: options.tabId }) : tabClientSessionId({ id: options.tabId }, "count");
          if (!usesQuerySession) isolatedClientSessionId = clientSessionId;
          countResult = await api.executeQuery(options.connectionId, options.database, countTarget.sql, countTarget.schema, countExecutionId, {
            clientSessionId,
            catalog: options.catalog,
            timeoutSecs: options.timeoutSecs,
          });
        }
        const total = Number(countResult?.rows?.[0]?.[0] ?? 0);
        if (!Number.isFinite(total) || total < 0) {
          const current = tabs.value.find((tab) => tab.id === options.tabId);
          const pendingEntry = countKey ? pendingQueryTotalCounts.get(options.tabId) : undefined;
          if (countKey && pendingEntry?.promise !== countHandle.promise) return;
          if (pendingEntry?.promise === countHandle.promise && countTargetSql && current?.resultCountSql === countTargetSql) {
            current.resultTotalRowCount = undefined;
            current.resultTotalRowCountLoading = false;
          } else {
            setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, undefined);
          }
          return;
        }
        // COUNT describes all matching rows; the configured result limit only
        // constrains how many of them pagination may load and retain.
        const current = tabs.value.find((tab) => tab.id === options.tabId);
        const pendingEntry = countKey ? pendingQueryTotalCounts.get(options.tabId) : undefined;
        if (countKey && pendingEntry?.promise !== countHandle.promise) return;
        // Match on the counted statement, not just the tab: a page whose countSql
        // changed must not publish the previous statement's total.
        if (pendingEntry?.promise === countHandle.promise && !!countTarget.sql && current?.resultCountSql === countTarget.sql) {
          current.resultTotalRowCount = total;
          current.resultTotalRowCountLoading = false;
          if (activeResultRunOwnsDisplayedResult(current)) syncActiveResultRunFromDisplayed(current);
        } else {
          setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, total);
        }
        queryExecutionLog("info", "count:done", {
          traceId: options.traceId,
          total,
          elapsed: options.elapsed(),
        });
      } catch (error) {
        const current = tabs.value.find((tab) => tab.id === options.tabId);
        const pendingEntry = countKey ? pendingQueryTotalCounts.get(options.tabId) : undefined;
        if (countKey && pendingEntry?.promise !== countHandle.promise) return;
        if (pendingEntry?.promise === countHandle.promise && countTargetSql && current?.resultCountSql === countTargetSql) {
          current.resultTotalRowCount = undefined;
          current.resultTotalRowCountLoading = false;
        } else {
          setQueryTotalRowCountIfCurrent(options.tabId, options.executionId, options.result, undefined);
        }
        queryExecutionLog("warn", "count:error", {
          traceId: options.traceId,
          elapsed: options.elapsed(),
          error,
        });
      } finally {
        if (isolatedClientSessionId) {
          void closeClientSessionId(options.connectionId, options.database, isolatedClientSessionId, options.catalog, { tabId: options.tabId });
        }
      }
    })();
    countHandle.promise = countPromise;
    if (countKey) {
      pendingQueryTotalCounts.set(options.tabId, { key: countKey, promise: countPromise });
      const clearPendingCount = () => {
        if (pendingQueryTotalCounts.get(options.tabId)?.promise === countHandle.promise) pendingQueryTotalCounts.delete(options.tabId);
      };
      void countPromise.then(clearPendingCount, clearPendingCount);
    }
  }

  async function countTabResultRows(id: string): Promise<number | undefined> {
    const tab = tabs.value.find((candidate) => candidate.id === id);
    if (!tab?.resultCountSql) return undefined;

    const target = queryResultExecutionLocation(tab);
    const connection = useConnectionStore().getConfig(target.connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(connection);
    let countResult: QueryResult | undefined;
    let isolatedClientSessionId: string | undefined;

    try {
      if (tab.autoCommit === false && tab.txnSessionId) {
        if (!matchesManualTransactionTarget(tab, target, connection)) throw new Error(t("backendErrors.transaction.contextChanged"));
        const txnResults = await api.executeInManualTransaction(tab.txnSessionId, tab.resultCountSql, target.database, target.schema, 1);
        countResult = txnResults.find((result) => result.columns.length > 0) ?? txnResults[txnResults.length - 1];
      } else {
        const usesQuerySession = sqlServerCountUsesLocalTempTable(databaseType, tab.resultCountSql);
        const clientSessionId = usesQuerySession ? tabClientSessionId(tab) : tabClientSessionId(tab, "count");
        if (!usesQuerySession) isolatedClientSessionId = clientSessionId;
        countResult = await api.executeQuery(target.connectionId, target.database, tab.resultCountSql, target.schema, undefined, {
          clientSessionId,
          catalog: target.catalog,
          maxRows: 1,
          timeoutSecs: queryTimeoutSecsForConnection(connection, useSettingsStore().editorSettings.globalQueryTimeoutSecs),
        });
      }

      const total = Number(countResult?.rows?.[0]?.[0]);
      return Number.isFinite(total) && total >= 0 ? total : undefined;
    } finally {
      if (isolatedClientSessionId) {
        void closeClientSessionId(target.connectionId, target.database, isolatedClientSessionId, target.catalog, { tabId: tab.id });
      }
    }
  }

  const manualCursorPages = new WeakMap<QueryTab, Map<string, { discarded: boolean }>>();

  function manualCursorPageKey(tab: QueryTab): string | undefined {
    const sourceExecutionId = tab.result?.sourceExecutionId ?? tab.resultViewGeneration;
    if (!tab.result || !sourceExecutionId) return undefined;
    return JSON.stringify([tab.activeResultRunId, tab.activeResultIndex ?? 0, sourceExecutionId]);
  }

  function needsManualCursorRefresh(tab: QueryTab): boolean {
    const key = manualCursorPageKey(tab);
    return key !== undefined && manualCursorPages.get(tab)?.has(key) === true;
  }

  async function executeTabSql(
    id: string,
    sql: string,
    options?: {
      [explicitSettlement]?: true;
      resultBaseSql?: string;
      /** Overrides the connection/global query timeout for this execution only; 0 = no client-side limit. */
      timeoutSecsOverride?: number;
      resultSortedSql?: string | undefined;
      querySort?: {
        resultColumns: string[];
        columnIndex: number;
        column: string;
        direction: "asc" | "desc";
      };
      pagination?: { limit: number; offset: number; sessionId?: string; clientSessionId?: string };
      /** Explicit per-query row-cap override confirmed by the user ("For now"). */
      queryResultMaxRowsOverride?: number;
      appendResult?: { maxRows: number };
      /** Logical-result publication origin for the view-snapshot cache. */
      publicationOrigin?: ResultPublicationOrigin;
      mongoSafety?: MongoAggregateSafetyOptions;
      preserveResultDuringExecution?: boolean;
      preserveTotalRowCountDuringExecution?: boolean;
      preserveActiveResultIndex?: boolean;
      replaceActiveResultInGroup?: boolean;
      retainDisplayedResult?: boolean;
      skipRedisSafetyCheck?: boolean;
      sourceOffset?: number;
      syntaxDialect?: SqlParameterOptions["syntaxDialect"];
      sourceTraceId?: string;
      skipEnsureConnected?: boolean;
      tablePreviewMetadata?: Pick<NonNullable<QueryTab["tableMeta"]>, "columns" | "primaryKeys">;
      openInNewResultTab?: boolean;
      /**
       * Re-run the displayed result in place: refresh / auto-refresh / page /
       * sort are result-view operations, so with "auto-keep results" enabled
       * they update the current result run instead of capturing a new one.
       * Explicit executions keep capturing runs.
       */
      refreshActiveResultRun?: boolean;
      expectedResultExecution?: { sql: string; plan: NonNullable<QueryTab["resultReplayPlan"]>; metadataSql?: string; pageSql?: string; countSql?: string; runId?: string; targetIdentity: string };
      dataRestoreOwnsTarget?: () => boolean;
      targetContext?: SqlExecutionTargetContext;
      executionTarget?: MultiDbExecutionTarget;
      onExecutionStarted?: () => void;
      batchResume?: BatchSqlResumeOptions;
    },
  ) {
    assertUpdateAllowsInteraction();
    const tab = findExecutionTab(id);
    if (!tab || !sql.trim()) return;
    const requestedCursorId = options?.pagination?.sessionId;
    const displayedResult = tab.result;
    if ((options?.appendResult || requestedCursorId || (options?.pagination?.offset ?? 0) > 0) && needsManualCursorRefresh(tab)) return false;
    const cursorTransactionId = requestedCursorId && requestedCursorId === displayedResult?.session_id ? displayedResult.manual_transaction_session_id : undefined;
    const cursorPageKey = cursorTransactionId ? manualCursorPageKey(tab) : undefined;
    const cursorRunId = tab.activeResultRunId;
    const cursorResultIndex = tab.activeResultIndex;
    // An append can keep displaying the old page after its native transaction ends.
    const ownsManualResultCursor = () =>
      !cursorTransactionId ||
      (findExecutionTab(id) === tab &&
        tab.activeResultRunId === cursorRunId &&
        tab.activeResultIndex === cursorResultIndex &&
        tab.result === displayedResult &&
        displayedResult?.session_id === requestedCursorId &&
        displayedResult?.manual_transaction_session_id === cursorTransactionId &&
        tab.autoCommit === false &&
        tab.txnSessionId === cursorTransactionId);
    if (!ownsManualResultCursor()) return false;
    if (workspaceCloseInProgress) return false;
    if (pendingMysqlTransactionOperations.has(tab)) return false;
    if (transactionInteractionBlocked(tab) && !options?.[explicitSettlement]) return false;
    if (options?.expectedResultExecution && tab.objectSource) {
      markResultSqlUnavailable(tab);
      return false;
    }
    if (tab.objectSource?.objectType === "TRIGGER" && oracleTriggerReadOptions(effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId)))) {
      if (options?.executionTarget || options?.targetContext) throw new Error(t("oracleTrigger.runFullDefinition"));
      await runOracleTriggerSourceAction(id, "replace", sql);
      return false;
    }
    if (tab.typeManagementDraft || isOracleFamilyTypeSource(effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId)), tab.objectSource?.objectType)) throw new Error(t("objects.typeManagementUseSave"));
    if (pendingResultRunPreparations.has(tab)) return false;

    const batchResume = options?.batchResume;
    const resumedExecutionTarget = batchResume?.batch.executionTarget;
    const executionTarget = resumedExecutionTarget ?? options?.executionTarget;
    const targetContext = options?.targetContext;
    const usesExternalExecutionTarget = !!executionTarget;
    // A stored target describes the whole scope. An omitted schema or catalog
    // must not inherit the current editor tab's selection.
    const requestedTarget = executionTarget ?? { connectionId: tab.connectionId, database: tab.database, schema: tab.schema, catalog: tab.mode === "data" ? tab.tableMeta?.catalog : tab.catalog };
    const currentTargetContext = resumedExecutionTarget ? undefined : targetContext;
    const connectionScoped = currentTargetContext?.scope === "connection";
    const databaseTargetContext = currentTargetContext?.scope === "catalog" || currentTargetContext?.scope === "database" ? currentTargetContext : undefined;
    const executionConnectionId = requestedTarget.connectionId;
    const executionCatalog = currentTargetContext ? (currentTargetContext.scope === "catalog" ? currentTargetContext.catalog : undefined) : requestedTarget.catalog;
    const executionDatabase = connectionScoped ? "" : (databaseTargetContext?.database ?? requestedTarget.database);
    const targetSchema = connectionScoped ? undefined : databaseTargetContext ? databaseTargetContext.schema : requestedTarget.schema;
    // SQL Server rewrites unqualified table names only for an explicitly chosen schema.
    const schemaFromExplicitTarget = (usesExternalExecutionTarget || databaseTargetContext !== undefined) && targetSchema !== undefined;
    const schemaQualifiesSql = schemaFromExplicitTarget || tab.schemaQualifiesSql === true;
    const resolveExecutionSchema = (connection: ConnectionConfig | undefined) => connectionQueryExecutionSchema(connection, executionDatabase, sqlServerQualifiesSqlWithTabSchema(connection) && !schemaQualifiesSql ? undefined : targetSchema, tab.mode === "data");
    const expectedResultExecution = options?.expectedResultExecution;
    const stillOwnsResultReplay = () => {
      if (options?.dataRestoreOwnsTarget && !options.dataRestoreOwnsTarget()) return false;
      if (!expectedResultExecution) return true;
      const connection = useConnectionStore().getConfig(executionConnectionId);
      const target = { connectionId: executionConnectionId, database: executionDatabase, schema: resolveExecutionSchema(connection), catalog: executionCatalog };
      return (
        findExecutionTab(id) === tab &&
        tab.activeResultRunId === expectedResultExecution.runId &&
        effectiveDatabaseTypeForConnection(connection) === expectedResultExecution.plan.databaseType &&
        resultReplayTargetIdentity(connection, target) === expectedResultExecution.targetIdentity &&
        replayPageFitsCurrentLimit(expectedResultExecution.plan)
      );
    };
    if (options?.dataRestoreOwnsTarget && !stillOwnsResultReplay()) return false;
    if (expectedResultExecution) {
      if (tab.activeResultRunId !== expectedResultExecution.runId) return false;
      if (!stillOwnsResultReplay()) {
        markResultSqlUnavailable(tab);
        return false;
      }
    }
    if (tab.autoCommit === false && (usesExternalExecutionTarget || targetContext)) {
      const connection = useConnectionStore().getConfig(tab.connectionId);
      // A frozen result can point elsewhere. The tab's manual session must keep its original target.
      if (targetContext?.scope === "namespace" || !matchesManualTransactionTarget(tab, { connectionId: executionConnectionId, database: executionDatabase, catalog: executionCatalog, schema: resolveExecutionSchema(connection) }, connection)) return false;
    }
    const executionTargetEpoch = manualTransactionTargetEpoch(tab);

    const openInNewResultTab = tab.mode === "query" && options?.openInNewResultTab === true;
    // Auto-saved results need two independent decisions: keep the currently
    // displayed run visible while the request is pending, then capture the new
    // response as another run. Previously `resultAutoSave` only made the latter
    // decision after clearing the displayed payload, which caused the result
    // toolbar and grid to briefly disappear before the next Run was added.
    // A refresh of the displayed result is not a new execution: it must update
    // the active result run in place even when auto-keep is enabled, otherwise
    // every refresh/auto-refresh tick would add a result tab (issue #13043).
    const refreshActiveResultRun = tab.mode === "query" && (options?.refreshActiveResultRun === true || !!cursorTransactionId) && !!tab.activeResultRunId;
    const captureAutoSavedResultRun = tab.mode === "query" && tab.resultAutoSave === true && !refreshActiveResultRun && (!!tab.activeResultRunId || (!!tab.result && !isQueryExecutionErrorResult(tab.result)));
    let captureResultRun = openInNewResultTab || captureAutoSavedResultRun;
    let resultRunToRestore: string | undefined;
    let reuseResultRun = false;
    if (!refreshActiveResultRun && !captureResultRun && tab.mode === "query" && !tab.resultAutoSave && tab.activeResultRunId) {
      const activeRun = tab.resultRuns?.find((run) => run.id === tab.activeResultRunId);
      if (activeRun?.pinned) {
        const reusableRun = tab.resultRuns?.find((run) => !run.pinned);
        if (reusableRun) {
          resultRunToRestore = reusableRun.id;
          reuseResultRun = true;
        } else {
          captureResultRun = true;
        }
      }
    }
    if (captureResultRun && tab.activeResultRunId && !tab.result) resultRunToRestore = tab.activeResultRunId;
    if (resultRunToRestore) {
      // Reserve before disk I/O so another click cannot queue a second SQL.
      const preparationId = uuid();
      pendingResultRunPreparations.set(tab, preparationId);
      tab.isExecuting = true;
      tab.isCancelling = false;
      tab.executionId = preparationId;
      tab.executingResultRunId = null;
      tab.queryExecutionStartedAt = Date.now();
      const isCurrent = () => findExecutionTab(id) === tab && tab.executionId === preparationId && pendingResultRunPreparations.get(tab) === preparationId;
      let prepared = false;
      try {
        const restored = await setActiveResultRun(id, resultRunToRestore, { isCurrent });
        if (!isCurrent()) return false;
        if (reuseResultRun) captureResultRun = !restored;
        prepared = true;
      } catch (error) {
        if (!isCurrent()) return false;
        throw error;
      } finally {
        if (pendingResultRunPreparations.get(tab) === preparationId) {
          pendingResultRunPreparations.delete(tab);
          if (!prepared && tab.executionId === preparationId) {
            tab.isExecuting = false;
            tab.isCancelling = false;
            tab.executionId = undefined;
            tab.executingResultRunId = undefined;
            tab.queryExecutionStartedAt = undefined;
          }
        }
      }
    }
    const executionId = uuid();
    const executionEditorFingerprint = tab.mode === "query" ? sqlTextFingerprint(tab.sql) : undefined;
    const traceId = executionId.slice(0, 8);
    const startedAt = performance.now();
    const cancelRequestCountAtStart = tab.cancelRequestCount ?? 0;
    const elapsed = () => `${Math.round(performance.now() - startedAt)}ms`;
    const continueOnBatchError = batchResume?.continueOnError ?? settingsStore.editorSettings.continueOnErrorOnBatch;
    // Keep the last query result mounted while a replacement query is running.
    // Clearing it first unmounts DataGrid and its toolbar, so a slow query makes
    // the result actions disappear until the new response arrives (issue #10008).
    // An error/cancelled result has no dataset to preserve; clearing it lets
    // QueryLoadingState display the live elapsed execution timer (issue #12749).
    const preserveQueryResultDuringExecution = tab.mode === "query" && !!tab.result && !isQueryExecutionErrorResult(tab.result) && !captureResultRun;
    const preserveResultDuringExecution = !!cursorTransactionId || batchResume !== undefined || (options?.preserveResultDuringExecution === true && (!tab.result || !isQueryExecutionErrorResult(tab.result))) || captureAutoSavedResultRun || refreshActiveResultRun || preserveQueryResultDuringExecution;
    const updateActiveResultRun = !!tab.activeResultRunId && preserveResultDuringExecution;
    tab.isExecuting = true;
    tab.executingResultRunId = !captureResultRun && updateActiveResultRun ? tab.activeResultRunId : null;
    // The run this execution updates in place, locked before any await. Completion
    // must not write into a different run the user switched to mid-execution.
    const lockedResultRunId = tab.executingResultRunId;
    options?.onExecutionStarted?.();
    tab.isCancelling = false;
    if (!tab.queryExecutionStartedAt) {
      tab.queryExecutionStartedAt = Date.now();
    }
    tab.executionId = executionId;
    const tableDataNativeSelectionBlockOwner = tab.mode === "data" ? {} : undefined;
    tab.liveQueryMessages = [];
    if (tableDataNativeSelectionBlockOwner) beginDataGridNativeSelectionBlock(tableDataNativeSelectionBlockOwner);
    const previousDisplayedSql = tab.resultBaseSql ?? tab.lastExecutedSql ?? tab.sql;
    // Result-grid actions can replay the statement without its SQL preamble.
    // Capture names before execution or a result-run switch can replace the payload.
    const previousResultComments = new Map<number, { label: string; statement: string }>();
    if (tab.mode === "query" && options?.refreshActiveResultRun === true) {
      const previousGroup = options.replaceActiveResultInGroup ? undefined : tab.results;
      const previousResults = previousGroup ?? (tab.result ? [tab.result] : []);
      previousResults.forEach((result, index) => {
        if (result.sourceLabelKind === "comment" && result.sourceLabel && result.sourceStatement) {
          previousResultComments.set(previousGroup ? (result.statement_index ?? index) : 0, { label: result.sourceLabel, statement: result.sourceStatement });
        }
      });
    }
    tab.resultLocalSortOriginalRows = undefined;
    tab.resultLocalSortOriginalLargeValueCells = undefined;
    tab.resultLocalSortOriginalRawKeyCells = undefined;
    tab.resultLocalSortOriginalMongoDocuments = undefined;
    tab.resultLocalSortOriginalMongoCopyDocuments = undefined;
    if (captureResultRun && tab.result && !tab.activeResultRunId) {
      captureDisplayedResultRun(tab, previousDisplayedSql);
    }
    if (!options?.expectedResultExecution) tab.lastExecutedSql = sql;
    tab.resultSqlUnavailable = undefined;
    if (captureResultRun && tab.activeResultRunId) {
      pendingResultRunRestores.set(executionId, tab.activeResultRunId);
    }
    if (batchResume) {
      tab.batchSqlExecution = prepareBatchSqlRecovery(batchResume.batch, executionId, batchResume.startStatementIndex);
      liveBatchSqlExecutions.set(tab, tab.batchSqlExecution);
    } else {
      tab.batchSqlExecution = undefined;
      liveBatchSqlExecutions.delete(tab);
    }
    if (!updateActiveResultRun) {
      tab.activeResultRunId = undefined;
    }
    if (!options?.preserveTotalRowCountDuringExecution) {
      tab.resultTotalRowCount = undefined;
      pendingQueryTotalCounts.delete(id);
    }
    tab.resultTotalRowCountLoading = false;
    const previousResultSessionClose = closeResultSession(tab, options?.pagination?.sessionId);
    if (!options?.dataRestoreOwnsTarget && (!preserveResultDuringExecution || !tab.result)) {
      if (!captureResultRun) void releaseResultLargeValues(tab.result, ...(tab.results ?? []));
      clearResultPayload(tab, { preserveCacheSnapshot: captureResultRun && pendingResultRunRestores.has(executionId) });
    }
    queryExecutionLog("info", "start", {
      traceId,
      tabId: id,
      mode: tab.mode,
      sourceTraceId: options?.sourceTraceId,
      sqlLength: sql.length,
    });
    let queryBaseSql = options?.resultBaseSql ?? sql;
    let sqlToExecute = sql;
    let resultSortedSql = options?.resultSortedSql;
    let queryMetadataSql = queryBaseSql;
    let hiddenPrimaryKeys: HiddenPrimaryKeyProjection[] = [];
    let useLargeValuePreview = false;
    let pageSql: string | undefined;
    let requestedPageLimit: number | undefined;
    let pageLimit: number | undefined;
    let appliedQueryResultMaxRowsOverride: number | undefined;
    let pageProbeLimit: number | undefined;
    let batchPagination: BatchQueryPaginationPlan | undefined;
    let pageOffset: number | undefined;
    let countSql: string | undefined;
    let exactQueryRowBound: number | undefined;
    let useAgentResultSession = false;
    let unsubscribeQueryMessages: (() => void) | undefined;
    let paginationRowNumberColumn: string | undefined;
    let executionDispatched = false;
    let writeWaitExpired = false;
    let clientRequestStartedAt: number | undefined;
    let producedResult = false;
    let refreshFailedPreservingRun = false;
    let mysqlOperation: MysqlTransactionOperation | undefined;
    let mysqlTransactionWasOpen = false;
    let ownsDispatchedMysqlClient: (() => boolean) | undefined;
    let dispatchedManualSessionId: string | undefined;
    const cursorPage = { discarded: false };
    let dispatchedCursorPages: Map<string, { discarded: boolean }> | undefined;
    const invalidateDiscardedManualCursor = () => {
      if (dispatchedCursorPages) cursorPage.discarded = true;
    };
    // Captured for the catch below: a single-statement failure aborts the whole
    // execute-multi command (the core only returns per-statement error results
    // for batches), so the synthesized error result must be annotated here for
    // the row/column locate flow. These locals live inside the try block.
    let errorLocateContext: { databaseType: DatabaseType | undefined; parameterOptions: SqlParameterOptions | undefined; sourceOffset: number | undefined; executedSql: string | undefined } | undefined;
    try {
      if (isTauriRuntime()) {
        unsubscribeQueryMessages = await api.subscribeQueryMessages(executionId, (messages) => {
          const current = findExecutionTab(id);
          if (current?.executionId === executionId && current.isExecuting) {
            current.liveQueryMessages = [...(current.liveQueryMessages ?? []), ...messages].slice(0, 1001);
          }
        });
      }
      await waitForTabSessionReset(id);
      if (manualTransactionTargetEpoch(tab) !== executionTargetEpoch || !stillOwnsResultReplay() || !ownsManualResultCursor()) return false;
      const connStore = useConnectionStore();
      let conn = connStore.getConfig(executionConnectionId);
      const initialDataTarget = tab.mode === "data" ? resultReplayTargetIdentity(conn, { connectionId: executionConnectionId, database: executionDatabase, schema: resolveExecutionSchema(conn), catalog: executionCatalog }) : undefined;
      let mongoGeneratedShell: string | undefined;
      let mongoSqlConsidered = false;
      const applyMongoSql = (dbType: string | undefined) => {
        if (mongoSqlConsidered || dbType !== "mongodb") return;
        mongoSqlConsidered = true;
        const prepared = prepareMongoQueryText(sqlToExecute, tab.mongoQueryLanguage, dbType, tab.mongoGeneratedShell);
        if (!prepared.generatedShell) return;
        mongoGeneratedShell = prepared.generatedShell;
        sqlToExecute = prepared.sql;
        queryBaseSql = prepared.sql;
        queryMetadataSql = prepared.sql;
        tab.lastExecutedSql = prepared.sql;
        tab.mongoGeneratedShell = prepared.sql;
      };
      applyMongoSql(conn?.db_type);
      const parsedMongoCommands = conn?.db_type === "mongodb" ? splitMongoCommandRanges(sqlToExecute) : undefined;
      let mongoCommands = parsedMongoCommands ?? [];
      const mongoNeedsConnection = mongoCommands.some(({ command }) => command.kind !== "use");

      if (options?.skipEnsureConnected) {
        queryExecutionLog("info", "ensure-connected:skip", { traceId, elapsed: elapsed(), reason: "caller" });
      } else if (conn?.db_type === "mongodb" && mongoCommands.length > 0 && !mongoNeedsConnection) {
        queryExecutionLog("info", "ensure-connected:skip", { traceId, elapsed: elapsed(), reason: "mongo-use-only" });
      } else {
        queryExecutionLog("info", "ensure-connected:start", { traceId, elapsed: elapsed() });
        if (conn?.db_type === "oracle" || conn?.db_type === "postgres") {
          await connStore.ensureConnected(executionConnectionId, { verifyHealth: false });
        } else {
          await connStore.ensureConnected(executionConnectionId);
        }
        queryExecutionLog("info", "ensure-connected:done", { traceId, elapsed: elapsed() });
      }
      conn = connStore.getConfig(executionConnectionId);
      if (manualTransactionTargetEpoch(tab) !== executionTargetEpoch || !stillOwnsResultReplay() || !ownsManualResultCursor()) return false;
      if (parsedMongoCommands === undefined && conn?.db_type === "mongodb") {
        applyMongoSql(conn.db_type);
        mongoCommands = splitMongoCommandRanges(sqlToExecute);
      }
      const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
      if (effectiveDbType === "mysql") {
        sqlToExecute = stripMysqlClientDisplayCommand(sqlToExecute);
      }
      if (tab.autoCommit === false && !supportsTransaction(conn?.db_type)) {
        tab.autoCommit = true;
      }
      if (targetContext?.scope === "namespace") {
        throw new Error("Namespace execution targets require a registered execution adapter.");
      }
      if (effectiveDbType === "opengauss") {
        await connStore.ensureDatabaseCompatibilityMode(executionConnectionId, executionDatabase || conn?.database);
      }
      const executionSchema = resolveExecutionSchema(conn);
      const indexRefreshScope = { connectionId: executionConnectionId, database: executionDatabase, schema: executionSchema, catalog: executionCatalog };
      if (!stillOwnsResultReplay()) return false;
      if (expectedResultExecution && (conn?.db_type === "redis" || conn?.db_type === "mongodb")) {
        markResultSqlUnavailable(tab);
        return false;
      }
      const sqlStatementParameterOptions = {
        ...sqlStatementParameterOptionsForCompatibility(effectiveDbType, effectiveDbType === "opengauss" ? connStore.databaseCompatibilityMode(executionConnectionId, executionDatabase || conn?.database) : effectiveDbType === "kingbase" ? conn?.database_info?.compatibilityMode : undefined),
        syntaxDialect: options?.syntaxDialect,
      };
      const useAgentCursor = usesAgentCursorForQuery(conn?.db_type, conn?.driver_profile);
      const queryTimeoutSecs = options?.timeoutSecsOverride ?? queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
      if (!batchResume) {
        const statementExecution =
          tab.mode === "query"
            ? createBatchSqlExecution(
                executionId,
                tab.sql,
                sql,
                effectiveDbType,
                options?.sourceOffset,
                {
                  connectionId: executionConnectionId,
                  catalog: executionCatalog,
                  database: executionDatabase,
                  schema: executionSchema,
                },
                sqlStatementParameterOptions,
                options?.timeoutSecsOverride,
              )
            : undefined;
        tab.batchSqlExecution = statementExecution && (tab.autoCommit !== false || statementExecution.total === 1) ? statementExecution : undefined;
        if (tab.batchSqlExecution) liveBatchSqlExecutions.set(tab, tab.batchSqlExecution);
      }
      queryExecutionLog("info", "previous-session-close:start", { traceId, elapsed: elapsed() });
      await previousResultSessionClose;
      queryExecutionLog("info", "previous-session-close:done", { traceId, elapsed: elapsed() });

      // Redis command execution — split multi-line input into individual commands
      if (conn?.db_type === "redis") {
        await connStore.ensureConnected(executionConnectionId);
        let currentDb = Number(executionDatabase) || Number(tab.database) || 0;
        // One command per line, skipping blank and comment lines — the same split that
        // gives each result its source range, so the two can never drift apart.
        const commandRanges = executableStatementRanges(sql, "redis");
        const commands = commandRanges.map((range) => range.sql);
        if (commands.length === 0) return false;
        if (commands.length === 1 && isRedisMonitorCommand(commands[0])) {
          const monitor = startRedisMonitor(
            () => api.redisPubSubConnect(executionConnectionId, true),
            (rows) => {
              const current = findExecutionTab(id);
              if (current?.executionId !== executionId) return;
              current.result = markQueryResultRowsRaw(
                annotateQueryResultSource(
                  {
                    columns: ["MONITOR"],
                    rows: rows.map((message) => [message]),
                    affected_rows: 0,
                    execution_time_ms: performance.now() - startedAt,
                    redis_console_output: rows.map((message) => formatRedisConsoleValue(message)).join("\n"),
                  },
                  "MONITOR",
                ),
              );
              current.results = undefined;
              current.activeResultIndex = undefined;
              current.queryEditabilityReason = undefined;
              current.queryWriteTargets = undefined;
              current.tableMeta = undefined;
              clearResultReplay(current);
              current.resultBaseSql = "MONITOR";
              current.redisMonitorActive = true;
              current.queryAnalysis = undefined;
              current.querySourceColumns = undefined;
              current.resultColumnComments = undefined;
              current.resultColumnTypeLabels = undefined;
              current.queryDisplaySourceColumns = undefined;
              current.mongoEditTarget = undefined;
              if (!producedResult) {
                publishResultGeneration(current, "execute");
                syncDisplayedResultRun(current, "MONITOR", captureResultRun);
              }
              producedResult = true;
              touchResult(current);
            },
          );
          redisMonitors.set(executionId, monitor.stop);
          try {
            await monitor.done;
          } finally {
            redisMonitors.delete(executionId);
            const current = findExecutionTab(id);
            if (current?.executionId === executionId) current.redisMonitorActive = false;
          }
          return producedResult;
        }
        queryExecutionLog("info", "redis:start", { traceId, db: currentDb, commandCount: commands.length, sqlLength: sql.length });

        const allResults: QueryResult[] = [];
        const skipSafety = options?.skipRedisSafetyCheck;
        let hadMutatingCommand = false;
        for (const [commandIndex, command] of commands.entries()) {
          const commandTiming = createQueryRequestTiming(commandIndex === 0 ? startedAt : performance.now());
          const commandRange = commandRanges[commandIndex];
          const sourceRange = commandRange && options?.sourceOffset !== undefined ? { from: options.sourceOffset + commandRange.from, to: options.sourceOffset + commandRange.to } : undefined;
          try {
            const result = await commandTiming.run(api.redisExecuteCommand, executionConnectionId, currentDb, command, skipSafety);
            allResults.push(commandTiming.finish(markQueryResultRowsRaw(annotateQueryResultSource(redisCommandResultToQueryResult(result.value, performance.now() - startedAt, command), command, undefined, undefined, sourceRange))));
            // Track db switches from SELECT N so later commands in the same batch run on the right db.
            currentDb = nextRedisCommandDb(currentDb, command, result.value);
            // Write commands (SET/DEL/...) mutate the key set — drop the cached key-name completion
            // for the db this command ran on so the next autocomplete fetch reflects the new keys.
            if (isRedisMutatingCommand(command)) {
              hadMutatingCommand = true;
              connStore.invalidateCompletionCache(executionConnectionId, String(currentDb));
            }
          } catch (e: any) {
            allResults.push(annotateQueryResultSource(toErrorResult(e), command, undefined, undefined, sourceRange));
          }
        }
        queryExecutionLog("info", "redis:done", { traceId, commandCount: commands.length, elapsed: elapsed() });

        const current = findExecutionTab(id);
        if (current?.executionId === executionId) {
          if (captureResultRun && current.isCancelling && restorePendingResultRun(current, executionId)) return false;
          if (allResults.length > 1) {
            const activeResultIndex = allResults.findIndex((result) => !isQueryExecutionErrorResult(result));
            const resultIndex = preservedResultIndex(allResults, current.activeResultIndex, options?.preserveActiveResultIndex) ?? (activeResultIndex >= 0 ? activeResultIndex : 0);
            current.results = allResults;
            current.activeResultIndex = resultIndex;
            current.result = allResults[resultIndex];
          } else {
            current.results = undefined;
            current.activeResultIndex = undefined;
            current.result = allResults[0];
          }
          // Redis command batches always replace the visible result.
          publishResultGeneration(current, options?.publicationOrigin ?? "execute");
          producedResult = current.result !== undefined;
          touchResult(current);
          current.queryAnalysis = undefined;
          current.querySourceColumns = undefined;
          current.queryWriteTargets = undefined;
          current.resultColumnComments = undefined;
          current.resultColumnTypeLabels = undefined;
          current.queryDisplaySourceColumns = undefined;
          current.queryEditabilityReason = undefined;
          current.mongoEditTarget = undefined;
          current.tableMeta = undefined;
          clearResultReplay(current);
          current.resultBaseSql = options?.resultBaseSql ?? sql;
          current.resultSortedSql = options?.resultSortedSql;
          syncDisplayedResultRun(current, options?.resultBaseSql ?? sql, captureResultRun);
          // Reflect db switches from SELECT N in the tab so the toolbar dropdown, tab title and
          // sidebar stay in sync with the command's effective db.
          if (!usesExternalExecutionTarget && current.database !== String(currentDb)) {
            current.database = String(currentDb);
          }
        }
        // Refresh the sidebar db key counts (INFO keyspace) when at least one command in
        // this batch mutated the key set, so `dbN (count)` stays accurate without a manual
        // refresh. Fire-and-forget: never block result display.
        if (hadMutatingCommand) {
          void connStore.refreshRedisDbKeyCounts(executionConnectionId);
        }
        return producedResult;
      }

      if (conn?.db_type === "mongodb" && mongoCommands.length === 0 && sql.trim()) {
        // Avoid falling through to the SQL executor, which only returns the generic
        // "Use MongoDB-specific commands" rejection and hides parse/syntax details.
        // Shell JavaScript is the rare case; load its parser only when needed.
        const { expandMongoScriptCommands, isMongoScriptSyntax } = await import("@/lib/mongo/mongoScriptRunner");
        if (!isMongoScriptSyntax(sql)) throw new Error(describeMongoCommandParseFailure(sql));
        mongoCommands = await expandMongoScriptCommands(sql);
      }

      if (mongoCommands.length > 0) {
        queryExecutionLog("info", "mongo:start", { traceId, commandCount: mongoCommands.length, sqlLength: sql.length });

        const allResults: QueryResult[] = [];
        const mongoResultMaxRows = resolveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows, options?.queryResultMaxRowsOverride);
        // Track the effective db as we walk the batch so later commands observe
        // earlier `use ...` statements in the same editor selection.
        let currentDatabase = executionTarget?.database ?? tab.database;
        let mongoEditTarget: QueryTab["mongoEditTarget"] | undefined;
        let mongoFindPageState: { pageLimit: number; pageOffset: number; total: number; totalIsExact: boolean } | undefined;

        for (const [commandIndex, parsedCommand] of mongoCommands.entries()) {
          let mongoCommand = parsedCommand.command;
          // db.getSiblingDB("x").<command>: target that database for this command only.
          const sessionDatabase = currentDatabase;
          const targetsSiblingDatabase = mongoCommand.kind === "inDatabase";
          if (mongoCommand.kind === "inDatabase") {
            currentDatabase = mongoCommand.database;
            mongoCommand = mongoCommand.command;
          }
          const sourceStatement = parsedCommand.text;
          const sourceRange = options?.sourceOffset === undefined ? undefined : { from: options.sourceOffset + parsedCommand.from, to: options.sourceOffset + parsedCommand.to };
          const commandStartedAt = performance.now();
          const commandTiming = createQueryRequestTiming(commandIndex === 0 ? startedAt : commandStartedAt);
          const annotateMongoResult = (result: QueryResult): QueryResult => {
            const annotated = annotateQueryResultSource(result, sourceStatement, undefined, undefined, sourceRange);
            if (mongoGeneratedShell) {
              annotated.messages = [...(annotated.messages ?? []), { severity: "INFO", code: "mongo-shell", message: sourceStatement }];
            }
            if ("collection" in mongoCommand) {
              annotated.sourceQualifier = currentDatabase || undefined;
              annotated.sourceName = mongoCommand.collection;
              annotated.sourceLabel = currentDatabase ? `${currentDatabase}.${mongoCommand.collection}` : mongoCommand.collection;
              annotated.sourceLabelKind = "source";
            }
            return commandTiming.finish(annotated);
          };
          try {
            // The frontend parser remains responsible for editor ranges, while
            // dbx-core is authoritative for command semantics at execution time.
            mongoCommand = await api.mongoParseShellCommand(sourceStatement);
            // The authoritative parse keeps the `db.getSiblingDB("x").` wrapper;
            // re-apply the same one-command database override before dispatch.
            if (mongoCommand.kind === "inDatabase") {
              currentDatabase = mongoCommand.database;
              mongoCommand = mongoCommand.command;
            }
            switch (mongoCommand.kind) {
              case "find": {
                queryExecutionLog("info", "mongo-find:start", { traceId, collection: mongoCommand.collection, database: currentDatabase });
                // Pagination planning parses `db.<collection>.find(...)` directly;
                // strip a `db.getSiblingDB("x")` wrapper so the plan reflects the
                // wrapped command's own skip/limit chain.
                const siblingPrefix = splitSiblingDbPrefix(sourceStatement);
                const paginationSource = siblingPrefix ? `db${siblingPrefix.rest}` : sourceStatement;
                const pagePlan = planMongoFindPagination(paginationSource, mongoCommand, options?.pagination?.offset ?? 0, normalizeResultPageSize(options?.pagination?.limit ?? settingsStore.editorSettings.pageSize));
                if (!pagePlan) throw new Error(describeMongoCommandParseFailure(sourceStatement));
                // An explicit .limit() that fits in the first page returns every
                // logical row at once, so the page itself is the exact total and
                // counting every match would only add latency (#10121).
                const totalFromPage = mongoFindPageCoversLogicalLimit(pagePlan);
                // A stale request can point past an explicit .limit() bound. Keep
                // the backend call bounded so limit(0) cannot become unbounded.
                const result = await commandTiming.run(
                  api.mongoFindDocuments,
                  executionConnectionId,
                  currentDatabase,
                  mongoCommand.collection,
                  pagePlan.requestSkip,
                  Math.max(1, pagePlan.requestLimit),
                  mongoCommand.filter,
                  mongoCommand.projection,
                  mongoCommand.sort,
                  mongoCommand.collation,
                  executionId,
                  !totalFromPage,
                );
                const documents = pagePlan.requestLimit === 0 ? [] : result.documents;
                const extendedDocuments = pagePlan.requestLimit === 0 ? [] : result.extended_documents;
                const totalIsExact = totalFromPage || result.total_is_exact !== false;
                const reportedTotal = mongoFindLogicalTotal(result.total, pagePlan);
                const loadedLowerBound = pagePlan.pageOffset + documents.length;
                const total = totalIsExact ? reportedTotal : Math.max(reportedTotal, loadedLowerBound);
                const hasMore = totalIsExact ? loadedLowerBound < total : pagePlan.requestLimit > 0 && documents.length >= pagePlan.requestLimit && (pagePlan.logicalLimit === undefined || loadedLowerBound < pagePlan.logicalLimit);
                const queryResult = markQueryResultRowsRaw(annotateMongoResult(mongoDocumentsToQueryResult(documents, performance.now() - commandStartedAt, total, extendedDocuments, totalIsExact)));
                queryResult.truncated = hasMore;
                queryResult.has_more = hasMore;
                allResults.push(queryResult);
                if (mongoCommands.length === 1) {
                  mongoFindPageState = { pageLimit: pagePlan.pageLimit, pageOffset: pagePlan.pageOffset, total, totalIsExact };
                }
                mongoEditTarget = mongoCommands.length === 1 && !mongoCommand.projection && queryResult.columns.includes("_id") ? { collection: mongoCommand.collection, idColumn: "_id" } : undefined;
                queryExecutionLog("info", "mongo-find:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  rowCount: result.documents.length,
                  total: result.total,
                  elapsed: elapsed(),
                });
                break;
              }
              case "findOne": {
                queryExecutionLog("info", "mongo-find-one:start", { traceId, collection: mongoCommand.collection, database: currentDatabase });
                const result = await commandTiming.run(api.mongoFindOne, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.projection, mongoCommand.options, executionId);
                const queryResult = markQueryResultRowsRaw(annotateMongoResult(mongoDocumentsToQueryResult(result.documents, performance.now() - commandStartedAt, result.total, result.extended_documents, result.total_is_exact !== false)));
                allResults.push(queryResult);
                mongoEditTarget = mongoCommands.length === 1 && !mongoCommand.projection && queryResult.columns.includes("_id") ? { collection: mongoCommand.collection, idColumn: "_id" } : undefined;
                queryExecutionLog("info", "mongo-find-one:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  rowCount: result.documents.length,
                  elapsed: elapsed(),
                });
                break;
              }
              case "version": {
                queryExecutionLog("info", "mongo-version:start", { traceId, database: currentDatabase });
                const version = await commandTiming.run(api.mongoServerVersion, executionConnectionId, currentDatabase, executionId);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoVersionToQueryResult(version, performance.now() - commandStartedAt))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-version:done", {
                  traceId,
                  database: currentDatabase,
                  version,
                  elapsed: elapsed(),
                });
                break;
              }
              case "showDatabases": {
                queryExecutionLog("info", "mongo-show-databases:start", { traceId });
                const result = await commandTiming.run(api.mongoRunCommand, executionConnectionId, "admin", '{"listDatabases":1}', executionId);
                const queryResult = mongoDatabasesToQueryResult(result.documents, performance.now() - commandStartedAt, agentProtocolQueryResultMaxRows(mongoResultMaxRows));
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(queryResult)));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-show-databases:done", {
                  traceId,
                  databaseCount: queryResult.affected_rows,
                  elapsed: elapsed(),
                });
                break;
              }
              case "countDocuments": {
                queryExecutionLog("info", "mongo-count:start", { traceId, collection: mongoCommand.collection, database: currentDatabase });
                const total = await commandTiming.run(api.mongoCountDocuments, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.mode, executionId);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoCountToQueryResult(total, performance.now() - commandStartedAt))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-count:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  total,
                  elapsed: elapsed(),
                });
                break;
              }
              case "findExplain": {
                queryExecutionLog("info", "mongo-explain:start", { traceId, collection: mongoCommand.collection, database: currentDatabase });
                const plan = await commandTiming.run(
                  api.mongoExplainFind,
                  executionConnectionId,
                  currentDatabase,
                  mongoCommand.collection,
                  {
                    skip: mongoCommand.skip,
                    limit: mongoCommand.limit,
                    filter: mongoCommand.filter,
                    projection: mongoCommand.projection,
                    sort: mongoCommand.sort,
                    collation: mongoCommand.collation,
                    verbosity: mongoCommand.verbosity,
                  },
                  executionId,
                );
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoDocumentsToQueryResult([plan], performance.now() - commandStartedAt, 1))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-explain:done", { traceId, collection: mongoCommand.collection, database: currentDatabase, elapsed: elapsed() });
                break;
              }
              case "aggregate": {
                if (options?.mongoSafety) {
                  const safety = evaluateMongoAggregateSafety(mongoCommand, options.mongoSafety);
                  if (!safety.allowed) throw new Error(safety.reason);
                }
                queryExecutionLog("info", "mongo-aggregate:start", { traceId, collection: mongoCommand.collection, database: currentDatabase });
                const aggregateMaxRows = normalizeResultPageSize(pageLimit ?? options?.pagination?.limit ?? settingsStore.editorSettings.pageSize);
                const result = await commandTiming.run(api.mongoAggregateDocuments, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.pipeline, aggregateMaxRows, mongoCommand.options, executionId);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoDocumentsToQueryResult(result.documents, performance.now() - commandStartedAt, result.total, result.extended_documents, result.total_is_exact !== false))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-aggregate:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  rowCount: result.documents.length,
                  total: result.total,
                  elapsed: elapsed(),
                });
                break;
              }
              case "distinct": {
                queryExecutionLog("info", "mongo-distinct:start", { traceId, collection: mongoCommand.collection, database: currentDatabase, field: mongoCommand.field });
                const result = await commandTiming.run(api.mongoDistinct, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.field, mongoCommand.filter, executionId);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoDistinctToQueryResult(mongoCommand.field, result.documents, performance.now() - commandStartedAt))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-distinct:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  field: mongoCommand.field,
                  valueCount: result.documents.length,
                  elapsed: elapsed(),
                });
                break;
              }
              case "getIndexes": {
                queryExecutionLog("info", "mongo-indexes:start", { traceId, collection: mongoCommand.collection, database: currentDatabase });
                const indexes = await commandTiming.run(api.listIndexes, executionConnectionId, currentDatabase, "", mongoCommand.collection);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoIndexesToQueryResult(indexes, performance.now() - commandStartedAt))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-indexes:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  indexCount: indexes.length,
                  elapsed: elapsed(),
                });
                break;
              }
              case "collectionStats": {
                queryExecutionLog("info", "mongo-collection-stats:start", {
                  traceId,
                  collection: mongoCommand.collection,
                  metric: mongoCommand.metric,
                  database: currentDatabase,
                });
                const stats = await commandTiming.run(api.mongoCollectionStats, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.scale, executionId);
                // SAFETY: The backend returns collection statistics as a JSON object; the API type is broader than the converter's record-shaped input.
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoCollectionStatsToQueryResult(mongoCommand.metric, stats as unknown as Record<string, unknown>, performance.now() - commandStartedAt))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-collection-stats:done", {
                  traceId,
                  collection: mongoCommand.collection,
                  metric: mongoCommand.metric,
                  database: currentDatabase,
                  elapsed: elapsed(),
                });
                break;
              }
              case "findOneAndUpdate":
              case "findOneAndReplace":
              case "findOneAndDelete": {
                if (options?.mongoSafety) {
                  const safety = evaluateMongoWriteSafety(mongoCommand, options.mongoSafety);
                  if (!safety.allowed) throw new Error(safety.reason);
                }
                queryExecutionLog("info", "mongo-find-and-modify:start", {
                  traceId,
                  kind: mongoCommand.kind,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                });
                const result =
                  mongoCommand.kind === "findOneAndUpdate"
                    ? await commandTiming.run(api.mongoFindOneAndUpdate, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.update, mongoCommand.options)
                    : mongoCommand.kind === "findOneAndReplace"
                      ? await commandTiming.run(api.mongoFindOneAndReplace, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.replacement, mongoCommand.options)
                      : await commandTiming.run(api.mongoFindOneAndDelete, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.options);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoDocumentsToQueryResult(result.documents, performance.now() - commandStartedAt, result.total, result.extended_documents, result.total_is_exact !== false))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-find-and-modify:done", {
                  traceId,
                  kind: mongoCommand.kind,
                  collection: mongoCommand.collection,
                  database: currentDatabase,
                  rowCount: result.documents.length,
                  elapsed: elapsed(),
                });
                break;
              }
              case "runCommand": {
                if (options?.mongoSafety) {
                  const safety = evaluateMongoWriteSafety(mongoCommand, options.mongoSafety);
                  if (!safety.allowed) throw new Error(safety.reason);
                }
                queryExecutionLog("info", "mongo-run-command:start", {
                  traceId,
                  database: currentDatabase,
                });
                const result = await commandTiming.run(api.mongoRunCommand, executionConnectionId, currentDatabase, mongoCommand.commandJson, executionId);
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoDocumentsToQueryResult(result.documents, performance.now() - commandStartedAt, result.total, result.extended_documents, result.total_is_exact !== false))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-run-command:done", {
                  traceId,
                  database: currentDatabase,
                  rowCount: result.documents.length,
                  elapsed: elapsed(),
                });
                break;
              }
              case "insert":
              case "update":
              case "replace":
              case "bulkWrite":
              case "delete":
              case "createIndex":
              case "createUser":
              case "dropIndex":
              case "dropIndexes":
              case "renameCollection":
              case "dropCollection": {
                if (options?.mongoSafety) {
                  const safety = evaluateMongoWriteSafety(mongoCommand, options.mongoSafety);
                  if (!safety.allowed) throw new Error(safety.reason);
                }
                queryExecutionLog("info", "mongo-write:start", {
                  traceId,
                  database: currentDatabase,
                  kind: mongoCommand.kind,
                  ...(mongoCommand.kind === "createUser" ? {} : { collection: mongoCommand.collection }),
                });
                mongoEditTarget = undefined;
                if (mongoCommand.kind === "insert") {
                  const result = await commandTiming.run(api.mongoInsertDocuments, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.docsJson);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoWriteToQueryResult(result.affected_rows, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "update") {
                  const result = await commandTiming.run(api.mongoUpdateDocuments, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.update, mongoCommand.many, mongoCommand.options);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoWriteToQueryResult(result.affected_rows, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "bulkWrite") {
                  const result = await commandTiming.run(api.mongoBulkWrite, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.operations, mongoCommand.options);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoBulkWriteToQueryResult(result, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "replace") {
                  const result = await commandTiming.run(api.mongoReplaceDocument, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.replacement, mongoCommand.options);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoWriteToQueryResult(result.affected_rows, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "createIndex") {
                  const result = await commandTiming.run(api.mongoCreateIndex, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.keys, mongoCommand.options);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoCreateIndexToQueryResult(result.name, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "createUser") {
                  const result = await commandTiming.run(api.mongoCreateUser, executionConnectionId, currentDatabase, mongoCommand.userJson, mongoCommand.writeConcernJson);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoWriteToQueryResult(result.affected_rows, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "dropIndex" || mongoCommand.kind === "dropIndexes") {
                  try {
                    const result = await commandTiming.run(api.mongoDropIndexes, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.kind === "dropIndex" ? mongoCommand.index : mongoCommand.indexes, mongoCommand.kind === "dropIndex");
                    allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoDroppedIndexesToQueryResult(result.dropped_names, performance.now() - commandStartedAt, result.failures))));
                  } finally {
                    await refreshLoadedMongoIndexesAfterMutation(executionConnectionId, currentDatabase, mongoCommand.collection, traceId);
                  }
                } else if (mongoCommand.kind === "renameCollection") {
                  await commandTiming.run(api.mongoRenameCollection, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.newName);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoScalarToQueryResult("renamed", `${mongoCommand.collection} -> ${mongoCommand.newName}`, performance.now() - commandStartedAt))));
                } else if (mongoCommand.kind === "dropCollection") {
                  await commandTiming.run(api.mongoDropCollection, executionConnectionId, currentDatabase, mongoCommand.collection);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoWriteToQueryResult(1, performance.now() - commandStartedAt))));
                } else {
                  const result = await commandTiming.run(api.mongoDeleteDocuments, executionConnectionId, currentDatabase, mongoCommand.collection, mongoCommand.filter, mongoCommand.many);
                  allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoWriteToQueryResult(result.affected_rows, performance.now() - commandStartedAt))));
                }
                queryExecutionLog("info", "mongo-write:done", {
                  traceId,
                  database: currentDatabase,
                  kind: mongoCommand.kind,
                  ...(mongoCommand.kind === "createUser" ? {} : { collection: mongoCommand.collection }),
                  elapsed: elapsed(),
                });
                break;
              }
              case "use": {
                currentDatabase = mongoCommand.database;
                allResults.push(markQueryResultRowsRaw(annotateMongoResult(mongoUseToQueryResult(currentDatabase, performance.now() - commandStartedAt))));
                mongoEditTarget = undefined;
                queryExecutionLog("info", "mongo-use:done", {
                  traceId,
                  database: currentDatabase,
                  elapsed: elapsed(),
                });
                break;
              }
            }
          } catch (error: any) {
            // Surface per-command failures inline and continue collecting results
            // for the rest of the batch, matching the grouped-result UX.
            allResults.push(annotateMongoResult(toErrorResult(error)));
            mongoEditTarget = undefined;
          } finally {
            // A sibling-database command does not change the session database the way `use` does.
            if (targetsSiblingDatabase) currentDatabase = sessionDatabase;
          }
        }

        queryExecutionLog("info", "mongo:done", {
          traceId,
          database: currentDatabase,
          commandCount: mongoCommands.length,
          elapsed: elapsed(),
        });

        const current = findExecutionTab(id);
        if (current?.executionId === executionId) {
          reconcileBatchSqlResults(current, executionId, allResults);
          if (captureResultRun && current.isCancelling && restorePendingResultRun(current, executionId)) return false;
          const activeGroupIndex = current.activeResultIndex;
          const activeGroupResults = current.results;
          const previousDisplayedResults = [current.result, ...(current.results ?? [])];
          const findPageState = mongoFindPageState;
          const shouldAppendResult = !!findPageState && !!options?.appendResult && !!current.result && allResults.length === 1;
          const shouldReplaceActiveResultInGroup = options?.replaceActiveResultInGroup === true && allResults.length === 1 && Array.isArray(activeGroupResults) && typeof activeGroupIndex === "number" && activeGroupIndex >= 0 && activeGroupIndex < activeGroupResults.length;
          if (shouldAppendResult) {
            if (findPageState!.pageOffset !== current.result!.rows.length) {
              throw new Error("Ignoring a stale MongoDB result segment whose offset no longer matches the loaded rows");
            }
            const appendedResult = appendQueryResultSegment(current.result!, allResults[0]!, options!.appendResult!.maxRows);
            if (Array.isArray(activeGroupResults) && typeof activeGroupIndex === "number" && activeGroupIndex >= 0 && activeGroupIndex < activeGroupResults.length) {
              current.results = activeGroupResults.slice();
              current.results[activeGroupIndex] = appendedResult;
            }
            current.result = appendedResult;
          } else if (shouldReplaceActiveResultInGroup) {
            current.results = activeGroupResults.slice();
            current.results[activeGroupIndex] = allResults[0];
            current.result = allResults[0];
          } else if (allResults.length > 1) {
            // Open grouped output on the first non-error result when possible so
            // mixed success/error batches land on the most useful table first.
            const activeResultIndex = allResults.findIndex((result) => !isQueryExecutionErrorResult(result));
            const resultIndex = preservedResultIndex(allResults, current.activeResultIndex, options?.preserveActiveResultIndex) ?? (activeResultIndex >= 0 ? activeResultIndex : 0);
            current.results = allResults;
            current.activeResultIndex = resultIndex;
            current.result = allResults[resultIndex];
          } else {
            current.results = undefined;
            current.activeResultIndex = undefined;
            current.result = allResults[0];
          }
          if (!captureResultRun && previousDisplayedResults.some(Boolean)) {
            releaseReplacedResultLargeValues(current, ...previousDisplayedResults);
          }
          publishResultGeneration(current, shouldAppendResult ? "append" : (options?.publicationOrigin ?? "execute"));
          producedResult = current.result !== undefined;
          touchResult(current);
          current.queryAnalysis = undefined;
          current.querySourceColumns = undefined;
          current.queryWriteTargets = undefined;
          current.resultColumnComments = undefined;
          current.resultColumnTypeLabels = undefined;
          current.queryDisplaySourceColumns = undefined;
          current.queryEditabilityReason = undefined;
          current.mongoEditTarget = mongoCommands.length === 1 ? mongoEditTarget : undefined;
          current.tableMeta = undefined;
          if (!shouldReplaceActiveResultInGroup) clearResultReplay(current);
          current.resultBaseSql = shouldReplaceActiveResultInGroup ? (current.resultBaseSql ?? options?.resultBaseSql ?? sql) : (options?.resultBaseSql ?? sql);
          current.resultSortedSql = options?.resultSortedSql;
          current.resultPageSql = undefined;
          current.resultPageLimit = mongoFindPageState?.pageLimit;
          current.resultPageOffset = shouldAppendResult ? (current.resultPageOffset ?? 0) : mongoFindPageState?.pageOffset;
          current.resultExecutedPageLimit = mongoFindPageState?.pageLimit;
          current.resultExecutedPageOffset = mongoFindPageState?.pageOffset;
          const configuredMongoMaxRows = effectiveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows);
          current.resultQueryResultMaxRowsOverride = configuredMongoMaxRows !== undefined && mongoResultMaxRows !== undefined && mongoResultMaxRows > configuredMongoMaxRows ? mongoResultMaxRows : undefined;
          current.resultCountSql = undefined;
          current.resultSessionId = undefined;
          current.resultClientSessionId = undefined;
          current.resultTotalRowCount = mongoFindPageState?.totalIsExact ? mongoFindPageState.total : undefined;
          current.resultTotalRowCountLoading = false;
          syncDisplayedResultRun(current, current.resultBaseSql ?? options?.resultBaseSql ?? sql, captureResultRun);
          if (!usesExternalExecutionTarget && current.database !== currentDatabase) current.database = currentDatabase;
        }
        return producedResult;
      }

      const elasticsearchRequests = elasticsearchRestRequestRanges(sqlToExecute, effectiveDbType);
      if (elasticsearchRequests.length > 0) {
        if (expectedResultExecution) {
          markResultSqlUnavailable(tab);
          return false;
        }
        console.info("[DBX][executeTabSql:elasticsearch-rest-batch:start]", {
          traceId,
          requestCount: elasticsearchRequests.length,
          sql,
        });
        const allResults: QueryResult[] = [];
        const continueOnError = continueOnBatchError;
        for (const [requestIndex, request] of elasticsearchRequests.entries()) {
          const commandTiming = createQueryRequestTiming(requestIndex === 0 ? startedAt : performance.now());
          const current = findExecutionTab(id);
          if (current?.executionId !== executionId) break;
          const sourceRange = options?.sourceOffset === undefined ? undefined : { from: options.sourceOffset + request.from, to: options.sourceOffset + request.to };
          try {
            const result = await commandTiming.run(api.executeQuery, executionConnectionId, executionDatabase, request.sql, undefined, executionId, {
              timeoutSecs: queryTimeoutSecs,
            });
            allResults.push(commandTiming.finish(markQueryResultRowsRaw(annotateQueryResultSource(result, request.sql, executionDatabase || conn?.database, effectiveDbType, sourceRange))));
            if (elasticsearchHttpErrorStatus(result) !== undefined && !continueOnError) break;
          } catch (error) {
            const latest = findExecutionTab(id);
            if (latest?.executionId !== executionId) break;
            allResults.push(annotateQueryResultSource(toErrorResult(error), request.sql, executionDatabase || conn?.database, effectiveDbType, sourceRange));
            if (!continueOnError) break;
          }
        }

        console.info("[DBX][executeTabSql:elasticsearch-rest-batch:done]", {
          traceId,
          requestCount: elasticsearchRequests.length,
          resultCount: allResults.length,
          elapsed: elapsed(),
        });
        const current = findExecutionTab(id);
        if (current?.executionId === executionId && captureResultRun && current.isCancelling && restorePendingResultRun(current, executionId)) return false;
        if (current?.executionId === executionId && allResults.length > 0) {
          clearResultNavigationState(current);
          const errorResultIndex = allResults.findIndex((result) => isQueryExecutionErrorResult(result) || elasticsearchHttpErrorStatus(result) !== undefined);
          const resultIndex = errorResultIndex >= 0 ? errorResultIndex : 0;
          current.results = allResults.length > 1 ? allResults : undefined;
          current.activeResultIndex = allResults.length > 1 ? resultIndex : undefined;
          current.result = allResults[resultIndex];
          // Elasticsearch batch requests replace the visible result.
          publishResultGeneration(current, options?.publicationOrigin ?? "execute");
          producedResult = current.result !== undefined;
          touchResult(current);
          current.queryAnalysis = undefined;
          current.querySourceColumns = undefined;
          current.queryWriteTargets = undefined;
          current.resultColumnComments = undefined;
          current.resultColumnTypeLabels = undefined;
          current.queryDisplaySourceColumns = undefined;
          current.queryEditabilityReason = undefined;
          current.mongoEditTarget = undefined;
          current.tableMeta = undefined;
          clearResultReplay(current);
          current.resultBaseSql = options?.resultBaseSql ?? sql;
          current.resultSortedSql = undefined;
          syncDisplayedResultRun(current, current.resultBaseSql, captureResultRun);
        }
        return producedResult;
      }

      const configuredQueryResultMaxRows = tab.mode === "query" ? effectiveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows) : undefined;
      appliedQueryResultMaxRowsOverride =
        tab.mode === "query" && !options?.appendResult && configuredQueryResultMaxRows !== undefined && typeof options?.queryResultMaxRowsOverride === "number" && Number.isFinite(options.queryResultMaxRowsOverride) && options.queryResultMaxRowsOverride > configuredQueryResultMaxRows
          ? normalizeQueryResultMaxRows(options.queryResultMaxRowsOverride)
          : undefined;
      let queryResultMaxRows = tab.mode === "query" ? (options?.appendResult ? options.appendResult.maxRows : resolveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows, appliedQueryResultMaxRowsOverride)) : undefined;
      const applyCurrentReplayRowLimit = () => {
        if (expectedResultExecution) queryResultMaxRows = effectiveQueryResultMaxRows(settingsStore.editorSettings.queryResultMaxRowsEnabled, settingsStore.editorSettings.queryResultMaxRows);
      };

      if (expectedResultExecution) {
        const plan = expectedResultExecution.plan;
        sqlToExecute = expectedResultExecution.sql;
        queryMetadataSql = expectedResultExecution.metadataSql ?? queryBaseSql;
        hiddenPrimaryKeys = plan.hiddenPrimaryKeys;
        useLargeValuePreview = plan.useLargeValuePreview;
        useAgentResultSession = plan.useAgentResultSession;
        requestedPageLimit = plan.requestedPageLimit;
        pageLimit = plan.pageLimit;
        pageOffset = plan.pageOffset;
        pageProbeLimit = plan.pageProbeLimit;
        exactQueryRowBound = plan.exactQueryRowBound;
        paginationRowNumberColumn = plan.paginationRowNumberColumn;
        pageSql = expectedResultExecution.pageSql;
        countSql = expectedResultExecution.countSql;
      } else if (tab.mode === "query") {
        const prepared = await prepareEditableQueryExecution(tab, sqlToExecute, conn, effectiveDbType, executionDatabase, traceId, elapsed);
        sqlToExecute = prepared.sql;
        // Database sorting executes a generated wrapper around the user's query.
        // Keep editability metadata anchored to the original query so the wrapper
        // does not turn an otherwise editable result into a complex read-only one.
        queryMetadataSql = options?.resultSortedSql && !options?.querySort ? queryBaseSql : prepared.metadataSql;
        hiddenPrimaryKeys = prepared.hiddenPrimaryKeys;
        useLargeValuePreview = prepared.largeValuePreview;
        if (options?.querySort) {
          const visibleColumnCount = options.querySort.resultColumns.length;
          const sorted = await api.buildSortedQuerySql({
            originalSql: sqlToExecute,
            databaseType: effectiveDbType,
            resultColumns: [...options.querySort.resultColumns, ...hiddenPrimaryKeys.map((projection) => projection.alias)],
            columnIndex: options.querySort.columnIndex,
            column: options.querySort.column,
            direction: options.querySort.direction,
            tieBreakerColumnIndexes: hiddenPrimaryKeys.map((_, index) => visibleColumnCount + index),
          });
          if (!sorted.ok || !sorted.sql) throw new Error("Unable to build sorted query SQL");
          sqlToExecute = sorted.sql;
          resultSortedSql = sorted.sql;
        }
        const requestedPagination = options?.pagination ?? { limit: settingsStore.editorSettings.pageSize, offset: 0 };
        requestedPageLimit = requestedPagination.limit;
        // Discrete server-side SQL pages only return `limit` rows per request,
        // so do not clamp their offset against `queryResultMaxRows` before
        // planning; still cap single-page limits, append runs, and Agent cursor
        // sessions against the active cap unless explicitly overridden.
        const pagination = options?.appendResult ? limitQueryPagination(requestedPagination, queryResultMaxRows) : capSinglePagePaginationLimit(requestedPagination, queryResultMaxRows);
        const sqlBeforePagination = sqlToExecute;
        const sqlServerUseScript = effectiveDbType === "sqlserver" && sqlToExecute === queryBaseSql ? sqlServerLeadingUseScript(sqlToExecute) : undefined;
        const plan = await api.prepareQueryPaginationExecutionPlan({
          sql: sqlServerUseScript?.querySql ?? sqlToExecute,
          queryBaseSql: sqlServerUseScript?.querySql ?? queryBaseSql,
          databaseType: effectiveDbType,
          pagination,
          useAgentCursor,
          firstPageUsesActualSql: hiddenPrimaryKeys.length > 0,
          executionHint: effectiveDbType === "gaussdb" ? gaussdbCountQueryDopHint(conn) : undefined,
          ...(conn?.database_info?.productVersion ? { serverVersion: conn.database_info.productVersion } : {}),
          ...(conn?.database_info?.serverComment ? { serverComment: conn.database_info.serverComment } : {}),
        });
        const canPaginateSqlServerUseScript = !!sqlServerUseScript && !!plan.pageSql && typeof plan.pageLimit === "number" && typeof plan.pageOffset === "number";
        if (plan.paginationError) throw new Error(plan.paginationError);
        const boundedCursorPagination = !options?.appendResult && plan.useAgentResultSession && typeof plan.pageLimit === "number" && typeof plan.pageOffset === "number" ? limitQueryPagination({ limit: plan.pageLimit, offset: plan.pageOffset }, queryResultMaxRows) : undefined;
        const effectiveCursorOffset = boundedCursorPagination?.offset ?? pagination.offset;
        if (effectiveDbType === "oceanbase-oracle" && tab.autoCommit === false && plan.useAgentResultSession && !plan.pageSql && effectiveCursorOffset > 0 && !pagination.sessionId) {
          throw new Error("This query requires an existing result session for offset pagination in a manual transaction");
        }
        if (sqlServerUseScript && !canPaginateSqlServerUseScript) {
          sqlToExecute = sqlBeforePagination;
        } else {
          // Only the backend's strict read-only proof may enable an extra row.
          // Older backends omit pageProbeSql and retain their original behavior.
          const probeSql = effectiveDbType === "mysql" && !plan.useAgentResultSession && plan.pageSql && typeof plan.pageLimit === "number" ? plan.pageProbeSql : undefined;
          sqlToExecute = sqlServerUseScript ? replaceSqlServerLeadingUseQuery(sqlBeforePagination, sqlServerUseScript, plan.sqlToExecute) : (probeSql ?? plan.sqlToExecute);
          pageSql = sqlServerUseScript && plan.pageSql ? replaceSqlServerLeadingUseQuery(sqlBeforePagination, sqlServerUseScript, plan.pageSql) : plan.pageSql;
          pageProbeLimit = probeSql && typeof plan.pageLimit === "number" ? plan.pageLimit + 1 : undefined;
          pageLimit = boundedCursorPagination?.limit ?? plan.pageLimit;
          pageOffset = boundedCursorPagination?.offset ?? plan.pageOffset;
          countSql = sqlServerUseScript && plan.countSql ? replaceSqlServerLeadingUseQuery(queryBaseSql, sqlServerUseScript, plan.countSql) : plan.countSql;
          exactQueryRowBound = plan.exactQueryRowBound;
          useAgentResultSession = plan.useAgentResultSession;
          paginationRowNumberColumn = plan.paginationRowNumberColumn;
        }
        if (!plan.pageSql && !plan.useAgentResultSession && !sqlServerUseScript) {
          batchPagination = await prepareBatchQueryPagination(
            {
              sql: sqlBeforePagination,
              queryBaseSql,
              databaseType: effectiveDbType,
              pagination,
              useAgentCursor,
              executionHint: effectiveDbType === "gaussdb" ? gaussdbCountQueryDopHint(conn) : undefined,
              ...(conn?.database_info?.productVersion ? { serverVersion: conn.database_info.productVersion } : {}),
              ...(conn?.database_info?.serverComment ? { serverComment: conn.database_info.serverComment } : {}),
            },
            api.prepareQueryPaginationExecutionPlan,
            sqlStatementParameterOptions,
            () => tab.executionId !== executionId || tab.isCancelling === true,
          );
          if (batchPagination) {
            sqlToExecute = batchPagination.sql;
            // The batch SQL already contains each statement's LIMIT/OFFSET;
            // expose one logical page bound to the common execution options so
            // append/load-all paths do not mistake this for an unbounded run.
            pageLimit = pagination.limit;
            pageOffset = pagination.offset;
          }
        }
        const hasBoundedPagination = batchPagination || (typeof pageLimit === "number" && typeof pageOffset === "number");
        if (options?.appendResult && !hasBoundedPagination && !useAgentResultSession) {
          const current = findExecutionTab(id);
          if (current?.executionId === executionId && current.result) {
            current.result.has_more = false;
            const activeResultIndex = current.activeResultIndex;
            if (Array.isArray(current.results) && typeof activeResultIndex === "number" && activeResultIndex >= 0 && activeResultIndex < current.results.length) {
              current.results[activeResultIndex]!.has_more = false;
            }
            touchResult(current);
            syncDisplayedResultRun(current, queryBaseSql, captureResultRun);
          }
          queryExecutionLog("info", "append-result:pagination-unsupported", { traceId, elapsed: elapsed() });
          return false;
        }
      } else if (tab.mode === "data") {
        const requestedPagination = {
          limit: options?.pagination?.limit ?? tableOpenPageLimit(settingsStore.editorSettings.tableOpenPageSize),
          offset: options?.pagination?.offset ?? 0,
        };
        requestedPageLimit = requestedPagination.limit;
        const pagination = limitQueryPagination(requestedPagination, queryResultMaxRows);
        pageLimit = pagination.limit;
        pageOffset = pagination.offset;
        useAgentResultSession = usesAgentCursorForTableData(conn?.db_type, conn?.driver_profile);
        if (effectiveDbType === "mysql" && !useAgentCursor && !useAgentResultSession) {
          // Data tabs already contain the generated LIMIT/OFFSET. Remove that
          // page bound before planning, otherwise it hides the extra probe row
          // (or applies the offset twice). The backend still proves read safety.
          const baseSql = mysqlTablePageBaseSql(sqlToExecute, pageLimit, pageOffset);
          if (baseSql) {
            const plan = await api.prepareQueryPaginationExecutionPlan({
              sql: baseSql,
              queryBaseSql: sqlToExecute,
              databaseType: effectiveDbType,
              pagination,
              useAgentCursor: false,
              ...(conn?.database_info?.productVersion ? { serverVersion: conn.database_info.productVersion } : {}),
              ...(conn?.database_info?.serverComment ? { serverComment: conn.database_info.serverComment } : {}),
            });
            if (plan.pageProbeSql) {
              sqlToExecute = plan.pageProbeSql;
              pageSql = plan.pageSql;
              pageProbeLimit = pageLimit + 1;
            }
          }
        }
      }

      errorLocateContext = {
        databaseType: effectiveDbType,
        parameterOptions: sqlStatementParameterOptions,
        sourceOffset: options?.sourceOffset,
        executedSql: sqlToExecute,
      };
      if (!stillOwnsResultReplay()) return false;
      if (expectedResultExecution) tab.lastExecutedSql = sql;

      // Jumping to a non-zero offset without a live cursor session: the plan
      // could not rewrite the SQL for these engines, so a plain execution
      // would return the first page again (#8993).
      const isOffsetJumpPage = typeof pageOffset === "number" && pageOffset > 0 && !options?.pagination?.sessionId;
      const needsOffsetReplay = useAgentResultSession && isOffsetJumpPage && (tab.mode === "query" || tab.mode === "data") && !(tab.batchSqlExecution && tab.batchSqlExecution.total > 1);
      const isReplayCancelled = () => {
        const current = findExecutionTab(id);
        return current !== tab || current.executionId !== executionId || current.isCancelling === true || (current.cancelRequestCount ?? 0) !== cancelRequestCountAtStart || manualTransactionTargetEpoch(current) !== executionTargetEpoch || !stillOwnsResultReplay();
      };
      // DDL and writes must not be abandoned by the client: a production
      // partition rebuild legitimately outlives any read budget, and giving up
      // halfway leaves the server rolling back while it holds metadata locks.
      // A script run opts out of the client deadline entirely: the user asked for
      // a job that may outlive any read budget, and cancelling halfway leaves the
      // server working while the tab has already given up.
      const frontendDeadline =
        options?.timeoutSecsOverride === 0 ? { afterSecs: 0, cancelOnTimeout: false } : frontendDeadlineForConnection(sqlToExecute, effectiveDbType, conn, settingsStore.editorSettings.globalQueryTimeoutSecs, settingsStore.editorSettings.globalWriteTimeoutSecs, sqlStatementParameterOptions);
      // A manual transaction keeps its statement in flight until the database
      // replies, so neither timer can enable settlement while it still runs.
      const frontendTimeoutSecs = tab.autoCommit === false ? 0 : frontendDeadline.afterSecs;
      const transactionReadTimeoutSecs = frontendDeadline.cancelOnTimeout ? frontendDeadline.afterSecs : 0;
      if (tab.mode === "data" && effectiveDbType === "oceanbase-oracle") {
        const meta = tableMetaForDataTab(tab);
        useLargeValuePreview = !!meta && /^(?:BASE )?TABLE$/i.test(meta.tableType ?? "") && columnsAllowDeferredLobMarkers(meta.columns) && meta.columns.some((column) => /^(N?CLOB|BLOB)$/i.test(column.data_type.trim()));
      }
      const sourceLabelDatabase = executionDatabase || conn?.database;
      const executionClientSessionId = options?.pagination?.clientSessionId ?? (tab.mode === "query" || tab.mode === "data" ? tabClientSessionId(tab) : undefined);
      const deferLobs = conn?.db_type === "jdbc" && (tab.mode === "query" || tab.mode === "data");
      const legacyExportSource = conn
        ? {
            connectionId: executionConnectionId,
            database: executionDatabase,
            schema: executionSchema,
            catalog: executionCatalog,
            databaseType: effectiveDbType,
            connectionFingerprint: connectionConfigFingerprint(conn),
            identifierQuote: connStore.connectionIdentifierQuote?.(executionConnectionId),
            serverVersion: conn.database_info?.productVersion,
            hiddenPrimaryKeys: hiddenPrimaryKeys.map((projection) => ({ ...projection })),
          }
        : undefined;
      const exportExecutionSql = sqlToExecute;
      const exportSourceSql = queryMetadataSql;
      const bindLargeValueContext = (results: QueryResult[], txnSessionId?: string): QueryResult[] => {
        const needsLegacySource = results.some((result) => result.large_value_cells?.some((cell) => !cell.value_ref));
        const exportExecutedStatements = needsLegacySource ? splitSqlStatementRanges(exportExecutionSql, effectiveDbType, sqlStatementParameterOptions) : [];
        const exportSourceStatements = needsLegacySource ? splitSqlStatementRanges(exportSourceSql, effectiveDbType, sqlStatementParameterOptions) : [];
        for (const result of results) {
          if (legacyExportSource && result.large_value_cells?.some((cell) => !cell.value_ref)) {
            const index = result.statement_index === undefined ? (exportExecutedStatements.length === 1 ? 0 : undefined) : Number.isInteger(result.statement_index) && result.statement_index >= 0 ? result.statement_index : undefined;
            let database = legacyExportSource.database;
            let ordinaryReadSafe = index !== undefined && index < exportExecutedStatements.length;
            for (let previous = 0; ordinaryReadSafe && previous < index!; previous++) {
              const preceding = results.filter((entry) => entry.statement_index === previous);
              if (!preceding.length) {
                ordinaryReadSafe = false;
                break;
              }
              if (preceding.some((entry) => entry.execution_error)) {
                ordinaryReadSafe = preceding.every((entry) => entry.error?.operationOutcome === "not_started");
                continue;
              }
              const statement = exportExecutedStatements[previous]!.sql;
              const useDatabase = useDatabaseFromStatement(statement, effectiveDbType);
              if (useDatabase !== undefined) database = useDatabase;
              else {
                const assessment = classifySqlRisk(statement, { dialect: effectiveDbType });
                ordinaryReadSafe = assessment.risk === "read" && ["select", "with"].includes(assessment.statements[0]?.firstKeyword ?? "");
              }
            }
            const statements = exportSourceStatements.length === exportExecutedStatements.length ? exportSourceStatements : exportExecutedStatements;
            result.legacy_export_source = { ...legacyExportSource, database, statementSql: index === undefined ? undefined : statements[index]?.sql, ordinaryReadSafe };
          }
          if (!result.large_value_cells?.some((cell) => cell.value_ref)) continue;
          result.large_value_refs = result.large_value_cells.flatMap((cell) => (cell.value_ref ? [cell.value_ref] : []));
          result.large_value_context = {
            connectionId: executionConnectionId,
            database: executionDatabase,
            clientSessionId: executionClientSessionId,
            txnSessionId,
            catalog: executionCatalog,
          };
        }
        return results;
      };
      if (tab.mode === "query" && tab.objectSource && !usesExternalExecutionTarget && effectiveDbType && tabs.value.includes(tab) && executionConnectionId === tab.connectionId && executionDatabase === tab.database) {
        await prepareObjectSourceRoutineRun(tab, effectiveDbType, executionDatabase, sqlToExecute, sqlStatementParameterOptions, traceId);
      }
      const ownsDispatch = () => !isReplayCancelled() && ownsManualResultCursor();
      let dispatchedReplayProof: Promise<string | undefined> | undefined;
      const captureResultTargetProof = () => {
        if (tab.mode !== "query" && tab.mode !== "data") return;
        const identity = resultReplayTargetIdentity(conn, indexRefreshScope);
        if (tab.mode === "data" && initialDataTarget !== identity) return;
        if (identity && identity === resultReplayTargetIdentity(connStore.getConfig(executionConnectionId), indexRefreshScope)) {
          dispatchedReplayProof = hashResultReplayTarget(identity);
        }
      };
      if (!ownsDispatch()) {
        queryExecutionLog("info", "dispatch:skipped-cancelled", { traceId, elapsed: elapsed() });
        return false;
      }

      const dataTabMeta = tab.mode === "data" ? (options?.tablePreviewMetadata ?? tableMetaForDataTab(tab)) : undefined;
      const useTableDataPreview = canUseTableDataLargeValuePreview(effectiveDbType, dataTabMeta?.columns ?? [], dataTabMeta?.primaryKeys ?? []);
      const mysqlClientSessionEpoch = mysqlClientSessionEpochs.get(tab);
      // Native MySQL keys the workload pool by connection and logical client,
      // even when a frozen execution chooses a different database or catalog.
      const normalizedExecutionClient = normalizeWorkloadClientSessionId(executionClientSessionId);
      const matchesTabClient = () => !!normalizedExecutionClient && executionConnectionId === tab.connectionId && normalizedExecutionClient === normalizeWorkloadClientSessionId(tabClientSessionId(tab));
      const originalMysqlClient = conn?.db_type === "mysql" && effectiveDbType === "mysql" && matchesTabClient();
      const ordinaryTabClient = !usesExternalExecutionTarget && !targetContext && matchesTabClient();
      const ownsOriginalMysqlClient = () => findExecutionTab(id) === tab && matchesTabClient() && mysqlClientSessionEpochs.get(tab) === mysqlClientSessionEpoch;
      const preserveExplicitTransaction = settingsStore.editorSettings.keepExplicitTransactionInAutoCommit || tab.autoCommitOpenTransaction || options?.[explicitSettlement];
      let previousMysqlGuard: TabWindowTransactionState | undefined;
      // Stop and target changes can retire the display without retiring the
      // database operation. Only the request on the same session owns its receipt.
      const ownsMysqlOperation = () => !!mysqlOperation && pendingMysqlTransactionOperations.get(tab) === mysqlOperation && tab.autoCommit !== false && ownsOriginalMysqlClient();
      const executeWithoutManualTransaction = async (): Promise<QueryResult[]> => {
        applyCurrentReplayRowLimit();
        queryExecutionLog("info", "execute-multi:start", { traceId, elapsed: elapsed() });
        // Query and data tabs use a tab-scoped pool so repeated executions keep
        // connection-local state and avoid MySQL pool resets on every refresh.
        const useJdbcDriverRowOffset = tab.mode === "data" && jdbcConnectionUsesDriverRowOffset(conn, effectiveDbType);
        const executionOptions = {
          ...(deferLobs ? { deferLobs: true } : {}),
          ...(typeof pageLimit === "number"
            ? useAgentResultSession
              ? {
                  // Agent cursors apply maxRows cumulatively across fetched pages.
                  maxRows: agentProtocolQueryResultMaxRows(queryResultMaxRows),
                  fetchSize: pageLimit,
                  pageSize: pageLimit,
                  resultSessionId: options?.pagination?.sessionId,
                }
              : {
                  // Each supported batch statement is bounded in its SQL. Keep
                  // the driver cap at the normal global limit so an unsupported
                  // statement in the same batch is not accidentally truncated
                  // to the probe size of another statement.
                  maxRows: batchPagination ? agentProtocolQueryResultMaxRows(queryResultMaxRows) : (pageProbeLimit ?? pageLimit),
                  fetchSize: pageProbeLimit ?? pageLimit,
                }
            : { maxRows: agentProtocolQueryResultMaxRows(queryResultMaxRows) }),
          ...(useJdbcDriverRowOffset && typeof pageOffset === "number" && pageOffset > 0 ? { rowOffset: pageOffset } : {}),
          ...(executionClientSessionId ? { clientSessionId: executionClientSessionId } : {}),
          ...(tab.mode === "data" && supportsTableDataLargeValuePreview(effectiveDbType)
            ? {
                maxResultBytes: TABLE_DATA_RESULT_MAX_BYTES,
                resultKeyColumns: dataTabMeta?.primaryKeys ?? [],
                tableDataPreview: useTableDataPreview,
              }
            : {}),
          ...(useLargeValuePreview ? { tableDataPreview: true } : {}),
          timeoutSecs: queryTimeoutSecs,
          catalog: executionCatalog,
          continueOnError: continueOnBatchError,
          // MySQL-family connections only use this; other drivers ignore it.
          ...(preserveExplicitTransaction ? { preserveExplicitTransaction: true } : {}),
          ...(tab.mode === "query" && shouldReportOracleCompilationErrors(effectiveDbType, sqlToExecute) ? { reportCompilationErrors: true } : {}),
        };
        queryExecutionLog("info", "execute-multi:invoke", {
          traceId,
          elapsed: elapsed(),
          executionSchema,
          optionKeys: Object.keys(executionOptions),
          clientSession: Boolean(executionClientSessionId),
        });
        if ((expectedResultExecution || options?.dataRestoreOwnsTarget) && !ownsDispatch()) return [];
        captureResultTargetProof();
        executionDispatched = true;
        if (originalMysqlClient) ownsDispatchedMysqlClient = ownsOriginalMysqlClient;
        if (mysqlOperation) mysqlOperation.dispatched = true;
        if (tab.mode === "query") clientRequestStartedAt = performance.now();
        if (needsOffsetReplay && typeof pageOffset === "number" && typeof pageLimit === "number") {
          return executeCursorOffsetPage({
            offset: pageOffset,
            limit: pageLimit,
            fetchPage: (pageSize, sessionId) => api.executeMulti(executionConnectionId, executionDatabase, sqlToExecute, executionSchema, executionId, { ...executionOptions, pageSize, resultSessionId: sessionId }).then((results) => bindLargeValueContext(results)),
            closeSession: (sessionId) => api.closeQuerySession(executionConnectionId, executionDatabase, sessionId, executionClientSessionId, executionCatalog),
            releaseResults: (results) => releaseResultLargeValues(...results),
            isCancelled: isReplayCancelled,
          });
        }
        const request =
          tab.batchSqlExecution && tab.batchSqlExecution.total > 1
            ? api.executeMultiWithProgress(
                executionConnectionId,
                executionDatabase,
                sqlToExecute,
                (progress) => {
                  const current = findExecutionTab(id);
                  if (current?.executionId === executionId) {
                    applyBatchSqlProgress(current, progress, continueOnBatchError, batchResume?.startStatementIndex ?? 0);
                  }
                },
                executionSchema,
                { ...executionOptions, executionId },
              )
            : api.executeMulti(executionConnectionId, executionDatabase, sqlToExecute, executionSchema, executionId, executionOptions);
        return request.then((results) => bindLargeValueContext(results));
      };

      let executionPromise: Promise<QueryResult[]> | undefined;
      if (tab.autoCommit === false) {
        const oracle = effectiveDbType === "oracle" || effectiveDbType === "oceanbase-oracle";
        let useLegacyReadFallback = false;
        let manualSessionId = tab.txnSessionId;
        if (!manualSessionId || pendingManualTransactionStarts.get(id)?.epoch === executionTargetEpoch) {
          queryExecutionLog("info", "begin-manual-txn:start", { traceId, elapsed: elapsed() });
          try {
            manualSessionId = await ensureManualTransactionSession(id, executionDatabase, executionSchema, executionCatalog, expectedResultExecution || options?.dataRestoreOwnsTarget ? stillOwnsResultReplay : undefined);
            queryExecutionLog("info", "begin-manual-txn:done", { traceId, txnSessionId: manualSessionId, elapsed: elapsed() });
          } catch (error) {
            if (!ownsDispatch()) return false;
            const risk = classifySqlRisk(sqlToExecute, { dialect: effectiveDbType }).risk;
            if (effectiveDbType === "sqlserver" || !isUnsupportedManualTransactionMethod(error) || risk !== "read") throw error;
            tab.autoCommit = true;
            clearManualTransactionSession(tab);
            useLegacyReadFallback = true;
            queryExecutionLog("warn", "begin-manual-txn:legacy-read-fallback", {
              traceId,
              elapsed: elapsed(),
              databaseType: effectiveDbType,
            });
          }
        }
        if (!useLegacyReadFallback) {
          if (!ownsDispatch() || tab.txnSessionId !== manualSessionId || tab.autoCommit !== false) return false;
          queryExecutionLog("info", "execute-in-txn:invoke", { traceId, txnSessionId: tab.txnSessionId, elapsed: elapsed() });
          captureResultTargetProof();
          executionDispatched = true;
          if (tab.mode === "query") clientRequestStartedAt = performance.now();
          // Only an initial manual execution classifies the user SQL (sticky
          // proven-read-only dialects). A later cursor-page fetch must neither
          // set nor clear the sticky bit.
          const isInitialStickyClassification = usesProvenReadOnlyStickyTransactionState(effectiveDbType) && !options?.pagination?.sessionId;
          const classificationSql = isInitialStickyClassification ? queryBaseSql : undefined;
          let manualTransactionRecoveryAttempted = false;
          executionPromise = (async () => {
            const txnSessionId = manualSessionId;
            if (!txnSessionId) throw new Error("Manual transaction session was not initialized");
            const executeInTransaction = (sessionId: string) => {
              const fetchPage = async (pageSize?: number, resultSessionId?: string) => {
                if ((expectedResultExecution || options?.dataRestoreOwnsTarget) && !ownsDispatch()) return [];
                applyCurrentReplayRowLimit();
                const args = [
                  sessionId,
                  sqlToExecute,
                  executionDatabase,
                  executionSchema,
                  useAgentResultSession || batchPagination ? agentProtocolQueryResultMaxRows(queryResultMaxRows) : (pageProbeLimit ?? pageLimit ?? agentProtocolQueryResultMaxRows(queryResultMaxRows)),
                  deferLobs ? useTableDataPreview : useLargeValuePreview,
                  useAgentResultSession ? pageSize : undefined,
                  useAgentResultSession ? resultSessionId : undefined,
                  resultSessionId ? undefined : classificationSql,
                ] as const;
                const reportCompilationErrors = tab.mode === "query" && shouldReportOracleCompilationErrors(effectiveDbType, sqlToExecute);
                dispatchedManualSessionId = sessionId;
                if (cursorPageKey && useAgentResultSession && resultSessionId === requestedCursorId) {
                  // The result can be evicted while the Agent owns this page. Keep
                  // its disposition outside the replaceable result payload.
                  dispatchedCursorPages = manualCursorPages.get(tab) ?? new Map();
                  dispatchedCursorPages.set(cursorPageKey, cursorPage);
                  manualCursorPages.set(tab, dispatchedCursorPages);
                }
                const results = await (effectiveDbType === "sqlserver"
                  ? api.executeInManualTransaction(...args, executionId, transactionReadTimeoutSecs)
                  : oracle || deferLobs
                    ? api.executeInManualTransaction(...args, executionId, 0, undefined, deferLobs || undefined, ...(reportCompilationErrors ? [true] : []))
                    : reportCompilationErrors
                      ? api.executeInManualTransaction(...args, undefined, undefined, undefined, undefined, true)
                      : api.executeInManualTransaction(...args));
                bindLargeValueContext(results, sessionId);
                for (const result of results) {
                  if (result.session_id) result.manual_transaction_session_id = sessionId;
                }
                // Preserve unproven work even if a later replay fetch fails or
                // the session expires before the requested page is published.
                if (needsOffsetReplay && isInitialStickyClassification && !resultSessionId && tab.txnSessionId === sessionId && results.some((result) => result.manual_transaction_proven_read_only !== true && result.manual_transaction_no_statement !== true)) {
                  tab.txnPossiblyDirty = true;
                }
                return results;
              };
              if (needsOffsetReplay && typeof pageOffset === "number" && typeof pageLimit === "number") {
                return executeCursorOffsetPage({
                  offset: pageOffset,
                  limit: pageLimit,
                  fetchPage,
                  closeSession: (cursorId) => api.closeQuerySession(executionConnectionId, executionDatabase, cursorId, undefined, executionCatalog, sessionId),
                  releaseResults: (results) => releaseResultLargeValues(...results),
                  isCancelled: () => isReplayCancelled() || tab.txnSessionId !== sessionId,
                });
              }
              return fetchPage(pageLimit, options?.pagination?.sessionId);
            };
            try {
              if (effectiveDbType === "sqlserver") tab.txnStatus = "executing";
              const results = await executeInTransaction(txnSessionId);
              if (effectiveDbType === "sqlserver" && tab.txnSessionId === txnSessionId) tab.txnStatus = "active";
              return results;
            } catch (error) {
              if (effectiveDbType === "postgres" && tab.mode === "query" && !options?.pagination?.sessionId && tab.txnSessionId === txnSessionId) {
                // The manual transaction endpoint returns only the failing statement
                // number. Earlier COMMITs survive the rollback of the final transaction.
                const message = normalizeBackendError(error)?.detail ?? (error instanceof Error ? error.message : String(error));
                const failure = /^Statement ([1-9]\d*) failed:[\s\S]* The manual transaction was rolled back\.$/.exec(message.trim());
                if (failure) {
                  const statements = splitSqlStatementRanges(sqlToExecute, effectiveDbType, sqlStatementParameterOptions);
                  const failedStatement = Number(failure[1]);
                  if (failedStatement <= statements.length) {
                    const completed = statements.slice(0, failedStatement - 1).map((statement) => statement.sql);
                    refreshIndexesAfterQuery(tab, completed, indexRefreshScope, conn, effectiveDbType, true);
                  }
                }
              }
              if (effectiveDbType === "sqlserver" && writeWaitExpired && findExecutionTab(id) === tab && tab.txnSessionId === txnSessionId) {
                reportSqlServerTransactionError(tab, error);
              }
              if (effectiveDbType === "sqlserver" || options?.pagination?.sessionId || manualTransactionRecoveryAttempted || !isManualTransactionSessionExpired(error)) throw error;
              if (!ownsDispatch() || tab.autoCommit !== false || tab.txnSessionId !== txnSessionId) throw error;
              // Only a session that ran proven read-only statements lost nothing to
              // the idle rollback and can be rebuilt transparently. Otherwise
              // uncommitted work was discarded (or we cannot prove it was not), and
              // replaying this statement into a fresh transaction would silently
              // act on state that no longer exists. Stop here: the outer handler
              // clears the dead session and shows the rollback notice, and the
              // user decides whether to run the statement again.
              if (manualTransactionRollbackNoticeRequired(tab, effectiveDbType)) throw error;
              manualTransactionRecoveryAttempted = true;
              // Publish the expired owner's terminal state before reserving
              // the replacement, so its rollback guard captures idle.
              clearManualTransactionSession(tab, true);
              queryExecutionLog("info", "manual-txn:expired-recover", { traceId, elapsed: elapsed() });
              const refreshedSessionId = await ensureManualTransactionSession(id, executionDatabase, executionSchema, executionCatalog, expectedResultExecution || options?.dataRestoreOwnsTarget ? stillOwnsResultReplay : undefined);
              if (!ownsDispatch() || tab.autoCommit !== false || tab.txnSessionId !== refreshedSessionId) throw new Error("Query canceled");
              queryExecutionLog("info", "manual-txn:restarted", { traceId, txnSessionId: refreshedSessionId, elapsed: elapsed() });
              return executeInTransaction(refreshedSessionId);
            }
          })();
        }
      }
      if (!executionPromise) {
        if (!ownsDispatch()) return false;
        if (originalMysqlClient && preserveExplicitTransaction) {
          mysqlOperation = { executionId, dispatched: false, timedOut: false };
          pendingMysqlTransactionOperations.set(tab, mysqlOperation);
          // The renderer can reload between dispatch and the transaction receipt.
          const guard = writeTransferredTransactionState(tab, "inFlight");
          if (guard) previousMysqlGuard = await guard;
          if (!ownsDispatch() || !ownsMysqlOperation()) {
            // This token never dispatched SQL, even if Stop cleared the display.
            if (previousMysqlGuard !== undefined && ownsMysqlOperation()) {
              reportTransferredTransactionState(tab, previousMysqlGuard);
              await windowTransactionReceiptWrites.get(tab);
            }
            return false;
          }
        }
        executionPromise = executeWithoutManualTransaction();
      }
      let responseWasAbandoned = false;
      const settleMysqlOperation = (receipt: MysqlSessionState | undefined, error?: unknown) => {
        if (!mysqlOperation || !ownsMysqlOperation()) return;
        mysqlOperation.receipt = receipt;
        if (receipt === undefined) {
          tab.txnStatus = "unknown";
          tab.txnNotice = t("toolbar.sqlserverTxnStatus.unknown");
          return;
        }
        if (receipt === "not_started") {
          if (previousMysqlGuard !== undefined) reportTransferredTransactionState(tab, previousMysqlGuard);
        } else if (receipt === "lost" || receipt === "no_session") {
          clearAutoCommitOpenTransaction(tab, true);
        } else {
          tab.autoCommitOpenTransaction = receipt === "open";
          reportTransferredTransactionState(tab, receipt);
        }
        if (options?.[explicitSettlement]) {
          tab.txnStatus = undefined;
          tab.txnNotice = error === undefined ? undefined : translateBackendError(i18n.global.t, error);
        }
      };
      const observedExecution = executionPromise
        .then(
          (results) => {
            if (ownsMysqlOperation()) {
              mysqlTransactionWasOpen = tab.autoCommitOpenTransaction === true;
              const receipt = mysqlSessionStateFromResults(results);
              settleMysqlOperation(receipt);
              if (receipt === "open" || receipt === "idle") applyAutoCommitTransactionReport(tab, results);
            }
            if (responseWasAbandoned) void releaseResultLargeValues(...results);
            return results;
          },
          (error) => {
            if (ownsMysqlOperation()) {
              const backend = normalizeBackendError(error);
              const receipt = backend?.mysqlSessionState;
              if (isMysqlSessionState(receipt)) settleMysqlOperation(receipt, error);
              else if (isMysqlClientSessionLostError(error)) settleMysqlOperation("lost", error);
              // Older backends reported a transaction admission conflict via
              // this code. Other pre-dispatch errors can include failed pool
              // checkout, which says nothing about the prior physical session.
              else if (backend?.code === "DBX-TXN-1008" && backend.operationOutcome === "not_started") settleMysqlOperation("not_started", error);
              else settleMysqlOperation(undefined, error);
            }
            throw error;
          },
        )
        .finally(async () => {
          if (!mysqlOperation || pendingMysqlTransactionOperations.get(tab) !== mysqlOperation) return;
          if (mysqlOperation.receipt !== undefined) await windowTransactionReceiptWrites.get(tab);
          if (mysqlOperation && pendingMysqlTransactionOperations.get(tab) === mysqlOperation) pendingMysqlTransactionOperations.delete(tab);
        });
      const responseResults = await withFrontendQueryTimeout(
        observedExecution,
        options?.[explicitSettlement] ? 0 : frontendTimeoutSecs,
        frontendDeadline.cancelOnTimeout ? t("editor.queryTimeoutError", { seconds: frontendTimeoutSecs }) : t("editor.writeTimeoutDetached", { seconds: frontendTimeoutSecs }),
        () => {
          responseWasAbandoned = true;
          if (mysqlOperation) mysqlOperation.timedOut = true;
          // A read-timeout cancel becomes KILL QUERY / pg_cancel_backend on the
          // server. Doing that to a write aborts it mid-flight, so the caller can
          // no longer tell whether the rows landed: never cancel those.
          if (!frontendDeadline.cancelOnTimeout) {
            writeWaitExpired = true;
            queryExecutionLog("warn", "frontend-timeout:skip-cancel-for-write", { traceId });
            return;
          }
          void api.cancelQuery(executionId).catch((error) => queryExecutionLog("warn", "frontend-timeout:cancel-failed", { traceId, error }));
        },
      );
      const resultTargetProof = await dispatchedReplayProof;
      for (const result of responseResults) {
        if (effectiveDbType === "oceanbase-oracle" && !useLargeValuePreview && !result.large_value_cells?.some((cell) => cell.value_ref) && result.column_types?.some((type) => /^(N?CLOB|BLOB)$/i.test(type.trim()))) {
          result.messages = [
            ...(result.messages ?? []),
            {
              severity: "INFO",
              code: "LOB_COMPLETE_READ_FALLBACK",
              message: "LOB values were read completely because this result does not have a verified single-table preview source.",
            },
          ];
        }
      }
      if (findExecutionTab(id) !== tab || tab.executionId !== executionId || manualTransactionTargetEpoch(tab) !== executionTargetEpoch || !ownsManualResultCursor() || (options?.dataRestoreOwnsTarget && !stillOwnsResultReplay())) {
        invalidateDiscardedManualCursor();
        void releaseResultLargeValues(...responseResults);
        return false;
      }
      if (options?.dataRestoreOwnsTarget) clearResultPayload(tab);
      // A single result has an unambiguous request boundary. This includes fetch and
      // transport, but excludes SQL preparation and the grid's later render work.
      if (clientRequestStartedAt !== undefined && responseResults.length === 1 && !responseResults[0]?.execution_error) {
        responseResults[0]!.client_request_wait_ms = Math.max(0, performance.now() - clientRequestStartedAt);
        responseResults[0]!.client_prepare_ms = Math.max(0, clientRequestStartedAt - startedAt);
        responseResults[0]!.timing_page_count ??= 1;
      }
      const resultProcessingStartedAt = performance.now();
      const annotatedResults = annotateQueryResultSources(markQueryResultsRowsRaw(responseResults), queryBaseSql, sourceLabelDatabase, effectiveDbType, options?.sourceOffset, sqlStatementParameterOptions, sqlToExecute, options?.sourceOffset === undefined ? undefined : tab.sql);
      if (previousResultComments.size > 0) {
        annotatedResults.results.forEach((result, index) => {
          const previous = previousResultComments.get(result.statement_index ?? index);
          if (previous && result.sourceStatement === previous.statement && result.sourceLabelKind !== "comment") {
            result.sourceLabel = previous.label;
            result.sourceLabelKind = "comment";
          }
        });
      }
      // Attach page state before applying recovery's statement-index offset.
      // Multiple result sets from an unplanned statement must not shift the
      // next query's plan; prefer the backend's explicit statement index.
      if (batchPagination) {
        const statementPlans = batchPagination.statements;
        annotatedResults.results = annotatedResults.results.map((result, index) => {
          const statementIndex = result.statement_index ?? (annotatedResults.results.length === statementPlans.length ? index : undefined);
          const plan = statementIndex === undefined ? undefined : statementPlans[statementIndex];
          if (!plan?.pageSql || plan.pageLimit === undefined || plan.pageOffset === undefined || result.execution_error || result.server_message || result.columns.length === 0) return result;
          const probe = effectiveDbType === "mysql" && !!plan.pageProbeSql;
          const pagedResult = stripPaginationRowNumber(probe ? trimQueryPageProbe(result, plan.pageLimit) : result, plan.paginationRowNumberColumn);
          return markQueryResultRowsRaw({
            ...pagedResult,
            statement_index: statementIndex,
            sqlPage: {
              sql: plan.pageSql,
              executedSql: probe ? plan.pageProbeSql! : plan.sqlToExecute,
              limit: requestedPageLimit ?? plan.pageLimit,
              offset: plan.pageOffset,
              executedLimit: plan.pageLimit,
              executedOffset: plan.pageOffset,
              probe,
              countSql: plan.countSql,
              exactQueryRowBound: plan.exactQueryRowBound,
            },
          });
        });
      }
      const results = offsetBatchQueryResultIndexes(annotatedResults.results, batchResume?.startStatementIndex ?? 0);
      if (!batchPagination && pageProbeLimit !== undefined && pageLimit !== undefined && results.length === 1) {
        results[0] = markQueryResultRowsRaw(trimQueryPageProbe(results[0]!, pageLimit));
      }
      if (!batchPagination && paginationRowNumberColumn && results.length === 1) {
        results[0] = markQueryResultsRowsRaw([stripPaginationRowNumber(results[0]!, paginationRowNumberColumn)])[0]!;
      }
      if (!batchPagination && results.length === 1 && pageSql !== undefined && !useAgentResultSession && pageLimit !== undefined && pageOffset !== undefined && !results[0]!.execution_error) {
        results[0]!.sqlPage = {
          sql: pageSql,
          executedSql: sqlToExecute,
          limit: requestedPageLimit ?? pageLimit,
          offset: pageOffset,
          executedLimit: pageLimit,
          executedOffset: pageOffset,
          probe: pageProbeLimit !== undefined,
          countSql,
          exactQueryRowBound,
        };
      }
      reconcileBatchSqlResults(tab, executionId, results);
      // Sticky proven-read-only aggregation (Oracle/OceanBase-Oracle/MySQL/PG).
      // Only the initial manual execution participates: a later cursor-page
      // fetch (pagination.sessionId present) must neither set nor clear the
      // bit, and the Core no-op (empty script) must neither set nor clear it.
      // Otherwise any result that is not proven read-only dirties the session
      // monotonically.
      if (tab.autoCommit === false && usesProvenReadOnlyStickyTransactionState(effectiveDbType) && !options?.pagination?.sessionId && tab.txnSessionId) {
        const rawResults = annotatedResults.results;
        const isCoreNoOp = rawResults.length > 0 && rawResults.every((result) => result.manual_transaction_no_statement === true);
        if (!isCoreNoOp && rawResults.some((result) => result.manual_transaction_proven_read_only !== true)) {
          tab.txnPossiblyDirty = true;
        }
      }
      const successfulOracleSchemaChanges = usesOracleStickyTransactionState(effectiveDbType) ? results.filter((result) => result.execution_error !== true && isOracleCurrentSchemaStatement(result.sourceStatement)).length : 0;
      const successfulSapHanaSchemaChanges = effectiveDbType === "saphana" ? results.filter((result) => result.execution_error !== true && isSapHanaSetSchemaStatement(result.sourceStatement)).length : 0;
      const sqlServerUseDatabase = effectiveDbType === "sqlserver" ? annotatedResults.useDatabase : undefined;
      // MySQL 家族（含 Doris/StarRocks）的 `USE db` 同样会切走会话的当前库，标签库名
      // 要跟着走，否则工具栏、标签标题和侧栏仍指向旧库（#9941）。SQL Server 走上面的
      // 分支，它有额外的事务与 reset 语义。
      const mysqlUseDatabase = switchesDatabaseWithUseStatement(effectiveDbType) ? annotatedResults.useDatabase : undefined;
      if (hiddenPrimaryKeys.length > 0 && results.length === 1) {
        const hiddenIndexes = hiddenResultColumnIndexes(results[0]!.columns, hiddenPrimaryKeys);
        if (hiddenIndexes.length > 0) results[0]!.hidden_column_indexes = hiddenIndexes;
        if (hiddenIndexes.length !== hiddenPrimaryKeys.length) queryMetadataSql = queryBaseSql;
      } else if (hiddenPrimaryKeys.length > 0) {
        queryMetadataSql = queryBaseSql;
      }
      // Query-mode locator rejection (#12647): a PostgreSQL-compatible engine that
      // refuses system columns fails the whole rewritten SELECT. Remember the
      // connection and replay the original SQL once so the user still gets rows —
      // same degradation contract as the data-tab flows (`shouldRetryWithoutRowIdLocator`).
      if (hiddenPrimaryKeys.length > 0 && tab.mode === "query" && results.length === 1 && isQueryExecutionErrorResult(results[0]) && findExecutionTab(id) === tab && tab.executionId === executionId) {
        const pendingLocatorRetry = pendingQueryLocatorRetries.get(executionId);
        if (pendingLocatorRetry && pendingLocatorRetry.connectionId === executionConnectionId && queryBaseSql.trim() === pendingLocatorRetry.originalSql.trim()) {
          pendingQueryLocatorRetries.delete(executionId);
          markRowIdLocatorUnsupported(executionConnectionId, pendingLocatorRetry.tableKey);
          queryExecutionLog("info", "query-locator-retry:original-sql", { traceId, elapsed: elapsed() });
          scheduleQueryLocatorRetry(tab, pendingLocatorRetry.originalSql, options);
        }
      }
      queryExecutionLog("info", "execute-multi:done", {
        traceId,
        resultCount: results.length,
        rowCounts: results.map((result) => result.rows.length),
        columnCounts: results.map((result) => result.columns.length),
        elapsed: elapsed(),
      });
      let resolvedSapHanaSchema: string | undefined;
      if (successfulSapHanaSchemaChanges > 0 && findExecutionTab(id)?.executionId === executionId) {
        try {
          const schemaResult = await api.executeQuery(executionConnectionId, executionDatabase, "SELECT CURRENT_SCHEMA FROM DUMMY", undefined, executionId, {
            clientSessionId: tabClientSessionId(tab),
            timeoutSecs: queryTimeoutSecs,
          });
          resolvedSapHanaSchema = sapHanaCurrentSchemaFromResult(schemaResult);
        } catch (error) {
          console.warn("[DBX] Failed to resolve SAP HANA CURRENT_SCHEMA", error);
        }
      }
      const current = findExecutionTab(id);
      if (current?.executionId === executionId && manualTransactionTargetEpoch(current) === executionTargetEpoch && ownsManualResultCursor()) {
        const hadAutoCommitOpenTransaction = mysqlOperation ? mysqlTransactionWasOpen : current.autoCommitOpenTransaction === true;
        const ownsMysqlClient = ownsDispatchedMysqlClient?.() === true;
        if (!mysqlOperation && current.autoCommit !== false && (originalMysqlClient ? ownsMysqlClient : ordinaryTabClient)) recordAutoCommitTransactionReport(current, results, ownsMysqlClient);
        if (current.mode === "query" && !options?.pagination?.sessionId) {
          const executedStatements = results.flatMap((result) => (result.sourceStatement && !isQueryExecutionErrorResult(result) ? [result.executedStatement ?? result.sourceStatement] : []));
          const autoCommitRolledBack = current.autoCommit !== false && results.some((result) => result.auto_commit_explicit_transaction_rolled_back === true || result.auto_commit_session_autocommit_rolled_back === true);
          refreshIndexesAfterQuery(current, executedStatements, indexRefreshScope, conn, effectiveDbType, autoCommitRolledBack, hadAutoCommitOpenTransaction);
        }
        if (captureResultRun && current.isCancelling && restorePendingResultRun(current, executionId)) return false;
        if (successfulOracleSchemaChanges > 0) {
          current.completionContextVersion = (current.completionContextVersion ?? 0) + successfulOracleSchemaChanges;
        }
        if (resolvedSapHanaSchema && !usesExternalExecutionTarget) {
          current.schema = resolvedSapHanaSchema;
          current.completionContextVersion = (current.completionContextVersion ?? 0) + successfulSapHanaSchemaChanges;
        }
        if (current.mode === "query" && effectiveDbType === "dameng" && !options?.pagination?.sessionId) {
          const tabKey = toRaw(current);
          const sessionId = current.autoCommit === false ? current.txnSessionId : executionClientSessionId;
          const previousSchema = damengSessionSchemas.get(tabKey);
          let sessionSchema = previousSchema && !usesExternalExecutionTarget && previousSchema.sessionId === sessionId && previousSchema.connectionId === executionConnectionId && previousSchema.database === executionDatabase ? previousSchema.schema : undefined;
          for (const result of results) {
            // An explicit execution schema applies to each statement. Otherwise a
            // successful SET SCHEMA remains in effect for this query session.
            const schema = executionSchema ?? sessionSchema;
            damengResultSchemas.set(toRaw(result), { schema });
            if (isQueryExecutionErrorResult(result)) continue;
            sessionSchema = damengSetSchemaTarget(result.executedStatement ?? result.sourceStatement) ?? schema;
          }
          if (sessionId && sessionSchema && !usesExternalExecutionTarget) {
            damengSessionSchemas.set(tabKey, { sessionId, connectionId: executionConnectionId, database: executionDatabase, schema: sessionSchema });
          }
        }
        if (sqlServerUseDatabase && !usesExternalExecutionTarget && current.database !== sqlServerUseDatabase) {
          rollbackTabTransaction(current);
          void closeClientConnectionSession(current);
          current.database = sqlServerUseDatabase;
          current.schema = undefined;
        }
        if (mysqlUseDatabase && !usesExternalExecutionTarget && current.database !== mysqlUseDatabase) {
          // Native MySQL workload sessions follow the tab, not its selected
          // database. USE only updates the namespace; closing here loses user
          // variables, temporary tables and an explicitly preserved transaction.
          if (conn?.db_type !== "mysql" || effectiveDbType !== "mysql") {
            rollbackTabTransaction(current);
            void closeClientConnectionSession(current);
          }
          current.database = mysqlUseDatabase;
          current.schema = undefined;
        }
        if (clientRequestStartedAt !== undefined && results.length === 1 && !results[0]?.execution_error) {
          results[0]!.client_result_ms = Math.max(0, performance.now() - resultProcessingStartedAt);
        }
        const activeGroupIndex = current.activeResultIndex;
        const activeGroupResults = current.results;
        const previousDisplayedResults = [current.result, ...(current.results ?? [])];
        const shouldAppendResult = !!options?.appendResult && !!current.result;
        const shouldReplaceActiveResultInGroup = options?.replaceActiveResultInGroup === true && results.length === 1 && Array.isArray(activeGroupResults) && typeof activeGroupIndex === "number" && activeGroupIndex >= 0 && activeGroupIndex < activeGroupResults.length;
        const retainedPaginationResult = options?.retainDisplayedResult === true && results.length === 1 && !isQueryExecutionErrorResult(results[0]!) ? results[0] : undefined;
        if (retainedPaginationResult) {
          // Cursor-only fetches advance the backend session without publishing
          // intermediate rows or page offsets to the visible result grid.
          current.resultSessionId = retainedPaginationResult.session_id ?? undefined;
          current.resultClientSessionId = current.resultSessionId ? executionClientSessionId : undefined;
          producedResult = true;
          return producedResult;
        }
        for (const result of results) result.sourceExecutionId = executionId;
        if (options?.pagination?.sessionId && current.result && results[0]) {
          const damengSchema = damengResultSchemas.get(toRaw(current.result));
          if (damengSchema) damengResultSchemas.set(toRaw(results[0]), damengSchema);
        }
        if (batchResume) {
          const mergedResults = mergeBatchQueryResults(batchResume.previousResults, results);
          const preferredResult = results.find((result) => isQueryExecutionErrorResult(result)) ?? results[results.length - 1] ?? mergedResults[mergedResults.length - 1];
          const resultIndex = preferredResult ? mergedResults.indexOf(preferredResult) : 0;
          current.results = mergedResults.length > 1 ? mergedResults : undefined;
          current.activeResultIndex = mergedResults.length > 1 ? Math.max(0, resultIndex) : undefined;
          current.result = mergedResults[Math.max(0, resultIndex)];
        } else if (shouldAppendResult) {
          if (results.length !== 1) throw new Error("Expected one result while loading the next segment");
          if (options.pagination?.offset !== current.result!.rows.length) {
            throw new Error("Ignoring a stale result segment whose offset no longer matches the loaded rows");
          }
          const appendedResult = appendQueryResultSegment(current.result!, results[0]!, options.appendResult!.maxRows);
          const damengSchema = damengResultSchemas.get(toRaw(current.result!));
          if (damengSchema) damengResultSchemas.set(toRaw(appendedResult), damengSchema);
          if (Array.isArray(activeGroupResults) && typeof activeGroupIndex === "number" && activeGroupIndex >= 0 && activeGroupIndex < activeGroupResults.length) {
            current.results = activeGroupResults.slice();
            current.results[activeGroupIndex] = appendedResult;
          }
          current.result = appendedResult;
        } else if (shouldReplaceActiveResultInGroup) {
          results[0]!.statement_index = current.result?.statement_index ?? results[0]!.statement_index;
          current.results = activeGroupResults.slice();
          current.results[activeGroupIndex] = results[0];
          current.result = results[0];
        } else if (results.length > 1) {
          const errorResultIndex = results.findIndex((result) => isQueryExecutionErrorResult(result));
          const activeResultIndex = results.findIndex((result) => result.columns.length > 0);
          const resultIndex = errorResultIndex >= 0 ? errorResultIndex : (preservedResultIndex(results, current.activeResultIndex, options?.preserveActiveResultIndex) ?? (activeResultIndex >= 0 ? activeResultIndex : 0));
          current.results = results;
          current.activeResultIndex = resultIndex;
          current.result = results[resultIndex];
        } else {
          current.results = undefined;
          current.activeResultIndex = undefined;
          current.result = results[0];
        }
        if (!captureResultRun && previousDisplayedResults.some(Boolean)) {
          releaseReplacedResultLargeValues(current, ...previousDisplayedResults);
        }
        // Logical-result identity for the view-snapshot cache. An append extends
        // the same dataset; every other branch above replaces it.
        publishResultGeneration(current, shouldAppendResult ? "append" : (options?.publicationOrigin ?? "execute"));
        producedResult = current.result !== undefined;
        if (batchPagination) {
          const activePage = current.result?.sqlPage;
          pageSql = activePage?.sql;
          pageLimit = activePage?.executedLimit;
          pageOffset = activePage?.executedOffset;
          countSql = activePage?.countSql;
          exactQueryRowBound = activePage?.exactQueryRowBound;
        }
        current.resultBaseSql = batchResume ? batchResume.batch.submittedSql : shouldReplaceActiveResultInGroup ? (current.resultBaseSql ?? queryBaseSql) : queryBaseSql;
        if (!batchResume && !shouldAppendResult && !shouldReplaceActiveResultInGroup) {
          current.resultInputSql = sql;
          current.resultExecutedSql = executionDispatched ? sqlToExecute : undefined;
          current.resultExecutionTarget = executionDispatched ? indexRefreshScope : undefined;
          current.resultReplayPlan =
            executionDispatched && effectiveDbType && !batchPagination
              ? { databaseType: effectiveDbType, targetProof: resultTargetProof, hiddenPrimaryKeys, useLargeValuePreview, useAgentResultSession, requestedPageLimit, pageLimit, pageOffset, pageProbeLimit, exactQueryRowBound, paginationRowNumberColumn }
              : undefined;
          current.resultReplayMetadataSql = queryMetadataSql === queryBaseSql ? undefined : queryMetadataSql;
          current.resultSqlRecovery = undefined;
        }
        current.resultEditorFingerprint = batchResume ? batchResume.batch.editorFingerprint : shouldReplaceActiveResultInGroup ? (current.resultEditorFingerprint ?? executionEditorFingerprint) : executionEditorFingerprint;
        current.resultSortedSql = resultSortedSql;
        // Appended rows form one logical result starting at the original page.
        // Keep the base page state so later table refresh/cache recovery does
        // not re-execute only the most recently fetched tail segment.
        current.resultPageSql = shouldAppendResult ? (current.resultPageSql ?? pageSql) : pageSql;
        const displayPageLimit = typeof pageLimit === "number" ? (requestedPageLimit ?? pageLimit) : undefined;
        current.resultPageLimit = shouldAppendResult ? (current.resultPageLimit ?? displayPageLimit) : displayPageLimit;
        current.resultPageOffset = shouldAppendResult ? (current.resultPageOffset ?? 0) : pageOffset;
        // An appended segment keeps the base page above, but the SQL shown for the
        // grid has to describe the segment that actually ran.
        current.resultExecutedPageLimit = pageLimit;
        current.resultExecutedPageOffset = pageOffset;
        current.resultQueryResultMaxRowsOverride = shouldAppendResult ? current.resultQueryResultMaxRowsOverride : appliedQueryResultMaxRowsOverride;
        current.resultCountSql = countSql;
        current.resultSessionId = current.result?.session_id ?? undefined;
        current.resultClientSessionId = current.resultSessionId ? executionClientSessionId : undefined;
        const hasPreservedTotalRowCount = options?.preserveTotalRowCountDuringExecution === true && typeof current.resultTotalRowCount === "number";
        if (!options?.preserveTotalRowCountDuringExecution) {
          current.resultTotalRowCount = undefined;
        }
        const resultRowCount = current.result?.rows.length ?? 0;
        // Appends already include all earlier rows. Measure the merged result
        // from its logical start, not from the offset of the latest tail page.
        const resultStartOffset = shouldAppendResult ? current.resultPageOffset : pageOffset;
        const resultRowLimit = shouldAppendResult
          ? queryResultMaxRows
          : resolveDiscreteQueryPaginationMaxRows({
              isResultsContext: current.mode === "query",
              maxRows: queryResultMaxRows,
              hasServerSqlPagination: !useAgentResultSession && pageSql !== undefined && typeof pageLimit === "number",
            });
        const resultLimitReached = !!current.result && queryResultLimitReached(resultStartOffset, resultRowCount, resultRowLimit);
        if (resultLimitReached && current.result) {
          current.result.has_more = false;
          current.result.truncated = current.result.page_has_more !== false;
          current.resultTotalRowCount = resultRowLimit;
        }
        const paginationPageResult = shouldAppendResult ? results[0] : current.result;
        const exactIncompletePageTotal = paginationPageResult ? exactTotalFromIncompletePage(paginationPageResult, pageLimit, pageOffset, useAgentResultSession) : undefined;
        const totalKnownFromIncompletePage = typeof exactIncompletePageTotal === "number";
        let totalRowCountResolved = false;
        if (typeof exactIncompletePageTotal === "number" && (paginationPageResult?.page_has_more === false || shouldAppendResult)) {
          current.resultTotalRowCount = exactIncompletePageTotal;
          current.resultTotalRowCountLoading = false;
          totalRowCountResolved = true;
        } else if (paginationPageResult?.page_has_more === true && typeof current.resultTotalRowCount === "number" && current.resultTotalRowCount <= (pageOffset ?? 0) + paginationPageResult.rows.length && !resultLimitReached) {
          // A previous count belongs to an older snapshot; the probe proves it stale.
          current.resultTotalRowCount = undefined;
        }
        if (current.mode === "query" && current.result && !isQueryExecutionErrorResult(current.result) && typeof exactQueryRowBound === "number") {
          // LIMIT/TOP is an upper bound, not a count. A full page below that
          // bound must still follow the user's automatic/manual count policy.
          // Use the logical start for appends: current.result already includes
          // earlier segments, so adding the latest page offset double-counts.
          const observedExtent = (resultStartOffset ?? 0) + resultRowCount;
          const reachedQueryBound = resultRowCount > 0 && current.result.truncated !== true && current.result.has_more !== true && current.result.page_has_more !== true && observedExtent === exactQueryRowBound;
          const exactTotal = exactIncompletePageTotal ?? (reachedQueryBound ? exactQueryRowBound : undefined);
          if (typeof exactTotal === "number") {
            current.resultTotalRowCount = Math.min(exactQueryRowBound, exactTotal);
            current.resultTotalRowCountLoading = false;
            totalRowCountResolved = true;
          }
        }
        // Pagination keeps a previously confirmed total while loading another
        // page. A page that proves nothing about the total must not mark it
        // resolved either: the background COUNT below still owns it, so the list
        // keeps reporting the previous total as loading.
        if (!totalRowCountResolved && hasPreservedTotalRowCount) {
          totalRowCountResolved = totalKnownFromIncompletePage;
        }
        const dataCountTarget =
          current.mode === "data"
            ? (() => {
                const tableMeta = tableMetaForDataTab(current);
                if (!tableMeta?.tableName) return undefined;
                return {
                  databaseType: effectiveDbType,
                  identifierQuote: useConnectionStore().connectionIdentifierQuote?.(current.connectionId),
                  catalog: tableMeta.catalog,
                  database: tableMeta.database,
                  schema: tableMeta.schema,
                  tableName: tableMeta.tableName,
                  whereInput: current.whereInput?.trim() || undefined,
                  countHint: effectiveDbType === "gaussdb" ? gaussdbCountQueryDopHint(useConnectionStore().getConfig(current.connectionId)) : undefined,
                };
              })()
            : undefined;
        const canAutoCalculateTotalRows =
          !batchPagination &&
          !options?.appendResult &&
          !!current.result &&
          resultRowCount > 0 &&
          !resultLimitReached &&
          !totalKnownFromIncompletePage &&
          !totalRowCountResolved &&
          settingsStore.editorSettings.autoCalculateTotalRows &&
          ((current.mode === "query" && !!countSql) || (current.mode === "data" && !!dataCountTarget));
        // Appending rows preserves the known total without scheduling a new COUNT.
        const recountingPreservedTotal = !options?.appendResult && !resultLimitReached && !totalRowCountResolved && hasPreservedTotalRowCount && typeof current.resultTotalRowCount === "number";
        current.resultTotalRowCountLoading = canAutoCalculateTotalRows || recountingPreservedTotal;
        // Server-side pagination without a countSql: the backend (currently
        // the Elasticsearch driver) already reports the true match total via
        // affected_rows. Use it directly so the result-grid can compute the
        // page count without issuing a separate COUNT query.
        if (!totalRowCountResolved && current.result && current.result.total_is_exact !== false && current.mode === "query" && typeof pageLimit === "number" && !countSql && typeof current.result.affected_rows === "number" && current.result.affected_rows > current.result.rows.length) {
          current.resultTotalRowCount = current.result.affected_rows;
          current.resultTotalRowCountLoading = false;
          totalRowCountResolved = true;
        }
        touchResult(current);
        // Only sync the displayed run when it is still the run this execution
        // targeted; switching result runs mid-execution must not overwrite the
        // run the user is now looking at.
        if (lockedResultRunId === null || current.activeResultRunId === lockedResultRunId) {
          syncDisplayedResultRun(current, queryBaseSql, captureResultRun);
        }
        if (!batchPagination && !options?.appendResult && !resultLimitReached && !totalRowCountResolved && (current.mode === "query" || current.mode === "data") && current.result) {
          countQueryTotalRowsInBackground({
            tabId: id,
            connectionId: executionConnectionId,
            database: executionDatabase,
            schema: executionSchema,
            catalog: executionCatalog,
            countSql,
            countSqlTarget: dataCountTarget
              ? async () => ({
                  sql: await api.buildDataGridCountSql(dataCountTarget),
                  schema: undefined,
                })
              : undefined,
            result: current.result,
            pageLimit,
            pageOffset,
            useAgentResultSession,
            executionId,
            traceId,
            elapsed,
            timeoutSecs: queryTimeoutSecs,
            txnSessionId: current.autoCommit === false ? current.txnSessionId : undefined,
            preserveTotalRowCountDuringExecution: options?.preserveTotalRowCountDuringExecution,
          });
        }
        queryExecutionLog("info", "result:assigned", {
          traceId,
          activeResultIndex: current.activeResultIndex,
          rowCount: current.result?.rows.length ?? 0,
          columnCount: current.result?.columns.length ?? 0,
          backendMs: current.result?.execution_time_ms,
          elapsed: elapsed(),
        });
        if (current.mode === "query" && current.result) {
          analyzeQueryMetadataInBackground(id, displayedQueryMetadataSql(current, queryMetadataSql), current.result, executionDatabase, traceId, elapsed, effectiveDbType, hiddenPrimaryKeys, conn);
        }
      } else {
        invalidateDiscardedManualCursor();
        queryExecutionLog("warn", "stale-result", {
          traceId,
          currentExecutionId: current?.executionId,
          elapsed: elapsed(),
        });
      }
    } catch (e: any) {
      queryExecutionLog("error", "error", { traceId, elapsed: elapsed(), error: e });
      // Sync connection state if the error indicates a lost connection
      useConnectionStore().recordConnectionLostError(executionConnectionId ?? tab.connectionId, e);
      const isCurrentExecution = findExecutionTab(id) === tab && tab.executionId === executionId && manualTransactionTargetEpoch(tab) === executionTargetEpoch;
      const ownsCursorFailure = isCurrentExecution && ownsManualResultCursor();
      if (!ownsCursorFailure && normalizeBackendError(e)?.operationOutcome !== "not_started") invalidateDiscardedManualCursor();
      if (!isCurrentExecution) return false;
      if (options?.[explicitSettlement] && mysqlOperation?.receipt === undefined) {
        const rejected = !executionDispatched || (!mysqlOperation && settlementDidNotStart(e));
        tab.txnStatus = rejected ? undefined : "unknown";
        tab.txnNotice = rejected ? translateBackendError(i18n.global.t, e) : t("toolbar.sqlserverTxnStatus.unknown");
      }
      // The backend throws single-statement errors rather than returning an error result.
      // Retry only an explicit rejection of a locator DBX added to this auto-commit SELECT.
      const pendingLocatorRetry = pendingQueryLocatorRetries.get(executionId);
      if (
        executionDispatched &&
        !tab.isCancelling &&
        (tab.cancelRequestCount ?? 0) === cancelRequestCountAtStart &&
        tab.autoCommit !== false &&
        !tab.autoCommitOpenTransaction &&
        pendingLocatorRetry?.connectionId === executionConnectionId &&
        pendingLocatorRetry?.originalSql.trim() === queryBaseSql.trim() &&
        isPostgresTupleLocatorRejection(normalizeBackendError(e)?.detail ?? String(e?.message ?? e))
      ) {
        queryTablesWithoutTupleLocator.add(pendingLocatorRetry.tableKey);
        queryExecutionLog("info", "query-locator-retry:original-sql", { traceId, elapsed: elapsed() });
        scheduleQueryLocatorRetry(tab, pendingLocatorRetry.originalSql, options);
        return false;
      }
      if (!mysqlOperation && ownsDispatchedMysqlClient?.() && isMysqlClientSessionLostError(e)) clearAutoCommitOpenTransaction(tab, true);
      // A statement error only settles the session that executed it. A failed
      // BEGIN already classified its own outcome before reaching this handler.
      const manualStatementFailed = tab.autoCommit === false && dispatchedManualSessionId !== undefined && tab.txnSessionId === dispatchedManualSessionId;
      if (manualStatementFailed && isSqlServerTransactionTab(tab)) {
        // A local write wait expiry does not end the manual session. Its
        // in-flight request will update the session state when it settles.
        if (!writeWaitExpired) reportSqlServerTransactionError(tab, e);
      } else if (manualStatementFailed) {
        const errMsg: string = e?.message ?? String(e);
        const dbType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId));
        const oracle = dbType === "oracle" || dbType === "oceanbase-oracle";
        const backend = normalizeBackendError(e);
        const endedOracleSession = oracle && backend?.diagnostics?.sessionEnded === true;
        const idleTimeout = isManualTransactionSessionExpired(e) || (!oracle && errMsg.includes("已自动回滚"));
        if (endedOracleSession) {
          clearManualTransactionSession(tab, true);
          tab.txnStatus = "lost";
          tab.txnNotice = translateBackendError(i18n.global.t, e);
          if (backend.transactionOutcome === "rolled_back") tab.txnNotice += " " + t("toolbar.txnRollbackConfirmed");
        } else if (idleTimeout) {
          markManualTransactionIdleExpired(tab);
        } else if (!oracle && (/rolled.?back/i.test(errMsg) || /transaction session not found/i.test(errMsg) || /agent runtime terminated/i.test(errMsg))) {
          // Statement failure that disposed the manual session: the `rolled back`
          // message fragment is a frontend cleanup compatibility contract.
          clearManualTransactionSession(tab, true);
        } else if (tab.txnSessionId && executionDispatched && !options?.pagination?.sessionId && usesProvenReadOnlyStickyTransactionState(effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId)))) {
          // Frontend timeout/cancel or mid-script failure: the statement may still
          // have executed server-side while the manual session survives, so keep
          // the sticky dirty state fail-closed instead of a clean toolbar on a
          // dirty session. Cursor-page fetches stay excluded like the aggregation.
          tab.txnPossiblyDirty = true;
        }
      }
      if (!ownsCursorFailure || (options?.dataRestoreOwnsTarget && !stillOwnsResultReplay())) return false;
      const current = findExecutionTab(id);
      if (current?.executionId === executionId) {
        failBatchSqlExecution(current, executionId, e, current.isCancelling === true);
        const restoredRetainedResult = captureResultRun && (current.isCancelling || !executionDispatched) && restorePendingResultRun(current, executionId);
        if (restoredRetainedResult) {
          queryExecutionLog("info", "retained-result:restored-after-abort", { traceId, elapsed: elapsed() });
          return false;
        } else if (options?.appendResult && current.result) {
          // A failed background segment must not replace the visible result or
          // silently invalidate pending edits. The next explicit refresh can retry.
          queryExecutionLog("warn", "append-result:preserved-after-error", { traceId, elapsed: elapsed() });
          return false;
        }
        const errorResult = toErrorResult(e);
        errorResult.sourceExecutionId = executionId;
        annotateSingleStatementErrorResult(errorResult, queryBaseSql, errorLocateContext?.databaseType, errorLocateContext?.sourceOffset, errorLocateContext?.parameterOptions, errorLocateContext?.executedSql);
        const activeGroupIndex = current.activeResultIndex;
        const activeGroupResults = current.results;
        const previousDisplayedResults = [current.result, ...(current.results ?? [])];
        const shouldReplaceActiveResultInGroup = options?.replaceActiveResultInGroup === true && Array.isArray(activeGroupResults) && typeof activeGroupIndex === "number" && activeGroupIndex >= 0 && activeGroupIndex < activeGroupResults.length;
        if (shouldReplaceActiveResultInGroup) {
          current.results = activeGroupResults.slice();
          current.results[activeGroupIndex] = errorResult;
          current.result = errorResult;
        } else {
          current.result = errorResult;
          current.results = undefined;
          current.activeResultIndex = undefined;
        }
        if (!captureResultRun && !refreshActiveResultRun && previousDisplayedResults.some(Boolean)) {
          // A failed in-place refresh keeps the retained run's previous dataset, so
          // its large-value handles must not be released with the displayed error.
          releaseReplacedResultLargeValues(current, ...previousDisplayedResults);
        }
        current.queryAnalysis = undefined;
        current.querySourceColumns = undefined;
        current.queryWriteTargets = undefined;
        current.resultColumnComments = undefined;
        current.resultColumnTypeLabels = undefined;
        current.queryDisplaySourceColumns = undefined;
        current.queryEditabilityReason = undefined;
        current.mongoEditTarget = undefined;
        if (current.mode !== "data") current.tableMeta = undefined;
        current.resultBaseSql = shouldReplaceActiveResultInGroup ? (current.resultBaseSql ?? queryBaseSql) : queryBaseSql;
        if (!shouldReplaceActiveResultInGroup) {
          clearResultReplay(current);
          current.resultSqlRecovery = { resultInputSql: null };
        }
        current.resultSortedSql = resultSortedSql;
        current.resultPageSql = pageSql;
        current.resultPageLimit = typeof pageLimit === "number" ? (requestedPageLimit ?? pageLimit) : undefined;
        current.resultPageOffset = pageOffset;
        current.resultExecutedPageLimit = pageLimit;
        current.resultExecutedPageOffset = pageOffset;
        current.resultQueryResultMaxRowsOverride = appliedQueryResultMaxRowsOverride;
        current.resultCountSql = countSql;
        current.resultSessionId = undefined;
        current.resultClientSessionId = undefined;
        current.resultTotalRowCount = undefined;
        current.resultTotalRowCountLoading = false;
        touchResult(current);
        producedResult = true;
        // An error result replaces the dataset the view snapshot was taken on.
        publishResultGeneration(current, "execute");
        // When a pinned result requires a new run, errors must use that same
        // run instead of being replaced by the retained pinned result below.
        // A failed in-place refresh leaves the retained run untouched (the error
        // stays on the displayed surface only), and a run switched to mid-execution
        // must not receive this execution's error either.
        if (refreshActiveResultRun) {
          refreshFailedPreservingRun = true;
        } else if (lockedResultRunId === null || current.activeResultRunId === lockedResultRunId) {
          syncDisplayedResultRun(current, queryBaseSql, captureResultRun);
        }
      }
    } finally {
      if (cursorPageKey && !cursorPage.discarded && dispatchedCursorPages?.get(cursorPageKey) === cursorPage) dispatchedCursorPages.delete(cursorPageKey);
      if (mysqlOperation && !mysqlOperation.dispatched && pendingMysqlTransactionOperations.get(tab) === mysqlOperation) pendingMysqlTransactionOperations.delete(tab);
      unsubscribeQueryMessages?.();
      if (tableDataNativeSelectionBlockOwner) finishDataGridNativeSelectionBlock(tableDataNativeSelectionBlockOwner);
      const current = findExecutionTab(id);
      if (current?.executionId === executionId) {
        if (producedResult && current.result && current.liveQueryMessages?.length) {
          const results = current.results?.length ? current.results : [current.result];
          const completed = results.flatMap(queryResultMessages);
          const missing = mergeQueryMessages(completed, current.liveQueryMessages).slice(completed.length);
          current.result.messages = [...queryResultMessages(current.result), ...missing];
          current.liveQueryMessages = undefined;
        }
        if (!current.liveQueryMessages?.length) current.liveQueryMessages = undefined;
        const liveBatch = liveBatchSqlExecutions.get(current);
        if (liveBatch?.executionId === executionId) current.batchSqlExecution = liveBatch;
        finishBatchSqlExecution(current, executionId, current.isCancelling === true);
        if (current.activeResultRunId && current.result && !refreshFailedPreservingRun && (producedResult || ownsManualResultCursor())) {
          // Same ownership rule as the completion syncs above: never write into a
          // run this execution did not target.
          if (current.executingResultRunId === null || current.activeResultRunId === current.executingResultRunId) {
            syncActiveResultRunFromDisplayed(current);
          }
        }
        if (captureResultRun && !current.activeResultRunId) {
          restorePendingResultRun(current, executionId);
        } else {
          pendingResultRunRestores.delete(executionId);
        }
        pendingQueryLocatorRetries.delete(executionId);
        current.isExecuting = false;
        current.isCancelling = false;
        current.queryExecutionStartedAt = undefined;
        current.executionId = undefined;
        current.executingResultRunId = undefined;
        clearLiveBatchSqlExecution(current, executionId);
        queryExecutionLog("info", "finish", { traceId, elapsed: elapsed() });
      } else {
        pendingResultRunRestores.delete(executionId);
        pendingQueryLocatorRetries.delete(executionId);
        if (current) clearLiveBatchSqlExecution(current, executionId);
        queryExecutionLog("warn", "finish-stale", {
          traceId,
          currentExecutionId: current?.executionId,
          elapsed: elapsed(),
        });
      }
    }
    scheduleResultCacheTrim();
    return producedResult;
  }

  function dismissBatchSqlRecovery(id: string) {
    const tab = findExecutionTab(id);
    if (!tab?.batchSqlExecution || !batchSqlRecoveryState(tab)) return false;
    tab.batchSqlExecution.recoveryDismissed = true;
    return true;
  }

  async function resumeBatchSql(id: string, action: BatchSqlRecoveryAction) {
    const tab = findExecutionTab(id);
    const recovery = tab ? batchSqlRecoveryState(tab) : undefined;
    const batch = tab?.batchSqlExecution;
    if (!tab || !batch || !recovery) return false;

    const startStatementIndex = action === "retry" ? recovery.failedStatementIndex : recovery.failedStatementIndex + 1;
    const resumed = batchSqlRecoverySql(batch, startStatementIndex);
    if (!resumed) return false;

    const previousResults = tab.results?.slice() ?? (tab.result ? [tab.result] : []);
    return await executeTabSql(id, resumed.sql, {
      sourceOffset: resumed.sourceOffset,
      ...(batch.timeoutSecsOverride !== undefined ? { timeoutSecsOverride: batch.timeoutSecsOverride } : {}),
      preserveResultDuringExecution: true,
      batchResume: {
        batch: cloneBatchSqlExecution(batch)!,
        previousResults,
        startStatementIndex,
        continueOnError: action === "skip-all",
      },
    });
  }

  async function explainTabSql(id: string, sql: string, databaseType?: DatabaseType, explainMode?: string) {
    assertUpdateAllowsInteraction();
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab) return { ok: false as const, reason: "empty" as const };
    const conn = useConnectionStore().getConfig(tab.connectionId);
    const queryTimeoutSecs = queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs);
    const executionId = uuid();

    tab.isExplaining = true;
    tab.explainExecutionId = executionId;
    tab.explainPlan = undefined;
    tab.explainTableResult = undefined;
    tab.explainError = undefined;
    tab.explainTableError = undefined;
    tab.explainSql = undefined;
    tab.explainTableSql = undefined;
    tab.lastExplainedSql = sql;

    try {
      await waitForTabSessionReset(id);
    } catch (e: any) {
      // Do not start an explain with a session whose schema reset did not complete.
      const reason = String(e?.message || e);
      const current = tabs.value.find((t) => t.id === id);
      if (current?.explainExecutionId === executionId) {
        current.isExplaining = false;
        current.explainExecutionId = undefined;
        current.explainError = reason;
      }
      return { ok: false as const, reason };
    }

    // DB2 writes Explain tables on an isolated backend session and returns native JSON.
    if (databaseType === "db2") {
      if (tabs.value.find((t) => t.id === id)?.explainExecutionId !== executionId) return { ok: true as const, sql: "" };
      const { connectionId, database, schema } = tab;
      let explainSql = sql;
      try {
        const built = await buildExplainSql(databaseType, sql);
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId !== executionId) return built;
        if (!built.ok) {
          current.explainError = built.reason;
          return built;
        }
        explainSql = built.sql;
        current.explainSql = explainSql;
        // Always request an estimate, even if an unrelated UI supplies autotrace.
        const planText = await api.getExplainInfo(connectionId, database, schema, sql, "explain", executionId, queryTimeoutSecs);
        const target = tabs.value.find((t) => t.id === id);
        if (target?.explainExecutionId === executionId) {
          if (typeof planText === "string" && planText.trim()) target.explainPlan = parseDb2ExplainText(planText);
          else target.explainError = "No explain plan returned";
        }
      } catch (error) {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.explainPlan = undefined;
          current.explainError = formatError(error);
        }
      } finally {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.isExplaining = false;
          current.explainExecutionId = undefined;
        }
      }
      return { ok: true as const, sql: explainSql };
    }

    // DM and Oracle agents expose native text plans. DM also supports autotrace.
    if (databaseType === "dameng" || databaseType === "oracle") {
      let explainSql = sql;
      if (databaseType === "oracle") {
        const built = await buildExplainSql(databaseType, sql);
        if (!built.ok) {
          tab.isExplaining = false;
          tab.explainExecutionId = undefined;
          tab.explainPlan = undefined;
          tab.explainError = built.reason;
          return built;
        }
        explainSql = built.sql;
      }

      // Autotrace executes the SQL, so keep its stricter safety check.
      if (databaseType === "dameng" && explainMode === "autotrace") {
        const DANGER_RE = /^\s*(DROP|DELETE|TRUNCATE|ALTER|UPDATE|MERGE|REPLACE)\b/i;
        const cleaned = sql
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/--.*$/gm, " ")
          .replace(/#.*$/gm, " ");
        if (cleaned.split(";").some((stmt) => DANGER_RE.test(stmt))) {
          tab.isExplaining = false;
          tab.explainExecutionId = undefined;
          return { ok: false as const, reason: "unsafe" as const };
        }
      }
      try {
        const mode = databaseType === "dameng" && explainMode === "autotrace" ? "autotrace" : "explain";
        const planText = (await api.getExplainInfo(tab.connectionId, tab.database, queryExecutionSchemaForTab(tab), sql, mode)) as string | undefined;
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          if (planText && planText.length > 0) {
            current.explainPlan = databaseType === "oracle" ? parseOracleExplainText(planText) : parseDamengExplainText(planText);
            current.explainSql = explainSql;
            current.explainError = undefined;
          } else {
            current.explainPlan = undefined;
            current.explainError = "No explain plan returned";
          }
        }
      } catch (e: any) {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.explainPlan = undefined;
          // Backend rejections contain the real ORA/Agent diagnostic; only successful empty responses use the generic empty-plan message.
          current.explainError = formatError(e);
        }
      } finally {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.isExplaining = false;
          current.explainExecutionId = undefined;
        }
      }
      return { ok: true as const, sql: explainSql };
    }

    if (databaseType === "mysql") {
      let tableBuilt: BuildExplainSqlResult;
      let jsonBuilt: BuildExplainSqlResult;
      try {
        [tableBuilt, jsonBuilt] = await Promise.all([buildExplainSql(databaseType, sql, "standard"), buildExplainSql(databaseType, sql, "json")]);
      } catch (e: any) {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.isExplaining = false;
          current.explainExecutionId = undefined;
          current.explainError = String(e?.message || e);
        }
        return { ok: true as const, sql: "" };
      }
      if (tabs.value.find((t) => t.id === id)?.explainExecutionId !== executionId) {
        return { ok: true as const, sql: jsonBuilt.ok ? jsonBuilt.sql : "" };
      }
      if (!tableBuilt.ok || !jsonBuilt.ok) {
        const failed = !tableBuilt.ok ? tableBuilt : jsonBuilt;
        const reason = !tableBuilt.ok ? tableBuilt.reason : !jsonBuilt.ok ? jsonBuilt.reason : "unsupported";
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.isExplaining = false;
          current.explainExecutionId = undefined;
          current.explainError = reason;
        }
        return failed;
      }

      let tableSql = tableBuilt.sql;
      let jsonSupportedByServer: boolean | undefined;
      tab.explainTableSql = tableSql;
      tab.explainSql = undefined;
      // Keep the two EXPLAIN statements on the same one-connection MySQL session.
      const clientSessionId = `${tabClientSessionId(tab, "explain")}:${executionId}`;
      tab.explainClientSessionId = clientSessionId;
      try {
        let tableResult: QueryResult | undefined;
        let tableError: unknown;
        try {
          tableResult = await api.executeQuery(tab.connectionId, tab.database, tableSql, queryExecutionSchemaForTab(tab), executionId, {
            clientSessionId,
            catalog: tab.catalog,
            timeoutSecs: queryTimeoutSecs,
          });
        } catch (error: unknown) {
          const compatibility = mysqlExplainCompatibilityHint(error, tableSql);
          jsonSupportedByServer = compatibility?.supportsJson;
          if (compatibility?.fallbackSql && tabs.value.find((t) => t.id === id)?.explainExecutionId === executionId) {
            tableSql = compatibility.fallbackSql;
            tab.explainTableSql = tableSql;
            try {
              tableResult = await api.executeQuery(tab.connectionId, tab.database, tableSql, queryExecutionSchemaForTab(tab), executionId, {
                clientSessionId,
                catalog: tab.catalog,
                timeoutSecs: queryTimeoutSecs,
              });
            } catch (fallbackError: unknown) {
              tableError = fallbackError;
            }
          } else {
            tableError = error;
          }
        }
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          if (tableResult) {
            current.explainTableResult = markQueryResultRowsRaw(tableResult);
            current.explainTableError = undefined;
          } else if (tableError !== undefined) {
            current.explainTableResult = undefined;
            current.explainTableError = formatError(tableError);
          }
        }

        // A canceled or superseded standard request must not start a fallback or JSON request.
        if (tabs.value.find((t) => t.id === id)?.explainExecutionId !== executionId) {
          return { ok: true as const, sql: tableSql };
        }

        // ADB MySQL advertises its accepted formats in the first error; avoid a second known-invalid request.
        if (jsonSupportedByServer === false) {
          const latest = tabs.value.find((t) => t.id === id);
          if (latest?.explainExecutionId === executionId) {
            latest.explainPlan = undefined;
            latest.explainError = latest.explainTableResult ? undefined : latest.explainTableError;
          }
          return { ok: true as const, sql: tableSql };
        }

        try {
          const latest = tabs.value.find((t) => t.id === id);
          if (latest?.explainExecutionId === executionId) latest.explainSql = jsonBuilt.sql;
          const jsonResult = await api.executeQuery(tab.connectionId, tab.database, jsonBuilt.sql, queryExecutionSchemaForTab(tab), executionId, {
            clientSessionId,
            catalog: tab.catalog,
            timeoutSecs: queryTimeoutSecs,
          });
          const current = tabs.value.find((t) => t.id === id);
          if (current?.explainExecutionId === executionId) {
            current.explainPlan = parseExplainResult("mysql", jsonResult);
            current.explainError = undefined;
          }
        } catch (e: any) {
          const latest = tabs.value.find((t) => t.id === id);
          if (latest?.explainExecutionId === executionId) {
            latest.explainPlan = undefined;
            // Keep a usable tabular plan visible when the server explicitly rejects JSON.
            const compatibility = mysqlExplainCompatibilityHint(e, jsonBuilt.sql);
            latest.explainError = compatibility?.supportsJson === false && latest.explainTableResult ? undefined : formatError(e);
          }
        }
      } finally {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.isExplaining = false;
          current.explainExecutionId = undefined;
        }
        if (current?.explainClientSessionId === clientSessionId) current.explainClientSessionId = undefined;
        void closeClientSessionId(tab.connectionId, tab.database, clientSessionId, tab.catalog, { tabId: tab.id, explainExecutionId: executionId });
      }
      return { ok: true as const, sql: tab.explainSql ?? tableSql };
    }

    if (databaseType === "sqlserver") {
      // SQL Server reuses the autotrace toggle to ask for the actual execution plan:
      // STATISTICS XML runs the statement and adds runtime counters to the same
      // ShowPlanXML document, while SHOWPLAN_XML only estimates.
      const actualPlan = explainMode === "autotrace";
      const planCaptureOn = actualPlan ? "SET STATISTICS XML ON;" : "SET SHOWPLAN_XML ON;";
      const planCaptureOff = actualPlan ? "SET STATISTICS XML OFF;" : "SET SHOWPLAN_XML OFF;";
      let built: BuildExplainSqlResult;
      try {
        built = actualPlan ? await buildExplainSql(databaseType, sql, "json", true) : await buildExplainSql(databaseType, sql);
      } catch (e: any) {
        tab.isExplaining = false;
        tab.explainExecutionId = undefined;
        tab.explainError = String(e?.message || e);
        return { ok: true as const, sql: "" };
      }
      if (!built.ok) {
        tab.isExplaining = false;
        tab.explainExecutionId = undefined;
        tab.explainError = built.reason;
        return built;
      }

      tab.explainSql = built.sql;
      const clientSessionId = `${tabClientSessionId(tab, "explain")}:${executionId}`;
      tab.explainClientSessionId = clientSessionId;
      let planCaptureEnabled = false;
      try {
        await api.executeQuery(tab.connectionId, tab.database, planCaptureOn, queryExecutionSchemaForTab(tab), executionId, {
          clientSessionId,
          timeoutSecs: queryTimeoutSecs,
          executionMode: "simple",
        });
        planCaptureEnabled = true;
        if (tabs.value.find((t) => t.id === id)?.explainExecutionId !== executionId) {
          return { ok: true as const, sql: built.sql };
        }

        const results = await api.executeMulti(tab.connectionId, tab.database, sql, queryExecutionSchemaForTab(tab), executionId, {
          clientSessionId,
          timeoutSecs: queryTimeoutSecs,
          executionMode: "simple",
        });
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          const outcome = sqlServerExplainResult(results);
          if (outcome.error !== undefined) {
            current.explainPlan = undefined;
            current.explainError = outcome.error;
          } else if (outcome.result) {
            current.explainPlan = parseExplainResult("sqlserver", outcome.result);
            current.explainError = undefined;
          } else {
            current.explainPlan = undefined;
            current.explainError = t("explain.empty");
          }
        }
      } catch (e: any) {
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.explainPlan = undefined;
          current.explainError = String(e?.message || e);
        }
      } finally {
        if (planCaptureEnabled) {
          try {
            await api.executeQuery(tab.connectionId, tab.database, planCaptureOff, queryExecutionSchemaForTab(tab), undefined, {
              clientSessionId,
              timeoutSecs: queryTimeoutSecs > 0 ? Math.min(queryTimeoutSecs, 5) : 5,
              executionMode: "simple",
            });
          } catch (error) {
            console.warn("[DBX][sqlserver-explain:cleanup:error]", { tabId: tab.id, error });
          }
        }
        const current = tabs.value.find((t) => t.id === id);
        if (current?.explainExecutionId === executionId) {
          current.isExplaining = false;
          current.explainExecutionId = undefined;
        }
        if (current?.explainClientSessionId === clientSessionId) current.explainClientSessionId = undefined;
        await closeClientSessionId(tab.connectionId, tab.database, clientSessionId, tab.catalog, { tabId: tab.id, explainExecutionId: executionId });
      }
      return { ok: true as const, sql: built.sql };
    }

    const postgresAnalyze = databaseType === "postgres" && explainMode === "autotrace";
    const built = postgresAnalyze ? await buildExplainSql(databaseType, sql, "json", true) : await buildExplainSql(databaseType, sql);
    if (!built.ok) {
      tab.explainPlan = undefined;
      tab.explainError = built.reason;
      tab.isExplaining = false;
      tab.explainExecutionId = undefined;
      return built;
    }

    tab.explainSql = built.sql;
    const clientSessionId = postgresAnalyze ? `${tabClientSessionId(tab, "explain")}:${executionId}` : tabClientSessionId(tab, "explain");
    if (postgresAnalyze) tab.explainClientSessionId = clientSessionId;
    try {
      const result = await api.executeQuery(tab.connectionId, tab.database, built.sql, queryExecutionSchemaForTab(tab), executionId, {
        clientSessionId,
        catalog: tab.catalog,
        timeoutSecs: queryTimeoutSecs,
        executionMode: postgresAnalyze ? "postgres_read_only_transaction" : undefined,
      });
      const current = tabs.value.find((t) => t.id === id);
      if (current?.explainExecutionId === executionId) {
        current.explainPlan = parseExplainResult(databaseType as ExplainPlanDatabaseType, result);
        current.explainError = undefined;
      }
    } catch (e: any) {
      const current = tabs.value.find((t) => t.id === id);
      if (current?.explainExecutionId === executionId) {
        current.explainPlan = undefined;
        current.explainError = String(e?.message || e);
      }
    } finally {
      const current = tabs.value.find((t) => t.id === id);
      if (current?.explainExecutionId === executionId) {
        current.isExplaining = false;
        current.explainExecutionId = undefined;
      }
      if (current?.explainClientSessionId === clientSessionId) current.explainClientSessionId = undefined;
      const closePromise = closeClientSessionId(tab.connectionId, tab.database, clientSessionId, tab.catalog, { tabId: tab.id, explainExecutionId: executionId });
      if (postgresAnalyze) await closePromise;
      else void closePromise;
    }
    return { ok: true as const, sql: built.sql };
  }

  async function cancelTabExecution(id: string) {
    const tab = findExecutionTab(id);
    if (!tab || !canCancelQueryExecution(tab)) return false;

    const executionId = tab.executionId;
    if (!executionId) return false;
    const stopMonitor = redisMonitors.get(executionId);
    if (stopMonitor) {
      tab.isCancelling = true;
      tab.cancelRequestCount = (tab.cancelRequestCount ?? 0) + 1;
      stopMonitor();
      return true;
    }
    tab.isCancelling = true;
    // 单调递增、不随取消结果回退：导航流程据此判断"执行期间用户请求过停止"
    // （isCancelling 在取消失败或查询先完成时会被清掉，无法承担这个语义）
    tab.cancelRequestCount = (tab.cancelRequestCount ?? 0) + 1;
    if (pendingResultRunPreparations.get(tab) === executionId) {
      // No SQL was dispatched; invalidate the disk read without a backend cancel.
      pendingResultRunPreparations.delete(tab);
      tab.isExecuting = false;
      tab.isCancelling = false;
      tab.executionId = undefined;
      tab.executingResultRunId = undefined;
      tab.queryExecutionStartedAt = undefined;
      return true;
    }
    const cancellationStartedAt = performance.now();
    const dbType = effectiveDatabaseTypeForConnection(useConnectionStore().getConfig(tab.connectionId));
    const oracleManualTransaction = tab.autoCommit === false && (dbType === "oracle" || dbType === "oceanbase-oracle");
    try {
      const canceled = await withCancelQueryTimeout(api.cancelQuery(executionId));
      if (oracleManualTransaction) {
        // The original request reports the connection and savepoint outcome.
        if (!canceled && tab.executionId === executionId) tab.isCancelling = false;
        return canceled;
      }
      if (canceled) {
        clearAcknowledgedCancelIfStillRunning(id, executionId);
      }
      if (!canceled) {
        const current = findExecutionTab(id);
        if (current && current.executionId === executionId) {
          finishBatchSqlExecution(current, executionId, false);
          restorePendingResultRun(current, executionId);
          current.isExecuting = false;
          current.isCancelling = false;
          current.executionId = undefined;
          current.executingResultRunId = undefined;
          current.queryExecutionStartedAt = undefined;
          clearLiveBatchSqlExecution(current, executionId);
        }
      }
      return canceled;
    } catch (e: any) {
      // Sync connection state if the error indicates a lost connection
      if (tab) useConnectionStore().recordConnectionLostError(tab.connectionId, e);
      if (oracleManualTransaction) {
        if (tab.executionId === executionId) tab.isCancelling = false;
        return false;
      }
      const current = findExecutionTab(id);
      if (current && current.executionId === executionId) {
        failBatchSqlExecution(current, executionId, e, false);
        finishBatchSqlExecution(current, executionId, false);
        if (restorePendingResultRun(current, executionId)) {
          current.isExecuting = false;
          current.isCancelling = false;
          current.queryExecutionStartedAt = undefined;
          current.executionId = undefined;
          current.executingResultRunId = undefined;
        } else {
          // 复用 setErrorResult 的完整清理：分组结果不清空的话，错误结果不会展示，
          // 估算值也会继续按旧的 results 计算
          setErrorResult(id, e);
        }
        clearLiveBatchSqlExecution(current, executionId);
      }
      return false;
    } finally {
      recordQueryCancellationLatency(performance.now() - cancellationStartedAt);
    }
  }

  async function cancelTabExplain(id: string) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab?.isExplaining || !tab.explainExecutionId) return false;

    const executionId = tab.explainExecutionId;
    // Invalidate locally before the remote cancellation call so no later stage can start.
    tab.isExplaining = false;
    tab.explainExecutionId = undefined;
    try {
      return await api.cancelQuery(executionId);
    } catch {
      return false;
    }
  }

  function captureResultLegacyValuesForExport(id: string, result: QueryResult): CapturedLegacyLargeValueExport {
    const unavailableReason = "Original table source is unavailable; execute a qualified single-table SELECT with its row identifier";
    const tab = findExecutionTab(id);
    const source = result.legacy_export_source ? cloneTabDraft(result.legacy_export_source) : undefined;
    if (!tab || !source?.ordinaryReadSafe || !source.statementSql || !source.databaseType || !["mysql", "postgres", "oracle", "db2"].includes(source.databaseType)) return { unavailableReason };
    const connStore = useConnectionStore();
    const current = connStore.getConfig(source.connectionId);
    if (!current || connectionConfigFingerprint(current) !== source.connectionFingerprint || effectiveDatabaseTypeForConnection(current) !== source.databaseType) return { unavailableReason: i18n.global.t("exportProgress.connectionChanged") };
    const connection = cloneTabDraft(current);
    const snapshot = cloneTabDraft(result);
    const editability = analyzeEditableQueryEditability(source.statementSql);
    if (!editability.editable || !editability.analysis) return { unavailableReason };
    const analysis = editability.analysis;
    const sources = editableQuerySources(analysis);
    if (sources.length !== 1 || analysis.distinct || analysis.groupByColumns?.length || analysis.hasHavingClause || hasUnparsedQuerySource(source.statementSql)) return { unavailableReason };
    const parsedSource = sources[0]!;
    if (source.databaseType !== "mysql" && !parsedSource.schema && !source.schema) return { unavailableReason };
    const context: QueryTab = { ...tab, connectionId: source.connectionId, database: source.database, schema: source.schema, catalog: source.catalog, mode: "query", tableMeta: undefined, queryAnalysis: undefined, querySourceColumns: undefined, queryWriteTargets: undefined, result: snapshot };
    const target = resolveEditableSourceMetadataTarget(context, analysis, parsedSource, connection, source.databaseType, source.database);
    const existing =
      tab.result === result &&
      tab.connectionId === source.connectionId &&
      tab.database === source.database &&
      tab.tableMeta?.tableName === target.request.tableName &&
      (tab.tableMeta.database ?? source.database) === target.request.database &&
      normalizeOptionalSchema(tab.tableMeta.schema) === normalizeOptionalSchema(target.request.schema) &&
      tab.tableMeta.catalog === target.request.catalog
        ? cloneTabDraft(tab.tableMeta)
        : undefined;
    const virtualColumns = analysis.selectStar ? snapshot.columns.map((name) => ({ name })) : analysis.columns.flatMap((column) => (column.sourceName ? [{ name: column.sourceName }] : []));
    const virtualPrimaryKeys = loadVirtualRowIdentifier(target.request, virtualColumns);
    const settings = { ...settingsStore.editorSettings };
    const rowIdUnsupported = rowIdLocatorUnsupported(source.connectionId, rowIdLocatorTableKey(source.connectionId, target.request.database, target.request.schema, target.request.catalog, target.request.tableName));
    const cells = snapshot.large_value_cells?.filter((cell) => !cell.value_ref) ?? [];
    return {
      read: async (signal) => {
        const check = () => {
          if (signal.aborted) throw new SnapshotCompletionError("cancelled", "Export cancelled");
          const current = connStore.getConfig(source.connectionId);
          if (!current || connectionConfigFingerprint(current) !== source.connectionFingerprint) throw new SnapshotCompletionError("failed", i18n.global.t("exportProgress.connectionChanged"));
        };
        const read = async <T>(request: () => Promise<T>): Promise<T> => {
          check();
          let value: T;
          try {
            value = await request();
          } catch (error) {
            throw new SnapshotCompletionError("unknown", error instanceof Error ? error.message : String(error));
          }
          check();
          return value;
        };
        try {
          check();
          const loaded = existing ? { tableMeta: existing, source: target.source, analysis: target.analysis } : loadedEditableSourceFromMetadata(target, await loadTableMetadataForExport(target.request, read, virtualPrimaryKeys));
          if (loaded.tableMeta.tableType?.toUpperCase().includes("TEMP") || loaded.tableMeta.tableType?.toUpperCase().includes("VIEW")) throw new Error(unavailableReason);
          const metadataAnalysis = expandStarProjectionColumnsForSource(bindColumnsForSource(source.databaseType!, loaded.analysis, loaded.source, loaded.tableMeta.columns), loaded.source, loaded.tableMeta.columns);
          const hidden = source.hiddenPrimaryKeys ?? [];
          const synthetic = hidden.find((projection) => projection.sourceName.toUpperCase() === DBX_ROWID_COLUMN);
          const primaryKeys = loaded.tableMeta.primaryKeys.length === 0 && synthetic ? [DBX_ROWID_COLUMN] : loaded.tableMeta.primaryKeys;
          const sourceColumns = sourceColumnsForResult(metadataAnalysis, snapshot.columns, loaded.source.key, source.databaseType, primaryKeys);
          if (!sourceColumns) throw new Error(unavailableReason);
          for (const projection of hidden) {
            const index = snapshot.columns.findIndex((column) => column === projection.alias);
            if (index >= 0) sourceColumns[index] = projection.sourceName;
          }
          const keyIndexes = primaryKeys.map((key) => sourceColumns.findIndex((column) => column === key));
          if (!primaryKeys.length || keyIndexes.some((index) => index < 0) || cells.some((cell) => keyIndexes.includes(cell.column_index) || !sourceColumns[cell.column_index])) throw new Error(unavailableReason);
          const requests = cells.map((cell) => ({ rowId: cell.row_index, sourceIndex: cell.row_index, columnIndex: cell.column_index, originalBytes: cell.original_bytes }));
          return await resolveCapturedLegacyLargeValueCells(
            {
              databaseType: source.databaseType,
              connectionId: source.connectionId,
              executionDatabase: source.database,
              tableMeta: { ...loaded.tableMeta, primaryKeys },
              sourceColumns: sourceColumns.map((column) => column ?? ""),
              rows: snapshot.rows,
              identifierQuote: source.identifierQuote,
              serverVersion: source.serverVersion,
              includeDatabaseName: settings.generateSqlIncludeDatabaseName,
              includeRowId: shouldIncludeSyntheticRowId(source.databaseType, primaryKeys, loaded.tableMeta.tableType, loaded.tableMeta.accessMethod) && !rowIdUnsupported && !postgresTupleLocatorUnsupportedEngine(connection),
              timeoutSecs: queryTimeoutSecsForConnection(connection, settings.globalQueryTimeoutSecs),
            },
            requests,
            signal,
            { uuid, translate: (key) => i18n.global.t(key), translateBackendError: (error) => translateBackendError(i18n.global.t, error) },
            check,
          );
        } catch (error) {
          if (error instanceof SnapshotCompletionError) throw error;
          throw new SnapshotCompletionError("failed", error instanceof Error ? error.message : String(error));
        }
      },
    };
  }

  async function resolveResultMetadataForBatch(id: string, result: QueryResult): Promise<QueryMetadataPatch | undefined> {
    const tab = findExecutionTab(id);
    if (!tab || !result.sourceStatement) return undefined;
    // Resolve on a detached context: checking a non-active result must never
    // replace the visible grid or apply its metadata to another result.
    const location = queryResultExecutionLocation(tab);
    const connection = useConnectionStore().getConfig(location.connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(connection);
    const damengSchema = damengResultSchemas.get(toRaw(result));
    if (damengSchema) location.schema = damengSchema.schema;
    if (result === tab.result) {
      let tableMeta = tab.tableMeta;
      if (tab.mode === "data") {
        if (tab.tableMetaPending || !tableMeta?.columns.length) return undefined;
        tableMeta = tableMetaForDataTab(tab);
      } else {
        // The grid can show rows before background metadata is ready. Await
        // the patch for this result, since the active tab can change meanwhile.
        const pending = pendingQueryMetadata.get(result);
        if (pending) tableMeta = (await pending)?.tableMeta;
      }
      const structure = analyzeSelectStructureForDisplay(result.sourceStatement);
      const sameTable = structure?.tableName && tableMeta?.tableName && structure.tableName.toLowerCase() === tableMeta.tableName.toLowerCase() && (!structure.schema || !tableMeta.schema || structure.schema.toLowerCase() === tableMeta.schema.toLowerCase());
      if (!sameTable || !tableMeta?.tableName || !canInsertTableRows(databaseType) || tableMeta.tableType?.toUpperCase().includes("VIEW")) return undefined;
      const metadataNames = tableMeta.columns.map((column) => column.name);
      const querySourceColumns = structure.selectStar
        ? result.columns.map((column) => resolveMetadataColumnName(databaseType ?? "", column, undefined, metadataNames))
        : structure.columns.length === result.columns.length
          ? structure.columns.map((column) => {
              if (!column.sourceName || (column.sourceQualifier && !column.sourceKey)) return undefined;
              return resolveMetadataColumnName(databaseType ?? "", column.sourceName, column.sourceNameQuoted, metadataNames);
            })
          : undefined;
      if (!querySourceColumns || querySourceColumns.some((column) => !column)) return undefined;
      return {
        queryAnalysis: {
          schema: tableMeta.schema,
          tableName: tableMeta.tableName,
          tableAlias: structure.tableAlias,
          selectStar: structure.selectStar,
          columns: structure.columns,
          allowInsert: true,
          allowInsertDelete: true,
        },
        querySourceColumns,
        queryEditabilityReason: undefined,
        tableMeta,
      };
    }
    const statements = splitSqlStatementRanges(tab.resultBaseSql ?? tab.lastExecutedSql ?? tab.sql, databaseType);
    const resultIndex = Number.isInteger(result.statement_index) && result.statement_index! >= 0 ? result.statement_index! : Math.max(0, tab.results?.indexOf(result) ?? 0);
    for (const [index, statement] of statements.entries()) {
      if (index >= resultIndex) break;
      const statementResult = tab.results?.find((candidate, fallbackIndex) => (candidate.statement_index ?? fallbackIndex) === index);
      if (statementResult?.execution_error) continue;
      location.database = useDatabaseFromStatement(statement.sql, databaseType) ?? location.database;
    }
    // Batch actions can also be invoked from data/table tabs. Metadata
    // resolution is read-only and uses the same query parser, so provide the
    // query-mode context expected by buildQueryMetadataPatch without changing
    // the live tab mode or its displayed result.
    const context = { ...tab, ...location, mode: "query" as const, result };
    return buildQueryMetadataPatch(context, result.sourceStatement, location.database, undefined, undefined, [], connection);
  }

  function setActiveResultIndex(id: string, index: number) {
    const tab = findExecutionTab(id);
    if (!tab?.results || index < 0 || index >= tab.results.length) return;
    const previousPage = tab.result?.sqlPage;
    tab.activeResultIndex = index;
    tab.result = tab.results[index];
    const page = tab.result?.sqlPage;
    if (page || previousPage) {
      tab.resultPageSql = page?.sql;
      tab.resultPageLimit = page?.limit;
      tab.resultPageOffset = page?.offset;
      tab.resultExecutedPageLimit = page?.executedLimit;
      tab.resultExecutedPageOffset = page?.executedOffset;
      tab.resultCountSql = page?.countSql;
      tab.resultSessionId = tab.result?.session_id ?? undefined;
      if (!tab.resultSessionId) tab.resultClientSessionId = undefined;
    }
    tab.resultLocalSortOriginalRows = undefined;
    tab.resultLocalSortOriginalLargeValueCells = undefined;
    tab.resultLocalSortOriginalRawKeyCells = undefined;
    tab.resultLocalSortOriginalMongoDocuments = undefined;
    tab.resultLocalSortOriginalMongoCopyDocuments = undefined;
    tab.resultSortColumn = undefined;
    tab.resultSortColumnIndex = undefined;
    tab.resultSortDirection = undefined;
    tab.resultSortMode = undefined;
    tab.resultSortedSql = undefined;
    tab.resultTotalRowCount = undefined;
    tab.resultTotalRowCountLoading = false;
    // results 数组未变，估算值与当前激活的 result 无关，可直接复用
    touchResult(tab, Date.now(), { reuseEstimatedBytes: true });
    tab.queryAnalysis = undefined;
    tab.querySourceColumns = undefined;
    tab.queryWriteTargets = undefined;
    tab.resultColumnComments = undefined;
    tab.resultColumnTypeLabels = undefined;
    tab.queryDisplaySourceColumns = undefined;
    tab.queryEditabilityReason = undefined;
    tab.mongoEditTarget = undefined;
    syncActiveResultRunFromDisplayed(tab);
    const sourceStatement = tab.result?.sourceStatement;
    if (tab.mode === "query" && sourceStatement && splitMongoCommandRanges(sourceStatement).length === 0) {
      const metadataStartedAt = performance.now();
      const connection = useConnectionStore().getConfig(tab.connectionId);
      const executionDatabase = tab.database;
      analyzeQueryMetadataInBackground(id, sourceStatement, tab.result, executionDatabase, uuid().slice(0, 8), () => `${Math.round(performance.now() - metadataStartedAt)}ms`, effectiveDatabaseTypeForConnection(connection), [], connection);
    }
  }

  function notifyConnectionMayBeLost() {
    const stuck = tabs.value.filter((t) => t.isExecuting);
    if (stuck.length > 0) {
      const connStore = useConnectionStore();
      stuck.forEach((tab) => {
        const error = new Error(t("editor.connectionMayBeLost"));
        setErrorResult(tab.id, error);
        connStore.markConnectionLost(tab.connectionId, error);
      });
    }
  }

  async function trimResultCache() {
    const inactive = tabs.value.filter((t) => t.id !== activeTabId.value && (t.result || t.results));
    const evictionIds = new Set(
      selectInactiveResultEvictions(
        inactive.map((tab) => ({
          id: tab.id,
          estimatedBytes: tab.resultEstimatedBytes ?? estimateQueryResultsBytes(tab.result, tab.results),
          accessedAt: tab.resultAccessedAt ?? 0,
        })),
        MAX_CACHED_RESULT_BYTES,
        MAX_CACHED_RESULTS,
      ),
    );
    const toEvict = inactive.filter((tab) => evictionIds.has(tab.id));
    if (toEvict.length > 0) {
      await Promise.all(toEvict.map((t) => evictCachedResult(t)));
    }
  }

  function scheduleResultCacheTrim() {
    resultCacheTrimRequested = true;
    if (resultCacheTrimScheduled || resultCacheTrimRunning) return;
    resultCacheTrimScheduled = true;

    const run = () => {
      resultCacheTrimScheduled = false;
      void runRequestedResultCacheTrim();
    };

    // Eviction serializes large result payloads; schedule it after the result
    // assignment so the grid can paint before cache maintenance starts.
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      window.requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, 0);
    }
  }

  async function runRequestedResultCacheTrim() {
    if (resultCacheTrimRunning) return;
    resultCacheTrimRunning = true;
    try {
      while (resultCacheTrimRequested) {
        resultCacheTrimRequested = false;
        await trimResultCache();
      }
    } finally {
      resultCacheTrimRunning = false;
      if (resultCacheTrimRequested) scheduleResultCacheTrim();
    }
  }

  function rememberActiveTab(id: string | null) {
    if (!id || !tabs.value.some((tab) => tab.id === id)) return;
    activeTabHistory.value = [...activeTabHistory.value.filter((tabId) => tabId !== id), id];
  }

  watch(
    activeTabId,
    (id) => {
      rememberActiveTab(id);
      touchResult(
        tabs.value.find((tab) => tab.id === id),
        Date.now(),
        { reuseEstimatedBytes: true },
      );
    },
    { flush: "sync" },
  );

  watch(
    activeTabId,
    (id) => {
      if (tabs.value.length > 0 && (!id || !tabs.value.some((tab) => tab.id === id))) {
        activeTabId.value = tabs.value[0].id;
      }
    },
    { flush: "sync" },
  );

  function restoreCachedResultPayload(tab: QueryTab, snapshot: Awaited<ReturnType<typeof readTabResultSnapshot>>) {
    if (!snapshot) return false;
    const results = snapshot.results ? markQueryResultsRowsRaw(snapshot.results) : undefined;
    const activeIndex = snapshot.activeResultIndex ?? 0;
    tab.results = results;
    tab.activeResultIndex = snapshot.activeResultIndex;
    tab.resultEditorFingerprint = snapshot.resultEditorFingerprint;
    tab.result = snapshot.result ? markQueryResultRowsRaw(snapshot.result) : results?.[activeIndex] ? markQueryResultRowsRaw(results[activeIndex]) : undefined;
    tab.resultLocalSortOriginalRows = snapshot.resultLocalSortOriginalRows ? markRaw(snapshot.resultLocalSortOriginalRows) : undefined;
    tab.resultLocalSortOriginalLargeValueCells = snapshot.resultLocalSortOriginalLargeValueCells?.map((cell) => ({ ...cell }));
    tab.resultLocalSortOriginalRawKeyCells = snapshot.resultLocalSortOriginalRawKeyCells?.map((cell) => ({ ...cell }));
    tab.resultLocalSortOriginalMongoDocuments = snapshot.resultLocalSortOriginalMongoDocuments ? markRaw(snapshot.resultLocalSortOriginalMongoDocuments) : undefined;
    tab.resultLocalSortOriginalMongoCopyDocuments = snapshot.resultLocalSortOriginalMongoCopyDocuments ? markRaw(snapshot.resultLocalSortOriginalMongoCopyDocuments) : undefined;
    // 快照编解码会重建负载，落盘前的各 run 估算值不再对应恢复后的对象，
    // 置空让 projectResultRun 按需重算
    tab.resultRuns = snapshot.resultRuns ? markQueryResultRunsRowsRaw(snapshot.resultRuns).map((run) => ({ ...run, resultEstimatedBytes: undefined })) : tab.resultRuns;
    tab.activeResultRunId = snapshot.activeResultRunId ?? tab.activeResultRunId;
    // Disk restore is the same logical result: keep the captured view identity.
    tab.resultViewGeneration = snapshot.resultViewGeneration ?? tab.resultViewGeneration;
    if (!tab.result && !tab.results && !tab.resultRuns) return false;

    tab.queryAnalysis = snapshot.queryAnalysis;
    tab.querySourceColumns = snapshot.querySourceColumns;
    tab.queryWriteTargets = snapshot.queryWriteTargets;
    tab.resultColumnComments = snapshot.resultColumnComments;
    tab.resultColumnTypeLabels = snapshot.resultColumnTypeLabels;
    tab.queryDisplaySourceColumns = snapshot.queryDisplaySourceColumns;
    tab.queryEditabilityReason = snapshot.queryEditabilityReason;
    tab.mongoEditTarget = snapshot.mongoEditTarget;
    // Data tab 的结果快照可能早于最近一次结构变更。已持有真实元数据时，
    // 不允许旧快照回滚列名或主键；若恢复后仍没有真实列，重新挂起编辑门控。
    if (tab.mode === "data" && tab.tableMeta?.columns.length) {
      // 保留当前真实元数据
    } else {
      tab.tableMeta = snapshot.tableMeta;
    }
    if (tab.mode === "data" && !tab.tableMeta?.columns.length) {
      tab.tableMetaPending = true;
    }
    tab.resultPageSql = snapshot.resultPageSql;
    // Cached rows and their pagination metadata describe the same result page.
    // Restoring this state must not change the global page-size defaults.
    tab.resultPageLimit = snapshot.resultPageLimit;
    tab.resultPageOffset = snapshot.resultPageOffset;
    tab.resultExecutedPageLimit = snapshot.resultExecutedPageLimit;
    tab.resultExecutedPageOffset = snapshot.resultExecutedPageOffset;
    tab.resultQueryResultMaxRowsOverride = undefined;
    tab.resultCountSql = snapshot.resultCountSql;
    tab.resultTotalRowCount = snapshot.resultTotalRowCount;
    tab.resultTotalRowCountLoading = false;
    tab.resultSessionId = undefined;
    tab.resultClientSessionId = undefined;
    tab.resultEvicted = undefined;
    tab.resultCacheState = "memory";
    touchResult(tab);
    return true;
  }

  async function hydrateResultRunsForArchive(tab: QueryTab, snapshot: NonNullable<ReturnType<typeof buildTabResultSnapshot>>) {
    if (!snapshot.resultRuns?.length) return snapshot;
    const resultRuns = await Promise.all(
      snapshot.resultRuns.map(async (run) => {
        if (resultRunHasPayload(run)) return run;
        const cacheKey = run.resultCacheKey ?? tab.resultRuns?.find((item) => item.id === run.id)?.resultCacheKey;
        if (!cacheKey) return run;
        const cached = await readTabResultSnapshot(cacheKey);
        return cached?.resultRuns?.find((item) => item.id === run.id) ?? run;
      }),
    );
    return { ...snapshot, resultRuns };
  }

  async function resultArchiveSnapshotForTab(tab: QueryTab) {
    let snapshot = buildTabResultSnapshot(tab);
    if (tab.resultCacheKey && (!snapshot || tab.resultEvicted || !resultSnapshotHasPayload(snapshot))) {
      snapshot = (await readTabResultSnapshot(tab.resultCacheKey)) ?? snapshot;
    }
    if (snapshot) snapshot = await hydrateResultRunsForArchive(tab, snapshot);
    return snapshot && resultSnapshotHasPayload(snapshot) ? snapshot : undefined;
  }

  async function exportResultArchive(id: string): Promise<Uint8Array | undefined> {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || tab.mode !== "query") return undefined;
    const snapshot = await resultArchiveSnapshotForTab(tab);
    if (!snapshot) return undefined;
    return encodeQueryResultArchive(tab, snapshot);
  }

  function openResultArchiveTab(archive: DecodedQueryResultArchive): string | undefined {
    const id = uuid();
    const title = archive.tab.title.trim() || t("tabs.importedResultArchive");
    const dbType = useConnectionStore().getConfig(archive.tab.connectionId)?.db_type;
    const tab: QueryTab = {
      id,
      title,
      customTitle: true,
      connectionId: archive.tab.connectionId,
      database: archive.tab.database,
      schema: archive.tab.schema,
      sql: archive.tab.sql,
      originalSql: archive.tab.sql,
      lastExecutedSql: archive.tab.lastExecutedSql,
      resultBaseSql: archive.tab.resultBaseSql,
      resultSortedSql: archive.tab.resultSortedSql,
      isExecuting: false,
      isCancelling: false,
      isExplaining: false,
      mode: "query",
      autoCommit: defaultAutoCommitForDbTypeWithSetting(dbType),
    };
    if (!restoreCachedResultPayload(tab, archive.snapshot)) return undefined;
    const activeRun = tab.resultRuns?.find((run) => run.id === tab.activeResultRunId) ?? tab.resultRuns?.[0];
    if (activeRun) projectResultRun(tab, activeRun);
    return registerOpenTab(tab);
  }

  async function importResultArchive(bytes: Uint8Array | ArrayBuffer): Promise<string | undefined> {
    const archive = await decodeQueryResultArchive(bytes);
    if (!archive) return undefined;
    return openResultArchiveTab(archive);
  }

  function markResultSqlUnavailable(tab: QueryTab) {
    tab.resultEvicted = true;
    tab.resultCacheState = "missing";
    tab.resultSqlUnavailable = true;
  }

  function hasCompleteReplayPlan(plan: QueryTab["resultReplayPlan"]): plan is NonNullable<QueryTab["resultReplayPlan"]> {
    if (!plan || typeof plan.useLargeValuePreview !== "boolean" || typeof plan.useAgentResultSession !== "boolean") return false;
    if (!Array.isArray(plan.hiddenPrimaryKeys) || !plan.hiddenPrimaryKeys.every((key) => typeof key?.alias === "string" && typeof key.sourceName === "string")) return false;
    if (plan.useAgentResultSession && (plan.pageOffset ?? 0) > 0) return false;
    return [plan.requestedPageLimit, plan.pageLimit, plan.pageOffset, plan.pageProbeLimit, plan.exactQueryRowBound].every((bound) => bound === undefined || (Number.isSafeInteger(bound) && bound >= 0));
  }

  function replayPageFitsCurrentLimit(plan: NonNullable<QueryTab["resultReplayPlan"]>): boolean {
    const { queryResultMaxRowsEnabled, queryResultMaxRows } = settingsStore.editorSettings;
    const limit = effectiveQueryResultMaxRows(queryResultMaxRowsEnabled, queryResultMaxRows);
    if (plan.pageLimit === undefined) return plan.pageProbeLimit === undefined;
    if (limit === undefined) return true;
    const remaining = limit - (plan.pageOffset ?? 0);
    // The requested page size is a UI preference. Only the executed page and its one extra probe row reach the driver.
    return plan.pageLimit <= remaining && (plan.pageProbeLimit ?? plan.pageLimit) <= plan.pageLimit + 1;
  }

  async function recoverResultSql<T extends { resultSqlRecovery?: QueryTab["resultSqlRecovery"] }>(source: T): Promise<T | undefined> {
    if (!source.resultSqlRecovery) return source;
    const restored = { ...source };
    const recoveredFiles = new Map<string, string>();
    for (const [field, reference] of Object.entries(source.resultSqlRecovery)) {
      if (!reference) return;
      const key = JSON.stringify([reference.ownerTabId, reference.sqlRecoveryPath, reference.sqlRecoveryFingerprint, reference.length]);
      const sql = recoveredFiles.get(key) ?? (await readOpenTabResultSql(reference));
      if (sql === undefined) return;
      recoveredFiles.set(key, sql);
      Object.assign(restored, { [field]: sql });
    }
    restored.resultSqlRecovery = undefined;
    return restored;
  }

  async function ensureDisplayedResultSql(id: string): Promise<boolean> {
    const tab = tabs.value.find((item) => item.id === id);
    if (!tab?.resultSqlRecovery) return !!tab;
    const recovery = tab.resultSqlRecovery;
    const runId = tab.activeResultRunId;
    const executionId = tab.executionId;
    const recovered = await recoverResultSql(tab);
    if (tabs.value.find((item) => item.id === id) !== tab || tab.resultSqlRecovery !== recovery || tab.activeResultRunId !== runId || tab.executionId !== executionId || tab.isExecuting) return false;
    if (!recovered) {
      useToast().toast(t("grid.originalQueryUnavailable"), 5000);
      return false;
    }
    tab.lastExecutedSql = recovered.lastExecutedSql;
    tab.resultInputSql = recovered.resultInputSql;
    tab.resultExecutedSql = recovered.resultExecutedSql;
    tab.resultBaseSql = recovered.resultBaseSql;
    tab.resultSortedSql = recovered.resultSortedSql;
    tab.resultReplayMetadataSql = recovered.resultReplayMetadataSql;
    tab.resultPageSql = recovered.resultPageSql;
    tab.resultCountSql = recovered.resultCountSql;
    tab.resultSqlRecovery = undefined;
    return true;
  }

  function rownumTablePageSource(model: ReturnType<typeof buildSqlSemanticModel>) {
    const { sql } = model;
    const tokens = model.tokens.filter((token) => token.kind !== "comment");
    const pageBody = (depth: number) => {
      const from = tokens.findIndex((token) => token.depth === depth && token.kind === "word" && token.normalized === "from");
      const open = from >= 0 ? tokens[from + 1] : undefined;
      if (open?.kind !== "punctuation" || open.text !== "(") return;
      const close = tokens.find((token) => token.span.start > open.span.start && token.depth === depth && token.kind === "punctuation" && token.text === ")");
      return close ? { from, open: open.span, close: close.span } : undefined;
    };
    const page = pageBody(0);
    if (!page) return model;

    const projection = tokens.slice(1, page.from);
    const selectsStar = projection.length === 1 && projection[0]?.text === "*";
    const selectsColumns = projection.length % 2 === 1 && projection.every((token, index) => (index % 2 === 0 ? token.kind === "quoted_identifier" && token.quote === '"' && token.closed : token.text === ","));
    if (tokens[0]?.normalized !== "select" || (!selectsStar && !selectsColumns)) return;

    // The table-select builder generates an aliasless ROWNUM view on these dialects.
    // Match both wrappers exactly before looking at the table inside them.
    const predicate = sql.slice(page.close.end).trim();
    if (/^WHERE\s+ROWNUM\s*<=\s*\d+;?$/i.test(predicate)) {
      return buildSqlSemanticModel(sql.slice(page.open.end, page.close.start), 0, { databaseType: model.databaseType });
    }
    if (!/^WHERE\s+"__dbx_row_num"\s*>\s*\d+;?$/i.test(predicate)) return;
    const inner = pageBody(1);
    if (!inner || inner.open.start <= page.open.start || inner.close.end > page.close.start) return;
    const numberedProjection = sql.slice(page.open.end, inner.open.start).trim();
    const upperBound = sql.slice(inner.close.end, page.close.start).trim();
    if (!/^SELECT\s+dbx_inner\.\*,\s+ROWNUM\s+AS\s+"__dbx_row_num"\s+FROM$/i.test(numberedProjection) || !/^dbx_inner\s+WHERE\s+ROWNUM\s*<=\s*\d+$/i.test(upperBound)) return;
    return buildSqlSemanticModel(sql.slice(inner.open.end, inner.close.start), 0, { databaseType: model.databaseType });
  }

  function isSingleTablePageRead(model: ReturnType<typeof buildSqlSemanticModel>, databaseType: DatabaseType): boolean {
    const tokens = model.tokens.filter((token) => token.kind !== "comment");
    if (tokens[0]?.normalized !== "select") return false;
    const groupingWords = new Set(["select", "where", "and", "or", "not", "in", "any", "all", "by", "over", "when", "then", "else", "top", "as", "between"]);
    const builtins = new Set(["lower", "upper", "trim", "coalesce", "cast", "length"]);
    const previewFunctions: Partial<Record<DatabaseType, string[]>> = {
      mysql: ["left", "concat"],
      postgres: ["left", "substring", "octet_length"],
      db2: ["substr"],
      oracle: ["rowidtochar", "rawtohex"],
      "oceanbase-oracle": ["rowidtochar", "rawtohex"],
    };
    return tokens.every((token, index) => {
      if ((token.kind === "word" || token.kind === "operator") && token.text.includes("@")) return false;
      if (token.kind === "word" && token.normalized === "select" && index > 0) {
        // SQL Server's generated OFFSET form uses an inert order when no column is selected.
        return databaseType === "sqlserver" && tokens[index - 3]?.normalized === "order" && tokens[index - 2]?.normalized === "by" && tokens[index - 1]?.text === "(" && tokens[index + 1]?.normalized === "null" && tokens[index + 2]?.text === ")";
      }
      if ((token.kind !== "word" && token.kind !== "quoted_identifier") || tokens[index + 1]?.kind !== "punctuation" || tokens[index + 1]?.text !== "(") return true;
      if (token.kind !== "word") return false;
      if (tokens[index - 1]?.text !== ".") return groupingWords.has(token.normalized) || builtins.has(token.normalized) || previewFunctions[databaseType]?.includes(token.normalized) === true;
      // The Oracle LOB projection emitted by the builder is the only qualified routine it needs.
      const packageToken = tokens[index - 2];
      return databaseType === "oracle" && tokens[index - 3]?.text !== "." && packageToken?.kind === "word" && packageToken.normalized === "dbms_lob" && (token.normalized === "substr" || token.normalized === "getlength");
    });
  }

  function dataTabSqlRestoreAction(tab: QueryTab, sql: string, connection: ConnectionConfig): "replay" | "refresh" | undefined {
    const table = tableMetaForDataTab(tab);
    const databaseType = effectiveDatabaseTypeForConnection(connection);
    if (!table || !databaseType) return;

    const { statements } = classifySqlRisk(sql, { dialect: databaseType });
    const [statement] = statements;
    if (statements.length !== 1 || statement?.risk !== "read" || statement.firstKeyword !== "select") return;
    const model = buildSqlSemanticModel(sql, 0, { databaseType });
    const tail = sql.slice(model.statement.span.end).trim();
    if ((tail && tail !== ";") || model.tokens.some((token) => token.closed === false || (token.kind === "comment" && /^\/\*(?:M)?!/i.test(token.text)))) return;
    const sourceModel = selectLimitStyleForDatabase(databaseType) === "rownum" ? rownumTablePageSource(model) : model;
    if (!sourceModel || !isSingleTablePageRead(sourceModel, databaseType)) return;
    const sources = sourceModel.rowSources;
    const [source] = sources;
    if (sources.length !== 1 || source?.kind !== "table" || source.name !== table.tableName || source.qualifierParts.length > 2) return;
    const qualifier = source.metadataTarget?.schema;
    const database = source.metadataTarget?.database;
    const schemaAware = isSchemaAware(databaseType);
    const tableSchema = table.schema || (schemaAware ? undefined : table.database);
    if ((schemaAware && !tableSchema) || (qualifier && qualifier !== tableSchema) || (database && database !== (table.catalog || table.database))) return;
    if (!qualifier && schemaAware) {
      const executionSchema = connectionQueryExecutionSchema(connection, tab.database, tab.schema, true);
      // A database label or default login does not bind the owner of a bare SQL identifier.
      if (executionSchema !== tableSchema) return "refresh";
    }
    if (!qualifier && !schemaAware && tableSchema !== tab.database) return;
    return "replay";
  }

  async function reloadEvictedTab(id: string, { reexecuteOnMissing = false }: { reexecuteOnMissing?: boolean } = {}) {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab || !tab.resultEvicted) return;
    const cacheKey = tab.resultCacheKey;
    const missingSnapshot = !!cacheKey || tab.resultCacheState === "missing";
    const run = tab.resultRuns?.find((item) => item.id === tab.activeResultRunId);
    const executionId = tab.executionId;
    const viewGeneration = tab.resultViewGeneration;
    const connStore = useConnectionStore();
    const connectionId = (run?.resultExecutionTarget ?? tab.resultExecutionTarget)?.connectionId ?? tab.connectionId;
    const connectionFingerprint = () => {
      const config = connStore.getConfig(connectionId);
      return config ? connectionConfigFingerprint(config) : undefined;
    };
    const fingerprint = connectionFingerprint();
    const target = { connectionId: tab.connectionId, database: tab.database, catalog: tab.catalog, schema: tab.schema, runId: tab.activeResultRunId };
    const isCurrent = () =>
      tabs.value.find((item) => item.id === id) === tab &&
      tab.resultEvicted === true &&
      !tab.isExecuting &&
      tab.executionId === executionId &&
      tab.resultViewGeneration === viewGeneration &&
      connectionFingerprint() === fingerprint &&
      tab.resultCacheKey === cacheKey &&
      tab.connectionId === target.connectionId &&
      tab.database === target.database &&
      tab.catalog === target.catalog &&
      tab.schema === target.schema &&
      tab.activeResultRunId === target.runId;
    if (run) {
      const restored = await restoreResultRunPayload(tab, run.id, isCurrent);
      if (!isCurrent()) return;
      if (restored && resultRunHasPayload(restored)) {
        projectResultRun(tab, restored);
        return;
      }
    } else {
      const snapshot = cacheKey ? await readTabResultSnapshot(cacheKey) : undefined;
      if (!isCurrent()) return;
      if (restoreCachedResultPayload(tab, snapshot)) return;
    }
    tab.resultCacheState = "missing";
    // Activation can recover a legacy table page. Recorded cache misses, including
    // failed writes without a cache key, wait for an explicit refresh.
    if (!reexecuteOnMissing && (tab.mode !== "data" || missingSnapshot)) return;
    const source = run ? await recoverResultSql(run) : await recoverResultSql(tab);
    if (!isCurrent()) return;
    if (tab.mode === "data") {
      const lastExecutedSql = source && "lastExecutedSql" in source ? source.lastExecutedSql : undefined;
      const sql = source?.resultInputSql ?? lastExecutedSql ?? source?.resultBaseSql;
      const connection = connStore.getConfig(tab.connectionId);
      const action = sql?.trim() && connection ? dataTabSqlRestoreAction(tab, sql, connection) : undefined;
      if (!action || !connection || !sql || (action === "refresh" && !reexecuteOnMissing)) {
        if (reexecuteOnMissing) markResultSqlUnavailable(tab);
        return;
      }
      const savedTarget = source?.resultExecutionTarget ? { ...source.resultExecutionTarget } : undefined;
      const capturedProof = source?.resultReplayPlan?.targetProof;
      const table = { ...tableMetaForDataTab(tab) };
      const identity = resultReplayTargetIdentity(connection, savedTarget ?? target);
      const ownsTarget = () => {
        const currentConfig = connStore.getConfig(target.connectionId);
        const currentTable = tableMetaForDataTab(tab);
        if (tabs.value.find((item) => item.id === id) !== tab || tab.mode !== "data" || tab.connectionId !== target.connectionId || tab.database !== target.database || tab.schema !== target.schema || tab.catalog !== target.catalog) return false;
        if (currentTable?.tableName !== table?.tableName || currentTable?.database !== table?.database || currentTable?.schema !== table?.schema || currentTable?.catalog !== table?.catalog) return false;
        if (savedTarget) {
          const schema = connectionQueryExecutionSchema(currentConfig, tab.database, tab.schema, true);
          return savedTarget.connectionId === tab.connectionId && savedTarget.database === tab.database && savedTarget.catalog === tab.tableMeta?.catalog && savedTarget.schema === schema && resultReplayTargetIdentity(currentConfig, savedTarget) === identity;
        }
        return resultReplayTargetIdentity(currentConfig, target) === identity;
      };
      // An in-memory legacy page can use the binding from when its table was opened.
      // A modern result must prove the target from its actual SQL dispatch.
      const targetProven = savedTarget ? !!capturedProof && (await hashResultReplayTarget(identity)) === capturedProof : !!identity && identity === openedDataTabTargets.get(toRaw(tab));
      if (!isCurrent()) return;
      if (!targetProven || !ownsTarget()) {
        if (reexecuteOnMissing) markResultSqlUnavailable(tab);
        return;
      }
      if (action === "refresh") {
        const restored = await refreshDataTabInternal(tab.id, { restore: { ownsTarget, validatesSql: (refreshedSql) => dataTabSqlRestoreAction(tab, refreshedSql, connection) === "replay" } });
        if (!restored && tab.resultEvicted && ownsTarget()) markResultSqlUnavailable(tab);
        return;
      }
      await executeTabSql(tab.id, sql, {
        resultBaseSql: source?.resultBaseSql ?? sql,
        resultSortedSql: source?.resultSortedSql,
        dataRestoreOwnsTarget: ownsTarget,
        pagination: {
          limit: tab.resultPageLimit ?? tableOpenPageLimit(settingsStore.editorSettings.tableOpenPageSize),
          offset: tab.resultPageOffset ?? 0,
        },
      });
      return;
    }
    const sql = source?.resultInputSql;
    const executionTarget = source?.resultExecutionTarget;
    const effectiveSql = source?.resultExecutedSql;
    const plan = source?.resultReplayPlan;
    if (!source || !sql?.trim() || !executionTarget || !effectiveSql?.trim() || !hasCompleteReplayPlan(plan) || !plan.targetProof || !replayPageFitsCurrentLimit(plan)) {
      markResultSqlUnavailable(tab);
      return;
    }
    const targetIdentity = resultReplayTargetIdentity(connStore.getConfig(executionTarget.connectionId), executionTarget);
    const proof = await hashResultReplayTarget(targetIdentity);
    if (!isCurrent()) return;
    if (!targetIdentity || proof !== plan.targetProof) {
      markResultSqlUnavailable(tab);
      return;
    }
    await executeTabSql(tab.id, sql, {
      resultBaseSql: source.resultBaseSql ?? sql,
      resultSortedSql: source.resultSortedSql,
      refreshActiveResultRun: !!run,
      executionTarget,
      expectedResultExecution: { sql: effectiveSql, plan, metadataSql: source.resultReplayMetadataSql, pageSql: source.resultPageSql, countSql: source.resultCountSql, runId: run?.id, targetIdentity },
    });
  }

  async function fetchTabResultForExport(id: string, onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void, probeRowLimit = false): Promise<QueryResult | undefined> {
    const tab = tabs.value.find((t) => t.id === id);
    if (!tab?.result) return undefined;
    return fetchCapturedTabResultForExport(tab, onProgress, probeRowLimit);
  }

  function captureTabResultForExport(id: string) {
    const source = tabs.value.find((tab) => tab.id === id);
    if (!source?.result) return undefined;
    const tab: QueryTab = {
      ...source,
      result: cloneTabDraft(source.result),
      tableMeta: source.tableMeta ? cloneTabDraft(source.tableMeta) : undefined,
      queryAnalysis: source.queryAnalysis ? cloneTabDraft(source.queryAnalysis) : undefined,
    };
    const location = { ...queryResultExecutionLocation(source) };
    const settings = { ...settingsStore.editorSettings };
    const connStore = useConnectionStore();
    const config = connStore.getConfig(location.connectionId);
    const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const txnSessionId = exportTxnSessionId(source);
    const transactionEpoch = manualTransactionTargetEpoch(source);
    const capture = {
      location,
      settings,
      clientSessionId: `${tabClientSessionId(tab, "export")}:${uuid()}`,
      assertCurrent() {
        const current = connStore.getConfig(location.connectionId);
        if (!current || connectionConfigFingerprint(current) !== fingerprint) throw new Error(i18n.global.t("exportProgress.connectionChanged"));
        if (
          txnSessionId &&
          (tabs.value.find((item) => item.id === id) !== source ||
            exportTxnSessionId(source) !== txnSessionId ||
            manualTransactionTargetEpoch(source) !== transactionEpoch ||
            pendingManualTransactionFinishes.has(source) ||
            pendingSqlServerTransactionEnds.has(id) ||
            source.txnStatus === "lost" ||
            source.txnStatus === "unknown" ||
            source.txnStatus === "ending")
        )
          throw new Error(i18n.global.t("exportProgress.transactionUnavailable"));
      },
    };
    return async (onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void, control?: ExportReadControl) => {
      try {
        return await fetchCapturedTabResultForExport(tab, onProgress, false, { ...capture, control });
      } catch (error) {
        if (error instanceof SnapshotCompletionError) throw error;
        throw new SnapshotCompletionError("failed", error instanceof Error ? error.message : String(error));
      }
    };
  }

  async function fetchCapturedTabResultForExport(
    tab: QueryTab,
    onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void,
    probeRowLimit = false,
    capture?: { location: ReturnType<typeof queryResultExecutionLocation>; settings: typeof settingsStore.editorSettings; clientSessionId: string; assertCurrent: () => void; control?: ExportReadControl },
  ): Promise<QueryResult | undefined> {
    if (!tab.result) return undefined;
    const settings = capture?.settings ?? settingsStore.editorSettings;
    let unknownError: SnapshotCompletionError | undefined;
    const check = () => {
      if (unknownError) throw unknownError;
      if (capture?.control?.signal.aborted) throw new SnapshotCompletionError("cancelled", "Export cancelled");
      capture?.assertCurrent();
    };
    const read = async <T>(request: () => Promise<T>): Promise<T> => {
      check();
      try {
        return await request();
      } catch (error) {
        if (!capture) throw error;
        unknownError = new SnapshotCompletionError("unknown", error instanceof Error ? error.message : String(error));
        throw unknownError;
      }
    };
    const validateResult = (result: QueryResult) => {
      if (!capture) return;
      if (result.execution_error) {
        const error = new SnapshotCompletionError(result.error?.operationOutcome === "not_started" ? "failed" : "unknown", result.error ? translateBackendError(i18n.global.t, result.error) : String(result.rows?.[0]?.[0] ?? "Export query failed"));
        if (error.status === "unknown") unknownError = error;
        throw error;
      }
      if (result.large_value_cells?.length || result.server_message) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
    };
    const closeCapturedResources = async (closeCursor: () => Promise<void>, closeClient: () => Promise<void>) => {
      let cleanupError: unknown;
      try {
        await closeCursor();
      } catch (error) {
        cleanupError = error;
      }
      try {
        await closeClient();
      } catch (error) {
        cleanupError ??= error;
      }
      if (unknownError) throw unknownError;
      if (cleanupError) throw new SnapshotCompletionError("unknown", cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
    };
    check();

    if (tab.mode === "data") {
      const connStore = useConnectionStore();
      await connStore.ensureConnected(tab.connectionId);
      check();
      const conn = connStore.getConfig(tab.connectionId);
      const tableMeta = tableMetaForDataTab(tab);
      if (!tableMeta?.tableName) return tab.result;

      // Use the already-computed total row count as a progress estimate so the
      // export dialog shows a moving bar instead of a stuck 0 while paginating.
      const totalRows = typeof tab.resultTotalRowCount === "number" ? tab.resultTotalRowCount : null;
      const pageLimit = TABLE_DATA_EXPORT_PAGE_SIZE;
      const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
      const identifierQuote = connStore.connectionIdentifierQuote?.(tab.connectionId);
      const primaryKeys = tab.tableMeta ? tab.tableMeta.primaryKeys : tableMeta.primaryKeys;
      const sortOrder = tab.resultSortColumn && tab.resultSortDirection ? `${quoteTableDataIdentifier(effectiveDbType, tab.resultSortColumn, identifierQuote)} ${tab.resultSortDirection.toUpperCase()}` : undefined;
      const orderBy = combineDataGridOrderByInputs(tab.orderByInput, tab.structuredOrderByInput) || sortOrder;
      const queryTimeoutSecs = queryTimeoutSecsForConnection(conn, settings.globalQueryTimeoutSecs);
      const executionDatabase = tab.database;
      const rows: QueryResult["rows"] = [];
      let columns: string[] = [];
      let columnTypes: string[] | undefined;
      let executionTimeMs = 0;
      let offset = 0;
      const clientSessionId = capture?.clientSessionId ?? tabClientSessionId(tab, "export");
      const exportExecutionId = uuid();
      const useAgentCursor = usesAgentCursorForTableData(conn?.db_type, conn?.driver_profile);
      let sessionId: string | undefined;

      try {
        while (true) {
          check();
          const sql = await api.buildTableSelectSql({
            databaseType: effectiveDbType,
            driverProfile: conn?.driver_profile,
            serverVersion: conn?.database_info?.productVersion,
            identifierQuote,
            database: tableMeta.database,
            schema: tableMeta.schema,
            tableName: tableMeta.tableName,
            tableType: tableMeta.tableType,
            catalog: tableMeta.catalog,
            columns: tableMeta.columns.map((column) => column.name),
            primaryKeys,
            whereInput: tab.whereInput,
            orderBy,
            limit: pageLimit,
            offset,
          });
          const results = await read(() =>
            api.executeMulti(
              tab.connectionId,
              executionDatabase,
              sql,
              undefined,
              exportExecutionId,
              useAgentCursor
                ? {
                    maxRows: 2_147_483_647,
                    fetchSize: pageLimit,
                    pageSize: pageLimit,
                    resultSessionId: sessionId,
                    clientSessionId,
                    catalog: tableMeta.catalog,
                    timeoutSecs: queryTimeoutSecs,
                    ...(capture ? { deferLobs: false } : {}),
                  }
                : {
                    maxRows: pageLimit,
                    fetchSize: pageLimit,
                    clientSessionId,
                    catalog: tableMeta.catalog,
                    timeoutSecs: queryTimeoutSecs,
                    ...(capture ? { deferLobs: false } : {}),
                  },
            ),
          );
          const result = results[0];
          if (!result) {
            if (useAgentCursor || capture) throw new Error("Missing cursor result during table export");
            break;
          }
          const nextSessionId = result.session_id?.trim() || undefined;
          if (capture) {
            sessionId = nextSessionId ?? sessionId;
            results.forEach(validateResult);
            check();
            if (columns.length && (columns.length !== result.columns.length || columns.some((column, index) => column !== result.columns[index]))) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
            if (result.truncated || (useAgentCursor && (typeof result.has_more !== "boolean" || (result.has_more && result.rows.length === 0)))) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
            columnTypes ??= result.column_types;
          }
          if (useAgentCursor) {
            sessionId = nextSessionId ?? sessionId;
            if (conn?.db_type === "cassandra" && (result.truncated || typeof result.has_more !== "boolean")) throw new Error("Incomplete cursor result during table export");
            if (result.has_more === true && !nextSessionId) throw new Error("Result session ended before table export completed");
          }
          if (columns.length === 0) columns = result.columns;
          rows.push(...result.rows);
          executionTimeMs += result.execution_time_ms ?? 0;
          onProgress?.({ rowsExported: rows.length, totalRows });
          sessionId = nextSessionId;
          const shouldFetchNextPage = useAgentCursor ? result.has_more === true : result.rows.length >= pageLimit;
          if (!shouldFetchNextPage) break;
          offset += result.rows.length;
        }
      } finally {
        if (capture) {
          await closeCapturedResources(
            async () => {
              if (sessionId) await api.closeQuerySession(tab.connectionId, executionDatabase, sessionId, clientSessionId, tableMeta.catalog);
            },
            () => closeClientSessionId(tab.connectionId, executionDatabase, clientSessionId, tableMeta.catalog, { tabId: tab.id }, true, true),
          );
        } else {
          try {
            if (sessionId) await api.closeQuerySession(tab.connectionId, executionDatabase, sessionId, clientSessionId, tableMeta.catalog);
          } catch (error) {
            queryExecutionLog("warn", "table-export-session-close:error", { sessionId, error });
          } finally {
            await closeClientSessionId(tab.connectionId, executionDatabase, clientSessionId, tableMeta.catalog, { tabId: tab.id }, capture !== undefined);
          }
        }
      }

      return {
        columns: columns.length ? columns : tab.result.columns,
        ...(capture ? { column_types: columnTypes ?? tab.result.column_types } : {}),
        rows,
        affected_rows: 0,
        execution_time_ms: executionTimeMs,
        truncated: false,
        has_more: false,
      };
    }

    if (tab.mode !== "query") return tab.result;

    const sourceResult = probeRowLimit
      ? { ...tab.result, columns: [...tab.result.columns], column_types: tab.result.column_types ? [...tab.result.column_types] : undefined, hidden_column_indexes: tab.result.hidden_column_indexes ? [...tab.result.hidden_column_indexes] : undefined, rows: tab.result.rows.map((row) => [...row]) }
      : tab.result;
    const sourcePageOffset = tab.resultPageOffset ?? 0;
    const sourceTotalRows = tab.resultTotalRowCount;
    const sourceClientSessionId = tab.resultClientSessionId ?? tabClientSessionId(tab);
    const sourcePageLimit = tab.resultExecutedPageLimit ?? tab.resultPageLimit;
    const sourceLastPageOffset = tab.resultExecutedPageOffset ?? sourcePageOffset;
    // Native drivers also report has_more=false for SELECT ... LIMIT n: it
    // exhausts that SQL statement, not the original query. resultPageSql records
    // a rewritten SQL page; cursors execute the original query and clear their
    // session_id on exhaustion. A SQL page needs a short tail: background COUNT
    // can use another session and see a different table behind a temporary name.
    // Appended segments retain resultPageOffset=0, so inspect their last page.
    const sourceSnapshotComplete =
      sourceResult.has_more === false &&
      sourceResult.page_has_more !== true &&
      !sourceResult.truncated &&
      !sourceResult.large_value_cells?.length &&
      !sourceResult.execution_error &&
      sourcePageOffset === 0 &&
      (typeof sourceTotalRows !== "number" || sourceTotalRows <= sourceResult.rows.length) &&
      (!tab.resultPageSql || sourceResult.page_has_more === false || hasShortDataGridSqlPage({ rowCount: sourceResult.rows.length, pageOffset: sourcePageOffset, executedPageOffset: sourceLastPageOffset, executedPageLimit: sourcePageLimit }));
    const sourceHiddenNames = new Set((sourceResult.hidden_column_indexes ?? []).map((index) => sourceResult.columns[index]).filter((name): name is string => name !== undefined && sourceResult.columns.filter((column) => column === name).length === 1));
    const resultForTransfer = (result: QueryResult): QueryResult => {
      if (!probeRowLimit) return result;
      const hidden = new Set(result.hidden_column_indexes ?? []);
      result.columns.forEach((name, index) => {
        if (sourceHiddenNames.has(name)) hidden.add(index);
      });
      if (hidden.size === 0) return result;
      const indexes = result.columns.map((_, index) => index).filter((index) => !hidden.has(index));
      const indexMap = new Map(indexes.map((index, ordinal) => [index, ordinal]));
      return {
        ...result,
        columns: indexes.map((index) => result.columns[index]!),
        column_types: result.column_types ? indexes.map((index) => result.column_types?.[index] ?? "") : undefined,
        column_sortables: result.column_sortables ? indexes.map((index) => result.column_sortables?.[index] ?? true) : undefined,
        rows: result.rows.map((row) => indexes.map((index) => row[index])),
        spatial_values: result.spatial_values?.map((row) => indexes.map((index) => row[index] ?? null)),
        spatial_columns: result.spatial_columns?.filter((column) => indexMap.has(column.column_index)).map((column) => ({ ...column, column_index: indexMap.get(column.column_index)! })),
        neo4j_node_cells: result.neo4j_node_cells?.filter((cell) => indexMap.has(cell.column_index)).map((cell) => ({ ...cell, column_index: indexMap.get(cell.column_index)! })),
        hidden_column_indexes: undefined,
      };
    };
    const cachedResultForExport = (): QueryResult => {
      // A last page (has_more=false) is not a complete result. Nor is a LOB
      // preview safe to write as if it were the underlying value.
      if ((probeRowLimit || capture) && !sourceSnapshotComplete) {
        throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
      }
      return resultForTransfer(sourceResult);
    };
    // Reuse a result explicitly known to be complete. Re-executing it on the
    // export session can lose temporary tables, session settings or uncommitted
    // values, and would no longer transfer the snapshot shown to the user.
    if ((probeRowLimit || capture) && sourceSnapshotComplete) return resultForTransfer(sourceResult);
    // A separate execution cannot see this transaction's uncommitted values.
    // Keep its writes and cursor untouched; only a fully loaded snapshot is
    // safe to transfer without re-entering the manual transaction protocol.
    // An Agent timeout cancels every cursor on its client session. Do not
    // borrow that session while the grid still owns a live cursor either.
    if (probeRowLimit && ((tab.autoCommit === false && tab.txnSessionId) || tab.resultSessionId || sourceResult.session_id)) throw new Error(i18n.global.t("grid.exportDatabaseLoadComplete"));
    const recoveredSql = await recoverResultSql(tab);
    if (!recoveredSql) throw new Error(t("grid.originalQueryUnavailable"));
    check();
    const sql = queryResultExecutionSql(recoveredSql);
    const baseSql = queryResultBaseSql(recoveredSql);
    if (!sql.trim()) return cachedResultForExport();

    const location = capture?.location ?? queryResultExecutionLocation(tab);
    const connStore = useConnectionStore();
    await connStore.ensureConnected(location.connectionId);
    check();
    const conn = connStore.getConfig(location.connectionId);
    const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
    const executableSql = effectiveDbType === "mysql" ? stripMysqlClientDisplayCommand(sql) : sql;
    if (probeRowLimit && effectiveDbType !== "mongodb") {
      const assessment = classifySqlRisk(executableSql, { dialect: effectiveDbType });
      const statement = assessment.statements[0];
      // CALL and DML RETURNING/OUTPUT may return rows, but exporting them must
      // never repeat their source-side mutations just to obtain those rows.
      if (assessment.risk !== "read" || assessment.statements.length !== 1 || (statement?.firstKeyword !== "select" && statement?.firstKeyword !== "with")) return cachedResultForExport();
    }
    const executionDatabase = location.database;
    // main 引入全局查询超时：queryTimeoutSecsForConnection 现需传入全局默认值；
    // settingsStore 取 defineStore 顶层声明的实例（本函数无局部覆盖）。
    const queryTimeoutSecs = queryTimeoutSecsForConnection(conn, settings.globalQueryTimeoutSecs);
    const useAgentCursor = usesAgentCursorForQuery(conn?.db_type, conn?.driver_profile);
    const queryBaseSql = effectiveDbType === "mysql" ? stripMysqlClientDisplayCommand(baseSql) : baseSql;
    const exportSettings = settings;
    // Database transfers read one extra row to distinguish a complete result at
    // the limit from a partial export, without relying on a cached COUNT.
    const exportRowLimit = exportSettings.exportRowLimitEnabled ? exportSettings.exportRowLimit + (probeRowLimit ? 1 : 0) : Number.POSITIVE_INFINITY;

    if (effectiveDbType === "mongodb") {
      let mongoCommand;
      let exportDatabase = location.database;
      try {
        mongoCommand = await api.mongoParseShellCommand(sql);
      } catch {
        throw new Error(QUERY_RESULT_EXPORT_UNSUPPORTED_ERROR);
      }
      if (mongoCommand.kind === "inDatabase") {
        // `db.getSiblingDB("x").c.find()` exports against the wrapped database.
        exportDatabase = mongoCommand.database;
        mongoCommand = mongoCommand.command;
      }
      if (mongoCommand.kind !== "find") throw new Error(QUERY_RESULT_EXPORT_UNSUPPORTED_ERROR);

      const pageLimit = Math.max(1, Math.trunc(exportSettings.exportBatchSize));
      const documents: unknown[] = [];
      let copyDocuments: unknown[] | undefined = [];
      let pageOffset = 0;
      let totalRows = typeof tab.resultTotalRowCount === "number" ? Math.min(tab.resultTotalRowCount, exportRowLimit) : null;
      const exportStartedAt = performance.now();
      const exportExecutionId = uuid();
      // Pagination planning parses `db.<collection>.find(...)` directly; strip a
      // `db.getSiblingDB("x")` wrapper the same way the execution loop does.
      const exportSiblingPrefix = splitSiblingDbPrefix(sql);
      const exportPaginationSource = exportSiblingPrefix ? `db${exportSiblingPrefix.rest}` : sql;

      while (documents.length < exportRowLimit) {
        const remaining = exportRowLimit - documents.length;
        const plan = planMongoFindPagination(exportPaginationSource, mongoCommand, pageOffset, Math.min(pageLimit, remaining));
        if (!plan) throw new Error(QUERY_RESULT_EXPORT_UNSUPPORTED_ERROR);
        if (plan.requestLimit === 0) break;

        const result = await read(() => api.mongoFindDocuments(location.connectionId, exportDatabase, mongoCommand.collection, plan.requestSkip, plan.requestLimit, mongoCommand.filter, mongoCommand.projection, mongoCommand.sort, mongoCommand.collation, exportExecutionId));
        check();
        const pageDocuments = result.documents.slice(0, plan.requestLimit);
        documents.push(...pageDocuments);

        if (copyDocuments) {
          if (result.extended_documents?.length === result.documents.length) {
            copyDocuments.push(...result.extended_documents.slice(0, pageDocuments.length));
          } else {
            copyDocuments = undefined;
          }
        }

        if (result.total_is_exact !== false) {
          totalRows = Math.min(mongoFindLogicalTotal(result.total, plan), exportRowLimit);
        }
        onProgress?.({ rowsExported: documents.length, totalRows });

        pageOffset += pageDocuments.length;
        const reachedLogicalLimit = plan.logicalLimit !== undefined && pageOffset >= plan.logicalLimit;
        const reachedExactTotal = result.total_is_exact !== false && pageOffset >= mongoFindLogicalTotal(result.total, plan);
        if (pageDocuments.length === 0 || pageDocuments.length < plan.requestLimit || reachedLogicalLimit || reachedExactTotal) break;
      }

      // Full exports return source rows (CSV/SQL text), not the live grid's
      // BSON-faithful cell encoding.
      const result = mongoDocumentsToQueryResult(documents, performance.now() - exportStartedAt, totalRows ?? documents.length, copyDocuments, totalRows !== null, { documentGridValues: false });
      if (result.columns.length === 0) {
        result.columns = sourceResult.columns;
        result.column_types = sourceResult.column_types;
      }
      result.affected_rows = documents.length;
      result.truncated = false;
      result.has_more = false;
      return resultForTransfer(result);
    }

    const agentExportMaxRows = Math.min(exportRowLimit, 2_147_483_647);
    // Use the already-computed total row count as a progress estimate so the
    // export dialog shows a moving bar instead of a stuck 0 while paginating.
    const totalRows = typeof tab.resultTotalRowCount === "number" ? Math.min(tab.resultTotalRowCount, exportRowLimit) : null;
    const pageLimit = Math.max(tab.resultPageLimit ?? 0, TABLE_DATA_EXPORT_PAGE_SIZE);
    const rows: QueryResult["rows"] = [];
    let columns: string[] = [];
    let columnTypes: string[] = [];
    let executionTimeMs = 0;
    let offset = 0;
    let sessionId: string | undefined;
    // A database transfer must retain session-local tables and settings. The
    // file-export path owns a separate client session; this path borrows the
    // source session and must not close it when exporting finishes.
    const clientSessionId = probeRowLimit ? sourceClientSessionId : (capture?.clientSessionId ?? tabClientSessionId(tab, "export"));
    const exportExecutionId = uuid();

    let incomplete = false;
    try {
      while (rows.length < exportRowLimit) {
        check();
        const remaining = exportRowLimit - rows.length;
        const effectivePageLimit = Math.min(pageLimit, remaining);
        const plan = await api.prepareQueryPaginationExecutionPlan({
          sql: executableSql,
          queryBaseSql,
          databaseType: effectiveDbType,
          pagination: { limit: effectivePageLimit, offset, sessionId },
          useAgentCursor,
          firstPageUsesActualSql: true,
          executionHint: effectiveDbType === "gaussdb" ? gaussdbCountQueryDopHint(conn) : undefined,
          ...(conn?.database_info?.productVersion ? { serverVersion: conn.database_info.productVersion } : {}),
          ...(conn?.database_info?.serverComment ? { serverComment: conn.database_info.serverComment } : {}),
        });
        if ((probeRowLimit || capture) && plan.paginationError) throw new Error(plan.paginationError);
        if (typeof plan.pageLimit !== "number" || typeof plan.pageOffset !== "number") return cachedResultForExport();
        const executionOptions = plan.useAgentResultSession
          ? {
              maxRows: agentExportMaxRows,
              fetchSize: plan.pageLimit,
              pageSize: plan.pageLimit,
              resultSessionId: sessionId,
              clientSessionId,
              catalog: location.catalog,
              timeoutSecs: queryTimeoutSecs,
              ...(capture ? { deferLobs: false } : {}),
            }
          : { maxRows: plan.pageLimit, fetchSize: plan.pageLimit, clientSessionId, catalog: location.catalog, timeoutSecs: queryTimeoutSecs, ...(capture ? { deferLobs: false } : {}) };
        const results = await read(() => api.executeMulti(location.connectionId, executionDatabase, plan.sqlToExecute, location.schema, exportExecutionId, executionOptions));
        if (!results[0]) {
          if (probeRowLimit || capture) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
          break;
        }
        const result = stripPaginationRowNumber(results[0], plan.paginationRowNumberColumn);
        // Capture ownership before validating the page. A first page with a
        // preview/error still owns a new cursor that must be closed without
        // closing the borrowed source client session.
        const nextSessionId = result.session_id?.trim() || sessionId;
        sessionId = nextSessionId;
        results.forEach(validateResult);
        check();
        if (probeRowLimit && (result.execution_error || result.server_message || result.large_value_cells?.length)) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
        if ((probeRowLimit || capture) && columns.length > 0 && (result.columns.length !== columns.length || result.columns.some((column, index) => column !== columns[index]))) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
        if ((probeRowLimit || capture) && columnTypes.length > 0 && result.column_types?.length && (columnTypes.length !== result.column_types.length || result.column_types.some((type, index) => type !== columnTypes[index]))) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
        if ((probeRowLimit || capture) && plan.useAgentResultSession && (typeof result.has_more !== "boolean" || (result.has_more && (!nextSessionId || result.rows.length === 0)))) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
        if ((probeRowLimit || capture) && result.has_more && result.rows.length === 0) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
        // `has_more` only describes the current page. It is expected to be true
        // for every page except the last one, so it must not be accumulated as
        // an incomplete-export marker.
        incomplete = incomplete || result.truncated === true;
        if (columns.length === 0) columns = result.columns;
        if (columnTypes.length === 0 && result.column_types?.length) columnTypes = result.column_types;
        rows.push(...result.rows);
        executionTimeMs += result.execution_time_ms ?? 0;
        onProgress?.({ rowsExported: rows.length, totalRows });
        const shouldFetchNextPage = plan.useAgentResultSession ? result.has_more === true : result.rows.length >= plan.pageLimit || (probeRowLimit && result.has_more === true);
        if (!shouldFetchNextPage || rows.length >= exportRowLimit) break;
        offset += result.rows.length;
      }
    } finally {
      if (capture) {
        await closeCapturedResources(
          async () => {
            if (sessionId) await api.closeQuerySession(location.connectionId, location.database, sessionId, clientSessionId, location.catalog);
          },
          () => closeClientSessionId(location.connectionId, location.database, clientSessionId, location.catalog, { tabId: tab.id }, true, true),
        );
      } else {
        try {
          if (sessionId) await api.closeQuerySession(location.connectionId, location.database, sessionId, clientSessionId, location.catalog);
        } catch (error) {
          queryExecutionLog("warn", "query-export-session-close:error", { sessionId, error });
        } finally {
          if (!probeRowLimit) {
            const closing = closeClientSessionId(location.connectionId, location.database, clientSessionId, location.catalog, { tabId: tab.id }, capture !== undefined);
            if (capture) await closing;
          }
        }
      }
    }

    if (capture && incomplete) throw new Error(i18n.global.t("grid.exportDatabaseIncomplete"));
    return resultForTransfer({
      columns: columns.length ? columns : sourceResult.columns,
      column_types: columnTypes.length ? columnTypes : sourceResult.column_types,
      rows,
      affected_rows: 0,
      execution_time_ms: executionTimeMs,
      truncated: probeRowLimit && (incomplete || (exportSettings.exportRowLimitEnabled && rows.length > exportSettings.exportRowLimit)),
      has_more: probeRowLimit && (incomplete || (exportSettings.exportRowLimitEnabled && rows.length > exportSettings.exportRowLimit)),
    });
  }

  function captureQueryResultExportRequest(id: string, queued = false) {
    const source = tabs.value.find((t) => t.id === id);
    if (!source?.result || source.mode !== "query") return undefined;
    const tab = source;
    const sourceResult = source.result;
    const sqlSource = {
      result: sourceResult,
      resultSqlRecovery: tab.resultSqlRecovery,
      resultBaseSql: tab.resultBaseSql,
      resultSortedSql: tab.resultSortedSql,
      lastExecutedSql: tab.lastExecutedSql,
      sql: tab.sql,
    };
    if (!sqlSource.resultSqlRecovery && !queryResultExecutionSql(sqlSource).trim()) return undefined;

    const location = queryResultExecutionLocation(tab);
    const connStore = useConnectionStore();
    const originalConfig = connStore.getConfig(location.connectionId);
    const fingerprint = originalConfig ? connectionConfigFingerprint(originalConfig) : undefined;
    const settings = { ...useSettingsStore().editorSettings };
    const resultStatementIndex = sourceResult.statement_index;
    const sourceStatement = sourceResult.sourceStatement;
    const truncated = sourceResult.truncated;
    const sourceTotalRows = tab.resultTotalRowCount;
    const exportClientSessionPrefix = tabClientSessionId(tab, "export");
    const sourceClientSessionId = tab.resultClientSessionId ?? tabClientSessionId(tab);
    const txnSessionId = exportTxnSessionId(tab);
    const mismatchedTransactionTarget = txnSessionId !== undefined && !matchesManualTransactionTarget(tab, location, originalConfig);
    const transactionEpoch = manualTransactionTargetEpoch(tab);
    const hasUniqueInsertTarget = tab.tableMeta !== undefined && tab.queryAnalysis?.multiSource !== true && (tab.queryAnalysis?.sources?.length ?? 1) === 1 && (tab.queryWriteTargets?.length ?? 1) <= 1;

    function assertSourceAvailable() {
      const config = connStore.getConfig(location.connectionId);
      if (!config || fingerprint !== connectionConfigFingerprint(config)) throw new Error(i18n.global.t("exportProgress.connectionChanged"));
      if (
        txnSessionId &&
        (tabs.value.find((item) => item.id === id) !== tab ||
          exportTxnSessionId(tab) !== txnSessionId ||
          manualTransactionTargetEpoch(tab) !== transactionEpoch ||
          pendingManualTransactionFinishes.has(tab) ||
          pendingSqlServerTransactionEnds.has(id) ||
          tab.txnStatus === "lost" ||
          tab.txnStatus === "unknown" ||
          tab.txnStatus === "ending")
      )
        throw new Error(i18n.global.t("exportProgress.transactionUnavailable"));
    }

    return async (options: BuildQueryResultExportRequestOptions) => {
      if (mismatchedTransactionTarget) throw new Error(t("exportProgress.transactionUnavailable"));
      const recovered = await recoverResultSql(sqlSource);
      if (!recovered) throw new Error(t("grid.originalQueryUnavailable"));
      const sql = queryResultExecutionSql(recovered);
      if (!sql.trim()) return undefined;
      const baseSql = queryResultBaseSql(recovered);
      const batchSql = recovered.resultBaseSql ?? recovered.lastExecutedSql ?? recovered.sql;
      if (queued || sqlSource.resultSqlRecovery) assertSourceAvailable();
      await connStore.ensureConnected(location.connectionId);
      if (queued) assertSourceAvailable();
      const conn = connStore.getConfig(location.connectionId);
      const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
      if (!effectiveDbType) return undefined;
      if (effectiveDbType === "mongodb") return undefined;
      const useAgentCursor = usesAgentCursorForQuery(conn?.db_type, conn?.driver_profile);
      const executableSql = effectiveDbType === "mysql" ? stripMysqlClientDisplayCommand(sql) : sql;
      const queryBaseSql = effectiveDbType === "mysql" ? stripMysqlClientDisplayCommand(baseSql) : baseSql;
      // The export runs on its own session, so replay earlier statements of the batch: PostgreSQL
      // temp tables, MySQL user variables (#13111). The backend keeps only side-effect-free ones.
      const replaysBatchSetup = effectiveDbType === "postgres" || effectiveDbType === "mysql";
      const batchStatements = replaysBatchSetup && truncated === true && Number.isInteger(resultStatementIndex) && resultStatementIndex! > 0 ? splitSqlStatementRanges(batchSql, effectiveDbType) : [];
      const setupSql = batchStatements[resultStatementIndex!]?.sql === sourceStatement ? batchStatements.slice(0, resultStatementIndex).map((statement) => statement.sql) : undefined;
      const rowLimit = settings.exportRowLimitEnabled ? settings.exportRowLimit : null;
      const totalRows = typeof sourceTotalRows === "number" ? (rowLimit === null ? sourceTotalRows : Math.min(sourceTotalRows, rowLimit)) : null;
      const clientSessionId = `${exportClientSessionPrefix}:${options.exportId}`;

      return {
        exportId: options.exportId,
        connectionId: location.connectionId,
        database: location.database,
        schema: location.schema,
        catalog: location.catalog,
        sql: executableSql,
        queryBaseSql,
        setupSql,
        databaseType: effectiveDbType,
        useAgentCursor,
        filePath: options.filePath,
        format: options.format,
        ...(options.format === "sql" && options.insertMode ? { insertMode: options.insertMode } : {}),
        includeSqlSheet: options.format === "xlsx" && options.includeSqlSheet === true,
        pageSize: settings.exportBatchSize,
        rowLimit,
        totalRows,
        timeoutSecs: queryTimeoutSecsForConnection(conn, settings.globalQueryTimeoutSecs),
        keysetOptimizationEnabled: settings.queryExportKeysetOptimizationEnabled,
        csvWithoutBom: settings.csvWithoutBom,
        csvQuoteMode: settings.csvQuoteMode,
        clientSessionId,
        ...(conn?.db_type === "mysql" && effectiveDbType === "mysql" && !useAgentCursor && !txnSessionId ? { sourceClientSessionId } : {}),
        txnSessionId,
        nullLiteral: options.format === "csv" ? queryResultCsvNullLiteral() : csvNullLiteralForMode(settings.csvNullMode),
        executionId: uuid(),
        exportTableName: options.format === "sql" && hasUniqueInsertTarget ? options.exportTableName : undefined,
        exportSchema: options.format === "sql" && hasUniqueInsertTarget && options.exportTableName ? options.exportSchema : undefined,
        exportColumnTypes: options.exportColumnTypes,
        exportColumnExtras: options.exportColumnExtras,
        numericColumnRightAlign: settings.numericColumnRightAlign,
        identifierQuote: connStore.connectionIdentifierQuote(location.connectionId),
      };
    };
  }

  async function buildQueryResultExportRequest(id: string, options: BuildQueryResultExportRequestOptions) {
    return captureQueryResultExportRequest(id)?.(options);
  }

  async function exportQuerySqlDirect(id: string, sql: string, format: "csv" | "xlsx" | "txt", filePath: string, columnComments?: (string | null)[]) {
    const source = tabs.value.find((item) => item.id === id);
    if (!source || source.mode !== "query" || !sql.trim()) return;
    const tab = source;

    const connStore = useConnectionStore();
    const conn = connStore.getConfig(tab.connectionId);
    const fingerprint = conn ? connectionConfigFingerprint(conn) : undefined;
    const settings = { ...useSettingsStore().editorSettings };
    const effectiveDbType = effectiveDatabaseTypeForConnection(conn);
    if (!effectiveDbType) return;

    const exportId = uuid();
    const executableSql = effectiveDbType === "mysql" ? stripMysqlClientDisplayCommand(sql) : sql;
    const request: api.QueryResultExportRequest = {
      exportId,
      connectionId: tab.connectionId,
      database: tab.database,
      schema: queryExecutionSchemaForTab(tab),
      sql: executableSql,
      queryBaseSql: executableSql,
      databaseType: effectiveDbType,
      useAgentCursor: usesAgentCursorForQuery(conn?.db_type, conn?.driver_profile),
      filePath,
      format,
      pageSize: settings.exportBatchSize,
      rowLimit: settings.exportRowLimitEnabled ? settings.exportRowLimit : null,
      totalRows: null,
      timeoutSecs: queryTimeoutSecsForConnection(conn, settingsStore.editorSettings.globalQueryTimeoutSecs),
      keysetOptimizationEnabled: settings.queryExportKeysetOptimizationEnabled,
      csvWithoutBom: settings.csvWithoutBom,
      csvQuoteMode: settings.csvQuoteMode,
      clientSessionId: `${tabClientSessionId(tab, "export")}:${exportId}`,
      txnSessionId: exportTxnSessionId(tab),
      nullLiteral: format === "csv" ? queryResultCsvNullLiteral() : csvNullLiteralForMode(settings.csvNullMode),
      executionId: uuid(),
      numericColumnRightAlign: settings.numericColumnRightAlign,
      columnComments: columnComments ? [...columnComments] : undefined,
      identifierQuote: connStore.connectionIdentifierQuote(tab.connectionId),
    };

    const transactionEpoch = manualTransactionTargetEpoch(tab);
    const mode = getDefaultExportExecutionMode();

    function assertQueuedSourceAvailable() {
      if (mode !== "queued") return;
      const currentConfig = connStore.getConfig(request.connectionId);
      if (!currentConfig || connectionConfigFingerprint(currentConfig) !== fingerprint) throw new Error(i18n.global.t("exportProgress.connectionChanged"));
      if (
        request.txnSessionId &&
        (tabs.value.find((item) => item.id === id) !== tab ||
          exportTxnSessionId(tab) !== request.txnSessionId ||
          manualTransactionTargetEpoch(tab) !== transactionEpoch ||
          pendingManualTransactionFinishes.has(tab) ||
          pendingSqlServerTransactionEnds.has(id) ||
          tab.txnStatus === "lost" ||
          tab.txnStatus === "unknown" ||
          tab.txnStatus === "ending")
      )
        throw new Error(i18n.global.t("exportProgress.transactionUnavailable"));
    }

    const startExport = async (onProgress: (progress: api.TableExportProgress) => void) => {
      try {
        return await (isTauriRuntime() ? api.startQueryResultExport(request, onProgress, true) : api.startQueryResultExport(request, onProgress));
      } catch (error) {
        if (request.txnSessionId && isManualTransactionSessionExpired(error)) {
          noteExpiredManualTransaction(request.txnSessionId, error);
          throw new Error(i18n.global.t("exportProgress.transactionUnavailable"));
        }
        throw error;
      }
    };

    const tracker = useExportTracker();
    if (!isTauriRuntime()) await connStore.ensureConnected(request.connectionId);
    const task = tracker.addTask("Query Result", format, filePath, request.exportId);
    if (isTauriRuntime()) {
      tracker.submitExportTask(task, mode, async () => {
        let invoked = false;
        let terminal = false;
        let cancelled = false;
        tracker.registerTaskCancelHandler(request.exportId, async () => {
          cancelled = true;
          task.status = "Cancelling";
          if (invoked) await api.cancelQueryResultExport(request.exportId, request.executionId);
        });
        try {
          assertQueuedSourceAvailable();
          await connStore.ensureConnected(request.connectionId);
          assertQueuedSourceAvailable();
          if (cancelled) {
            tracker.updateTableExportTask(request.exportId, { exportId: request.exportId, tableName: "Query Result", rowsExported: 0, totalRows: null, status: "Cancelled" });
            return "settled";
          }
          invoked = true;
          const result = await startExport((progress) => {
            terminal ||= progress.status === "Done" || progress.status === "Error" || progress.status === "Cancelled";
            tracker.updateTableExportTask(request.exportId, progress);
          });
          terminal ||= result.status === "Done" || result.status === "Error" || result.status === "Cancelled";
          tracker.updateTableExportTask(request.exportId, result);
          return terminal ? "settled" : "unknown";
        } catch (error) {
          task.errorMessage = error instanceof Error ? error.message : String(error);
          if (error instanceof SnapshotCompletionError && error.status === "failed") invoked = false;
          if (!invoked || terminal) {
            if (!terminal) tracker.updateTableExportTask(request.exportId, { exportId: request.exportId, tableName: "Query Result", rowsExported: 0, totalRows: null, status: "Error", errorMessage: task.errorMessage });
            return "settled";
          }
          return "unknown";
        } finally {
          if (!invoked || terminal) tracker.unregisterTaskCancelHandler(request.exportId);
        }
      });
      return;
    }

    tracker.registerTaskCancelHandler(request.exportId, () => api.cancelQueryResultExport(request.exportId, request.executionId));

    void (async () => {
      try {
        await startExport((progress) => tracker.updateTableExportTask(request.exportId, progress));
      } catch (error: any) {
        const task = tracker.tasks.value.find((item) => item.exportId === request.exportId);
        if (task) {
          task.status = "Error";
          task.errorMessage = error?.message || String(error);
        }
      } finally {
        tracker.unregisterTaskCancelHandler(request.exportId);
      }
    })();
  }

  return {
    tabs,
    activeTabId,
    groups,
    focusedGroupId,
    orientation,
    sizes,
    isOpenTabsLoaded,
    recentTabIds,
    initOpenTabs,
    prepareDetachedTab,
    reserveTabWindowTransfer,
    isTabWindowTransferPending,
    receiveTabWindowTransfer,
    receiveDetachedTabHandoff,
    recoverLostDetachedTab,
    waitForTabWindowTransactionReports,
    adoptDetachedTab,
    removeTabAfterDetachedReady,
    flushDetachedTabPersistence,
    showCloseConfirm,
    pendingCloseTabId,
    closeConfirmContext,
    closeConfirmDirtyTabIds,
    hasDirtyTabs,
    hasUnsavedWindowTabs,
    isTabUnsavedForWindowClose,
    dirtyTabIds,
    requiresAppCloseDraftPersist,
    isConfirmingAppClose,
    createTab,
    openObjectSourceTab,
    openObjectSourceTabPending,
    revealPendingPackageMember,
    setObjectSourceSaveStage,
    setObjectSourceCompileErrors,
    revealEditorPosition,
    retryObjectSourceTab,
    refreshObjectSourceTab,
    loadDdlViewerTab,
    retryDdlViewerTab,
    showExecutedQueryResults,
    focusGroup,
    activateTab,
    activateTabInGroup,
    splitTabRight,
    splitTabDown,
    setOrientation,
    moveTabToGroup,
    unsplitTab,
    switchTab,
    requestGridRevealColumn,
    revealColumnInDataGrid,
    closeTab,
    hasRoutineWorkspaces,
    captureRoutineWorkspaceClose,
    settleRoutineWorkspaceClose,
    forceClosePendingTab,
    forceCloseAllPendingTabs,
    cancelClosePendingTab,
    flushPendingPersist,
    importTransferredTab,
    importTransferredTabs,
    detachTabForTransfer,
    detachTabPreservingNewerDraft,
    persistTypeManagementDraft,
    saveAndClosePendingTab,
    suspendCloseConfirm,
    stageWorkspaceDraftDiscard,
    resumeCloseConfirm,
    completePendingCloseAfterSaveAll,
    isTabDirty,
    markTabClean,
    recordTabSavedSql,
    applyExternalSqlFileSnapshot,
    markExternalSqlFileSaved,
    updateExternalSqlFileVersion,
    ignoreExternalSqlFileVersion,
    acknowledgeExternalSqlFileMissing,
    relocateExternalSqlFilePath,
    relocateExternalSqlFolderPath,
    markExternalSqlFileMissingForPath,
    markExternalSqlFolderMissingForPath,
    discardTabChanges,
    requestAppCloseConfirmation,
    requestWindowCloseConfirmation,
    closeOtherTabs,
    closeOtherTabsInGroup,
    closeAllTabsInGroup,
    closeTabsByIds,
    closeRightTabs,
    closeOtherRegularTabs,
    closeRegularTabs,
    closeOtherFixedTabs,
    closeFixedTabs,
    closeAllTabs,
    duplicateTab,
    closedTabsHistory,
    canReopenClosedTab,
    reopenClosedTabEntry,
    reopenClosedTab,
    clearClosedTabsHistory,
    closeConnectionTabs,
    closeDatabaseTabs,
    closeDroppedTableObjectTabs,
    refreshDataTab,
    refreshDataTabsForTable,
    releaseConnectionTabs,
    releaseDatabaseTabs,
    detachConnectionTabsForDelete,
    rebindDetachedTabs,
    staleConnectionDataTabMetadata,
    isDatabaseOpen,
    openDatabaseKeys,
    rollbackConnectionTransactions,
    rollbackDatabaseTransactions,
    settleConnectionTransactions,
    settleWorkspaceTransactions,
    canReleaseWorkspaceSessions,
    finishWorkspaceClose,
    hasPendingWorkspaceTransaction,
    hasUnsettledConnectionTransactions,
    updateSql,
    updateEditorBookmarks,
    updateEditorFolds,
    revealBookmark,
    updateDataGridLocalColumnFilters,
    updateDataGridHiddenColumnKeys,
    updateEditorViewport,
    updateTabUiState,
    updateTabPageUiState,
    updateTabPageResult,
    updateEditorSelection,
    flushEditorState,
    updateObjectBrowserViewport,
    updateObjectBrowserSearch,
    updateObjectBrowserFilter,
    updateDatabaseSearchState,
    updateNacosConfigEditorViewport,
    setMongoQueryLanguage,
    setAutoCommit,
    markManualTransactionDirty,
    commitTransaction,
    rollbackTransaction,
    isManualTransactionFinishing,
    ensureManualTransactionSession,
    ensureActiveResultManualTransactionSession,
    pendingManualTransactionStart,
    renameTab,
    setTabTitleSuffix,
    openDatabaseBrowser,
    openDatabaseSearch,
    openDriverProfileWorkspace,
    openObjectBrowser,
    openObjectProperties,
    openMongoGridFs,
    openMongoBucket,
    openUserAdmin,
    openXuguUserAdmin,
    openProcessList,
    openSqlServerActivityTrace,
    openPlDebugTab,
    openRoutineExecution,
    noteDiscardedRoutineTransaction,
    openMysqlDashboard,
    openPostgresDashboard,
    openXuguDashboard,
    openNacosDashboard,
    openSolrAdmin,
    openDamengUsers,
    openDamengRoles,
    openDamengJobAdmin,
    openDatabaseJobAdmin,
    openMqAdmin,
    openMqttAdmin,
    openNacosAdmin,
    openPluginWorkbench,
    setPluginWorkbenchTabTitle,
    getPluginWorkbenchTabTitle,
    pluginWorkbenchTitles,
    localizePluginTabTitles,
    openPluginFilesystem,
    reconnectRestoredPluginTabs,
    openPluginConnection,
    clearNacosNavigationTarget,
    openTableStructure,
    linkSavedSql,
    linkExternalSqlPath,
    openExternalSqlFile,
    openSavedSql,
    openDefaultQuery,
    flushDefaultQueries,
    hydrateSavedSqlTabs,
    saveAndSyncSavedSqlExecutionTarget,
    togglePinnedTab,
    reorderTab,
    createExecutionTargetGuard,
    updateDatabase,
    syncTabsDatabaseForConnectionEdit,
    updateCatalog,
    updateSchema,
    updateConnection,
    setTableMeta,
    clearInvalidDataTabSort,
    invalidateTableStructure,
    tableStructureRefreshVersion,
    setObjectSource,
    getObjectSourceIdentitySnapshot,
    oracleTriggerSourceState,
    revealOracleTriggerSourceError,
    acceptOracleTriggerDiagnosticResult,
    runOracleTriggerSourceAction,
    setExecuting,
    setExecutingWithId,
    setErrorResult,
    invalidateResultEstimateForPayload,
    toggleResultAutoSave,
    setActiveResultRun,
    toggleResultRunPinned,
    renameResultRun,
    unpinAllResultRuns,
    closeOtherResultRuns,
    closeResultRunsToLeft,
    closeResultRunsToRight,
    removeResultRun,
    closeQueryResult,
    clearQueryResults,
    setActiveResultIndex,
    resolveResultMetadataForBatch,
    waitForQueryDisplayMetadata,
    captureResultLegacyValuesForExport,
    executeCurrentTab,
    executeCurrentSql,
    executeTabSql,
    needsManualCursorRefresh,
    dismissBatchSqlRecovery,
    resumeBatchSql,
    activeResultExecutionTarget,
    getExecutionTab,
    createMultiDbExecutionWorker,
    captureMultiDbExecutionWorkerResult,
    removeMultiDbExecutionWorker,
    cancelMultiDbExecutionScope,
    sortTabResultLocally,
    explainTabSql,
    cancelTabExecution,
    cancelTabExplain,
    reloadEvictedTab,
    ensureDisplayedResultSql,
    exportResultArchive,
    importResultArchive,
    fetchTabResultForExport,
    captureTabResultForExport,
    countTabResultRows,
    buildQueryResultExportRequest,
    captureQueryResultExportRequest,
    noteExpiredManualTransaction,
    exportQuerySqlDirect,
    applyQueryMetadataPatch,
    getResourceLifecycleDiagnostics: () => resourceLifecycleDiagnostics(tabs.value),
    notifyConnectionMayBeLost,
  };
});
