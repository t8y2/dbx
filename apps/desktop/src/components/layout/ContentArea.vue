<script setup lang="ts">
import { computed, inject, ref, shallowRef, defineAsyncComponent, watch, nextTick, onMounted, onUnmounted } from "vue";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { appendDebugLog, isDebugLoggingEnabled } from "@/lib/backend/debugLog";
import { canReloadUnavailableDataTab, restoredDataTabReloadFilters } from "@/lib/table/tableDataRefresh";
import { defaultViewForResult } from "@/lib/query/queryResultDefaultView";
import { markQueryResultRowsRaw } from "@/lib/query/results/resultPayload";
import { projectNeo4jNodeResult } from "@/lib/neo4j/neo4jNodeResult";
import { useNeo4jNodeTableResult } from "@/composables/useNeo4jNodeTableResult";
import type { DataGridExportSheet } from "@/composables/useDataGridExport";
import { extractGraphCells, graphPropertyFromUpdateResult, type GraphEdge, type GraphNode, type GraphProperty, type GraphResult } from "@/lib/graph/graphResult";
import { graphAdapterForDatabase } from "@/lib/graph/graphAdapters";
import { queryResultMessages } from "@/lib/query/queryResultMessages";
import { isQueryExecutionErrorResult } from "@/lib/query/queryResultError";
import { currentCompilerReport, hasFocusableQueryResult, hasQueryOutput as tabHasQueryOutput } from "@/lib/query/queryOutput";
import { firstCompilerErrorPosition, visibleQueryMessages } from "@/lib/query/routineCompilation";
import { canCompareQueryTab } from "@/lib/query/queryTabComparison";
import { isBatchResultIncomplete } from "@/lib/query/queryPaginationResult";
import { batchResultInsertRequest } from "@/lib/query/queryResultBatchInsert";
import { batchSqlRecoveryState, type BatchSqlRecoveryAction } from "@/lib/query/batchSqlRecovery";
import type { CSSProperties } from "vue";
import { hexToRgba } from "@/lib/common/color";
import { useI18n } from "vue-i18n";
import { provideTabUiState } from "@/lib/tabs/tabUiState";
import { shouldPinResultRunOnClick } from "@/lib/tabs/resultRunPin";
import {
  Check,
  ChevronsDown,
  CheckSquare2,
  Columns3,
  Columns3Cog,
  Copy,
  EyeOff,
  Gauge,
  Loader2,
  Search,
  TableProperties,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Inbox,
  RefreshCcw,
  Wrench,
  Toolbox,
  Database,
  Download,
  Upload,
  X,
  Pin,
  Pencil,
  PencilRuler,
  Rows3,
  Hash,
  SquareDashed,
  Minus,
  Plus,
  ShieldAlert,
  AlignLeft,
  AlignRight,
  Binary,
  PanelsTopLeft,
  Palette,
  CircleAlert,
  CircleStop,
  RotateCcw,
  SkipForward,
  ListX,
  LocateFixed,
  Maximize2,
  Minimize2,
} from "@lucide/vue";
import { Splitpanes, Pane } from "splitpanes";
import { DynamicScroller, DynamicScrollerItem } from "vue-virtual-scroller";
import "splitpanes/dist/splitpanes.css";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuPortal } from "@/components/ui/dropdown-menu";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { Switch } from "@/components/ui/switch";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import HelpTooltip from "@/components/ui/tooltip/HelpTooltip.vue";
import ColumnInfoPanel from "@/components/editor/ColumnInfoPanel.vue";
import QueryLoadingState from "@/components/common/QueryLoadingState.vue";
const PlDebugPanel = defineAsyncComponent(() => import("@/components/debug/PlDebugPanel.vue"));
const RoutineExecutionPanel = defineAsyncComponent(() => import("@/components/objects/RoutineExecutionPanel.vue"));
import MysqlCollationActions from "@/components/common/MysqlCollationActions.vue";
import { isMysqlCollationError, oracleQueryErrorHint } from "@/lib/sql/queryError";
import { connectionParameterCatalog } from "@/lib/connection/connectionParameterCatalog";
import QueryErrorActions from "@/components/common/QueryErrorActions.vue";
import QueryMessagesView from "@/components/layout/QueryMessagesView.vue";
import QueryResultToolbarActions from "@/components/layout/QueryResultToolbarActions.vue";
import ResultSetNavigator from "@/components/layout/ResultSetNavigator.vue";
import QueryResultViewSwitcher from "@/components/layout/QueryResultViewSwitcher.vue";
import ConnectionWatermark from "@/components/common/ConnectionWatermark.vue";
import { resolveConnectionWatermark } from "@/lib/connection/connectionWatermark";
import ObjectDependenciesPanel from "@/components/objects/ObjectDependenciesPanel.vue";
import ObjectSourceSaveMenu from "@/components/objects/ObjectSourceSaveMenu.vue";
import { EDITOR_TOOLBAR_ACTIONS } from "@/components/layout/editorToolbarActions";
import OraclePackageMembers from "@/components/objects/OraclePackageMembers.vue";
import ObjectSourceCompileErrors from "@/components/objects/ObjectSourceCompileErrors.vue";
import type { OraclePackageSourceContext } from "@/lib/sql/oraclePackageMemberNavigation";
import ProcedureExecutionDialog from "@/components/objects/ProcedureExecutionDialog.vue";
import type { OraclePackageMemberEntry } from "@/lib/sql/oraclePackageMembers";
import type { OraclePackageProcedureTarget } from "@/lib/table/routineParameters";
import OracleTriggerStatus from "@/components/objects/OracleTriggerStatus.vue";
import type { OracleTriggerSnapshot, OracleTriggerTarget, OracleTriggerExecutionResult } from "@/lib/database/oracleTriggerPlan";
const OracleInvalidObjectsDialog = defineAsyncComponent(() => import("@/components/objects/OracleInvalidObjectsDialog.vue"));
import { objectDependencyTarget, type ObjectDependencyTarget, type ObjectDetailsSection } from "@/lib/database/objectDependencyDetails";
import DataGridFreezeFirstColumnControl from "@/components/grid/DataGridFreezeFirstColumnControl.vue";
import DataGridStatusSqlControl from "@/components/grid/DataGridStatusSqlControl.vue";
import DataGridExportOptionsControl from "@/components/grid/DataGridExportOptionsControl.vue";
import DataGridExportMenu from "@/components/grid/DataGridExportMenu.vue";
import type { LightDropdownItem } from "@/components/ui/LightDropdown.vue";
import type { DataGridSqlPreview } from "@/components/grid/dataGridSqlPreview";
import DataGridCopyFormatControl from "@/components/grid/DataGridCopyFormatControl.vue";
import DataGridFontFamilyControl from "@/components/grid/DataGridFontFamilyControl.vue";
import DataGridColumnWidthModeControl from "@/components/grid/DataGridColumnWidthModeControl.vue";
import DataGridEmptyColumnsControl from "@/components/grid/DataGridEmptyColumnsControl.vue";
import DataGridColumnLayoutPopover from "@/components/grid/DataGridColumnLayoutPopover.vue";
import type { DataGridColumnLayoutHandle } from "@/components/grid/dataGridColumnLayoutPopover";
import type { ColumnInfo } from "@/components/editor/ColumnInfoPanel.vue";
let dataGridComponentPromise: Promise<typeof import("@/components/grid/DataGrid.vue")> | undefined;
function loadDataGridComponent() {
  if (!dataGridComponentPromise) {
    dataGridComponentPromise = (async () => {
      const shouldLogTiming = isDebugLoggingEnabled();
      const startedAt = shouldLogTiming ? performance.now() : 0;
      if (shouldLogTiming) appendDebugLog("info", "[DBX][DataGrid:load:start]");
      const component = await import("@/components/grid/DataGrid.vue");
      if (shouldLogTiming) appendDebugLog("info", "[DBX][DataGrid:load:done]", { elapsed: `${Math.round(performance.now() - startedAt)}ms` });
      return component;
    })();
  }
  return dataGridComponentPromise;
}

function preloadDataGridComponent() {
  void loadDataGridComponent();
}

const QueryEditor = defineAsyncComponent({ loader: () => import("@/components/editor/QueryEditor.vue"), loadingComponent: QueryLoadingState, delay: 0 });
const DataGrid = defineAsyncComponent(loadDataGridComponent);
const DataGridSqlPreviewDialog = defineAsyncComponent(() => import("@/components/grid/DataGridSqlPreviewDialog.vue"));
const QueryResultTransferDialog = defineAsyncComponent(() => import("@/components/transfer/QueryResultTransferDialog.vue"));
const RedisKeyBrowser = defineAsyncComponent(() => import("@/components/redis/RedisKeyBrowser.vue"));
const RedisQueryConsoleOutput = defineAsyncComponent(() => import("@/components/redis/RedisQueryConsoleOutput.vue"));
const RedisDashboard = defineAsyncComponent(() => import("@/components/redis/RedisDashboard.vue"));
const EtcdKeyBrowser = defineAsyncComponent(() => import("@/components/etcd/EtcdKeyBrowser.vue"));
const EtcdDashboard = defineAsyncComponent(() => import("@/components/etcd/EtcdDashboard.vue"));
const EtcdAccessControl = defineAsyncComponent(() => import("@/components/etcd/EtcdAccessControl.vue"));
const ZooKeeperKeyBrowser = defineAsyncComponent(() => import("@/components/zookeeper/ZooKeeperKeyBrowser.vue"));
const ConsulOverview = defineAsyncComponent(() => import("@/components/consul/ConsulOverview.vue"));
const ConsulWorkspace = defineAsyncComponent(() => import("@/components/consul/ConsulWorkspace.vue"));
const DocumentBrowser = defineAsyncComponent(() => import("@/components/document/DocumentBrowser.vue"));
const MeilisearchIndexView = defineAsyncComponent(() => import("@/components/meilisearch/MeilisearchIndexView.vue"));
const MeilisearchSystemWorkspace = defineAsyncComponent(() => import("@/components/meilisearch/MeilisearchSystemWorkspace.vue"));
const MongoGridFsBrowser = defineAsyncComponent(() => import("@/components/document/MongoGridFsBrowser.vue"));
const MongoBucketBrowser = defineAsyncComponent(() => import("@/components/document/MongoBucketBrowser.vue"));
const VectorBrowser = defineAsyncComponent(() => import("@/components/vector/VectorBrowser.vue"));
const HBaseBrowser = defineAsyncComponent(() => import("@/components/hbase/HBaseBrowser.vue"));
const ElasticsearchJsonResponsePanel = defineAsyncComponent(() => import("@/components/common/ElasticsearchJsonResponsePanel.vue"));
const ElasticsearchProfilePanel = defineAsyncComponent(() => import("@/components/common/ElasticsearchProfilePanel.vue"));
const MqAdminConsole = defineAsyncComponent(() => import("@/components/mq/MqAdminConsole.vue"));
const MqttAdminConsole = defineAsyncComponent(() => import("@/components/mqtt/MqttAdminConsole.vue"));
const NacosAdminConsole = defineAsyncComponent(() => import("@/components/nacos/NacosAdminConsole.vue"));
const NacosAccessControlConsole = defineAsyncComponent(() => import("@/components/nacos/NacosAccessControlConsole.vue"));
const NacosDashboard = defineAsyncComponent(() => import("@/components/nacos/NacosDashboard.vue"));
const DoltVersionControl = defineAsyncComponent(() => import("@/components/dolt/DoltVersionControl.vue"));
const DatabaseSearchPanel = defineAsyncComponent(() => import("@/components/search/DatabaseSearchPanel.vue"));
const DatabaseBrowser = defineAsyncComponent(() => import("@/components/objects/DatabaseBrowser.vue"));
const ObjectBrowser = defineAsyncComponent(() => import("@/components/objects/ObjectBrowser.vue"));
const TableStructureEditor = defineAsyncComponent(() => import("@/components/structure/TableStructureEditor.vue"));
const DatabaseUserAdmin = defineAsyncComponent(() => import("@/components/admin/DatabaseUserAdmin.vue"));
const XuguUserPermissions = defineAsyncComponent(() => import("@/components/admin/XuguUserPermissions.vue"));
const ProcessListPanel = defineAsyncComponent(() => import("@/components/admin/ProcessListPanel.vue"));
const SqlServerActivityTracePanel = defineAsyncComponent(() => import("@/components/admin/SqlServerActivityTracePanel.vue"));
const MySqlDashboard = defineAsyncComponent(() => import("@/components/admin/MySqlDashboard.vue"));
const PostgresDashboard = defineAsyncComponent(() => import("@/components/admin/PostgresDashboard.vue"));
const XuguServerDashboard = defineAsyncComponent(() => import("@/components/admin/XuguServerDashboard.vue"));
const DamengJobAdmin = defineAsyncComponent(() => import("@/components/admin/DamengJobAdmin.vue"));
const DatabaseJobAdmin = defineAsyncComponent(() => import("@/components/admin/DatabaseJobAdmin.vue"));

const DamengUserAdmin = defineAsyncComponent(() => import("@/components/admin/DamengUserAdmin.vue"));
const DamengRoleAdmin = defineAsyncComponent(() => import("@/components/admin/DamengRoleAdmin.vue"));
const SolrAdmin = defineAsyncComponent(() => import("@/components/solr/SolrAdmin.vue"));
const PluginFilesystemTab = defineAsyncComponent(() => import("@/components/plugins/PluginFilesystemTab.vue"));
const ResultSetComparisonDialog = defineAsyncComponent(() => import("@/components/layout/ResultSetComparisonDialog.vue"));
const ExplainPlanViewer = defineAsyncComponent(() => import("@/components/explain/ExplainPlanViewer.vue"));
const QueryChart = defineAsyncComponent(() => import("@/components/chart/QueryChart.vue"));
const GraphResultView = defineAsyncComponent(() => import("@/components/graph/GraphResultView.vue"));
import { useQueryStore } from "@/stores/queryStore";
import { planMaxComputeQueryExports } from "@/lib/sql/contextMenuExportSql";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import type { ContentAreaSurfaceEmits, ContentAreaSurfaceProps } from "@/components/layout/querySurfaces";
import { TABLE_FONT_SIZE_MAX, TABLE_FONT_SIZE_MIN, useSettingsStore, type DataGridRowNumberMode, type DataGridSearchMode, type ResultRunDisplayMode } from "@/stores/settingsStore";
import { applySqlKeywordCase, loadSqlKeywordSpans } from "@/lib/sql/sqlKeywordCase";
import { useToast } from "@/composables/useToast";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { canCancelQueryExecution, hasParallelReads, isActiveResultLoading, isCompletedParallelResult, queryExecutionLabelKey, shouldShowCancelAction } from "@/lib/sql/queryExecutionState";
import { sqlErrorDisplayPosition, sqlErrorEditorOffset, logSqlErrorPosition } from "@/lib/sql/errorPosition";
import {
  databaseDisplayNameForTab,
  executionSummaryItems,
  isPreviewTab,
  queryResultExecutionSql,
  queryResultSqlWithPreamble,
  resultGridCacheKey,
  resultGridColumnWidthCacheKey,
  resultGridInstanceKey,
  resultRunItems,
  resultSourceRange,
  resultSqlForGrid,
  runningStatementElapsedMs,
  statementExecutionMarkers,
  tabularResultItems,
  type ExecutionSummaryItem,
} from "@/lib/tabs/tabPresentation";
import { beginPanelResize, endPanelResize } from "@/lib/app/panelResizeState";
import { defaultQueryResultArchiveFileName } from "@/lib/query/queryResultArchive";
import { saveQueryResultArchiveFile } from "@/lib/query/queryResultArchiveFile";
import { isTableDataEditable } from "@/lib/table/tableEditing";
import { tableMetaForDataTab } from "@/lib/table/tableDataTabMeta";
import { dataTabExecutionDatabase } from "@/lib/table/dataTabExecutionDatabase";
import { formatShortcut } from "@/lib/editor/shortcutRegistry";
import type { CodeMirrorSqlDialectName } from "@/lib/editor/codemirrorSqlDialect";
import { codeMirrorSqlDialect, codeMirrorSqlDialectForConnection, effectiveDatabaseTypeForConnection, isMaxComputeJdbcConnection, kingbaseSqlDatabaseType } from "@/lib/database/jdbcDialect";
import { supportsTableImport } from "@/lib/database/databaseFeatureSupport";
import { chartableColumnIndexes } from "@/lib/dataGrid/chartData";
import { elasticsearchDocumentHitsFromBody } from "@/lib/elasticsearch/elasticsearchDocumentHits";
import { elasticsearchJsonResponseForResult } from "@/lib/elasticsearch/elasticsearchJsonResponse";
import { elasticsearchProfileBodyForResult, parseElasticsearchProfile } from "@/lib/elasticsearch/elasticsearchProfile";
import * as api from "@/lib/backend/api";
import type { ExportReadControl } from "@/lib/export/snapshotCompletion";
import type { SqlInsertMode } from "@/lib/export/sqlInsertMode";
import { joinExportPath, multiQueryExportFileNames, promptExportDirectory, promptExportSavePath } from "@/lib/export/exportPath";
import { queryResultExportBaseName } from "@/lib/export/saveTextFile";
import { applyMongoGridChangesToDocument, applyMongoGridChangesToDocumentBaseline, serializeMongoDeleteId, serializeMongoDocumentId, type MongoInputValue } from "@/lib/mongo/mongoDocumentValues";
import { buildMongoQueryResultOperations, formatMongoQueryResultOperationPreview } from "@/lib/mongo/mongoQueryResultEditing";
import { buildInfluxDbV1DeleteStatements, canDeleteInfluxDbV1Row, resolveInfluxDbV1DeleteTarget } from "@/lib/influxdb/influxDbV1Delete";
import type { DataGridSortMode } from "@/lib/dataGrid/dataGridSort";
import { isDataGridToolbarCompact, type DataGridReloadIntent, type DataGridToolbarActionCapability } from "@/lib/dataGrid/dataGridToolbar";
import { useTabScroll } from "@/composables/useTabScroll";
import { useToolbarOverflow } from "@/composables/useToolbarOverflow";
import { formatElapsedSeconds } from "@/lib/common/elapsedTime";
import { formatQueryDuration } from "@/lib/format/duration";
import { copyToClipboard } from "@/lib/common/clipboard";
import DdlStorageToggle from "@/components/objects/DdlStorageToggle.vue";
import { applyDdlTextPreferences } from "@/lib/sql/ddlPreferences";
import { supportsDdlSchemaPreference } from "@/lib/sql/ddlSchema";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import { ddlTextPreferencesFrom, resolveInitialDdlDisplayMode, type DdlDisplayMode, type DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import { analyzeEditableQuery } from "@/lib/sql/sqlAnalysis";
import { loadQueryResultTransferSourceDdl } from "@/components/transfer/queryResultTransferSource";
import { sqlObjectNavigationTypeFromTableType } from "@/lib/sql/sqlNavigation";
import type { CustomSaveHandler } from "@/composables/useDataGridEditor";
import type { QueryMessage, QueryResult, QueryTab, RedisResultViewMode, TableInfoTab, TableStructureEditorDraft, TabOutputView, TreeNode, VectorCollectionMeta } from "@/types/database";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";
import type { SqlImportTableOriginContext } from "@/lib/import/verifyEditorTableImportTarget";
import { sqlFormatDialectForDbType, type SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import { productionContextForDatabase } from "@/lib/database/productionSafety";
import { isOracleFamilyTypeSource } from "@/lib/database/databaseObjectCapabilities";
import { requestOracleTypeManagement } from "@/lib/table/oracleTypeManagementRequest";
import { sqlStatementParameterOptionsForCompatibility } from "@/lib/sql/sqlStatementRanges";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { isAiRedisConsoleTarget, type AiConversationBinding } from "@/lib/ai/aiConversationBinding";

type DataGridHandle = DataGridColumnLayoutHandle & {
  exportMenuItems: LightDropdownItem[];
  exportWarning: string;
  exportAllResultsHint?: string;
  selectExportMenuItem: (value: string) => void;
  loadAllToolbarState: { visible: boolean; disabled: boolean };
  loadAllRowsAndGoToLast: () => void;
  tableInfoToolbarCapability: DataGridToolbarActionCapability;
  goToColumnToolbarCapability: DataGridToolbarActionCapability;
  onToolbarRefresh: () => Promise<void> | void;
  focusSearch: (target?: Element | null) => boolean;
  focusWhere: () => boolean;
  focusGrid: () => boolean;
  copyActiveResult: (isValid?: () => boolean) => Promise<boolean>;
  openGoToColumn: () => boolean;
  openCellDetailSearch: () => boolean;
  nullColumnsHidden: boolean;
  allNullColumnCount: number;
  allEmptyColumnCount: number;
  canToggleAllNullColumns: boolean;
  toggleAllNullColumns: () => void;
  defaultCopyPreference: string;
  defaultCopyPreferenceLabel: string;
  copyPreferenceMenuItems: Array<{ value: string; label: string; disabled?: boolean; separatorBefore?: boolean }>;
  setDefaultCopyPreference: (value: string) => void;
  openExtractorConfiguration: () => void;
  showDdl: boolean;
  toggleDdl: (tab?: TableInfoTab) => void;
  canOpenTableStructureEditor: boolean;
  openTableStructureEditor: (tab?: TableInfoTab) => boolean;
  multiRowTranspose: boolean;
  setMultiRowTranspose: (value: boolean) => void;
  exportCsv: () => Promise<void>;
  exportJson: () => Promise<void>;
  exportSql: () => Promise<void>;
  exportXlsx: () => Promise<void>;
  exportResultSheetsXlsx: (sheets: DataGridExportSheet[]) => Promise<void>;
  openXlsx: () => Promise<void>;
};

type SearchableBrowserHandle = {
  focusSearch: (target?: Element | null) => boolean;
  refresh?: () => boolean;
  matchesRefreshScope?: (scope: ObjectBrowserRefreshScope) => boolean;
  insertCommand?: (command: string) => Promise<boolean>;
  executeCommand?: (command: string) => Promise<boolean>;
};

type ObjectBrowserRefreshScope = {
  schema?: string;
  catalog?: string;
};

type ElasticsearchJsonResponsePanelHandle = {
  focusSearch: () => boolean;
};

const props = defineProps<
  ContentAreaSurfaceProps & {
    /** Render only the query editor pane (used by QueryEditorSurface). */
    editorOnly?: boolean;
    /** Render only the shared query result pane (used by QueryResultSurface). */
    resultOnly?: boolean;
    resultFullscreen?: boolean;
    /** Whether the query editor should request focus on mount. */
    autoFocus?: boolean;
  }
>();

const emit = defineEmits<ContentAreaSurfaceEmits & { toggleResultFullscreen: [button: HTMLElement] }>();

const i18n = useI18n();
const { t } = i18n;
const resultFullscreenLabel = computed(() => t(props.resultFullscreen ? "editor.exitFullscreenResultsPane" : "editor.fullscreenResultsPane"));
const resultDockedRight = computed(() => props.resultFullscreen === false && settingsStore.editorSettings.queryResultsOnRight);
const queryStore = useQueryStore();
const connectionStore = useConnectionStore();
const productionSafetyStore = useProductionSafetyStore();
function updateStructureDraft(draft: TableStructureEditorDraft | undefined, originTabId?: string) {
  const tab = originTabId === undefined ? props.activeTab : queryStore.tabs.find((item) => item.id === originTabId);
  if (tab?.mode === "structure") tab.structureDraft = draft;
}
/** A query goes the way of the editor, which asks before SQL that changes data. */
function reexecuteMissingResult() {
  const tab = props.activeTab;
  if (tab.mode === "query") emit("execute", tab.id, tab.lastExecutedSql ?? tab.sql);
  else void queryStore.reloadEvictedTab(tab.id, { reexecuteOnMissing: true });
}
/** Clear a consumed editor reveal request so a later normal tab re-visit doesn't re-jump. */
function clearEditorRevealRequest(tab: { editorRevealRequest?: unknown }): void {
  if (tab.editorRevealRequest !== undefined) {
    tab.editorRevealRequest = undefined;
  }
}
provideTabUiState(() => {
  const tab = props.activeTab;
  const mode = tab.mode;
  return { snapshot: tab.uiState?.page?.[mode] ?? {}, update: (patch) => queryStore.updateTabPageUiState(tab.id, mode, patch, tab) };
});
const canAccessEtcdAdmin = computed(() => connectionStore.getEtcdAccessCapabilities(props.activeTab.connectionId).admin);
watch(
  () => [props.activeTab.connectionId, props.activeTab.mode] as const,
  ([connectionId, mode]) => {
    if (mode !== "etcd-dashboard" && mode !== "etcd-access-control") return;
    void connectionStore.ensureEtcdAccessCapabilities(connectionId, { force: true, verifyHealth: false }).catch(() => undefined);
  },
  { immediate: true },
);

function groupedQueryReadonlyColumnIndexes(tab: QueryTab): number[] | undefined {
  if (!tab.queryAnalysis?.groupByColumns?.length || !tab.querySourceColumns || !tab.tableMeta?.primaryKeys.length) return undefined;
  const primaryKeys = new Set(tab.tableMeta.primaryKeys);
  return tab.querySourceColumns.flatMap((column, index) => (column && primaryKeys.has(column) ? [index] : []));
}
const settingsStore = useSettingsStore();
const hideToolbarLabels = computed(() => settingsStore.editorSettings.dataGridHideToolbarLabels);
const booleanDisplayMode = computed(() => settingsStore.editorSettings.dataGridBooleanDisplayMode);
const setBooleanDisplayMode = (mode: "checkbox" | "dropdown") => settingsStore.updateEditorSettings({ dataGridBooleanDisplayMode: mode });
const booleanValueStyle = computed(() => settingsStore.editorSettings.dataGridBooleanValueStyle);
const setBooleanValueStyle = (style: "true-false" | "zero-one") => settingsStore.updateEditorSettings({ dataGridBooleanValueStyle: style });
const colorizeDataGridCellTypes = computed(() => settingsStore.editorSettings.colorizeDataGridCellTypes);
const setColorizeDataGridCellTypes = (value: boolean) => settingsStore.updateEditorSettings({ colorizeDataGridCellTypes: value });
const { toast } = useToast();
const DEFAULT_QUERY_RESULTS_PANE_SIZE = 68;
const ddlRefreshInProgress = ref(false);
let ddlRefreshGeneration = 0;

onMounted(() => {
  // The watcher below warms the grid for query/data tabs. Keep source-only
  // tabs out of that path: loading the grid there caused freezes (#8103).
  window.addEventListener("dbx-refresh-active-kv-browser", onRefreshActiveKvBrowser);
  window.addEventListener("dbx-refresh-object-browser", onRefreshObjectBrowser);
  window.addEventListener("resize", updateStandaloneResultToolbarDimensions);
  window.visualViewport?.addEventListener("resize", updateStandaloneResultToolbarDimensions);
  window.addEventListener("dbx:ui-scale-applied", updateStandaloneResultToolbarDimensions);
  window.addEventListener("dbx:before-tab-switch", revokeExecutionErrorFocus);
  revealActiveResultRunAfterRender();
});

watch(
  () => {
    const tab = props.activeTab;
    const gridMode = tab.mode === "query" || tab.mode === "data";
    // Object source and preview tabs also use query mode, but often never run SQL.
    return !!tab.result || (gridMode && (tab.isExecuting || tab.isExplaining || (!tab.sourceView && !tab.objectSource && !isPreviewTab(tab))));
  },
  (shouldPreload) => {
    if (shouldPreload) preloadDataGridComponent();
  },
  { immediate: true },
);

// Column info panel state
const showColumnInfo = ref(false);
const columnInfoColumns = ref<ColumnInfo[]>([]);
const columnInfoLoading = ref(false);
const columnInfoError = ref<string | undefined>(undefined);
const dataGridRef = ref<DataGridHandle>();
const queryEditorRef = ref<InstanceType<typeof QueryEditor>>();
const elasticsearchJsonResponsePanelRef = ref<ElasticsearchJsonResponsePanelHandle>();
const tableStructureEditorRef = ref<{ applyChanges: () => Promise<boolean>; focusSearch: () => boolean }>();
const standaloneResultToolbarRef = ref<HTMLElement | null>(null);
const resultToolbarRef = ref<HTMLElement | null>(null);
const standaloneResultToolbarWidth = ref(0);
const standaloneResultToolbarViewportWidth = ref(0);
const resultTabsScrollerRef = ref<HTMLElement | null>(null);
const dataGridViewOptionsOpen = ref(false);
// Data-mode header condensation (same measured-tier mechanism as the SQL
// editor toolbar). The chips keep a min-width floor so scrollWidth reports
// real overflow before the compact layout lets the breadcrumb shrink.
const dataToolbarRef = ref<HTMLElement | null>(null);
const { tier: dataToolbarTier } = useToolbarOverflow(dataToolbarRef, [
  () => props.activeTab.id,
  () => !!props.activeTab.result,
  // The grid exposes these only after the table result mounts; the toolbar's
  // action set grows at that point, so the row must be re-measured.
  () => !!dataGridRef.value?.canOpenTableStructureEditor,
  () => !!dataGridRef.value?.goToColumnToolbarCapability?.visible,
  // Hidden labels remove text without resizing the row; the breadcrumb shows
  // the connection name, whose width can change on rename.
  () => hideToolbarLabels.value,
  () => props.activeConnection?.name,
]);
const dataToolbarCompact = computed(() => dataToolbarTier.value >= 1);
const dataToolbarTight = computed(() => dataToolbarTier.value >= 2);
const dataGridRenderMode = computed(() => settingsStore.editorSettings.dataGridRenderMode);
const dataGridSearchMode = computed(() => settingsStore.editorSettings.dataGridSearchMode);
const dataGridRowNumberMode = computed(() => settingsStore.editorSettings.dataGridRowNumberMode);
const resultRunDisplayMode = computed(() => settingsStore.editorSettings.resultRunDisplayMode);
const columnWidthDensity = computed(() => settingsStore.editorSettings.columnWidthDensity);
const tableFontSize = computed(() => settingsStore.editorSettings.tableFontSize);
const redisKeyBrowserRef = ref<SearchableBrowserHandle>();
const documentBrowserRef = ref<SearchableBrowserHandle>();

function openDataGridExtractorConfiguration() {
  dataGridViewOptionsOpen.value = false;
  void nextTick(() => dataGridRef.value?.openExtractorConfiguration());
}

const etcdKeyBrowserRef = ref<SearchableBrowserHandle>();
const etcdDashboardRef = ref<{ refresh?: () => boolean }>();
const zookeeperKeyBrowserRef = ref<SearchableBrowserHandle>();
const consulOverviewRef = ref<{ refresh?: () => boolean }>();
const consulWorkspaceRef = ref<SearchableBrowserHandle>();
const databaseSearchPanelRef = ref<{ focusSearch: () => boolean }>();
const databaseBrowserRef = ref<SearchableBrowserHandle>();
const objectBrowserRef = ref<SearchableBrowserHandle>();
const pluginFilesystemTabRef = ref<{ refresh: () => Promise<unknown> }>();
const activeTableMeta = computed(() => props.activeTab.tableMeta);
const activeDataTabTableMeta = computed(() => tableMetaForDataTab(props.activeTab));
const activeResultExecutionTarget = computed(() => queryStore.activeResultExecutionTarget(props.activeTab.id));
const activeResultConnection = computed(() => (activeResultExecutionTarget.value ? connectionStore.getConfig(activeResultExecutionTarget.value.connectionId) : props.activeConnection));
const activeResultConnectionId = computed(() => activeResultExecutionTarget.value?.connectionId ?? props.activeTab.connectionId);
// Row/column locate only makes sense for SQL editor tabs: data/preview tabs have
// no user statement to map the backend position onto. Engines without a typed
// position (Oracle) report it in the error text, so the label falls back to the
// same resolver the jump uses — the button never appears when clicking it could
// not move the caret.
const activeResultErrorPosition = computed(() => {
  if (props.activeTab.mode !== "query") return undefined;
  return sqlErrorDisplayPosition(activeResultErrorOffsetOptions());
});
const activeResultDatabase = computed(() => activeResultExecutionTarget.value?.database ?? props.activeTab.database);
const activeResultSchema = computed(() => activeResultExecutionTarget.value?.schema ?? props.activeTab.schema);
const graphViewKey = computed(() => JSON.stringify([props.activeTab.id, props.activeTab.resultViewGeneration, props.activeTab.activeResultRunId, props.activeTab.activeResultIndex, activeResultConnectionId.value, activeResultDatabase.value]));
const activeEffectiveDatabaseType = computed(() => effectiveDatabaseTypeForConnection(activeResultConnection.value));
const debugRoutine = computed(() => {
  const { objectSource, sql, originalSql } = props.activeTab;
  // A draft only carries its template's placeholder name; there is no such routine to debug yet.
  if (!objectSource || objectSource.draft || sql !== originalSql) return undefined;
  const { schema, name, objectType } = objectSource;
  if (objectType === "PROCEDURE" || objectType === "FUNCTION") return { schema, name, objectType };
  return undefined;
});
const toolbarActions = inject(EDITOR_TOOLBAR_ACTIONS, null);
const managedTypeSource = computed(() => isOracleFamilyTypeSource(effectiveDatabaseTypeForConnection(props.activeConnection), props.activeTab.objectSource?.objectType));
const isReadOnlyManagedTypeSource = computed(() => connectionIsEffectivelyReadOnly(props.activeConnection));
const showPackageMembers = computed(() => {
  const type = effectiveDatabaseTypeForConnection(props.activeConnection);
  const source = props.activeTab.objectSource?.objectType ?? props.activeTab.objectDetails?.objectType;
  return (type === "oracle" || type === "oceanbase-oracle" || type === "dameng") && (source === "PACKAGE" || source === "PACKAGE_BODY");
});
/**
 * 源码 tab 正在显示的包。编辑器拿它把包内的裸名解析成这个包的成员：包头里点声明跳到包体
 * 实现，包体里点调用就地跳转，而不是按名字去数据字典找一个并不存在的独立过程。
 */
const packageSourceIdentity = computed<OraclePackageSourceContext | undefined>(() => {
  if (!showPackageMembers.value) return undefined;
  const tab = props.activeTab;
  const objectType = tab.objectSource?.objectType ?? tab.objectDetails?.objectType;
  if (objectType !== "PACKAGE" && objectType !== "PACKAGE_BODY") return undefined;
  const name = tab.objectSource?.name ?? tab.objectDetails?.name;
  if (!name) return undefined;
  return { name, schema: tab.objectSource?.schema ?? tab.objectDetails?.schema ?? tab.schema, objectType };
});
const packageProcedureContext = computed(() => {
  const tab = props.activeTab;
  const databaseType = effectiveDatabaseTypeForConnection(props.activeConnection);
  if (databaseType !== "oracle" && databaseType !== "oceanbase-oracle") return undefined;
  const source = packageSourceIdentity.value;
  if (!source?.schema) return undefined;
  return { connectionId: tab.connectionId, database: tab.database, catalog: tab.catalog, schema: source.schema, packageName: source.name, databaseType };
});
const packageProcedureTarget = shallowRef<OraclePackageProcedureTarget & { catalog?: string; databaseType: "oracle" | "oceanbase-oracle" }>();
const packageProcedureOpen = ref(false);

let packageRoutineOpen: object | undefined;
async function openPackageProcedure(member: OraclePackageMemberEntry) {
  const context = packageProcedureContext.value;
  if (!context || queryStore.isTabDirty(props.activeTab)) return;
  const opening = {};
  packageRoutineOpen = opening;
  const current = () => packageRoutineOpen === opening && packageProcedureContext.value === context && !queryStore.isTabDirty(props.activeTab);
  if (props.activeConnection?.driver_profile?.trim().toLowerCase() !== "oci") {
    try {
      const supported = await api.plRoutineSupports(context.connectionId, context.database);
      if (!current()) return;
      if (supported) {
        queryStore.openRoutineExecution({ connectionId: context.connectionId, database: context.database, schema: context.schema, objectName: member.databaseName, packageName: context.packageName, objectType: member.isFunction ? "FUNCTION" : "PROCEDURE" });
        return;
      }
    } catch (error) {
      if (current()) toast(String(error), 5000);
      return;
    }
  }
  if (member.isFunction) {
    toast(t("routineExecution.signatureUnavailable"), 5000);
    return;
  }
  packageProcedureTarget.value = { ...context, member };
  packageProcedureOpen.value = true;
}

async function openPackageProcedureSql(sql: string, execute = false) {
  const target = packageProcedureTarget.value;
  if (!target) return;
  const title = `Execute - ${target.packageName}.${target.member.databaseName}`;
  const tabId = queryStore.createTab(target.connectionId, target.database, title, "query", target.schema, sql, target.catalog, { forceNew: true });
  if (execute) await queryStore.executeTabSql(tabId, sql);
}

const unfinishedTypeChange = computed(() => !!props.activeTab.typeManagementDraft && props.activeTab.typeManagementDraft.state !== "complete");
const verifiedTypeDeletion = computed(() => props.activeTab.typeManagementDraft?.state === "complete" && props.activeTab.typeManagementDraft.operation.startsWith("delete"));
function resumeTypeManagement() {
  const tab = props.activeTab;
  const draft = tab.typeManagementDraft;
  if (!draft) return;
  void requestOracleTypeManagement({
    target: draft.target,
    operation: draft.operation,
    tabId: tab.id,
    isCurrent: () => queryStore.tabs.includes(tab) && tab.typeManagementDraft?.planId === draft.planId && tab.connectionId === draft.target.connectionId && tab.database === draft.target.database,
  }).catch((error) => toast(String(error), 5000));
}
function refreshTypeSource() {
  const tab = props.activeTab;
  if (queryStore.isTabDirty(tab) && !window.confirm(t("objects.refreshDiscardConfirm"))) return;
  queryStore.retryObjectSourceTab(tab.id);
}
const activeObjectDependencyTarget = computed(() => {
  const tab = props.activeTab;
  const details = tab.objectDetails;
  if (!details || details.connectionId !== tab.connectionId || details.database !== tab.database || details.schema !== (tab.schema || tab.database) || (details.catalog || "") !== (tab.catalog || "")) return undefined;
  return objectDependencyTarget(details, effectiveDatabaseTypeForConnection(connectionStore.getConfig(details.connectionId)), queryStore.oracleTriggerSourceState(tab.id)?.profile);
});
const activeObjectSection = computed<ObjectDetailsSection>(() => (activeObjectDependencyTarget.value ? props.activeTab.objectDetails?.section || "source" : "source"));
const sourceSectionActive = computed(() => activeObjectSection.value === "source");
const retainTriggerSourceEditor = computed(() => props.activeTab.objectSource?.objectType === "TRIGGER" && !!queryStore.oracleTriggerSourceState(props.activeTab.id));
const triggerDiagnosticOpen = ref(false);
const triggerDiagnosticContext = ref<{ target: Readonly<OracleTriggerTarget>; expectedObjectId?: string; originTabId: string; originRevision?: number }>();
const triggerDiagnosticConnection = computed(() => (triggerDiagnosticContext.value ? connectionStore.getConfig(triggerDiagnosticContext.value.target.connectionId) : undefined));
watch(
  () => props.activeTab.id,
  () => {
    triggerDiagnosticOpen.value = false;
  },
);
function openTriggerSourceDiagnostics() {
  const snapshot = queryStore.oracleTriggerSourceState(props.activeTab.id)?.baseline;
  if (!snapshot?.exists) return;
  triggerDiagnosticContext.value = { target: snapshot.target, expectedObjectId: snapshot.metadata.objectId ?? undefined, originTabId: props.activeTab.id, originRevision: queryStore.oracleTriggerSourceState(props.activeTab.id)?.readVersion };
  triggerDiagnosticOpen.value = true;
}
function returnFromTriggerSourceDiagnostics(object: { owner: string; name: string; objectId?: string }, location?: { line: number; position: number }) {
  const context = triggerDiagnosticContext.value;
  if (!context || context.originTabId !== props.activeTab.id || context.target.owner !== object.owner || context.target.name !== object.name) return;
  triggerDiagnosticOpen.value = false;
  setObjectSection("source");
  if (location && !queryStore.revealOracleTriggerSourceError(context.originTabId, location, object.objectId)) toast(t("oracleTrigger.errorPositionUnavailable"), 3000);
}
function acceptTriggerSourceDiagnosticResult(_target: Readonly<OracleTriggerTarget>, result: OracleTriggerExecutionResult, before: OracleTriggerSnapshot, originTabId?: string, originRevision?: number) {
  if (originTabId) queryStore.acceptOracleTriggerDiagnosticResult(originTabId, result, before, originRevision);
}
function setObjectSection(section: ObjectDetailsSection) {
  if (props.activeTab.objectDetails) props.activeTab.objectDetails.section = section;
}
function openTriggerSourceParent() {
  const snapshot = queryStore.oracleTriggerSourceState(props.activeTab.id)?.baseline;
  const parent = snapshot?.metadata.parent;
  if (!snapshot || !parent) return;
  emit(
    "openDependencyObject",
    { connectionId: snapshot.target.connectionId, database: snapshot.target.database, schema: snapshot.target.owner, catalog: snapshot.target.catalog, name: snapshot.target.name, objectType: "TRIGGER" },
    { name: parent.name, schema: parent.owner, type: parent.objectType === "VIEW" ? "view" : "table", nameQuoted: true, schemaQuoted: true },
  );
}
function viewObjectDependencySql(context: ObjectDependencyTarget, sql: string) {
  queryStore.createTab(context.connectionId, context.database, t("objectDependencies.viewSql"), "query", context.schema, sql, context.catalog, { forceNew: true });
}
// 表数据工具箱的「导入数据」与侧边栏、对象浏览器共用同一条能力判断：未适配导入的引擎（如 HANA）不出现入口。
const canOpenTableImport = computed(() => supportsTableImport(activeEffectiveDatabaseType.value));
const activeVectorConnection = computed(() => connectionStore.getConfig(props.activeTab.connectionId) ?? props.activeConnection);
const activeDataTabExecutionDatabase = computed(() => dataTabExecutionDatabase(props.activeConnection, props.activeTab.database, activeDataTabTableMeta.value?.catalog));
const tableSqlPreview = ref<{
  preview: DataGridSqlPreview;
  connectionId: string;
  database: string;
  schema?: string;
  catalog?: string;
} | null>(null);

function viewTableSql(preview: DataGridSqlPreview) {
  const tab = props.activeTab;
  if (tab.mode !== "data") return;
  const meta = activeDataTabTableMeta.value;
  tableSqlPreview.value = {
    preview,
    connectionId: tab.connectionId,
    // Query tabs need the logical database inside the catalog, not the pool's internal database.
    database: tab.database,
    schema: meta?.schema ?? tab.schema,
    catalog: meta?.catalog ?? tab.catalog,
  };
}

async function openTableSqlInNewQuery(sql: string) {
  const snapshot = tableSqlPreview.value;
  if (!snapshot?.connectionId || !sql.trim()) return;
  tableSqlPreview.value = null;
  // The grid's preview SQL is generated uppercase; a query tab opened from it
  // should still honor the formatter's keyword case setting (issue #13235).
  const keywordCase = settingsStore.editorSettings.sqlFormatter.keywordCase;
  let sqlForTab = sql;
  if (keywordCase === "lower" || keywordCase === "upper") {
    const dialect = sqlFormatDialectForDbType(activeEffectiveDatabaseType.value);
    const spans = await loadSqlKeywordSpans(sql, dialect);
    if (spans) sqlForTab = applySqlKeywordCase(sql, { from: 0, to: sql.length }, keywordCase, spans);
  }
  queryStore.createTab(snapshot.connectionId, snapshot.database, undefined, "query", snapshot.schema, sqlForTab, snapshot.catalog, { forceNew: true, schemaQualifiesSql: true });
}

watch(
  () => props.activeTab.id,
  () => {
    tableSqlPreview.value = null;
  },
);
const activeSqlStatementParameterOptions = computed(() =>
  sqlStatementParameterOptionsForCompatibility(activeEffectiveDatabaseType.value, activeEffectiveDatabaseType.value === "opengauss" ? connectionStore.databaseCompatibilityMode(activeResultConnectionId.value, activeResultDatabase.value) : undefined),
);
const activeProductionContext = computed(() => productionContextForDatabase(props.activeConnection, props.activeTab.database));
const activeWatermark = computed(() => resolveConnectionWatermark(props.activeConnection, activeProductionContext.value.active));
const productionSessionDetail = computed(() => {
  if (!activeProductionContext.value.active) return "";
  if (activeProductionContext.value.reason === "connection") return t("production.connection");
  return activeProductionContext.value.databases.join(", ") || t("production.databases");
});

function findNodeInTree(nodes: TreeNode[], id: string): TreeNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children) {
      const found = findNodeInTree(node.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

function setDataGridRenderMode(value: "canvas" | "dom") {
  settingsStore.updateEditorSettings({ dataGridRenderMode: value });
}

function setDataGridSearchMode(value: DataGridSearchMode) {
  settingsStore.updateEditorSettings({ dataGridSearchMode: value });
}

function setDataGridRowNumberMode(value: DataGridRowNumberMode) {
  settingsStore.updateEditorSettings({ dataGridRowNumberMode: value });
}

function setResultRunDisplayMode(value: ResultRunDisplayMode) {
  settingsStore.updateEditorSettings({ resultRunDisplayMode: value });
}

function setColumnWidthDensity(value: "compact" | "standard" | "comfortable") {
  settingsStore.updateEditorSettings({ columnWidthDensity: value });
}

function setTableFontSize(value: number) {
  settingsStore.updateEditorSettings({ tableFontSize: value });
}

const numericColumnRightAlign = computed(() => settingsStore.editorSettings.numericColumnRightAlign ?? true);

function setNumericColumnRightAlign(value: boolean) {
  settingsStore.updateEditorSettings({ numericColumnRightAlign: value });
}

function decreaseTableFontSize() {
  setTableFontSize(tableFontSize.value - 1);
}

function increaseTableFontSize() {
  setTableFontSize(tableFontSize.value + 1);
}

/** Export file base name for the query result grid: prefers result label or tab title based on settings (#9894, #12092). */
const activeQueryResultExportBaseName = computed(() => queryResultExportBaseName(props.activeTab.result?.sourceLabel, props.activeTab.title, settingsStore.editorSettings.queryResultExportFileNameSource));

const activeTabDimension = computed(() => {
  const tab = props.activeTab;
  if (!tab.connectionId || tab.mode !== "vector") return undefined;
  const isMilvus = connectionStore.getConfig(tab.connectionId)?.db_type === "milvus";
  const suffix = isMilvus && tab.database ? `${tab.database}:${tab.sql}` : tab.sql;
  const nodeId = `${tab.connectionId}:__vector_collection:${suffix}`;
  const meta = findNodeInTree(connectionStore.treeNodes, nodeId)?.meta;
  return meta && "dimension" in meta ? (meta as VectorCollectionMeta).dimension : undefined;
});

const activeSqlFormatDialect = computed<SqlFormatDialect>(() => sqlFormatDialectForDbType(kingbaseSqlDatabaseType(props.activeConnection) ?? activeEffectiveDatabaseType.value));

const editorDialect = computed<"mysql" | "postgres" | "sqlserver">(() => codeMirrorSqlDialect(activeEffectiveDatabaseType.value));
const editorSyntaxDialect = computed<CodeMirrorSqlDialectName>(() => codeMirrorSqlDialectForConnection(props.activeConnection));

const shortcutModifier = computed(() => (navigator.platform.toLowerCase().includes("mac") ? "Cmd" : "Ctrl"));

const modRKeys = computed(() =>
  formatShortcut("Mod+R")
    .split("+")
    .map((key) => (key === "Cmd" ? "⌘" : key)),
);

const {
  hasTabOverflow: hasResultTabOverflow,
  scrollThumbLeftPercent: resultTabsThumbLeftPercent,
  scrollThumbWidthPercent: resultTabsThumbWidthPercent,
  isScrollbarDragging: isResultTabsScrollbarDragging,
  updateScrollButtons: updateResultTabsScrollbar,
  onTabsWheel: onResultTabsWheel,
  startScrollbarDrag: startResultTabsScrollbarDrag,
} = useTabScroll(resultTabsScrollerRef);

const resultTabsScrollerStyle: CSSProperties = {
  msOverflowStyle: "none",
  scrollbarWidth: "none",
  WebkitOverflowScrolling: "touch",
};

const resultTabsScrollbarThumbStyle = computed<CSSProperties>(() => ({
  insetInlineStart: `${resultTabsThumbLeftPercent.value}%`,
  width: `${resultTabsThumbWidthPercent.value}%`,
}));

const hasNumericData = computed(() => {
  const r = props.activeTab.result;
  if (!r || r.rows.length === 0) return false;
  return chartableColumnIndexes(r).length > 0;
});

const activeQueryError = computed(() => {
  const result = props.activeTab.result;
  if (!result || !isQueryExecutionErrorResult(result)) return "";
  return String(result.rows[0]?.[0] ?? "");
});
const hasQueryOutput = computed(() => tabHasQueryOutput(props.activeTab));
function resultRunConnectionId(runId?: string) {
  const run = props.activeTab.resultRuns?.find((item) => item.id === runId);
  return run?.multiDbExecution?.kind === "multi-db" ? run.multiDbExecution.target.connectionId : (run?.connectionId ?? props.activeTab.connectionId);
}

const collationTarget = computed(() => {
  const tab = props.activeTab;
  if (!activeQueryError.value || !isMysqlCollationError(activeQueryError.value, tab.result?.error)) return undefined;
  const connectionId = resultRunConnectionId(tab.activeResultRunId);
  const connection = connectionStore.getConfig(connectionId);
  if (connection?.db_type !== "mysql" || effectiveDatabaseTypeForConnection(connection) !== "mysql") return undefined;
  // A retained result or a multi-database worker may belong to a different session.
  const sameTab = !activeResultExecutionTarget.value && connectionId === tab.connectionId;
  return {
    connectionId,
    database: sameTab ? activeResultDatabase.value : (activeResultExecutionTarget.value?.database ?? connection.database ?? ""),
    clientSessionId: sameTab ? tab.id : undefined,
    txnSessionId: sameTab && tab.autoCommit === false ? tab.txnSessionId : undefined,
  };
});

const queryErrorHint = computed(() => {
  if (collationTarget.value) return { title: t("editor.mysqlCollationConflict"), message: t("editor.mysqlCollationHint") };
  if (!activeQueryError.value) return undefined;
  const tab = props.activeTab;
  const connection = connectionStore.getConfig(resultRunConnectionId(tab.activeResultRunId));
  if (effectiveDatabaseTypeForConnection(connection) !== "oracle") return undefined;
  // 保留的错误行可能使用执行时的语言。只移除已加载的后端摘要，避免把嵌套异常当成主错误。
  const error = tab.result?.error;
  const summaries = error?.detail ? [] : i18n.availableLocales.map((locale) => t(error?.messageKey ?? "backendErrors.jdbc.legacyFailure", error?.messageParams ?? {}, { locale }));
  const hint = oracleQueryErrorHint(error?.detail || activeQueryError.value, summaries);
  return hint ? { title: hint.title, message: t(hint.messageKey) } : undefined;
});

const collationCanEditParameters = computed(() => {
  const target = collationTarget.value;
  const connection = target && connectionStore.getConfig(target.connectionId);
  return !!connection && connectionParameterCatalog(connection).some((definition) => definition.name.toLowerCase() === "charset");
});

function resultRunColor(runId?: string) {
  return connectionStore.getConfig(resultRunConnectionId(runId))?.color || "";
}

function resultRunColorStyle(runId: string, active: boolean): CSSProperties | undefined {
  const color = resultRunColor(runId);
  return color ? { borderColor: hexToRgba(color, active ? 0.72 : 0.35), backgroundColor: hexToRgba(color, active ? 0.14 : 0.05) } : undefined;
}

const activeResultColor = computed(() => (hasQueryOutput.value ? resultRunColor(props.activeTab.activeResultRunId) : ""));
// 结果集页签/列表的名称是否带库名，由编辑器设置控制（默认带库名）
const includeResultSourceDatabase = computed(() => settingsStore.editorSettings.showResultSourceDatabase);
const resultTabNamingMode = computed(() => settingsStore.editorSettings.resultTabNamingMode);
const preferResultTabComments = computed(() => settingsStore.editorSettings.resultTabPreferComments);
const visibleResultItems = computed(() =>
  tabularResultItems(props.activeTab.results ?? (props.activeTab.result ? [props.activeTab.result] : undefined), { includeSourceDatabase: includeResultSourceDatabase.value, namingMode: resultTabNamingMode.value, preferComments: preferResultTabComments.value }).map((item) => ({
    ...item,
    incomplete: isBatchResultIncomplete(item.result, props.activeTab),
  })),
);
const tabularResults = computed(() => tabularResultItems(props.activeTab.results, { includeSourceDatabase: includeResultSourceDatabase.value, namingMode: resultTabNamingMode.value, preferComments: preferResultTabComments.value }));
const allResultExportSheets = computed(() => {
  const tabId = props.activeTab.id;
  return tabularResults.value.map((item) => ({
    sheetName: item.label || t("tabs.resultN", { n: item.n }),
    result: activeEffectiveDatabaseType.value === "neo4j" ? projectNeo4jNodeResult(item.result) : item.result,
    sql: item.index === props.activeTab.activeResultIndex ? queryResultExecutionSql(props.activeTab) : queryResultSqlWithPreamble(item.result),
    captureSourceValues: () => queryStore.captureResultLegacyValuesForExport(tabId, item.result),
    captureSqlReader: isBatchResultIncomplete(item.result, props.activeTab) ? () => queryStore.captureTabResultForExport(tabId, item.result) : undefined,
    resolveInsertMetadata: () => queryStore.resolveResultMetadataForBatch(tabId, item.result),
  }));
});

type ResultSetItem = (typeof visibleResultItems.value)[number];

const resultBatchBusy = ref(false);
const comparisonItems = shallowRef<ResultSetItem[]>([]);
const QueryTabComparisonDialog = defineAsyncComponent(() => import("@/components/layout/QueryTabComparisonDialog.vue"));
const queryComparisonOpen = ref(false);

function openQueryComparison() {
  dataGridViewOptionsOpen.value = false;
  queryComparisonOpen.value = true;
}
const comparisonOpen = computed({
  get: () => comparisonItems.value.length > 0,
  set: (open) => {
    if (!open) comparisonItems.value = [];
  },
});

function compareSelectedResults(items: ResultSetItem[]) {
  if (items.length >= 2) comparisonItems.value = items;
}

watch([() => props.activeTab.id, () => props.activeTab.activeResultRunId, () => props.activeTab.resultViewGeneration], () => {
  comparisonOpen.value = false;
  queryComparisonOpen.value = false;
});
watch(
  () => comparisonItems.value.every((item) => props.activeTab.results?.[item.index] === item.result),
  (current) => {
    if (!current) comparisonOpen.value = false;
  },
);

async function copySelectedResultSql(items: ResultSetItem[]) {
  if (resultBatchBusy.value) return;
  resultBatchBusy.value = true;
  const tab = props.activeTab;
  const generation = tab.resultViewGeneration;
  const runId = tab.activeResultRunId;
  const databaseType = activeEffectiveDatabaseType.value;
  const identifierQuote = connectionStore.connectionIdentifierQuote(activeResultConnectionId.value);
  const compatibilityMode = activeResultConnection.value?.database_info?.compatibilityMode;
  const extractorOptions = JSON.parse(JSON.stringify(settingsStore.editorSettings.dataGridExtractorOptions));
  extractorOptions.sql.includeDatabaseName = settingsStore.editorSettings.generateSqlIncludeDatabaseName;
  const isCurrent = () => props.activeTab === tab && tab.activeResultRunId === runId && tab.resultViewGeneration === generation && items.every((item) => (tab.results ?? [tab.result]).includes(item.result));
  try {
    const sections: string[] = [];
    let bytes = 0;
    for (const item of items) {
      const metadata = await queryStore.resolveResultMetadataForBatch(tab.id, item.result);
      const request = batchResultInsertRequest(item.result, metadata, databaseType, identifierQuote, extractorOptions, compatibilityMode);
      if (!request) throw new Error(t("tabs.batchCopyUnsupportedResult", { name: item.label || t("tabs.resultN", { n: item.n }) }));
      if (!request.rows.length) continue;
      const extraction = await api.extractDataGridSelection(request);
      if (!extraction.text.trim()) throw new Error(t("tabs.batchCopyUnsupportedResult", { name: item.label || t("tabs.resultN", { n: item.n }) }));
      const label = (item.label || t("tabs.resultN", { n: item.n })).replace(/[\r\n]/g, " ");
      const section = `-- ${label}\n${extraction.text.trim()}`;
      bytes += new TextEncoder().encode(section).length + 2;
      if (bytes > 32 * 1024 * 1024) throw new Error(t("tabs.batchCopyTooLarge"));
      sections.push(section);
    }
    if (!isCurrent()) throw new Error(t("tabs.batchResultsChanged"));
    if (!sections.length) throw new Error(t("tabs.batchCopyNoCompatibleResults"));
    await copyToClipboard(sections.join("\n\n"));
    toast(t("grid.copied"));
  } catch (error: any) {
    toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
  } finally {
    resultBatchBusy.value = false;
  }
}

async function exportSelectedResultSheets(items: ResultSetItem[], allRows: boolean) {
  if (resultBatchBusy.value) return;
  const dataGrid = dataGridRef.value;
  if (!dataGrid) return;
  const tabId = props.activeTab.id;
  resultBatchBusy.value = true;
  try {
    const sheets: DataGridExportSheet[] = [];
    for (const item of items) {
      if (item.result.execution_error || item.result.server_message) continue;
      const sheetName = item.label || t("tabs.resultN", { n: item.n });
      const sheet: DataGridExportSheet = { sheetName, result: item.result, captureSourceValues: () => queryStore.captureResultLegacyValuesForExport(tabId, item.result) };
      const settings = settingsStore.editorSettings;
      if (allRows && !item.incomplete && settings.exportRowLimitEnabled && item.result.rows.length > settings.exportRowLimit) {
        throw new Error(t("grid.exportDatabaseRowLimit", { limit: settings.exportRowLimit }));
      }
      if (allRows && item.incomplete) {
        if (item.result.sourceStatementAmbiguous) throw new Error(t("grid.resultSourceAmbiguous"));
        sheet.readFullResult = queryStore.captureTabResultForExport(tabId, item.result);
        if (!sheet.readFullResult) throw new Error(t("tabs.batchExportUnavailable", { name: sheetName }));
      }
      sheets.push(sheet);
    }
    if (sheets.length) await dataGrid.exportResultSheetsXlsx(sheets);
  } catch (error) {
    toast(t("grid.exportFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  } finally {
    resultBatchBusy.value = false;
  }
}

async function copySelectedResultQueries(items: ResultSetItem[]) {
  const sections = items
    .map((item) => {
      const sql = item.result.sourceStatement?.trim();
      const label = (item.label || t("tabs.resultN", { n: item.n })).replace(/[\r\n]/g, " ");
      return sql ? `-- ${label}\n${sql.endsWith(";") ? sql : `${sql};`}` : "";
    })
    .filter(Boolean);
  if (!sections.length) {
    toast(t("tabs.batchCopyNoCompatibleResults"), 5000);
    return;
  }
  try {
    await copyToClipboard(sections.join("\n\n"));
    toast(t("grid.copied"));
  } catch (error: any) {
    toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
  }
}
// 结果标签优先显示来源（表名），历史批次缺少来源信息时按批次 SQL 重新解析
const resultRuns = computed(() =>
  resultRunItems(props.activeTab, {
    includeSourceDatabase: includeResultSourceDatabase.value,
    namingMode: resultTabNamingMode.value,
    preferComments: preferResultTabComments.value,
    database: props.activeTab.database,
    databaseType: activeEffectiveDatabaseType.value,
  }),
);
const resultRunFallbackLabel = (sequence: number) => t(resultTabNamingMode.value === "ordinal" ? "tabs.resultN" : "tabs.runN", { n: sequence });
const activeResultGridCacheKey = computed(() => resultGridCacheKey(props.activeTab));
const activeResultGridColumnWidthCacheKey = computed(() => resultGridColumnWidthCacheKey(props.activeTab));
const activeResultGridInstanceKey = computed(() => resultGridInstanceKey(props.activeTab));
const activeResultColumnWidthKey = computed(() => {
  const revision = props.activeTab.resultColumnWidthRevision;
  return revision ? `${activeResultGridInstanceKey.value}:${revision}` : activeResultGridInstanceKey.value;
});
const hasNeo4jNodes = computed(() => activeEffectiveDatabaseType.value === "neo4j" && !!props.activeTab.result?.neo4j_node_cells?.length);
const neo4jNodeTable = useNeo4jNodeTableResult(
  computed(() => props.activeTab.result),
  activeResultGridInstanceKey,
);
const activeGridResult = computed(() => (hasNeo4jNodes.value ? neo4jNodeTable.result.value : props.activeTab.result));
const activeGridSort = computed(() => (hasNeo4jNodes.value ? neo4jNodeTable.sort.value : undefined));

function sortQueryGrid(column: string, columnIndex: number, direction: "asc" | "desc" | null, whereInput?: string, mode?: DataGridSortMode, effectiveOrderBy?: string) {
  if (hasNeo4jNodes.value) neo4jNodeTable.setSort(column, columnIndex, direction);
  else emit("sort", props.activeTab.id, column, columnIndex, direction, whereInput, mode, effectiveOrderBy);
}

async function fetchGridResultForExport(onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void, probeRowLimit = false, tabId = props.activeTab.id) {
  const isNeo4j = activeEffectiveDatabaseType.value === "neo4j";
  const result = await queryStore.fetchTabResultForExport(tabId, onProgress, probeRowLimit);
  if (!result || !isNeo4j) return result;
  markQueryResultRowsRaw(result);
  return projectNeo4jNodeResult(result);
}
function captureGridResultForExport() {
  const fetch = queryStore.captureTabResultForExport(props.activeTab.id);
  const isNeo4j = activeEffectiveDatabaseType.value === "neo4j";
  if (!fetch) return undefined;
  return async (onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void, control?: ExportReadControl) => {
    const result = await fetch(onProgress, control);
    if (!result || !isNeo4j) return result;
    markQueryResultRowsRaw(result);
    return projectNeo4jNodeResult(result);
  };
}
async function loadQueryResultSourceDdl(): Promise<string | undefined> {
  if (props.activeTab.mode !== "query") return undefined;
  return loadQueryResultTransferSourceDdl({
    sql: activeResultExportSql.value,
    databaseType: activeEffectiveDatabaseType.value,
    connectionId: activeResultConnectionId.value,
    database: activeResultDatabase.value,
    schema: activeResultSchema.value,
    catalog: props.activeTab.catalog,
    clientSessionId: props.activeTab.resultClientSessionId ?? props.activeTab.id,
    txnSessionId: props.activeTab.autoCommit === false ? props.activeTab.txnSessionId : undefined,
  });
}
// 固定结果集对应的执行目标，异步生成条件期间切换连接时可识别过期草稿。
const createResultFilterTab = computed(() => {
  const connectionId = activeResultConnectionId.value;
  if (!connectionId) return undefined;
  const catalog = activeResultExecutionTarget.value?.catalog ?? props.activeTab.catalog;
  const database = activeResultDatabase.value;
  const schema = activeResultSchema.value;
  return (sql: string, title = t("grid.editResultWhere")) => queryStore.createTab(connectionId, database, title, "query", schema, sql, catalog, { forceNew: true });
});

function executeResultFilterInNewTab(sql: string) {
  const tabId = createResultFilterTab.value?.(sql, t("grid.filterValueOnServer"));
  if (tabId) emit("executeSql", tabId, sql);
}

function openQueryResultTransfer() {
  if (props.activeTab.result) {
    queryResultTransferSourceTabId.value = props.activeTab.id;
    queryResultTransferOpen.value = true;
  }
}
function loadQueryResultForTransfer(): Promise<QueryResult | undefined> {
  return queryResultTransferSourceTabId.value === props.activeTab.id ? fetchGridResultForExport(undefined, true, queryResultTransferSourceTabId.value) : Promise.resolve(undefined);
}
const activeResultSql = computed(() => resultSqlForGrid(props.activeTab));
const activeResultExportSql = computed(() => queryResultExecutionSql(props.activeTab));
const activeResultSourceAnalysis = computed(() => analyzeEditableQuery(props.activeTab.result?.sourceStatement || activeResultExportSql.value));
const activeResultSourceTable = computed(() => {
  const analysis = activeResultSourceAnalysis.value;
  return analysis?.selectStar && !analysis.sources?.length ? analysis.tableName : undefined;
});
const activeResultSourceSchema = computed(() => activeResultSourceAnalysis.value?.schema ?? activeResultSchema.value);
const activeStatementExecutionMarkers = computed(() =>
  statementExecutionMarkers(
    props.activeTab.sql,
    props.activeTab.results ?? (props.activeTab.result ? [props.activeTab.result] : undefined),
    activeEffectiveDatabaseType.value,
    props.activeTab.resultBaseSql || props.activeTab.lastExecutedSql || props.activeTab.sql,
    props.activeTab.resultEditorFingerprint ?? "",
    props.activeTab.batchSqlExecution,
    activeSqlStatementParameterOptions.value,
  ),
);
const activeElasticsearchJsonResponse = computed(() => elasticsearchJsonResponseForResult(activeEffectiveDatabaseType.value, activeResultSql.value, props.activeTab.result));
/** Whether the active result is an Elasticsearch _source table that also has a raw JSON toggle. */
const activeElasticsearchRawBody = computed(() => {
  if (activeEffectiveDatabaseType.value !== "elasticsearch" && activeEffectiveDatabaseType.value !== "easysearch" && activeEffectiveDatabaseType.value !== "solr") return undefined;
  return props.activeTab.result?.elasticsearch_raw_body;
});
/** ES `_search?profile=true` body extracted from the active result, when present. */
const activeElasticsearchProfileBody = computed(() => elasticsearchProfileBodyForResult(activeEffectiveDatabaseType.value, props.activeTab.result));
/** Only surfaces the "Profile" entry when the response actually carries a profile section. */
const canShowProfile = computed(() => {
  const body = activeElasticsearchProfileBody.value;
  return body !== null && parseElasticsearchProfile(body) !== null;
});
/**
 * Elasticsearch results that carry documents can be read three ways: the
 * Kibana-style document split view (default), the _source table, and the raw
 * JSON response. Other databases never take part in this switch.
 */
type ElasticsearchResultView = "documents" | "table" | "json" | "raw";
const elasticsearchResultView = ref<ElasticsearchResultView>("documents");
const showElasticsearchRawJson = computed(() => elasticsearchResultView.value === "json" || elasticsearchResultView.value === "raw");
watch(
  () => props.activeTab.result?.elasticsearch_raw_body,
  () => {
    // Every new response starts on the document view, like Kibana does.
    elasticsearchResultView.value = "documents";
  },
);
/** Search hits backing the split view; empty for every non-Elasticsearch result. */
const activeElasticsearchDocuments = computed(() => {
  if (activeEffectiveDatabaseType.value !== "elasticsearch" && activeEffectiveDatabaseType.value !== "easysearch") return [];
  return elasticsearchDocumentHitsFromBody(props.activeTab.result?.elasticsearch_raw_body);
});
/**
 * Kibana-style split view. Both gates must hold — an Elasticsearch-family
 * connection AND documents in the result — so relational results keep going
 * straight to DataGrid with no behavioural change.
 */
const hasElasticsearchDocumentView = computed(() => activeElasticsearchDocuments.value.length > 0);
/** Panel view for the raw-body result; the panel's own switch writes back through update:view. */
const elasticsearchPanelView = computed<"raw" | "json" | "document">(() => (elasticsearchResultView.value === "raw" ? "raw" : elasticsearchResultView.value === "json" ? "json" : "document"));
function onElasticsearchPanelViewChange(view: "raw" | "json" | "document") {
  elasticsearchResultView.value = view === "document" ? "documents" : view;
}
const showElasticsearchDocumentSplit = computed(() => elasticsearchResultView.value === "documents" && hasElasticsearchDocumentView.value && !activeElasticsearchJsonResponse.value);
const resultArchiveExporting = ref(false);
const queryResultTransferOpen = ref(false);
const queryResultTransferSourceTabId = ref<string>();
watch(
  () => props.activeTab.id,
  () => {
    // The dialog reads the active tab's result and DDL lazily. Close it when
    // the active tab changes so a pending transfer can never target a
    // different result than the one the user opened it from.
    if (queryResultTransferOpen.value) queryResultTransferOpen.value = false;
    queryResultTransferSourceTabId.value = undefined;
  },
);
const canExportResultArchive = computed(() => props.activeTab.mode === "query" && (!!props.activeTab.result || !!props.activeTab.results?.length || !!props.activeTab.resultRuns?.length));
const resultAutoSave = computed(() => props.activeTab.resultAutoSave === true);
const activeResultRunItem = computed(() => resultRuns.value.find((run) => run.active));
const resultRunRenameOpen = ref(false);
const resultRunRenameId = ref<string | null>(null);
const resultRunRenameTitle = ref("");
const activeResultExecution = computed(() => {
  const tab = props.activeTab;
  const worker = tab.parallelResultRuns?.find((run) => run.id === tab.activeResultRunId);
  return (worker && queryStore.getExecutionTab(worker.id)) ?? tab;
});
const activeResultIsLoading = computed(() => !props.activeTab.redisMonitorActive && isActiveResultLoading(props.activeTab));
const showResultRunTabs = computed(() => resultRuns.value.length > 0 && resultRunDisplayMode.value === "tabs");
const showResultRunSelector = computed(() => resultRuns.value.length > 0 && resultRunDisplayMode.value === "list");
const canCloseQueryResult = computed(() => props.activeTab.mode === "query" && !props.activeTab.isExecuting && !props.activeTab.activeResultRunId && (!!props.activeTab.result || !!props.activeTab.results?.length || props.activeTab.resultEvicted === true));

function updateResultTabsAfterRender() {
  nextTick(() => updateResultTabsScrollbar());
}

function revealActiveResultRunAfterRender() {
  nextTick(() => {
    if (!showResultRunTabs.value) return;
    updateResultTabsScrollbar();
    resultTabsScrollerRef.value?.querySelector<HTMLElement>('[data-active-result-run="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
}

function resultRunIdsWereAppended(previous: string[], current: string[]) {
  return current.length > previous.length && previous.every((id, index) => current[index] === id);
}

watch(
  () => ({
    tabId: props.activeTab.id,
    displayMode: resultRunDisplayMode.value,
    runIds: resultRuns.value.map((run) => run.id),
    activeRunId: activeResultRunItem.value?.id,
    pending: activeResultRunItem.value?.pending,
  }),
  (current, previous) => {
    const switchedTab = current.tabId !== previous.tabId;
    const switchedDisplayMode = current.displayMode !== previous.displayMode;
    const activeRunChanged = current.activeRunId !== previous.activeRunId;

    // Explicit new tabs should be visible immediately. Automatically appended
    // results keep the user's horizontal position stable.
    // Reused result slots, tab/display-mode changes, and keyboard/close flows
    // still reveal the active run when it may be outside the visible strip.
    if (switchedTab || switchedDisplayMode || (activeRunChanged && (current.pending || !resultRunIdsWereAppended(previous.runIds, current.runIds)))) {
      revealActiveResultRunAfterRender();
      return;
    }
    updateResultTabsAfterRender();
  },
);
const summaryItems = computed(() => executionSummaryItems(props.activeTab));
const hasExecutionSummary = computed(() => summaryItems.value.length > 0 || props.activeTab.isExecuting);
const batchExecutionProgress = computed(() => props.activeTab.batchSqlExecution);
const showBatchExecutionProgress = computed(() => {
  const progress = batchExecutionProgress.value;
  if (!progress) return false;
  if (props.activeOutputView === "summary") return summaryItems.value.length > 0;
  return props.activeTab.isExecuting && progress.finishedAt === undefined && progress.total > 1;
});
/**
 * Duration cell for one execution-summary row. A running statement counts live
 * from its own start; settled statements keep the backend-reported time. The
 * stale previous-run duration used to leak into the running row (#16762).
 */
function summaryItemDurationLabel(item: ExecutionSummaryItem): string {
  if (item.status === "running") {
    const batch = batchExecutionProgress.value;
    if (!batch) return "—";
    return formatQueryDuration(runningStatementElapsedMs(batch, item.statementIndex, summaryClock.value || Date.now()));
  }
  return item.executionTimeMs > 0 || item.status === "success" || item.status === "error" ? formatQueryDuration(item.executionTimeMs) : "—";
}
const batchRecovery = computed(() => batchSqlRecoveryState(props.activeTab));
const batchExecutionPercent = computed(() => {
  const progress = batchExecutionProgress.value;
  return progress?.total ? Math.round((progress.completed / progress.total) * 100) : 0;
});
const hasTabularResult = computed(() => {
  if (props.activeTab.result?.columns.length && props.activeTab.result.server_message !== true) return true;
  return visibleResultItems.value.length > 0;
});
const redisConsoleResults = computed(() => (props.activeTab.results?.length ? props.activeTab.results : props.activeTab.result ? [props.activeTab.result] : []));
const canShowRedisConsoleOutput = computed(() => activeEffectiveDatabaseType.value === "redis" && (props.activeTab.isExecuting || redisConsoleResults.value.some((result) => result.execution_error === true || typeof result.redis_console_output === "string")));
const redisResultViewMode = computed<RedisResultViewMode>(() => (activeEffectiveDatabaseType.value === "redis" ? (props.activeTab.uiState?.redisResultViewMode ?? "grid") : "grid"));
const { tier: resultToolbarTier } = useToolbarOverflow(resultToolbarRef, [
  () => props.activeTab.id,
  () => !!props.activeTab.result,
  () => props.activeOutputView,
  () => redisResultViewMode.value,
  () => !!dataGridRef.value?.goToColumnToolbarCapability?.visible,
  () => !!dataGridRef.value?.tableInfoToolbarCapability?.visible,
  () => hideToolbarLabels.value,
  () => settingsStore.editorSettings.showQueryResultDdlButton,
  () => dataGridRef.value?.defaultCopyPreferenceLabel,
]);
const canShowResultOutput = computed(() => hasTabularResult.value || props.activeTab.isExecuting);
const activeGraphAdapter = computed(() => graphAdapterForDatabase(activeEffectiveDatabaseType.value));
const canShowGraphOutput = computed(() => !!activeGraphAdapter.value && !!props.activeTab.result?.graph_data?.nodes.length);
const canShowExplainOutput = computed(() => !!props.activeTab.explainPlan || !!props.activeTab.explainError || !!props.activeTab.explainTableResult || !!props.activeTab.explainTableError || props.activeTab.isExplaining === true);
// A batch can attach server messages to more than one statement result (for
// example a `DO $$ RAISE NOTICE $$` block followed by a SELECT). The messages
// view is scoped to the whole run, so collect every result's messages instead
// of only the active result's — otherwise a statement with no result set
// silently loses its notices once a later statement owns the active result.
const liveResultMessages = computed(() => (activeResultIsLoading.value ? activeResultExecution.value.liveQueryMessages : undefined));
const resultMessages = computed<QueryMessage[]>(() => {
  if (liveResultMessages.value?.length) return liveResultMessages.value;
  const results = props.activeTab.results?.length ? props.activeTab.results : props.activeTab.result ? [props.activeTab.result] : [];
  return visibleQueryMessages(results.flatMap(queryResultMessages), objectSourceCompileErrors.value);
});
const resultMessageCount = computed(() => resultMessages.value.length + (objectSourceCompileErrors.value?.messages.length ?? 0));
const canShowMessagesOutput = computed(() => resultMessageCount.value > 0);
const showStandaloneResultToolbar = computed(() => activeElasticsearchJsonResponse.value || props.activeOutputView !== "result" || (redisResultViewMode.value === "console" && canShowRedisConsoleOutput.value) || !props.activeTab.result || !hasTabularResult.value);
const standaloneResultToolbarCompact = computed(() => isDataGridToolbarCompact(standaloneResultToolbarWidth.value, standaloneResultToolbarViewportWidth.value));

async function saveGraphProperty(entity: GraphNode | GraphEdge, property: GraphProperty, value: string | boolean): Promise<GraphProperty | undefined> {
  const connection = activeResultConnection.value;
  const adapter = activeGraphAdapter.value;
  if (!adapter || connectionIsEffectivelyReadOnly(connection)) throw new Error(t("graph.unavailable"));
  const tab = props.activeTab;
  const result = tab.result;
  const connectionId = activeResultConnectionId.value;
  const database = activeResultDatabase.value;
  if (!result?.graph_data || !connectionId || !database) throw new Error(t("graph.resultChanged"));
  const generation = tab.resultViewGeneration;
  const sourceKey = graphViewKey.value;
  const isCurrent = () => props.activeTab === tab && graphViewKey.value === sourceKey && (generation !== undefined ? !!tab.result?.graph_data : tab.result === result);
  const statement = adapter.buildPropertyUpdate(entity, property, value);
  const production = productionContextForDatabase(connection, database);
  if (production.active) {
    const confirmed = await productionSafetyStore.requestConfirmation({ sql: statement, connectionName: connection?.name, database, productionDatabases: production.databases, source: t("graph.title") });
    if (!confirmed) return undefined;
  }
  const currentConnection = connectionStore.getConfig(connectionId);
  if (!isCurrent() || !currentConnection || connectionIsEffectivelyReadOnly(currentConnection)) throw new Error(t("graph.resultChanged"));
  const response = await api.executeQuery(connectionId, database, statement, undefined, undefined, { maxRows: 1 });
  if (!isCurrent()) return undefined;
  if (response.execution_error) throw new Error(response.error?.detail ?? t("graph.updateFailed"));
  if (response.rows.length === 0) throw new Error(t("graph.conflict"));
  const updated = graphPropertyFromUpdateResult(response, property);
  // A failed WHEN condition may still yield the stored value.
  if (!adapter.matchesPropertyValue(updated, value)) throw new Error(t("graph.conflict"));
  adapter.applyPropertyUpdate(tab.result!, entity, property, updated);
  return updated;
}

async function expandGraphNode(node: GraphNode): Promise<GraphResult | undefined> {
  const adapter = activeGraphAdapter.value;
  const tab = props.activeTab;
  const result = tab.result;
  const connectionId = activeResultConnectionId.value;
  const database = activeResultDatabase.value;
  const generation = tab.resultViewGeneration;
  const sourceKey = graphViewKey.value;
  if (!adapter || !connectionId || !database) return undefined;
  const response = await api.executeQuery(connectionId, database, adapter.buildExpand(node), undefined, undefined, { maxRows: 200 });
  if (props.activeTab !== tab || graphViewKey.value !== sourceKey || (generation === undefined && tab.result !== result)) return undefined;
  if (response.execution_error) throw new Error(response.error?.detail ?? t("graph.unavailable"));
  return extractGraphCells(response).graph_data;
}
let standaloneResultToolbarResizeObserver: ResizeObserver | undefined;

function updateStandaloneResultToolbarDimensions() {
  standaloneResultToolbarWidth.value = standaloneResultToolbarRef.value?.clientWidth ?? 0;
  standaloneResultToolbarViewportWidth.value = typeof window === "undefined" ? 0 : window.innerWidth;
}

function setRedisResultViewMode(mode: RedisResultViewMode) {
  if (activeEffectiveDatabaseType.value !== "redis") return;
  queryStore.updateTabUiState(props.activeTab.id, { redisResultViewMode: mode });
}

function selectOutputView(tabId: string, view: TabOutputView) {
  const tab = props.activeTab;
  if (tab.id === tabId && (tab.isExecuting || tab.resultOutput)) {
    const output = (tab.resultOutput ??= {});
    output.selectedViewWhileRunning = tab.isExecuting ? view : undefined;
    output.autoSwitchedToMessages = false;
  }
  queryStore.updateTabUiState(tabId, { activeOutputView: view });
  emit("update:activeOutputView", tabId, view);
}

function observeStandaloneResultToolbar() {
  standaloneResultToolbarResizeObserver?.disconnect();
  standaloneResultToolbarResizeObserver = undefined;
  const toolbar = standaloneResultToolbarRef.value;
  updateStandaloneResultToolbarDimensions();
  if (toolbar && typeof ResizeObserver !== "undefined") {
    standaloneResultToolbarResizeObserver = new ResizeObserver(updateStandaloneResultToolbarDimensions);
    standaloneResultToolbarResizeObserver.observe(toolbar);
  }
}

watch(standaloneResultToolbarRef, observeStandaloneResultToolbar, { flush: "post" });
type MongoQueryGridChanges = {
  dirtyRows: Map<number, Map<number, MongoInputValue>>;
  deletedRows: Set<number>;
  newRows: MongoInputValue[][];
  columns: string[];
  rows: MongoInputValue[][];
};
const mongoQueryResultSaveHandler = computed<CustomSaveHandler | undefined>(() => {
  const tab = props.activeTab;
  const target = tab.mongoEditTarget;
  if (tab.mode !== "query" || activeEffectiveDatabaseType.value !== "mongodb" || !target || !activeResultConnectionId.value || !activeResultDatabase.value || !tab.result) return undefined;
  if (!tab.result.columns.includes(target.idColumn)) return undefined;

  const editTarget = { idColumn: target.idColumn, documentAt: (rowIdx: number) => tab.result?.mongo_documents?.[rowIdx] };
  function deleteIdForRow(id: unknown, rowIndex: number) {
    const canonicalDocument = tab.result?.mongo_copy_documents?.[rowIndex] as Record<string, unknown> | undefined;
    return serializeMongoDeleteId(id, canonicalDocument?._id);
  }

  const save: CustomSaveHandler["save"] = async (changes: MongoQueryGridChanges) => {
    if (changes.newRows.length > 0) {
      throw new Error("MongoDB query result editing does not support inserting rows.");
    }
    if (!changes.columns.includes(target.idColumn)) throw new Error("No _id column");
    for (const operation of buildMongoQueryResultOperations(changes, editTarget)) {
      if (operation.kind === "delete") {
        await api.mongoDeleteDocument(activeResultConnectionId.value, activeResultDatabase.value, target.collection, deleteIdForRow(operation.id, operation.rowIndex));
      } else {
        await api.mongoUpdateDocument(activeResultConnectionId.value, activeResultDatabase.value, target.collection, serializeMongoDocumentId(operation.id), JSON.stringify(operation.update));
      }
    }
  };

  const preview: CustomSaveHandler["preview"] = async (changes: MongoQueryGridChanges) =>
    buildMongoQueryResultOperations(changes, editTarget).map((operation) => formatMongoQueryResultOperationPreview(target.collection, operation, operation.kind === "delete" ? deleteIdForRow(operation.id, operation.rowIndex) : undefined));

  const applySavedChanges: NonNullable<CustomSaveHandler["applySavedChanges"]> = ({ dirtyRows, columns }) => {
    const documents = tab.result?.mongo_documents;
    if (!documents) return;

    // Replace the raw array only after every backend update succeeds, keeping
    // the grid and JSON preview atomic when a multi-row save partially fails.
    if (tab.resultLocalSortOriginalMongoDocuments) {
      tab.resultLocalSortOriginalMongoDocuments = applyMongoGridChangesToDocumentBaseline(tab.resultLocalSortOriginalMongoDocuments, documents, dirtyRows, columns);
    }
    tab.result!.mongo_documents = documents.map((document, rowIdx) => {
      const changes = dirtyRows.get(rowIdx);
      return changes ? applyMongoGridChangesToDocument(document, changes, columns) : document;
    });
    const copyDocuments = tab.result!.mongo_copy_documents;
    if (copyDocuments) {
      if (tab.resultLocalSortOriginalMongoCopyDocuments) {
        tab.resultLocalSortOriginalMongoCopyDocuments = applyMongoGridChangesToDocumentBaseline(tab.resultLocalSortOriginalMongoCopyDocuments, copyDocuments, dirtyRows, columns);
      }
      tab.result!.mongo_copy_documents = copyDocuments.map((document, rowIdx) => {
        const changes = dirtyRows.get(rowIdx);
        return changes ? applyMongoGridChangesToDocument(document, changes, columns) : document;
      });
    }
  };

  return { save, preview, applySavedChanges, canInsert: false, canDelete: true, supportsInsert: false, readonlyColumns: [target.idColumn], targetLabel: target.collection };
});
const influxDbV1DeleteSaveHandler = computed<CustomSaveHandler | undefined>(() => {
  const tab = props.activeTab;
  const result = tab.result;
  const tableMeta = activeTableMeta.value;
  const connection = connectionStore.getConfig(tab.connectionId) ?? props.activeConnection;
  const database = activeDataTabExecutionDatabase.value;
  if (tab.mode !== "data" || tab.tableMetaPending || !result || !tableMeta || !tab.connectionId || !database.trim()) return undefined;

  const target = resolveInfluxDbV1DeleteTarget({
    connection,
    measurement: tableMeta.tableName,
    tableColumns: tableMeta.columns,
    resultColumns: result.columns,
  });
  if (!target) return undefined;

  const preview: NonNullable<CustomSaveHandler["preview"]> = async (changes) => buildInfluxDbV1DeleteStatements(target, changes);
  const save: CustomSaveHandler["save"] = async (changes) => {
    const statements = buildInfluxDbV1DeleteStatements(target, changes);
    if (statements.length === 0) throw new Error("InfluxDB deletion requires at least one guarded statement.");
    for (const statement of statements) {
      await api.executeQuery(tab.connectionId, database, statement);
    }
  };

  return {
    save,
    preview,
    canInsert: false,
    canUpdate: false,
    canDelete: true,
    canDeleteRow: (_sourceIndex, row) => canDeleteInfluxDbV1Row(target, row),
    confirmation: "influxdb-v1-delete",
    reloadOnFailure: true,
    supportsInsert: false,
    readonlyColumns: [...result.columns],
    targetLabel: target.measurement,
  };
});
const resultsPaneOpen = ref(false);
const resultsPaneSize = ref(Number(safeLocalStorageGet("dbx-results-pane-size")) || DEFAULT_QUERY_RESULTS_PANE_SIZE);
// In editor-only mode the results pane is never mounted in this splitpanes,
// so the editor pane must stay at 100%: a reactive size update alone does not
// re-normalize a single pane, and shrinking it would leave a blank dead zone.
const editorPaneSize = computed(() => (props.editorOnly || !resultsPaneOpen.value ? 100 : 100 - resultsPaneSize.value));
const queryRunningElapsed = ref(0);
// Wall clock shared by the execution-summary rows so the statement that is still
// running shows a live duration instead of the previous run's (#16762).
const summaryClock = ref(0);
const sourceLoadElapsed = ref(0);
const ddlLoadElapsed = ref(0);
const objectSourceSaveElapsed = ref(0);

function toggleResultsPane(): boolean {
  if (props.activeTab.mode !== "query" || !hasQueryOutput.value) return false;
  resultsPaneOpen.value = !resultsPaneOpen.value;
  return true;
}

function focusSqlEditor(): boolean {
  return props.activeTab.mode === "query" && !props.resultOnly && (queryEditorRef.value?.focusEditor?.() ?? false);
}

const pendingGridCopy = shallowRef<{ isValid: () => boolean; started: boolean }>();
let gridCopyRequest = 0;
function copyActiveResult(isWorkspaceValid: () => boolean = () => true): boolean {
  if (props.editorOnly || !hasFocusableQueryResult(props.activeTab) || activeElasticsearchJsonResponse.value || redisResultViewMode.value !== "grid" || !isWorkspaceValid()) return false;
  const request = ++gridCopyRequest;
  const tabId = props.activeTab.id;
  const result = props.activeTab.result;
  const generation = props.activeTab.resultViewGeneration;
  const isValid = () => request === gridCopyRequest && isWorkspaceValid() && props.activeTab.id === tabId && props.activeTab.result === result && props.activeTab.resultViewGeneration === generation && props.activeOutputView === "result";
  pendingGridCopy.value = { isValid, started: false };
  if (!props.resultOnly) resultsPaneOpen.value = true;
  // 复制结果表格 = 切到 table 视图；showElasticsearchRawJson 由 elasticsearchResultView 派生（computed 只读）
  elasticsearchResultView.value = "table";
  selectOutputView(tabId, "result");
  return true;
}

watch(
  [pendingGridCopy, dataGridRef, () => props.activeTab.id, () => props.activeTab.result, () => props.activeTab.resultViewGeneration, () => props.activeOutputView],
  () => {
    const request = pendingGridCopy.value;
    if (!request) return;
    if (!request.isValid()) {
      ++gridCopyRequest;
      pendingGridCopy.value = undefined;
      return;
    }
    const grid = dataGridRef.value;
    if (!grid || request.started) return;
    request.started = true;
    void grid
      .copyActiveResult(request.isValid)
      .catch((error: unknown) => {
        if (request.isValid()) toast(t("grid.copyFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
      })
      .finally(() => {
        if (pendingGridCopy.value === request) pendingGridCopy.value = undefined;
      });
  },
  { flush: "post" },
);
onUnmounted(() => {
  ++gridCopyRequest;
  pendingGridCopy.value = undefined;
});

const pendingGridFocus = shallowRef<{ tabId: string; result: QueryResult; source: Element | null }>();
function cancelResultGridFocus() {
  pendingGridFocus.value = undefined;
}

function focusResultGrid(): boolean {
  if (props.editorOnly || !hasFocusableQueryResult(props.activeTab) || activeElasticsearchJsonResponse.value || redisResultViewMode.value !== "grid") return false;
  pendingGridFocus.value = { tabId: props.activeTab.id, result: props.activeTab.result!, source: document.activeElement };
  if (!props.resultOnly) resultsPaneOpen.value = true;
  // 聚焦结果表格 = 切到 table 视图；showElasticsearchRawJson 由 elasticsearchResultView 派生（computed 只读）
  elasticsearchResultView.value = "table";
  selectOutputView(props.activeTab.id, "result");
  return true;
}

// The grid is async and may not exist until a collapsed pane or another output
// view has rendered. Fulfil only the current request, without stealing focus
// after the user switches tabs, results, or another control.
watch(
  [pendingGridFocus, dataGridRef, () => props.activeTab.id, () => props.activeTab.result, () => props.activeOutputView],
  () => {
    const request = pendingGridFocus.value;
    if (!request) return;
    if (props.activeTab.id !== request.tabId || props.activeTab.result !== request.result || props.activeOutputView !== "result" || (document.activeElement !== request.source && document.activeElement !== document.body)) {
      cancelResultGridFocus();
      return;
    }
    if (dataGridRef.value) {
      cancelResultGridFocus();
      dataGridRef.value.focusGrid();
    }
  },
  { flush: "post" },
);

/**
 * The "hide results" chevron. In the shared result surface (result-only) the
 * local resultsPaneOpen ref is inert — the pane is always rendered there and
 * the real collapse state lives in SqlEditorWorkspace.showResultPane — so the
 * chevron bubbles a toggle event up instead. Per-tab surfaces (data tabs)
 * keep the local collapse behavior.
 */
function handleHideResultsPane() {
  if (props.resultOnly) {
    emit("toggleResultsPane");
  } else {
    resultsPaneOpen.value = false;
  }
}

function onResultsSplitResize() {
  beginPanelResize();
}
function onResultsResized(payload: { panes: { size: number }[] }) {
  endPanelResize();
  const resultsPane = payload.panes[1];
  if (resultsPane?.size != null && resultsPane.size >= 20 && resultsPane.size <= 85) {
    resultsPaneSize.value = resultsPane.size;
    safeLocalStorageSet("dbx-results-pane-size", String(resultsPane.size));
  }
}
let queryRunningElapsedFrame: number | undefined;

function stopRunningElapsedTimer() {
  if (queryRunningElapsedFrame !== undefined) {
    window.cancelAnimationFrame(queryRunningElapsedFrame);
    queryRunningElapsedFrame = undefined;
  }
}

/** 源码仍在加载（未失败）时的开始时间；用于耗时显示与 rAF 循环的续期判断。 */
function pendingSourceLoadStartedAt(): number | undefined {
  const load = props.activeTab.sourceLoad;
  return load && !load.error ? load.startedAt : undefined;
}

/** DDL 新标签仍在加载（未失败）时的开始时间；与源码加载共用同一个 rAF 循环。 */
function pendingDdlLoadStartedAt(): number | undefined {
  const load = props.activeTab.ddlLoad;
  return load && !load.error ? load.startedAt : undefined;
}

// 一个 rAF 循环同时驱动「查询执行中」「对象源码加载中」「DDL 加载中」三个耗时显示：
// issue #9035 的核心体感就是「不知道要等多久」，所以源码加载也要显示已耗时。
function updateRunningElapsed() {
  const startedAt = activeResultExecution.value.queryExecutionStartedAt;
  queryRunningElapsed.value = props.activeTab.isExecuting && startedAt ? Math.max(0, Date.now() - startedAt) : 0;
  summaryClock.value = Date.now();
  const sourceStartedAt = pendingSourceLoadStartedAt();
  sourceLoadElapsed.value = sourceStartedAt ? Math.max(0, Date.now() - sourceStartedAt) : 0;
  const ddlStartedAt = pendingDdlLoadStartedAt();
  ddlLoadElapsed.value = ddlStartedAt ? Math.max(0, Date.now() - ddlStartedAt) : 0;
  const saveStartedAt = props.activeTab.objectSourceSave?.startedAt;
  objectSourceSaveElapsed.value = saveStartedAt ? Math.max(0, Date.now() - saveStartedAt) : 0;
}

function startRunningElapsedTimer() {
  stopRunningElapsedTimer();
  updateRunningElapsed();
  const isTicking = () => (props.activeTab.isExecuting && !!props.activeTab.queryExecutionStartedAt) || pendingSourceLoadStartedAt() !== undefined || pendingDdlLoadStartedAt() !== undefined || !!props.activeTab.objectSourceSave;
  if (!isTicking()) return;
  const updateOnNextFrame = () => {
    updateRunningElapsed();
    if (isTicking()) {
      queryRunningElapsedFrame = window.requestAnimationFrame(updateOnNextFrame);
    }
  };
  queryRunningElapsedFrame = window.requestAnimationFrame(updateOnNextFrame);
}

const queryRunningElapsedSeconds = computed(() => formatElapsedSeconds(queryRunningElapsed.value));
const sourceLoadElapsedSeconds = computed(() => formatElapsedSeconds(sourceLoadElapsed.value));
const ddlLoadElapsedSeconds = computed(() => formatElapsedSeconds(ddlLoadElapsed.value));
const objectSourceSaveElapsedSeconds = computed(() => formatElapsedSeconds(objectSourceSaveElapsed.value));
// Saving runs validate -> prepare -> execute -> verify, each a backend round trip.
// Naming the phase turns a blank wait into visible progress.
// Compilation errors belong to the object they were reported for; a reused tab must
// not point its error lines at unrelated source.
const objectSourceCompileErrors = computed(() => currentCompilerReport(props.activeTab));
const compilerErrorLines = computed(() => objectSourceCompileErrors.value?.messages.filter((item) => item.attribute === "ERROR" && !item.unlocated).map((item) => item.line));
function dismissCompilerErrors() {
  queryStore.setObjectSourceCompileErrors(props.activeTab.id, undefined);
  if (!resultMessages.value.length) selectOutputView(props.activeTab.id, "result");
}
function revealCompileError(position: { line: number; column: number }) {
  queryStore.revealEditorPosition(props.activeTab.id, position);
}
const objectSourceSaveLabel = computed(() => {
  const stage = props.activeTab.objectSourceSave?.stage;
  if (!stage) return "";
  return t(`objects.sourceSaveStage.${stage}`);
});

watch(
  () =>
    [
      props.activeTab.id,
      props.activeTab.isExecuting,
      props.activeTab.queryExecutionStartedAt,
      props.activeTab.sourceLoad?.startedAt,
      props.activeTab.sourceLoad?.error,
      props.activeTab.ddlLoad?.startedAt,
      props.activeTab.ddlLoad?.error,
      props.activeTab.objectSourceSave?.startedAt,
      props.activeTab.objectSourceSave?.stage,
    ] as const,
  startRunningElapsedTimer,
  {
    immediate: true,
  },
);

onUnmounted(() => {
  stopRunningElapsedTimer();
  standaloneResultToolbarResizeObserver?.disconnect();
  window.removeEventListener("dbx-refresh-active-kv-browser", onRefreshActiveKvBrowser);
  window.removeEventListener("dbx-refresh-object-browser", onRefreshObjectBrowser);
  window.removeEventListener("resize", updateStandaloneResultToolbarDimensions);
  window.visualViewport?.removeEventListener("resize", updateStandaloneResultToolbarDimensions);
  window.removeEventListener("dbx:ui-scale-applied", updateStandaloneResultToolbarDimensions);
});

watch(
  hasQueryOutput,
  (hasOutput) => {
    resultsPaneOpen.value = hasOutput ? true : false;
  },
  { immediate: true },
);

watch(
  () => props.activeTab.id,
  () => {
    resultsPaneOpen.value = hasQueryOutput.value;
  },
);

const singleOutputStatement = computed(() => props.activeTab.resultOutput?.statementCount === 1 && (props.activeTab.batchSqlExecution?.total ?? 1) === 1);
watch(
  () => liveResultMessages.value?.length ?? 0,
  (count, previousCount) => {
    if (
      count > 0 &&
      !previousCount &&
      (!singleOutputStatement.value || settingsStore.editorSettings.nonTabularOutput !== "summary") &&
      !props.activeTab.resultOutput?.selectedViewWhileRunning &&
      props.activeTab.isExecuting &&
      !props.editorOnly &&
      !hasTabularResult.value &&
      (props.activeOutputView === "result" || props.activeOutputView === "summary")
    ) {
      const output = (props.activeTab.resultOutput ??= {});
      output.autoSwitchedToMessages = true;
      queryStore.updateTabUiState(props.activeTab.id, { activeOutputView: "messages" });
      emit("update:activeOutputView", props.activeTab.id, "messages");
    }
  },
);

watch(
  () => [props.activeTab.id, props.activeTab.result, props.activeTab.results, props.activeTab.isExecuting, props.activeTab.batchSqlExecution, props.activeOutputView] as const,
  () => {
    // The output view belongs to the shared result surface. An editor-only
    // surface (a background group's editor) must never redirect the global
    // view when its own tab finishes executing.
    if (props.editorOnly) return;
    // Show statement-by-statement progress only when summary is the configured
    // default; otherwise this watcher would override the execution entry point's
    // result-grid selection. Record the switch per run so a user's subsequent
    // manual view selection survives progress updates.
    const batchExecution = props.activeTab.batchSqlExecution;
    if (settingsStore.editorSettings.multiStatementDefaultView === "summary" && batchExecution && batchExecution.finishedAt === undefined && batchExecution.total > 1 && props.activeOutputView === "result" && props.activeTab.uiState?.batchSummaryExecutionId !== batchExecution.executionId) {
      queryStore.updateTabUiState(props.activeTab.id, { activeOutputView: "summary", batchSummaryExecutionId: batchExecution.executionId });
      emit("update:activeOutputView", props.activeTab.id, "summary");
      return;
    }
    if (props.activeTab.isExecuting) return;
    if (props.activeOutputView === "graph" && !canShowGraphOutput.value) {
      emit("update:activeOutputView", props.activeTab.id, "result");
      return;
    }
    if (!props.activeTab.resultOutput?.selectedViewWhileRunning && hasExecutionSummary.value && (!hasTabularResult.value || props.activeTab.result?.server_message === true) && props.activeOutputView === "result") {
      const result = props.activeTab.result;
      emit("update:activeOutputView", props.activeTab.id, result ? defaultViewForResult(result, undefined, singleOutputStatement.value ? settingsStore.editorSettings.nonTabularOutput : undefined) : "summary");
      return;
    }
  },
  { immediate: true },
);

watch(
  () => [props.activeTab.isExecuting, props.activeTab.isExplaining],
  ([isExecuting, isExplaining]) => {
    if (isExecuting || isExplaining) resultsPaneOpen.value = true;
  },
);

watch(
  () => props.activeTab.result,
  (result) => {
    if (!result) return;
    if (!isDebugLoggingEnabled()) return;
    const startedAt = performance.now();
    appendDebugLog("info", "[DBX][ContentArea:result:observed]", {
      tabId: props.activeTab.id,
      rowCount: result.rows.length,
      columnCount: result.columns.length,
      backendMs: result.execution_time_ms,
      isExecuting: props.activeTab.isExecuting,
    });
    nextTick(() => {
      appendDebugLog("info", "[DBX][ContentArea:result:nextTick]", {
        tabId: props.activeTab.id,
        elapsed: `${Math.round(performance.now() - startedAt)}ms`,
        isExecuting: props.activeTab.isExecuting,
      });
      requestAnimationFrame(() => {
        appendDebugLog("info", "[DBX][ContentArea:result:first-frame]", {
          tabId: props.activeTab.id,
          elapsed: `${Math.round(performance.now() - startedAt)}ms`,
          isExecuting: props.activeTab.isExecuting,
        });
      });
    });
  },
);

let executionCompletion: { tabId: string; sql: string; editor: typeof queryEditorRef.value; cancelCount: number; executionId?: string; revoked: boolean } | undefined;

function revokeExecutionErrorFocus(event: Event) {
  const detail = (event as CustomEvent<{ fromTabId?: string; tabId?: string }>).detail;
  if (executionCompletion && (detail?.fromTabId === executionCompletion.tabId || (!detail?.fromTabId && detail?.tabId !== executionCompletion.tabId))) executionCompletion.revoked = true;
}

onUnmounted(() => {
  executionCompletion = undefined;
  window.removeEventListener("dbx:before-tab-switch", revokeExecutionErrorFocus);
});

watch(
  () => [props.activeTab.id, props.activeTab.isExecuting, props.activeTab.executionId, props.activeTab.cancelRequestCount ?? 0, props.activeTab.isCancelling] as const,
  ([tabId, isExecuting, executionId, cancelCount, isCancelling], [previousTabId, wasExecuting]) => {
    if (tabId !== previousTabId) {
      executionCompletion = undefined;
      return;
    }
    if (isExecuting && !wasExecuting) {
      const editor = queryEditorRef.value;
      executionCompletion = { tabId, sql: props.activeTab.sql, editor, cancelCount, executionId, revoked: false };
      // An immediately executed tab can still have the async editor's loading component mounted.
      editor?.beginExecutionViewportTracking?.();
    }
    const completion = executionCompletion;
    if (completion) {
      if (isCancelling || cancelCount !== completion.cancelCount) completion.revoked = true;
      if (isExecuting && executionId) completion.executionId = executionId;
    }
    if (!isExecuting && wasExecuting) {
      const result = props.activeTab.result;
      const error = result && isQueryExecutionErrorResult(result);
      // Errors are only located for an execution tracked from its start; a plain
      // success still restores the cursor for a completion observed mid-flight.
      if (!completion && error) return;
      nextTick(() => {
        requestAnimationFrame(() => {
          if (props.activeTab.id !== tabId || props.activeTab.isExecuting) return;
          if (completion) {
            if (executionCompletion !== completion || queryEditorRef.value !== completion.editor) return;
            executionCompletion = undefined;
          } else if (executionCompletion) {
            return;
          }
          const report = objectSourceCompileErrors.value;
          const compilation = report?.executionId && report.executionId === result?.sourceExecutionId;
          if (error || compilation) {
            if (!completion || completion.revoked || !completion.executionId || result?.sourceExecutionId !== completion.executionId || props.activeTab.sql !== completion.sql || props.activeTab.result !== result) return;
            if (compilation) {
              const first = firstCompilerErrorPosition(report);
              if (first) revealCompileError(first);
              return;
            }
            const mapped = sqlErrorEditorOffset(activeResultErrorOffsetOptions());
            if (mapped) completion.editor?.scrollCursorIntoView?.(mapped.offset);
          } else {
            (completion?.editor ?? queryEditorRef.value)?.scrollCursorIntoView?.();
          }
        });
      });
    }
  },
  { flush: "sync" },
);

// Table toolbox handlers
function handleTableImport() {
  const tab = props.activeTab;
  const tableMeta = activeDataTabTableMeta.value;
  if (!tableMeta || !tab.connectionId) return;
  connectionStore.tableImportSource = {
    connectionId: tab.connectionId,
    database: tab.database,
    schema: tableMeta.schema,
    tableName: tableMeta.tableName,
  };
}

function handleTableDataGenerate() {
  const tab = props.activeTab;
  const tableMeta = activeDataTabTableMeta.value;
  if (!tableMeta || !tab.connectionId) return;
  connectionStore.tableDataGenerateSource = {
    connectionId: tab.connectionId,
    database: tab.database,
    schema: tableMeta.schema,
    tableName: tableMeta.tableName,
  };
}

// Column info panel handlers
async function onHandleClickColumn(matchedCols: Array<{ name: string; table: string; schema?: string }>, errorMsg?: string) {
  if (!props.activeTab.connectionId || !props.activeTab.database) return;

  // If error or no columns, silently ignore — don't show the panel
  if (errorMsg || matchedCols.length === 0) return;

  columnInfoLoading.value = true;
  columnInfoError.value = undefined;

  try {
    // Fetch full column details from API
    const apiModule = await import("@/lib/backend/api");
    const results: ColumnInfo[] = [];

    for (const matchedCol of matchedCols) {
      const querySchema = matchedCol.schema || props.activeTab.database || "";
      try {
        const fullColumns = await apiModule.getColumns(props.activeTab.connectionId, props.activeTab.database, querySchema, matchedCol.table);
        for (const col of fullColumns) {
          if (col.name === matchedCol.name) {
            results.push({
              name: col.name,
              table: matchedCol.table,
              dataType: col.data_type,
              isNullable: col.is_nullable,
              columnDefault: col.column_default,
              isPrimaryKey: col.is_primary_key,
              comment: col.comment,
              extra: col.extra,
              identitySeed: col.identity_seed,
              identityIncrement: col.identity_increment,
              identityCurrent: col.identity_current,
            });
          }
        }
      } catch {
        // Skip tables that fail
      }
    }

    columnInfoColumns.value = results;
  } catch (e: any) {
    // Silently ignore errors
    console.error("[DBX] Failed to fetch column info:", e);
    return;
  } finally {
    columnInfoLoading.value = false;
    showColumnInfo.value = true;
  }
}

function closeColumnInfo() {
  showColumnInfo.value = false;
  columnInfoColumns.value = [];
  columnInfoError.value = undefined;
}

function onHandleClickTable(target: SqlObjectNavigationTarget) {
  emit("clickTable", props.activeTab.id, target);
}

function onLocateObjectTable(target: ContentAreaSurfaceEmits["openObjectTable"][1]) {
  const isMongo = props.activeConnection?.db_type === "mongodb";
  emit("locate-tab", {
    id: props.activeTab.id,
    title: target.tableName,
    connectionId: props.activeTab.connectionId,
    database: props.activeTab.database,
    schema: target.schema,
    catalog: target.catalog,
    mode: isMongo ? "mongo" : "data",
    sql: isMongo ? target.tableName : "",
    isExecuting: false,
    tableMeta: { ...target, columns: [], primaryKeys: [] },
  });
}

function onHandleViewTableData(target: SqlObjectNavigationTarget) {
  emit("viewTableData", props.activeTab.id, target);
}

/**
 * The structure/DDL editor only owns the object identity, so build the
 * navigation target from the active tab and reuse the same "view data" path as
 * the SQL editor context menu (issue #6724).
 */
function onHandleStructureViewData() {
  const tab = props.activeTab;
  const meta = tab.tableMeta;
  const tableName = tab.structureTableName || meta?.tableName;
  if (!tableName) return;
  emit("viewTableData", tab.id, {
    name: tableName,
    database: meta?.database || tab.database,
    schema: meta?.schema || tab.schema,
    type: tab.structureTableType || "table",
  });
}

/**
 * Loads the DDL of the active DDL viewer tab. Serves the toolbar refresh, the
 * in-place retry, and the initial pending load of a freshly created tab (which
 * renders the loading state instead of an editor): a pending load that fails
 * lands in the tab itself with an in-place retry, while a refresh of
 * already-loaded content only reports through a toast.
 */
async function loadActiveDdlViewer(force: boolean) {
  const tab = props.activeTab;
  if (!tab.ddlViewer) return;
  const generation = ++ddlRefreshGeneration;
  ddlRefreshInProgress.value = true;
  const pendingLoad = !!tab.ddlLoad;
  tab.ddlLoad = { startedAt: Date.now() };
  try {
    await queryStore.loadDdlViewerTab(tab.id, force);
    if (generation === ddlRefreshGeneration && !pendingLoad && tab.ddlLoad?.error) {
      toast(t("contextMenu.ddlRefreshFailed", { message: tab.ddlLoad.error }), 5000);
      tab.ddlLoad = undefined;
    }
  } finally {
    if (generation === ddlRefreshGeneration) ddlRefreshInProgress.value = false;
  }
}

// #16698: a DDL tab keeps its own switches, so two DDL tabs -- or a tab and the
// dialog that opened it -- no longer drag each other along. The editor settings
// only supply the initial value.
const ddlViewerPreferences = computed<DdlTextPreferences>(() => ddlTextPreferencesFrom(props.activeTab.ddlViewer?.preferences ?? settingsStore.editorSettings));
// #16751: each DDL tab owns its raw/formatted display mode locally, seeded from the
// editor default when opened; toggling never writes back to settingsStore.
const ddlViewerDisplayMode = computed<DdlDisplayMode>(() => props.activeTab.ddlViewer?.displayMode ?? resolveInitialDdlDisplayMode(settingsStore.editorSettings.ddlDisplayMode, activeEffectiveDatabaseType.value));
const ddlViewerFormatting = computed(() => queryStore.isDdlViewerFormatting(props.activeTab.id));
const ddlViewerControlsDisabled = computed(() => ddlRefreshInProgress.value || ddlViewerFormatting.value || !!props.activeTab.ddlLoad);
function effectiveSeparateDdlIndexes(preferences: DdlTextPreferences | undefined): boolean {
  return preferences?.separateDdlIndexes ?? settingsStore.editorSettings.separateDdlIndexes;
}
function setDdlViewerPreferences(preferences: DdlTextPreferences) {
  const viewer = props.activeTab.ddlViewer;
  if (!viewer) return;
  viewer.preferences = preferences;
}
async function setDdlViewerDisplayMode(mode: DdlDisplayMode) {
  const tab = props.activeTab;
  const viewer = tab.ddlViewer;
  if (!viewer || ddlViewerControlsDisabled.value) return;
  if (mode === ddlViewerDisplayMode.value && (mode === "original" ? viewer.originalSource !== undefined : viewer.formattedSource !== undefined)) return;
  if (viewer.originalSource === undefined && (mode === "original" || viewer.formattedSource === undefined)) {
    const previousMode = viewer.displayMode;
    viewer.displayMode = mode;
    await loadActiveDdlViewer(false);
    if (viewer.originalSource === undefined) viewer.displayMode = previousMode;
    return;
  }
  const result = await queryStore.setDdlViewerDisplayMode(tab.id, mode);
  if (!result.ok && result.error) toast(result.error, 3000);
}

watch(
  [() => props.activeTab.id, () => props.activeTab.ddlViewer?.preferences, () => settingsStore.editorSettings.includeDdlStorage, () => settingsStore.editorSettings.compactDdlSql, () => settingsStore.editorSettings.separateDdlIndexes, () => settingsStore.editorSettings.includeDdlSchema],
  (current, previous) => {
    if (previous && current[0] !== previous[0]) {
      ddlRefreshGeneration++;
      ddlRefreshInProgress.value = false;
    }
    const tab = props.activeTab;
    const viewer = tab.ddlViewer;
    const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(tab.connectionId) ?? props.activeConnection);
    const supportsStorage = supportsDdlStoragePreference(databaseType);
    if (!viewer || (!supportsStorage && !supportsDdlSchemaPreference(databaseType))) return;
    // #16698: once a tab owns its switches, changing the editor defaults no longer
    // re-renders it; a tab restored from an older session (no copy yet) still
    // follows the settings, exactly as before.
    const preferencesMoved = !!previous && current[1] !== previous[1];
    // A tab that still has to fetch its DDL keeps going even when it already owns a copy.
    if (viewer.preferences && !preferencesMoved && viewer.displaySource !== undefined) return;
    const preferences = ddlViewerPreferences.value;
    const indexChanged = supportsStorage && !!previous && current[0] === previous[0] && effectiveSeparateDdlIndexes(current[1]) !== effectiveSeparateDdlIndexes(previous[1]);
    if (tab.ddlLoad && !tab.ddlLoad.error && !indexChanged) return;
    if (viewer.displaySource !== undefined && (!supportsStorage || viewer.separateIndexes === preferences.separateDdlIndexes) && !tab.ddlLoad?.error) {
      if (indexChanged) {
        tab.ddlLoad = undefined;
        ddlRefreshGeneration++;
        ddlRefreshInProgress.value = false;
      }
      const displayed = applyDdlTextPreferences(viewer.displaySource, databaseType, preferences, {
        dialect: viewer.formatDialect ?? sqlFormatDialectForDbType(databaseType),
        schema: viewer.explicitOwner,
        quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(tab.connectionId),
      });
      queryStore.updateSql(tab.id, displayed);
      tab.originalSql = displayed;
      return;
    }
    tab.ddlLoad = { startedAt: Date.now() };
    void loadActiveDdlViewer(false);
  },
  { immediate: true },
);

function refreshDdlViewer() {
  void loadActiveDdlViewer(true);
}

function viewDdlTableData() {
  const tab = props.activeTab;
  const ddlViewer = tab.ddlViewer;
  if (!ddlViewer) return;
  emit("viewTableData", tab.id, {
    name: ddlViewer.tableName,
    database: tab.database,
    schema: ddlViewer.schema,
    type: ddlViewer.objectType ? sqlObjectNavigationTypeFromTableType(ddlViewer.objectType) : "table",
  });
}

function onHandleViewTableDdl(target: SqlObjectNavigationTarget) {
  emit("viewTableDdl", props.activeTab.id, target);
}

function onHandleEditTableStructure(target: SqlObjectNavigationTarget) {
  emit("editTableStructure", props.activeTab.id, target);
}

function onHandleImportTableData(target: SqlObjectNavigationTarget, origin?: SqlImportTableOriginContext) {
  emit("importTableData", origin?.tabId ?? props.activeTab.id, target, origin);
}

function onHandleOpenObjectSource(target: SqlObjectNavigationTarget, initialEditing: boolean) {
  emit("openObjectSource", props.activeTab.id, target, initialEditing);
}

function onHandleCloseColumnPanel() {
  showColumnInfo.value = false;
  columnInfoColumns.value = [];
  columnInfoError.value = undefined;
}

function focusSearch(target: Element | null = null): boolean {
  if (elasticsearchJsonResponsePanelRef.value?.focusSearch()) return true;
  if (props.activeTab.mode === "mongo") return documentBrowserRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "redis") return redisKeyBrowserRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "etcd") return etcdKeyBrowserRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "zookeeper") return zookeeperKeyBrowserRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "consul") return consulWorkspaceRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "databases") return databaseBrowserRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "database-search") return databaseSearchPanelRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "objects") return objectBrowserRef.value?.focusSearch(target) ?? false;
  if (props.activeTab.mode === "structure") return tableStructureEditorRef.value?.focusSearch() ?? false;
  if (props.activeTab.mode === "query") {
    // The shared result surface (resultOnly) owns the grid, not the editor;
    // route its search to the DataGrid instead of the missing QueryEditor.
    if (props.resultOnly) return dataGridRef.value?.focusSearch(target) ?? false;
    return queryEditorRef.value?.openSearch() ?? false;
  }
  return dataGridRef.value?.focusSearch(target) ?? false;
}

function focusWhere(): boolean {
  if (props.activeTab.mode !== "data") return false;
  return dataGridRef.value?.focusWhere() ?? false;
}

function openGoToColumn(): boolean {
  if (props.activeTab.mode !== "data") return false;
  return dataGridRef.value?.openGoToColumn() ?? false;
}

function openTableStructureEditor(initialTab: TableInfoTab = "columns"): boolean {
  if (props.activeTab.mode !== "data") return false;
  return dataGridRef.value?.openTableStructureEditor?.(initialTab) ?? false;
}

function refreshQueryEditorCompletionCache(): boolean {
  if (props.activeTab.mode !== "query" || !queryEditorRef.value) return false;
  queryEditorRef.value.refreshCompletionCache();
  return true;
}

function reloadUnavailableDataTab() {
  const { whereInput, orderBy } = restoredDataTabReloadFilters(props.activeTab);
  emit("reload", props.activeTab.id, undefined, undefined, whereInput, orderBy);
}

watch(
  () => props.activeTab.id,
  () => {
    if (!settingsStore.editorSettings.autoReloadRestoredDataTabsOnOpen) return;
    if (canReloadUnavailableDataTab(props.activeTab)) reloadUnavailableDataTab();
  },
  { immediate: true },
);

function refreshData(): boolean {
  // Reuse ObjectBrowser's reload path so schema reloads and stale object-response guards stay intact.
  if (props.activeTab.mode === "objects") return objectBrowserRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "etcd") return etcdKeyBrowserRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "etcd-dashboard") return etcdDashboardRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "zookeeper") return zookeeperKeyBrowserRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "consul-overview") return consulOverviewRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "consul") return consulWorkspaceRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "databases") return databaseBrowserRef.value?.refresh?.() ?? false;
  if (props.activeTab.mode === "plugin-filesystem") {
    void pluginFilesystemTabRef.value?.refresh();
    return true;
  }
  if (props.activeTab.objectSource || props.activeTab.sourceLoad) {
    if (queryStore.isTabDirty(props.activeTab) && !window.confirm(t("objects.refreshDiscardConfirm"))) return false;
    return queryStore.refreshObjectSourceTab(props.activeTab.id);
  }
  // Restored data tabs intentionally omit row data, so refresh must work before DataGrid mounts.
  if (canReloadUnavailableDataTab(props.activeTab)) {
    reloadUnavailableDataTab();
    return true;
  }
  if (activeElasticsearchJsonResponse.value || showElasticsearchDocumentSplit.value || showElasticsearchRawJson.value) {
    // Match DataGrid's toolbar refresh intent so multi-result runs are
    // refreshed as a group instead of replacing them with the active result.
    emit("reload", props.activeTab.id, activeResultSql.value, undefined, undefined, undefined, undefined, undefined, "refresh");
    return true;
  }
  if (!dataGridRef.value) return false;
  void dataGridRef.value.onToolbarRefresh();
  return true;
}

function onRefreshActiveKvBrowser(event: Event) {
  const detail = (event as CustomEvent<{ mode?: string; connectionId?: string }>).detail;
  if (!detail || props.activeTab.mode !== detail.mode || props.activeTab.connectionId !== detail.connectionId) return;
  void nextTick(() => refreshData());
}

function matchesActiveObjectBrowserRefreshScope(detail: { connectionId?: string; database?: string } & ObjectBrowserRefreshScope): boolean {
  if (props.activeTab.mode !== "objects" || props.activeTab.connectionId !== detail.connectionId || props.activeTab.database !== detail.database) return false;
  const matchesRefreshScope = objectBrowserRef.value?.matchesRefreshScope;
  if (matchesRefreshScope) return matchesRefreshScope(detail);
  const objectBrowser = props.activeTab.objectBrowser;
  return (objectBrowser?.schema || props.activeTab.schema || "") === (detail.schema || "") && (objectBrowser?.catalog || props.activeTab.catalog || "") === (detail.catalog || "");
}

function onRefreshObjectBrowser(event: Event) {
  const detail = (event as CustomEvent<{ connectionId?: string; database?: string; schema?: string; catalog?: string }>).detail;
  if (!detail || !matchesActiveObjectBrowserRefreshScope(detail)) return;
  void nextTick(() => {
    if (matchesActiveObjectBrowserRefreshScope(detail)) refreshData();
  });
}

function openPluginResultView(pluginId: string, contributionId: string, label: string) {
  const result = props.activeTab.result;
  if (!result) return;
  // The tab carries the result-view contribution id, not a workbench id: the
  // plugin UI is told which declared surface the user picked, and it receives a
  // bounded snapshot — plugins that need more rows re-run the statement through
  // `host.queryData` (host.data:read, with the user's consent).
  const cappedRows = result.rows.slice(0, 500);
  const connectionId = activeResultConnectionId.value || "";
  const database = activeResultDatabase.value || "";
  const schema = activeResultSchema.value || "";
  queryStore.openPluginWorkbench(pluginId, contributionId, {
    title: label,
    connectionId,
    database,
    context: {
      connectionId,
      database,
      // The plugin re-runs `sql` through `host.queryData`, whose backend sets
      // search_path from this; without it unqualified table names miss.
      schema,
      sql: resultSqlForGrid(props.activeTab),
      result: { columns: result.columns, rows: cappedRows, truncated: result.rows.length > cappedRows.length },
    },
    refreshContextOnReuse: true,
  });
}

async function exportResultArchive(compact = false) {
  if (resultArchiveExporting.value) return;
  resultArchiveExporting.value = true;
  try {
    const bytes = await queryStore.exportResultArchive(props.activeTab.id, compact);
    if (!bytes) {
      toast(t("tabs.resultArchiveUnavailable"), 4000);
      return;
    }
    const saved = await saveQueryResultArchiveFile(defaultQueryResultArchiveFileName(props.activeTab.title), bytes);
    if (saved) toast(t("tabs.resultArchiveExported"), 2500);
  } catch (error: any) {
    toast(t("tabs.resultArchiveExportFailed", { message: error?.message || String(error) }), 5000);
  } finally {
    resultArchiveExporting.value = false;
  }
}

// Store actions can outlive this view. Superseded actions must not emit,
// focus, pin or report a cache miss on behalf of a different selection.
let resultInteraction = 0;
onUnmounted(() => {
  resultInteraction++;
});
function beginResultInteraction() {
  const tab = props.activeTab;
  const request = ++resultInteraction;
  return () => request === resultInteraction && props.activeTab === tab;
}

async function removeResultRun(runId: string) {
  if (props.activeTab.pendingResultRun?.id === runId) return;
  if (executionCompletion) executionCompletion.revoked = true;
  const removedActiveRun = props.activeTab.activeResultRunId === runId;
  const tab = props.activeTab;
  const current = removedActiveRun ? beginResultInteraction() : () => props.activeTab === tab;
  const removed = await queryStore.removeResultRun(tab.id, runId);
  if (!removed || !current()) return;
  if (removedActiveRun) emit("update:activeOutputView", props.activeTab.id, "result");
  await nextTick();
  if (!current()) return;
  const activeRunTab = resultTabsScrollerRef.value?.querySelector<HTMLElement>('[data-active-result-run="true"]');
  activeRunTab?.focus({ preventScroll: true });
  activeRunTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function toggleResultRunPinned(runId: string) {
  queryStore.toggleResultRunPinned(props.activeTab.id, runId);
}

async function closeResultRange(runId: string, action: "closeOtherResultRuns" | "closeResultRunsToLeft" | "closeResultRunsToRight") {
  const current = beginResultInteraction();
  const tab = props.activeTab;
  if (tab.activeResultRunId !== runId) dispatchBeforeResultTabSwitch();
  if ((await queryStore[action](tab.id, runId)) && current() && tab.activeResultRunId === runId) emit("update:activeOutputView", tab.id, "result");
}

async function closeAllResultRuns(runId: string) {
  const tab = props.activeTab;
  const current = beginResultInteraction();
  if (executionCompletion) executionCompletion.revoked = true;
  dispatchBeforeResultTabSwitch();
  if ((await queryStore.closeAllResultRuns(tab.id, runId)) && current()) emit("update:activeOutputView", tab.id, "result");
}

function openResultRunRename(run: (typeof resultRuns.value)[number]) {
  resultRunRenameId.value = run.id;
  resultRunRenameTitle.value = run.title || run.sourceLabel || t("tabs.runN", { n: run.sequence });
  resultRunRenameOpen.value = true;
  nextTick(() => {
    const input = document.querySelector<HTMLInputElement>("[data-result-run-name-input]");
    input?.focus();
    input?.select();
  });
}

function saveResultRunRename() {
  if (!resultRunRenameId.value) return;
  if (queryStore.renameResultRun(props.activeTab.id, resultRunRenameId.value, resultRunRenameTitle.value)) {
    resultRunRenameOpen.value = false;
  }
}

function resultRunContextMenuItems(run: (typeof resultRuns.value)[number]): ContextMenuItem[] {
  if (run.pending) return [];
  const savedRuns = props.activeTab.resultRuns ?? [];
  const index = savedRuns.findIndex((item) => item.id === run.id);
  return [
    {
      label: t("tabs.renameResultRun"),
      action: () => openResultRunRename(run),
      icon: Pencil,
    },
    {
      label: t(run.pinned ? "tabs.unpinResultRun" : "tabs.pinResultRun"),
      action: () => toggleResultRunPinned(run.id),
      icon: Pin,
      iconClass: run.pinned ? "fill-current" : "",
    },
    {
      label: t("tabs.unpinAllResultRuns"),
      action: () => queryStore.unpinAllResultRuns(props.activeTab.id),
      disabled: !resultRuns.value.some((item) => item.pinned),
      icon: Pin,
    },
    { label: "", separator: true },
    {
      label: t("tabs.closeResult"),
      action: () => void removeResultRun(run.id),
      disabled: index < 0,
      icon: X,
    },
    {
      label: t("tabs.closeOtherResultRuns"),
      action: () => void closeResultRange(run.id, "closeOtherResultRuns"),
      disabled: savedRuns.length <= 1,
      icon: X,
    },
    {
      label: t("tabs.closeResultRunsToLeft"),
      action: () => void closeResultRange(run.id, "closeResultRunsToLeft"),
      disabled: index <= 0,
      icon: X,
    },
    {
      label: t("tabs.closeResultRunsToRight"),
      action: () => void closeResultRange(run.id, "closeResultRunsToRight"),
      disabled: index >= savedRuns.length - 1,
      icon: X,
    },
    {
      label: t("tabs.closeAllResultRuns"),
      action: () => void closeAllResultRuns(run.id),
      disabled: index < 0 || props.activeTab.isExecuting,
      icon: X,
    },
  ];
}

async function closeCurrentQueryResult() {
  const current = beginResultInteraction();
  if (!(await queryStore.closeQueryResult(props.activeTab.id)) || !current()) return;
  emit("update:activeOutputView", props.activeTab.id, "result");
}

async function selectResultRun(runId: string) {
  const current = beginResultInteraction();
  const tab = props.activeTab;
  const { activeResultRunId, resultViewGeneration } = tab;
  if (runId !== activeResultRunId) dispatchBeforeResultTabSwitch();
  const selected = await queryStore.setActiveResultRun(tab.id, runId, { isCurrent: current });
  if (!current()) return false;
  if (!selected) {
    if (tab.activeResultRunId === activeResultRunId && tab.resultViewGeneration === resultViewGeneration && !tab.isExecuting && tab.resultRuns?.some((run) => run.id === runId)) toast(t("tabs.missingResultRun"), 4000);
    return false;
  }
  emit("update:activeOutputView", tab.id, tab.resultOutput?.selectedViewWhileRunning ?? "result");
  return true;
}

/**
 * Result-set tabs share one query tab, but switching them still replaces the
 * mounted DataGrid instance. Give the grid the same pre-switch boundary used
 * by editor tabs so it snapshots its viewport and selection before the store
 * changes the active result.
 */
function dispatchBeforeResultTabSwitch() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("dbx:before-tab-switch", { detail: { tabId: props.activeTab.id, fromTabId: props.activeTab.id } }));
}

/**
 * 点击结果标签：切换显示的同时固定该结果（issue #9975、#13306、#14599）。
 * 未固定的结果会被下一次普通查询复用/覆盖，点击后固定即可保留下来；
 * 再次点击当前已固定的结果会取消固定，无需再打开右键菜单；
 * 从其他结果标签切换过来时只切换显示，不会取消已有的固定。
 */
async function selectResultRunFromTab(runId: string) {
  const wasActive = runId === props.activeTab.activeResultRunId;
  const tab = props.activeTab;
  if (!(await selectResultRun(runId)) || tab !== props.activeTab || tab.activeResultRunId !== runId) return;
  const run = resultRuns.value.find((item) => item.id === runId);
  if (shouldPinResultRunOnClick(run, settingsStore.editorSettings.pinResultTabOnClick, wasActive)) toggleResultRunPinned(runId);
}

async function focusResultRunByIndex(index: number) {
  const run = resultRuns.value[index];
  if (!run) return;
  const tab = props.activeTab;
  if (!(await selectResultRun(run.id))) return;
  await nextTick();
  if (tab !== props.activeTab || activeResultRunItem.value?.id !== run.id || resultRuns.value[index]?.id !== run.id) return;
  const runTabs = resultTabsScrollerRef.value?.querySelectorAll<HTMLElement>("[data-result-run-tab]");
  const runTab = runTabs?.[index];
  runTab?.focus({ preventScroll: true });
  runTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function onResultRunTabKeydown(event: KeyboardEvent, currentIndex: number) {
  const lastIndex = resultRuns.value.length - 1;
  let targetIndex: number | undefined;
  if (event.key === "ArrowLeft") targetIndex = currentIndex > 0 ? currentIndex - 1 : lastIndex;
  if (event.key === "ArrowRight") targetIndex = currentIndex < lastIndex ? currentIndex + 1 : 0;
  if (event.key === "Home") targetIndex = 0;
  if (event.key === "End") targetIndex = lastIndex;
  if (targetIndex === undefined || targetIndex < 0) return;
  event.preventDefault();
  void focusResultRunByIndex(targetIndex);
}

function toggleResultAutoSave() {
  const enabled = queryStore.toggleResultAutoSave(props.activeTab.id);
  toast(t(enabled ? "tabs.autoKeepResultsEnabled" : "tabs.autoKeepResultsDisabled"), 2500);
}

function selectResultItem(item: (typeof visibleResultItems.value)[number]) {
  resultInteraction++;
  if (item.index !== (props.activeTab.activeResultIndex ?? 0)) dispatchBeforeResultTabSwitch();
  queryStore.setActiveResultIndex(props.activeTab.id, item.index);
  emit("update:activeOutputView", props.activeTab.id, "result");
  const range = resultSourceRange(props.activeTab.sql, item.result, item.index, activeEffectiveDatabaseType.value, activeSqlStatementParameterOptions.value) ?? null;
  if (queryEditorRef.value) {
    nextTick(() => queryEditorRef.value?.previewStatementRange(range));
  } else {
    emit("previewStatement", props.activeTab.id, range);
  }
}

function executionSummaryItemRange(item: ExecutionSummaryItem) {
  if (typeof item.sourceFrom === "number" && typeof item.sourceTo === "number" && item.sql && props.activeTab.sql.slice(item.sourceFrom, item.sourceTo) === item.sql) {
    return { from: item.sourceFrom, to: item.sourceTo };
  }
  return item.result ? resultSourceRange(props.activeTab.sql, item.result, item.statementIndex, activeEffectiveDatabaseType.value, activeSqlStatementParameterOptions.value) : undefined;
}

function previewExecutionSummaryItem(item: ExecutionSummaryItem) {
  const range = executionSummaryItemRange(item) ?? null;
  if (queryEditorRef.value) {
    queryEditorRef.value?.previewStatementRange(range);
  } else {
    emit("previewStatement", props.activeTab.id, range);
  }
}

function focusExecutionSummaryItem(item: ExecutionSummaryItem) {
  const range = executionSummaryItemRange(item) ?? null;
  if (queryEditorRef.value) {
    queryEditorRef.value?.focusStatementRange(range);
  } else {
    emit("focusStatement", props.activeTab.id, range);
  }
}

async function copyExecutionSummaryError(error: string) {
  try {
    await copyToClipboard(error);
    toast(t("grid.copied"));
  } catch (copyError: any) {
    toast(t("grid.copyFailed", { message: copyError?.message || String(copyError) }), 5000);
  }
}

function dismissBatchRecovery() {
  queryStore.dismissBatchSqlRecovery(props.activeTab.id);
}

function resumeBatchExecution(action: BatchSqlRecoveryAction) {
  void queryStore.resumeBatchSql(props.activeTab.id, action);
}

function handleModRTarget(target: Element): boolean {
  if (target.closest("[data-query-editor-root]")) return queryEditorRef.value?.openReplace() ?? false;
  if (target.closest("[data-cell-detail-editor-root]")) return dataGridRef.value?.openCellDetailSearch() ?? false;
  if (target.closest("[data-grid-root], [data-elasticsearch-json-response-root]")) return refreshData();
  if (canReloadUnavailableDataTab(props.activeTab)) return refreshData();
  return false;
}

function requestQueryEditorExecute() {
  if (!sourceSectionActive.value) return false;
  return queryEditorRef.value?.requestExecute();
}

function requestQueryEditorExecuteAll() {
  return queryEditorRef.value?.requestExecuteAll();
}

function captureQueryEditorExecutionSnapshot() {
  if (!sourceSectionActive.value) return;
  return queryEditorRef.value?.captureExecutionSnapshot();
}

function requestQueryEditorExecuteInNewResultTab() {
  if (!sourceSectionActive.value) return false;
  return queryEditorRef.value?.requestExecuteInNewResultTab();
}

function requestQueryEditorPreviewChanges(stackSql?: string) {
  if (!sourceSectionActive.value) return Promise.resolve(false);
  return queryEditorRef.value?.requestPreviewChanges?.(stackSql);
}

function shouldBlockQueryEditorExecutionShortcut(event: KeyboardEvent) {
  if (!sourceSectionActive.value) return true;
  return queryEditorRef.value?.shouldBlockExecutionShortcut?.(event) ?? false;
}

function acceptQueryEditorExecutionViewport(requestId: number) {
  return queryEditorRef.value?.acceptGutterExecutionViewport(requestId) ?? false;
}

function cancelQueryEditorExecutionViewport(requestId: number) {
  return queryEditorRef.value?.cancelGutterExecutionViewport(requestId) ?? false;
}

function foldAll(): boolean {
  return queryEditorRef.value?.foldAll?.() ?? false;
}

function toggleLineComment(): boolean {
  if (!sourceSectionActive.value) return false;
  return queryEditorRef.value?.toggleLineComment?.() ?? false;
}

function unfoldAll(): boolean {
  return queryEditorRef.value?.unfoldAll?.() ?? false;
}

async function handleExportQuery(payload: { sql: string; format: "csv" | "xlsx" | "txt"; columnComments?: (string | null)[]; statements?: string[] }) {
  const tab = props.activeTab;
  if (!tab || tab.mode !== "query") return;
  const statements = payload.statements?.length ? payload.statements : [payload.sql];
  const queries = isMaxComputeJdbcConnection(connectionStore.getConfig(tab.connectionId)) ? planMaxComputeQueryExports(statements) : statements.map((sql) => ({ sql, setupSql: undefined }));
  if (queries.length === 0) return;
  if (queries.length > 1) {
    // One file per selected statement; every export goes through the same tracker as a single-query export.
    let directory = "";
    if (isTauriRuntime()) {
      const picked = await promptExportDirectory({ title: t("contextMenu.exportDataSelectDirectory"), preferredPath: settingsStore.editorSettings.preferredExportPath });
      if (!picked) return;
      directory = picked;
    }
    const fileNames = multiQueryExportFileNames(queries.length, payload.format);
    for (const [index, query] of queries.entries()) await queryStore.exportQuerySqlDirect(tab.id, query.sql, payload.format, joinExportPath(directory, fileNames[index]!), undefined, query.setupSql);
    return;
  }
  let filePath = `query-result.${payload.format}`;
  if (isTauriRuntime()) {
    const filterName = payload.format === "csv" ? "CSV" : payload.format === "xlsx" ? "Excel" : "Text";
    const picked = await promptExportSavePath({
      defaultFileName: filePath,
      filters: [{ name: filterName, extensions: [payload.format] }],
      preferredPath: settingsStore.editorSettings.preferredExportPath,
    });
    if (!picked) return;
    filePath = picked;
  }
  await queryStore.exportQuerySqlDirect(tab.id, queries[0]!.sql, payload.format, filePath, payload.columnComments, queries[0]!.setupSql);
}

function pasteClipboardAsSqlInCondition() {
  return queryEditorRef.value?.pasteClipboardAsSqlInCondition();
}

function applyTableStructureChanges() {
  return tableStructureEditorRef.value?.applyChanges() ?? Promise.resolve(false);
}

// The Redis console is bound to the visible tab and logical database. Refuse
// any other AI target before passing a command to the key browser (#9902).
function isRedisConsoleReady(target: AiConversationBinding): boolean {
  return isAiRedisConsoleTarget(props.activeTab, target) && !!redisKeyBrowserRef.value;
}

async function insertRedisCommand(command: string, target: AiConversationBinding): Promise<boolean> {
  if (!isRedisConsoleReady(target)) return false;
  return (await redisKeyBrowserRef.value?.insertCommand?.(command)) ?? false;
}

async function executeRedisCommand(command: string, target: AiConversationBinding): Promise<boolean> {
  if (!isRedisConsoleReady(target)) return false;
  return (await redisKeyBrowserRef.value?.executeCommand?.(command)) ?? false;
}

function previewStatementRange(range: { from: number; to: number } | null): boolean {
  if (!queryEditorRef.value) return false;
  queryEditorRef.value.previewStatementRange(range);
  return true;
}

function focusStatementRange(range: { from: number; to: number } | null): boolean {
  if (!queryEditorRef.value) return false;
  queryEditorRef.value.focusStatementRange(range);
  return true;
}

function focusErrorPosition(offset: number): boolean {
  if (!queryEditorRef.value) return false;
  queryEditorRef.value.focusErrorPosition(offset);
  return true;
}

/**
 * Jump to the driver-reported row/column of the active result's error. Falls back
 * to a cross-surface event when this surface only renders the shared result pane
 * (the editor lives in another group).
 */
function activeResultErrorOffsetOptions() {
  const result = props.activeTab.result;
  return {
    editorSql: props.activeTab.sql,
    result,
    resultIndex: result?.statement_index ?? props.activeTab.activeResultIndex,
    databaseType: activeEffectiveDatabaseType.value,
    parameterOptions: activeSqlStatementParameterOptions.value,
  };
}

function locateActiveResultError() {
  const result = props.activeTab.result;
  logSqlErrorPosition("locate:invoke", {
    tabId: props.activeTab.id,
    mode: props.activeTab.mode,
    hasEditorRef: Boolean(queryEditorRef.value),
    activeResultIndex: props.activeTab.activeResultIndex,
    statementIndex: result?.statement_index,
    hasBackendError: Boolean(result?.error),
    errorPosition: result?.error?.errorPosition ?? null,
    editorLength: props.activeTab.sql.length,
    resultIsError: Boolean(result && isQueryExecutionErrorResult(result)),
  });
  const mapped = sqlErrorEditorOffset(activeResultErrorOffsetOptions());
  if (!mapped) {
    logSqlErrorPosition("locate:unavailable", {
      tabId: props.activeTab.id,
      reason: "sqlErrorEditorOffset returned undefined (see the preceding 'unresolved:result-source-range' log)",
    });
    toast(t("editor.errorPositionUnavailable"), 3000);
    return;
  }
  logSqlErrorPosition("locate:focus", { tabId: props.activeTab.id, offset: mapped.offset, line: mapped.line, column: mapped.column });
  if (queryEditorRef.value) {
    queryEditorRef.value.focusErrorPosition(mapped.offset);
  } else {
    emit("focusErrorOffset", props.activeTab.id, mapped.offset);
  }
}

function locateExecutionSummaryError(item: ExecutionSummaryItem) {
  const mapped = item.result
    ? sqlErrorEditorOffset({
        editorSql: props.activeTab.sql,
        result: item.result,
        resultIndex: item.statementIndex,
        databaseType: activeEffectiveDatabaseType.value,
        parameterOptions: activeSqlStatementParameterOptions.value,
      })
    : undefined;
  if (mapped) {
    if (!focusErrorPosition(mapped.offset)) {
      emit("focusErrorOffset", props.activeTab.id, mapped.offset);
    }
    return;
  }
  focusExecutionSummaryItem(item);
}

defineExpose({
  copyActiveResult,
  focusSqlEditor,
  focusDataGrid: () => props.activeTab.mode === "data" && (dataGridRef.value?.focusGrid() ?? false),
  focusResultGrid,
  cancelResultGridFocus,
  focusSearch,
  focusWhere,
  openGoToColumn,
  openTableStructureEditor,
  refreshData,
  toggleResultsPane,
  refreshQueryEditorCompletionCache,
  handleModRTarget,
  requestQueryEditorExecute,
  requestQueryEditorExecuteAll,
  captureQueryEditorExecutionSnapshot,
  requestQueryEditorExecuteInNewResultTab,
  requestQueryEditorPreviewChanges,
  shouldBlockQueryEditorExecutionShortcut,
  acceptQueryEditorExecutionViewport,
  cancelQueryEditorExecutionViewport,
  pasteClipboardAsSqlInCondition,
  applyTableStructureChanges,
  insertRedisCommand,
  executeRedisCommand,
  isRedisConsoleReady,
  previewStatementRange,
  focusStatementRange,
  focusErrorPosition,
  locateActiveResultError,
  foldAll,
  toggleLineComment,
  unfoldAll,
});
</script>

<template>
  <div class="production-session-shell flex flex-col min-h-0" :class="[resultOnly ? 'h-full' : 'flex-1', { 'production-session-shell--active': activeProductionContext.active }]">
    <OracleInvalidObjectsDialog
      v-if="!resultOnly && triggerDiagnosticContext && triggerDiagnosticConnection"
      :open="triggerDiagnosticOpen && triggerDiagnosticContext.originRevision === queryStore.oracleTriggerSourceState(triggerDiagnosticContext.originTabId)?.readVersion"
      :connection="triggerDiagnosticConnection"
      :database="triggerDiagnosticContext.target.database"
      :schema="triggerDiagnosticContext.target.owner"
      :trigger-context="triggerDiagnosticContext"
      @update:open="triggerDiagnosticOpen = $event"
      @open-source="returnFromTriggerSourceDiagnostics"
      @trigger-result="acceptTriggerSourceDiagnosticResult"
    />
    <div v-if="activeProductionContext.active" class="production-session-strip flex h-7 shrink-0 items-center gap-2 border-b border-red-500/35 bg-red-500/10 px-3 text-xs font-semibold text-red-800 shadow-[inset_0_1px_0_rgb(239_68_68_/_0.28)] dark:text-red-200">
      <ShieldAlert class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span class="font-mono uppercase tracking-normal">{{ t("production.title") }}</span>
      <span v-if="productionSessionDetail" class="min-w-0 truncate rounded-md border border-red-500/25 bg-background/65 px-1.5 py-0.5 font-medium text-red-700 dark:text-red-200">{{ productionSessionDetail }}</span>
    </div>
    <!-- Query mode: editor + results -->
    <template v-if="activeTab.mode === 'query'">
      <Splitpanes horizontal class="query-output-splitpanes flex-1 min-h-0 overflow-hidden" @resize="onResultsSplitResize" @resized="onResultsResized">
        <Pane v-if="!resultOnly" class="min-h-0" :size="editorPaneSize" :min-size="resultsPaneOpen ? 15 : 100">
          <div class="h-full flex flex-col relative">
            <div v-if="activeTab.ddlViewer" class="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1">
              <div class="mr-auto flex flex-wrap items-center gap-x-4 gap-y-1">
                <div class="flex items-center gap-1.5" role="group" :aria-label="t('contextMenu.ddlDisplayMode')">
                  <span class="text-xs text-muted-foreground">{{ t("contextMenu.ddlDisplayMode") }}</span>
                  <div class="flex items-center gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      :class="ddlViewerDisplayMode === 'formatted' ? 'border-primary bg-accent' : ''"
                      :aria-pressed="ddlViewerDisplayMode === 'formatted'"
                      :disabled="ddlViewerControlsDisabled"
                      data-ddl-display-mode="formatted"
                      @click="setDdlViewerDisplayMode('formatted')"
                    >
                      <Loader2 v-if="ddlViewerFormatting" class="h-3.5 w-3.5 animate-spin" />
                      {{ t("contextMenu.ddlDisplayFormatted") }}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      :class="ddlViewerDisplayMode === 'original' ? 'border-primary bg-accent' : ''"
                      :aria-pressed="ddlViewerDisplayMode === 'original'"
                      :disabled="ddlViewerControlsDisabled"
                      data-ddl-display-mode="original"
                      @click="setDdlViewerDisplayMode('original')"
                    >
                      {{ t("contextMenu.ddlDisplayOriginal") }}
                    </Button>
                  </div>
                </div>
                <DdlStorageToggle :database-type="activeEffectiveDatabaseType" :preferences="ddlViewerPreferences" @update:preferences="setDdlViewerPreferences" />
              </div>
              <Button variant="outline" size="sm" :disabled="ddlRefreshInProgress || ddlViewerFormatting" @click="refreshDdlViewer">
                <RefreshCcw class="h-4 w-4" :class="ddlRefreshInProgress ? 'animate-spin' : ''" />
                {{ t("structureEditor.refresh") }}
              </Button>
              <Button variant="outline" size="sm" @click="viewDdlTableData">
                <TableProperties class="h-4 w-4" />
                {{ t("contextMenu.viewData") }}
              </Button>
            </div>
            <div v-if="managedTypeSource && !activeTab.sourceLoad" class="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5" data-type-source-actions>
              <Button v-if="!activeTab.typeSourceEditing && !unfinishedTypeChange && !verifiedTypeDeletion" variant="outline" size="sm" :disabled="isReadOnlyManagedTypeSource" @click="activeTab.typeSourceEditing = true">{{ t("contextMenu.editObject") }}</Button>
              <Button v-if="activeTab.typeSourceEditing && !unfinishedTypeChange && !verifiedTypeDeletion" size="sm" data-test="object-source-save-db" :disabled="isReadOnlyManagedTypeSource" @click="emit('saveSql', activeTab.id)">{{ t("objects.typeManagementPreviewSave") }}</Button>
              <Button v-if="unfinishedTypeChange" variant="outline" size="sm" @click="resumeTypeManagement">{{ t("objects.typeManagementResume") }}</Button>
              <Button v-if="!unfinishedTypeChange && !verifiedTypeDeletion" variant="outline" size="sm" @click="refreshTypeSource">{{ t("structureEditor.refresh") }}</Button>
              <ObjectSourceSaveMenu variant="outline" size="sm" :disabled="!activeTab.sql.trim()" :show-library="!!toolbarActions?.saveObjectSourceToLibrary" @save-local="toolbarActions?.saveObjectSourceLocal(activeTab.id)" @save-library="toolbarActions?.saveObjectSourceToLibrary(activeTab.id)" />
              <span v-if="verifiedTypeDeletion" role="status" class="text-sm text-muted-foreground">{{ t("objects.typeManagementDeleted") }}</span>
            </div>
            <ConnectionWatermark v-if="activeWatermark" v-bind="activeWatermark" />
            <ObjectDependenciesPanel :target="activeObjectDependencyTarget" :section="activeObjectSection" @update:section="setObjectSection" @view-sql="viewObjectDependencySql" @open-object="(context, target) => emit('openDependencyObject', context, target)">
              <OracleTriggerStatus
                v-if="queryStore.oracleTriggerSourceState(activeTab.id)"
                :snapshot="queryStore.oracleTriggerSourceState(activeTab.id)?.baseline"
                :result="queryStore.oracleTriggerSourceState(activeTab.id)?.result"
                :source-issue="queryStore.oracleTriggerSourceState(activeTab.id)?.error"
                :busy="queryStore.oracleTriggerSourceState(activeTab.id)?.busy"
                @action="queryStore.runOracleTriggerSourceAction(activeTab.id, $event)"
                @refresh="queryStore.refreshObjectSourceTab(activeTab.id)"
                @parent="openTriggerSourceParent"
                @diagnostics="openTriggerSourceDiagnostics"
              />
              <!-- issue #9035：源码 tab 先出现再加载。pending 期间不挂载编辑器
                 （还没有内容可编辑，也省下一次 Monaco 初始化），失败则就地重试。
                 issue #9387：DDL 新标签同样先出 tab 再加载，失败就地显示错误。 -->
              <div v-if="retainTriggerSourceEditor && activeTab.sourceLoad" class="flex shrink-0 items-center gap-2 px-3 py-2 text-sm" data-object-source-refresh-state>
                <Loader2 v-if="!activeTab.sourceLoad.error" class="h-4 w-4 animate-spin" />
                <p v-if="activeTab.sourceLoad.error" class="min-w-0 flex-1 break-words text-destructive">{{ activeTab.sourceLoad.error }}</p>
                <Button v-if="activeTab.sourceLoad.error" variant="outline" size="sm" @click="queryStore.retryObjectSourceTab(activeTab.id)">{{ t("common.retry") }}</Button>
              </div>
              <div v-if="activeTab.objectSourceSave" class="flex shrink-0 items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs" data-object-source-save-progress>
                <Loader2 class="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                <span class="min-w-0 flex-1 truncate font-medium">{{ objectSourceSaveLabel }}</span>
                <span class="shrink-0 tabular-nums text-muted-foreground">{{ objectSourceSaveElapsedSeconds }}</span>
              </div>
              <QueryLoadingState v-if="activeTab.sourceLoad && !activeTab.sourceLoad.error && !retainTriggerSourceEditor" class="relative z-0 flex-1" :elapsed-seconds="sourceLoadElapsedSeconds" />
              <div v-else-if="activeTab.sourceLoad?.error && !retainTriggerSourceEditor" class="relative z-0 flex flex-1 min-h-0 flex-col items-center justify-center gap-3 px-6 text-sm" data-object-source-load-error>
                <p class="max-w-[80%] text-center break-words text-destructive">{{ activeTab.sourceLoad.error }}</p>
                <Button variant="outline" size="sm" class="gap-1.5" @click="queryStore.retryObjectSourceTab(activeTab.id)">
                  <RotateCcw class="h-4 w-4" />
                  {{ t("common.retry") }}
                </Button>
              </div>
              <QueryLoadingState v-else-if="activeTab.ddlLoad && !activeTab.ddlLoad.error" class="relative z-0 flex-1" :elapsed-seconds="ddlLoadElapsedSeconds" />
              <div v-else-if="activeTab.ddlLoad?.error" class="relative z-0 flex flex-1 min-h-0 flex-col items-center justify-center gap-3 px-6 text-sm" data-ddl-load-error>
                <p class="max-w-[80%] text-center break-words text-destructive">{{ t("contextMenu.ddlRefreshFailed", { message: activeTab.ddlLoad.error }) }}</p>
                <Button variant="outline" size="sm" class="gap-1.5" @click="queryStore.retryDdlViewerTab(activeTab.id)">
                  <RotateCcw class="h-4 w-4" />
                  {{ t("common.retry") }}
                </Button>
              </div>
              <div v-else :class="showPackageMembers ? 'flex min-h-0 min-w-0 flex-1' : 'contents'">
                <OraclePackageMembers
                  v-if="showPackageMembers"
                  :key="activeTab.id"
                  :source="activeTab.sql"
                  :can-execute-procedure="!!packageProcedureContext && !queryStore.isTabDirty(activeTab)"
                  @navigate="queryEditorRef?.focusPackageMember($event)"
                  :can-execute-function="!!packageProcedureContext && !queryStore.isTabDirty(activeTab) && props.activeConnection?.driver_profile?.trim().toLowerCase() !== 'oci'"
                  @execute-procedure="openPackageProcedure"
                />
                <ProcedureExecutionDialog
                  v-if="packageProcedureTarget"
                  v-model:open="packageProcedureOpen"
                  :connection-id="packageProcedureTarget.connectionId"
                  :database="packageProcedureTarget.database"
                  :database-type="packageProcedureTarget.databaseType"
                  :schema="packageProcedureTarget.schema"
                  :routine-name="packageProcedureTarget.member.databaseName"
                  :package-procedure="packageProcedureTarget"
                  @open-sql="openPackageProcedureSql($event)"
                  @execute="openPackageProcedureSql($event, true)"
                />
                <QueryEditor
                  ref="queryEditorRef"
                  class="relative z-0 flex-1"
                  :class="{ 'min-w-0': showPackageMembers }"
                  :auto-focus="sourceSectionActive && autoFocus !== false"
                  :model-value="activeTab.sql"
                  :diff-baseline="activeTab.objectSource && !activeTab.objectSource.draft ? activeTab.originalSql : undefined"
                  :tab-id="activeTab.id"
                  :connection-id="activeTab.connectionId"
                  :prefetch-completion="activeTab.mode === 'query' && !activeTab.sourceView"
                  :catalog="activeTab.catalog"
                  :database="activeTab.database"
                  :schema="activeTab.schema"
                  :package-source="packageSourceIdentity"
                  :debug-routine="debugRoutine"
                  :client-session-id="activeTab.id"
                  :completion-context-version="activeTab.completionContextVersion"
                  :database-type="activeEffectiveDatabaseType"
                  :mongo-query-language="activeTab.mongoQueryLanguage"
                  :dialect="editorDialect"
                  :syntax-dialect="editorSyntaxDialect"
                  :format-dialect="activeSqlFormatDialect"
                  :format-request-id="formatSqlRequest?.tabId === activeTab.id ? formatSqlRequest.id : undefined"
                  :compress-request-id="compressSqlRequest?.tabId === activeTab.id ? compressSqlRequest.id : undefined"
                  :keyword-case-request-id="keywordCaseRequest?.tabId === activeTab.id ? keywordCaseRequest.id : undefined"
                  :keyword-case-request-mode="keywordCaseRequest?.tabId === activeTab.id ? keywordCaseRequest.mode : undefined"
                  :execution-error="objectSourceCompileErrors ? '' : activeQueryError"
                  :compiler-error-lines="compilerErrorLines"
                  :execution-error-sql="activeTab.lastExecutedSql"
                  :execution-error-result="activeQueryError ? activeTab.result : undefined"
                  :result-columns="activeTab.result?.columns"
                  :result-source-statement="activeTab.result?.sourceStatement"
                  :result-source-from="activeTab.result?.sourceFrom"
                  :result-source-to="activeTab.result?.sourceTo"
                  :statement-execution-markers="activeStatementExecutionMarkers"
                  :initial-viewport="activeTab.editorViewport"
                  :initial-selection="activeTab.editorSelection"
                  :remember-folds="activeTab.mode === 'query' && (!!activeTab.savedSqlId || (!activeTab.ddlViewer && !activeTab.objectSource && !activeTab.externalSqlPath))"
                  :initial-folds="activeTab.editorFolds"
                  :bookmark-lines="activeTab.editorBookmarks"
                  :bookmark-document="activeTab.editorBookmarksDocument"
                  :reveal-request="activeTab.editorRevealRequest"
                  :force-word-wrap="activeTab.forceWordWrap"
                  :read-only="!!activeTab.ddlViewer || (managedTypeSource && (!activeTab.typeSourceEditing || unfinishedTypeChange || verifiedTypeDeletion))"
                  :hide-execution-controls="!!activeTab.ddlViewer || managedTypeSource"
                  enable-explain-shortcut
                  :can-explain="!activeTab.isExecuting && !activeTab.isExplaining && hasExecutableSql"
                  :is-executing="activeTab.isExecuting"
                  @update:model-value="emit('editorUpdate', activeTab.id, $event)"
                  @selection-change="emit('editorSelectionChange', activeTab.id, $event)"
                  @send-selection-to-ai="emit('sendSelectionToAi', activeTab.id, $event)"
                  @cursor-change="emit('editorCursorChange', activeTab.id, $event)"
                  @preview-changes-available="emit('previewChangesAvailable', activeTab.id, $event)"
                  @viewport-change="(viewport, tabId) => emit('editorViewportChange', tabId ?? activeTab.id, viewport)"
                  @selection-state-change="emit('editorSelectionStateChange', activeTab.id, $event)"
                  @bookmarks-change="(lines, tabId) => queryStore.updateEditorBookmarks(tabId ?? activeTab.id, lines, 'editor')"
                  @folds-change="(folds, tabId, document) => queryStore.updateEditorFolds(tabId, folds, document)"
                  @editor-state-flushed="emit('editorStateFlushed', activeTab.id)"
                  @editor-reveal-consumed="clearEditorRevealRequest(activeTab)"
                  @format-error="(_message, detail) => emit('formatError', activeTab.id, detail)"
                  @execute="sourceSectionActive && emit('execute', activeTab.id, $event)"
                  @execute-in-new-result-tab="sourceSectionActive && emit('executeInNewResultTab', activeTab.id, $event)"
                  @explain="sourceSectionActive && emit('explain', activeTab.id)"
                  @export-query="handleExportQuery"
                  @save="sourceSectionActive && emit('saveSql', props.activeTab.id)"
                  @click-table="onHandleClickTable"
                  @view-table-data="onHandleViewTableData"
                  @edit-table-structure="onHandleEditTableStructure"
                  @import-table-data="onHandleImportTableData"
                  @view-table-ddl="onHandleViewTableDdl"
                  @open-object-source="onHandleOpenObjectSource"
                  @click-column="onHandleClickColumn"
                  @close-column-panel="onHandleCloseColumnPanel"
                />
              </div>
              <ColumnInfoPanel
                v-if="showColumnInfo"
                :columns="columnInfoColumns"
                :loading="columnInfoLoading"
                :error="columnInfoError"
                :database-type="activeEffectiveDatabaseType"
                :is-gaussdb-m="activeEffectiveDatabaseType === 'gaussdb' && activeResultConnection?.driver_profile?.toLowerCase() === 'gaussdb-m'"
                @close="closeColumnInfo"
              />
            </ObjectDependenciesPanel>
            <Button v-if="!editorOnly && hasQueryOutput && !resultsPaneOpen" variant="secondary" size="sm" class="absolute bottom-3 right-3 z-20 h-7 gap-1.5 rounded-full border bg-background/95 px-3 text-xs shadow-lg hover:bg-accent" @click="resultsPaneOpen = true">
              <ChevronUp class="h-3.5 w-3.5" />
              {{ t("editor.showResultsPane") }}
            </Button>
          </div>
        </Pane>
        <Pane v-if="(resultsPaneOpen || resultOnly) && !editorOnly" class="min-h-0" :size="resultOnly ? 100 : resultsPaneSize" :min-size="resultOnly ? 100 : 20">
          <div data-query-result-surface class="h-full flex flex-col">
            <!--
              The shared result surface (resultOnly) is always mounted regardless of
              whether the active tab has run a query yet, and this toolbar is the only
              place that renders the "hide results" chevron (see handleHideResultsPane).
              Gating it on hasQueryOutput alone left users with an always-open, empty
              shared pane and no way to collapse it (#8233).
            -->
            <div v-if="hasQueryOutput || resultOnly" ref="resultToolbarRef" class="flex h-10 min-w-0 shrink-0 items-center gap-1 border-b bg-muted/20 px-2" :class="resultDockedRight ? 'overflow-x-auto overflow-y-hidden [scrollbar-width:thin]' : 'overflow-hidden'">
              <Button
                v-if="activeTab.mode === 'query' && activeTab.result"
                variant="ghost"
                size="icon"
                class="h-6 w-7 shrink-0"
                :class="resultAutoSave ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary' : 'text-muted-foreground hover:bg-accent hover:text-foreground'"
                :title="resultAutoSave ? t('tabs.autoKeepResultsEnabled') : t('tabs.autoKeepResults')"
                :aria-label="resultAutoSave ? t('tabs.autoKeepResultsEnabled') : t('tabs.autoKeepResults')"
                :aria-pressed="resultAutoSave"
                @click="toggleResultAutoSave"
              >
                <Pin class="h-3.5 w-3.5" :class="{ 'fill-current': resultAutoSave }" />
              </Button>
              <Button v-if="canCloseQueryResult" variant="ghost" size="icon" class="h-6 w-7 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground" :title="t('tabs.closeResult')" :aria-label="t('tabs.closeResult')" @click="closeCurrentQueryResult">
                <X class="h-3.5 w-3.5" />
              </Button>
              <template v-if="resultRuns.length > 0 || visibleResultItems.length > 0">
                <span class="mx-1 h-4 w-px shrink-0 bg-border" />
                <div v-if="showResultRunTabs" data-result-run-tabs-region class="relative min-w-40 flex-1 self-stretch">
                  <div v-if="hasResultTabOverflow" class="result-tab-scrollbar" :class="{ 'result-tab-scrollbar--dragging': isResultTabsScrollbarDragging }" @pointerdown="startResultTabsScrollbarDrag">
                    <div class="result-tab-scrollbar__thumb" :style="resultTabsScrollbarThumbStyle" />
                  </div>
                  <div ref="resultTabsScrollerRef" class="result-tab-scroll flex h-full items-center gap-1 overflow-x-auto overflow-y-hidden px-1" :style="resultTabsScrollerStyle" @scroll="updateResultTabsScrollbar" @wheel="onResultTabsWheel">
                    <div role="tablist" :aria-label="t('tabs.resultRuns')" class="flex h-full shrink-0 items-center gap-1">
                      <CustomContextMenu v-for="(run, runIndex) in resultRuns" :key="run.id" :items="() => resultRunContextMenuItems(run)" v-slot="{ onContextMenu }">
                        <div
                          role="presentation"
                          class="group/result-run inline-flex h-7 shrink-0 select-none items-center overflow-hidden rounded-md border transition-colors"
                          :class="run.active ? 'border-border bg-background text-foreground shadow-sm' : 'border-transparent text-muted-foreground hover:border-border/70 hover:bg-background/70 hover:text-foreground'"
                          :style="resultRunColorStyle(run.id, run.active)"
                          @contextmenu="onContextMenu"
                          @mousedown.middle.stop.prevent="removeResultRun(run.id)"
                        >
                          <button
                            type="button"
                            role="tab"
                            data-result-run-tab
                            :aria-busy="run.pending"
                            :tabindex="run.active ? 0 : -1"
                            :aria-selected="run.active"
                            :data-active-result-run="run.active ? 'true' : undefined"
                            class="flex h-full select-none items-center gap-1 whitespace-nowrap pl-2.5 text-xs font-medium outline-none focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                            :class="run.pending ? 'pr-2.5' : 'pr-1'"
                            @click="selectResultRunFromTab(run.id)"
                            @keydown="onResultRunTabKeydown($event, runIndex)"
                            @mousedown.middle.stop.prevent="removeResultRun(run.id)"
                          >
                            <span v-if="resultRunColor(run.id)" data-result-connection-color class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: resultRunColor(run.id) }" aria-hidden="true" />
                            <Loader2 v-if="run.pending" class="h-3 w-3 shrink-0 animate-spin text-primary" />
                            <Pin v-else-if="run.pinned" class="h-3 w-3 shrink-0 fill-current text-primary" />
                            {{ run.title || run.sourceLabel || resultRunFallbackLabel(run.sequence) }}
                          </button>
                          <button
                            v-if="!run.pending"
                            type="button"
                            class="mr-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/70 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                            :title="t('tabs.removeRun', { n: run.sequence })"
                            :aria-label="t('tabs.removeRun', { n: run.sequence })"
                            @click.stop.prevent="removeResultRun(run.id)"
                          >
                            <X class="h-3 w-3" />
                          </button>
                        </div>
                      </CustomContextMenu>
                    </div>
                  </div>
                </div>
                <div v-else-if="showResultRunSelector" class="min-w-40" :class="{ 'flex-1': visibleResultItems.length <= 1 }">
                  <DropdownMenu>
                    <DropdownMenuTrigger as-child>
                      <Button variant="ghost" size="sm" class="h-6 max-w-48 gap-1 px-2 text-xs">
                        <span v-if="activeResultColor" data-result-connection-color class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: activeResultColor }" aria-hidden="true" />
                        <Loader2 v-if="activeResultRunItem?.pending" class="h-3 w-3 shrink-0 animate-spin text-primary" />
                        <span class="min-w-0 truncate">{{ activeResultRunItem ? activeResultRunItem.title || activeResultRunItem.sourceLabel || resultRunFallbackLabel(activeResultRunItem.sequence) : t("tabs.resultRuns") }}</span>
                        <ChevronDown class="h-3.5 w-3.5 shrink-0" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" class="w-48">
                      <CustomContextMenu v-for="run in resultRuns" :key="run.id" :items="() => resultRunContextMenuItems(run)" v-slot="{ onContextMenu }">
                        <DropdownMenuItem class="flex items-center gap-2 pr-1" @select="selectResultRunFromTab(run.id)" @contextmenu="onContextMenu" @mousedown.middle.stop.prevent="removeResultRun(run.id)">
                          <span v-if="resultRunColor(run.id)" data-result-connection-color class="h-2 w-2 shrink-0 rounded-full" :style="{ backgroundColor: resultRunColor(run.id) }" aria-hidden="true" />
                          <Loader2 v-if="run.pending" class="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
                          <Check v-else-if="run.active" class="h-3.5 w-3.5 shrink-0" />
                          <span v-else class="h-3.5 w-3.5 shrink-0" />
                          <Pin v-if="run.pinned" class="h-3 w-3 shrink-0 fill-current text-primary" />
                          <span class="min-w-0 flex-1 truncate">{{ run.title || run.sourceLabel || resultRunFallbackLabel(run.sequence) }}</span>
                          <button
                            v-if="!run.pending"
                            type="button"
                            class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                            :title="t('tabs.removeRun', { n: run.sequence })"
                            :aria-label="t('tabs.removeRun', { n: run.sequence })"
                            @click.stop.prevent="removeResultRun(run.id)"
                          >
                            <X class="h-3 w-3" />
                          </button>
                        </DropdownMenuItem>
                      </CustomContextMenu>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <div v-else-if="resultRuns.length > 0" class="min-w-0 flex-1" />
                <span v-if="resultRuns.length > 0 && visibleResultItems.length > 1" class="mx-1 h-4 w-px shrink-0 bg-border" />
                <ResultSetNavigator
                  v-if="resultRuns.length > 0 ? visibleResultItems.length > 1 : visibleResultItems.length > 0"
                  :key="`${activeTab.id}:${activeTab.activeResultRunId ?? 'current'}`"
                  :items="visibleResultItems"
                  :busy="resultBatchBusy"
                  :can-compare="activeTab.mode === 'query' && activeOutputView === 'result' && redisResultViewMode === 'grid' && !hasNeo4jNodes && !activeElasticsearchJsonResponse"
                  :can-export-xlsx="activeOutputView === 'result' && redisResultViewMode === 'grid' && !!activeTab.result && hasTabularResult && !activeElasticsearchJsonResponse"
                  :active-index="activeTab.activeResultIndex ?? 0"
                  :active="activeOutputView === 'result'"
                  :connection-color="activeResultColor"
                  :display-mode="resultRunDisplayMode"
                  :has-sibling-run-tabs="resultRuns.length > 0"
                  :tooltip-side="resultFullscreen ? 'bottom' : 'top'"
                  class="min-w-40"
                  @select="selectResultItem"
                  @copy-sql="copySelectedResultSql"
                  @copy-query-sql="copySelectedResultQueries"
                  @compare="compareSelectedResults"
                  @export-xlsx="exportSelectedResultSheets"
                />
              </template>
              <div class="ml-auto flex shrink-0 items-center gap-1">
                <template v-if="activeOutputView === 'result' && redisResultViewMode === 'grid' && activeTab.result && hasTabularResult && !activeElasticsearchJsonResponse && !showElasticsearchRawJson && !showElasticsearchDocumentSplit && dataGridRef">
                  <DataGridCopyFormatControl
                    toolbar
                    :compact="resultToolbarTier >= 1 || hideToolbarLabels"
                    :current-label="dataGridRef?.defaultCopyPreferenceLabel ?? '-'"
                    :current-value="dataGridRef?.defaultCopyPreference ?? ''"
                    :items="dataGridRef?.copyPreferenceMenuItems ?? []"
                    @select="dataGridRef?.setDefaultCopyPreference($event)"
                  />
                </template>
                <template v-if="activeOutputView === 'result' && redisResultViewMode === 'grid' && activeTab.result && hasTabularResult && !activeElasticsearchJsonResponse && !showElasticsearchRawJson && !showElasticsearchDocumentSplit">
                  <DataGridColumnLayoutPopover :grid="dataGridRef" trigger-class="px-1.5" :compact="resultToolbarTier >= 2 || hideToolbarLabels" />
                  <LightTooltip v-if="dataGridRef?.goToColumnToolbarCapability?.visible" :text="dataGridRef.goToColumnToolbarCapability.tooltip ?? dataGridRef.goToColumnToolbarCapability.label" side="bottom" nowrap>
                    <Button
                      data-toolbar-action="navigation"
                      variant="ghost"
                      size="sm"
                      class="h-6 shrink-0 gap-1 px-1.5 text-xs"
                      :class="{ 'bg-accent': dataGridRef.goToColumnToolbarCapability.active }"
                      :aria-label="dataGridRef.goToColumnToolbarCapability.label"
                      :aria-pressed="dataGridRef.goToColumnToolbarCapability.active"
                      @click="dataGridRef.goToColumnToolbarCapability.onTrigger()"
                    >
                      <Columns3 class="h-3.5 w-3.5" />
                      <span v-if="resultToolbarTier < 3 && !hideToolbarLabels">{{ dataGridRef.goToColumnToolbarCapability.label }}</span>
                    </Button>
                  </LightTooltip>
                  <LightTooltip v-if="settingsStore.editorSettings.showQueryResultDdlButton !== false && dataGridRef?.tableInfoToolbarCapability?.visible" :text="t('contextMenu.viewDdl')" side="bottom" nowrap>
                    <Button
                      data-query-result-ddl
                      variant="ghost"
                      size="sm"
                      class="h-6 shrink-0 gap-1 px-1.5 text-xs"
                      :class="{ 'bg-accent': dataGridRef.tableInfoToolbarCapability.active }"
                      :aria-label="t('contextMenu.viewDdl')"
                      :aria-pressed="dataGridRef.tableInfoToolbarCapability.active"
                      @click="dataGridRef.tableInfoToolbarCapability.onTrigger()"
                    >
                      <TableProperties class="h-3.5 w-3.5" />
                      <span v-if="resultToolbarTier < 3 && !hideToolbarLabels">DDL</span>
                    </Button>
                  </LightTooltip>
                </template>
                <Popover v-if="activeOutputView === 'result' && redisResultViewMode === 'grid' && activeTab.result && hasTabularResult && !activeElasticsearchJsonResponse && !showElasticsearchDocumentSplit" v-model:open="dataGridViewOptionsOpen">
                  <PopoverTrigger as-child>
                    <Button variant="ghost" size="icon" class="h-6 w-7 shrink-0 text-foreground hover:bg-accent" :title="t('grid.viewOptions')" :aria-label="t('grid.viewOptions')">
                      <Wrench class="h-4 w-4" />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    :collision-padding="8"
                    class="w-max min-w-44 max-h-[var(--reka-popover-content-available-height)] max-w-[calc(100vw-2rem)] gap-0 overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-0 text-popover-foreground shadow-xl"
                    @click.stop
                    @keydown.stop
                  >
                    <div class="border-b bg-muted/40 px-3 py-2">
                      <div class="text-xs font-semibold">{{ t("grid.viewOptions") }}</div>
                    </div>
                    <Button v-if="canCompareQueryTab(activeTab) && queryStore.tabs.some((tab) => tab.id !== activeTab.id && canCompareQueryTab(tab))" variant="ghost" size="sm" class="w-full justify-start text-xs" @click="openQueryComparison">{{ t("tabs.compareQueryTabs") }}</Button>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <TableProperties class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.showQueryResultDdlButton") }}</span>
                      </div>
                      <Switch size="sm" :model-value="settingsStore.editorSettings.showQueryResultDdlButton !== false" :aria-label="t('grid.showQueryResultDdlButton')" @update:model-value="settingsStore.updateEditorSettings({ showQueryResultDdlButton: $event })" />
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <PanelsTopLeft class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.resultRunDisplayMode") }}</span>
                      </div>
                      <div role="group" :aria-label="t('grid.resultRunDisplayMode')" class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                          :class="resultRunDisplayMode === 'list' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setResultRunDisplayMode('list')"
                        >
                          {{ t("grid.resultRunDisplayList") }}
                        </button>
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                          :class="resultRunDisplayMode === 'tabs' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setResultRunDisplayMode('tabs')"
                        >
                          {{ t("grid.resultRunDisplayTabs") }}
                        </button>
                      </div>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <SquareDashed class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.renderMode") }}</span>
                      </div>
                      <LightTooltip :text="t('grid.renderModeHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                        <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridRenderMode === 'canvas' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="setDataGridRenderMode('canvas')"
                          >
                            {{ t("grid.canvasRenderMode") }}
                          </button>
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridRenderMode === 'dom' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="setDataGridRenderMode('dom')"
                          >
                            {{ t("grid.domRenderMode") }}
                          </button>
                        </div>
                      </LightTooltip>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <Columns3Cog class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.columnWidth") }}</span>
                      </div>
                      <div class="grid w-48 grid-cols-3 rounded-md border bg-muted/40 p-0.5">
                        <button
                          v-for="density in ['compact', 'standard', 'comfortable'] as const"
                          :key="density"
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-1.5 text-xs transition-colors"
                          :class="columnWidthDensity === density ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setColumnWidthDensity(density)"
                        >
                          {{ t(`grid.columnWidth${density.charAt(0).toUpperCase()}${density.slice(1)}`) }}
                        </button>
                      </div>
                    </div>
                    <DataGridColumnWidthModeControl />
                    <DataGridFontFamilyControl />
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[11px] font-semibold text-muted-foreground">A</span>
                        <span>{{ t("grid.tableFontSize") }}</span>
                      </div>
                      <div class="flex h-6 w-32 items-center rounded-md border bg-muted/40 p-0.5">
                        <button
                          type="button"
                          class="flex h-5 w-8 items-center justify-center rounded-[5px] bg-background text-foreground shadow-sm transition-colors hover:text-foreground disabled:pointer-events-none disabled:bg-muted/40 disabled:text-muted-foreground disabled:opacity-50 disabled:shadow-none"
                          :disabled="tableFontSize <= TABLE_FONT_SIZE_MIN"
                          :aria-label="t('common.decrease')"
                          @click="decreaseTableFontSize"
                        >
                          <Minus class="h-3.5 w-3.5" />
                        </button>
                        <span class="flex-1 text-center text-xs font-semibold tabular-nums">{{ tableFontSize }}</span>
                        <button
                          type="button"
                          class="flex h-5 w-8 items-center justify-center rounded-[5px] bg-background text-foreground shadow-sm transition-colors hover:text-foreground disabled:pointer-events-none disabled:bg-muted/40 disabled:text-muted-foreground disabled:opacity-50 disabled:shadow-none"
                          :disabled="tableFontSize >= TABLE_FONT_SIZE_MAX"
                          :aria-label="t('common.increase')"
                          @click="increaseTableFontSize"
                        >
                          <Plus class="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.searchMode") }}</span>
                      </div>
                      <LightTooltip :text="t('grid.searchModeHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                        <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridSearchMode === 'filter' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="setDataGridSearchMode('filter')"
                          >
                            {{ t("grid.searchModeFilter") }}
                          </button>
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridSearchMode === 'highlight' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="setDataGridSearchMode('highlight')"
                          >
                            {{ t("grid.searchModeHighlight") }}
                          </button>
                        </div>
                      </LightTooltip>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <Hash class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.rowNumberMode") }}</span>
                      </div>
                      <LightTooltip :text="t('grid.rowNumberModeHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                        <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridRowNumberMode === 'view' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="setDataGridRowNumberMode('view')"
                          >
                            {{ t("grid.rowNumberModeView") }}
                          </button>
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridRowNumberMode === 'source' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="setDataGridRowNumberMode('source')"
                          >
                            {{ t("grid.rowNumberModeSource") }}
                          </button>
                        </div>
                      </LightTooltip>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <Rows3 class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.transposeMultiRowToggle") }}</span>
                      </div>
                      <LightTooltip :text="t('grid.transposeMultiRowHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                        <div class="grid min-w-40 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="!dataGridRef?.multiRowTranspose ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="dataGridRef?.setMultiRowTranspose(false)"
                          >
                            {{ t("grid.transposeSingleRow") }}
                          </button>
                          <button
                            type="button"
                            class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                            :class="dataGridRef?.multiRowTranspose ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                            @click="dataGridRef?.setMultiRowTranspose(true)"
                          >
                            {{ t("grid.transposeMultiRow") }}
                          </button>
                        </div>
                      </LightTooltip>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <component :is="numericColumnRightAlign ? AlignRight : AlignLeft" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.numericColumnAlign") }}</span>
                      </div>
                      <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                          :class="!numericColumnRightAlign ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setNumericColumnRightAlign(false)"
                        >
                          {{ t("grid.numericColumnAlignLeft") }}
                        </button>
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                          :class="numericColumnRightAlign ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setNumericColumnRightAlign(true)"
                        >
                          {{ t("grid.numericColumnAlignRight") }}
                        </button>
                      </div>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <CheckSquare2 class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.booleanDisplayMode") }}</span>
                      </div>
                      <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                          :class="booleanDisplayMode === 'dropdown' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setBooleanDisplayMode('dropdown')"
                        >
                          {{ t("grid.booleanDisplayDropdown") }}
                        </button>
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                          :class="booleanDisplayMode === 'checkbox' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setBooleanDisplayMode('checkbox')"
                        >
                          {{ t("grid.booleanDisplayCheckbox") }}
                        </button>
                      </div>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <Binary class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.booleanValueStyle") }}</span>
                      </div>
                      <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50"
                          :disabled="booleanDisplayMode === 'checkbox'"
                          :class="booleanValueStyle === 'true-false' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setBooleanValueStyle('true-false')"
                        >
                          {{ t("grid.booleanValueTrueFalse") }}
                        </button>
                        <button
                          type="button"
                          class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50"
                          :disabled="booleanDisplayMode === 'checkbox'"
                          :class="booleanValueStyle === 'zero-one' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                          @click="setBooleanValueStyle('zero-one')"
                        >
                          {{ t("grid.booleanValueZeroOne") }}
                        </button>
                      </div>
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                      <div class="min-w-0 flex items-center gap-2 font-medium">
                        <Palette class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span>{{ t("grid.colorizeDataTypes") }}</span>
                      </div>
                      <Switch size="sm" :model-value="colorizeDataGridCellTypes" :aria-label="t('grid.colorizeDataTypes')" @update:model-value="setColorizeDataGridCellTypes" />
                    </div>
                    <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs" :class="{ 'opacity-60': !dataGridRef?.canToggleAllNullColumns }">
                      <span class="min-w-0 flex items-center gap-2 font-medium">
                        <EyeOff class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        {{ t("grid.hideNullColumns") }}
                        <span v-if="(dataGridRef?.allNullColumnCount ?? 0) > 0" class="text-muted-foreground tabular-nums"> ({{ dataGridRef?.allNullColumnCount }}) </span>
                      </span>
                      <Switch size="sm" :model-value="!!dataGridRef?.nullColumnsHidden" :disabled="!dataGridRef?.canToggleAllNullColumns" :aria-label="t('grid.hideNullColumns')" @update:model-value="dataGridRef?.toggleAllNullColumns()" />
                    </div>
                    <DataGridEmptyColumnsControl :count="dataGridRef?.allEmptyColumnCount" :column-count="dataGridRef?.displayableColumnCount" />
                    <DataGridFreezeFirstColumnControl />
                    <DataGridStatusSqlControl />
                    <DataGridExportOptionsControl query-result />
                    <DataGridCopyFormatControl
                      :current-label="dataGridRef?.defaultCopyPreferenceLabel ?? '-'"
                      :current-value="dataGridRef?.defaultCopyPreference ?? ''"
                      :items="dataGridRef?.copyPreferenceMenuItems ?? []"
                      @select="dataGridRef?.setDefaultCopyPreference($event)"
                      @configure="openDataGridExtractorConfiguration"
                    />
                  </PopoverContent>
                </Popover>
                <LightTooltip v-if="resultFullscreen !== undefined" :text="resultFullscreenLabel" side="bottom" :delay="0" :close-delay="0" nowrap>
                  <Button variant="ghost" size="icon" class="h-6 w-7 shrink-0 text-muted-foreground hover:text-foreground" :title="resultFullscreenLabel" :aria-label="resultFullscreenLabel" :aria-pressed="resultFullscreen" @click="emit('toggleResultFullscreen', $event.currentTarget as HTMLElement)">
                    <Minimize2 v-if="resultFullscreen" class="h-3.5 w-3.5" />
                    <Maximize2 v-else class="h-3.5 w-3.5" />
                  </Button>
                </LightTooltip>
                <LightTooltip :text="t('editor.hideResultsPane')" side="bottom" :delay="0" :close-delay="0" nowrap>
                  <Button variant="ghost" size="icon" class="h-6 w-7 shrink-0 text-muted-foreground hover:text-foreground" :title="t('editor.hideResultsPane')" :aria-label="t('editor.hideResultsPane')" @click="handleHideResultsPane">
                    <ChevronDown class="h-3.5 w-3.5" :class="{ '-rotate-90': resultDockedRight }" />
                  </Button>
                </LightTooltip>
              </div>
            </div>

            <!-- Keep this height in sync with the embedded result toolbar. -->
            <div v-if="hasQueryOutput && showStandaloneResultToolbar" ref="standaloneResultToolbarRef" class="flex h-8 shrink-0 items-center border-b bg-muted/20">
              <QueryResultViewSwitcher
                :active-view="activeOutputView"
                :can-show-result="canShowResultOutput"
                :can-show-summary="hasExecutionSummary"
                :can-show-chart="hasNumericData && !activeElasticsearchJsonResponse"
                :can-show-graph="canShowGraphOutput"
                :can-show-messages="canShowMessagesOutput"
                :can-show-redis-console="canShowRedisConsoleOutput"
                :result-mode="redisResultViewMode"
                :message-count="resultMessageCount"
                :compact="standaloneResultToolbarCompact"
                @select-view="selectOutputView(activeTab.id, $event)"
                @select-result-mode="setRedisResultViewMode"
              />
              <QueryResultToolbarActions
                class="ml-auto"
                :active-view="activeOutputView"
                :can-show-explain="canShowExplainOutput"
                :can-show-profile="canShowProfile"
                :can-export-archive="canExportResultArchive && settingsStore.editorSettings.showSaveResult"
                :archive-exporting="resultArchiveExporting"
                :compact="standaloneResultToolbarCompact || hideToolbarLabels"
                :has-result="!!activeTab.result"
                @select-explain="selectOutputView(activeTab.id, 'explain')"
                @select-profile="selectOutputView(activeTab.id, 'profile')"
                @export-archive="exportResultArchive"
                @open-result-view="openPluginResultView"
              >
                <template v-if="activeOutputView === 'result' && redisResultViewMode === 'grid' && hasTabularResult && !activeElasticsearchJsonResponse && !showElasticsearchRawJson && dataGridRef">
                  <DataGridExportMenu
                    v-if="settingsStore.editorSettings.dataGridExportInToolbar"
                    :items="dataGridRef.exportMenuItems"
                    :warning="dataGridRef.exportWarning"
                    :all-results-hint="dataGridRef.exportAllResultsHint"
                    :label="t('grid.export')"
                    :compact="standaloneResultToolbarCompact || hideToolbarLabels"
                    :on-select="dataGridRef.selectExportMenuItem"
                  />
                  <Button
                    v-if="settingsStore.editorSettings.dataGridLoadAllInToolbar && dataGridRef.loadAllToolbarState?.visible"
                    variant="ghost"
                    size="sm"
                    class="h-5 shrink-0 gap-1 px-2 text-xs"
                    :disabled="dataGridRef.loadAllToolbarState.disabled"
                    :title="t('grid.loadAllAndGoToLastRow')"
                    :aria-label="t('grid.loadAllAndGoToLastRow')"
                    @click="dataGridRef.loadAllRowsAndGoToLast()"
                  >
                    <ChevronsDown class="h-3.5 w-3.5" /><span v-if="!standaloneResultToolbarCompact && !hideToolbarLabels">{{ t("grid.loadAllRows") }}</span>
                  </Button>
                </template>
              </QueryResultToolbarActions>
            </div>

            <div v-if="activeTab.redisMonitorActive" class="flex shrink-0 items-center justify-between border-b px-3 py-1 text-xs text-muted-foreground">
              <span>{{ t("redis.monitorListening") }}</span>
              <Button variant="ghost" size="sm" :disabled="activeTab.isCancelling" @click="emit('cancel', activeTab.id)">{{ t("redis.monitorStop") }}</Button>
            </div>

            <div v-if="showBatchExecutionProgress && batchExecutionProgress" class="shrink-0 border-b bg-background px-3 py-2">
              <div class="mb-1.5 flex items-center gap-3 text-xs">
                <span class="font-medium">{{ activeTab.isExecuting ? t("executionSummary.executing") : t("executionSummary.finished") }}</span>
                <span class="tabular-nums text-muted-foreground">{{ batchExecutionProgress.completed }} / {{ batchExecutionProgress.total }}</span>
                <span class="ml-auto tabular-nums text-muted-foreground">{{ batchExecutionPercent }}%</span>
              </div>
              <div role="progressbar" :aria-label="t('tabs.executionSummary')" :aria-valuenow="batchExecutionPercent" :aria-valuetext="batchExecutionProgress.completed + ' / ' + batchExecutionProgress.total" class="h-1.5 overflow-hidden rounded-full bg-muted">
                <div class="h-full rounded-full bg-primary transition-[width] duration-200" :style="{ width: batchExecutionPercent + '%' }" />
              </div>
            </div>

            <ExplainPlanViewer
              v-if="activeOutputView === 'explain'"
              class="flex-1 min-h-0"
              :plan="activeTab.explainPlan"
              :error="activeTab.explainError"
              :loading="activeTab.isExplaining"
              :source-sql="activeTab.lastExplainedSql"
              :explain-sql="activeTab.explainSql"
              :table-result="activeTab.explainTableResult"
              :table-database-type="effectiveDatabaseTypeForConnection(activeConnection)"
              :table-error="activeTab.explainTableError"
              :default-view="settingsStore.editorSettings.defaultExplainView"
            />

            <ElasticsearchProfilePanel v-else-if="activeOutputView === 'profile' && canShowProfile" class="flex-1 min-h-0" :body="activeElasticsearchProfileBody ?? ''" />

            <QueryChart v-else-if="activeOutputView === 'chart' && activeTab.result && !activeElasticsearchJsonResponse" class="flex-1 min-h-0" :result="activeTab.result" />
            <GraphResultView
              v-else-if="activeOutputView === 'graph' && activeTab.result?.graph_data"
              :key="graphViewKey"
              :graph="activeTab.result.graph_data"
              :rows="activeTab.result.rows"
              :columns="activeTab.result.columns"
              :read-only="connectionIsEffectivelyReadOnly(activeResultConnection)"
              :save-property="saveGraphProperty"
              :expand-node="expandGraphNode"
            />

            <div v-else-if="activeOutputView === 'summary'" class="flex flex-1 min-h-0 min-w-0 overflow-auto bg-background">
              <div v-if="summaryItems.length === 0" class="flex flex-1 h-full min-w-0 items-center justify-center text-sm text-muted-foreground">
                <Loader2 v-if="activeTab.isExecuting" class="mr-2 h-4 w-4 animate-spin" />
                <template v-if="activeTab.isExecuting">{{ t("executionSummary.executing") }}</template>
                <template v-else>{{ t("executionSummary.empty") }}</template>
              </div>
              <div v-else class="flex flex-1 min-h-full min-w-[46rem] flex-col">
                <div v-if="batchRecovery" class="flex shrink-0 items-center gap-3 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  <CircleAlert class="h-4 w-4 shrink-0" />
                  <span class="min-w-0 flex-1 truncate">
                    {{ t("executionSummary.recoveryPrompt", { statement: batchRecovery.failedStatementIndex + 1, count: batchRecovery.remainingStatementCount }) }}
                  </span>
                  <div class="flex shrink-0 items-center gap-1">
                    <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-xs text-foreground hover:bg-background/70" @click="dismissBatchRecovery">
                      <CircleStop class="h-3.5 w-3.5" />
                      {{ t("executionSummary.stop") }}
                    </Button>
                    <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-xs text-foreground hover:bg-background/70" @click="resumeBatchExecution('retry')">
                      <RotateCcw class="h-3.5 w-3.5" />
                      {{ t("executionSummary.retry") }}
                    </Button>
                    <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-xs text-foreground hover:bg-background/70" @click="resumeBatchExecution('skip')">
                      <SkipForward class="h-3.5 w-3.5" />
                      {{ t("executionSummary.skipAndContinue") }}
                    </Button>
                    <LightTooltip :text="t('executionSummary.skipAllHint')" side="bottom" :delay="0" :close-delay="0" nowrap>
                      <Button variant="ghost" size="sm" class="h-6 gap-1 px-2 text-xs text-foreground hover:bg-background/70" @click="resumeBatchExecution('skip-all')">
                        <ListX class="h-3.5 w-3.5" />
                        {{ t("executionSummary.skipAll") }}
                      </Button>
                    </LightTooltip>
                  </div>
                </div>
                <div class="grid shrink-0 grid-cols-[4rem_minmax(14rem,1fr)_7rem_7rem_6rem] border-b bg-muted/30 px-3 py-2 text-xs font-medium text-muted-foreground">
                  <div>{{ t("executionSummary.statement") }}</div>
                  <div>{{ t("executionSummary.sql") }}</div>
                  <div>{{ t("executionSummary.status") }}</div>
                  <div class="text-right">{{ t("executionSummary.rows") }}</div>
                  <div class="text-right">{{ t("executionSummary.time") }}</div>
                </div>
                <DynamicScroller v-slot="{ item, index, active }" class="min-h-0 flex-1 border-b" :items="summaryItems" :min-item-size="37" :buffer="600" :skip-hover="true" key-field="statementIndex">
                  <DynamicScrollerItem :item="item" :active="active" :data-index="index" :size-dependencies="[item.error]">
                    <div class="relative grid w-full grid-cols-[4rem_minmax(14rem,1fr)_7rem_7rem_6rem] items-center border-b px-3 py-2 text-left text-xs last:border-b-0">
                      <button
                        type="button"
                        class="absolute inset-0 z-0 cursor-pointer text-left transition-colors hover:bg-muted/35 focus-visible:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary"
                        :title="item.error || item.sql"
                        :aria-label="item.error || item.sql || t('executionSummary.noSql')"
                        @click="previewExecutionSummaryItem(item)"
                        @dblclick="locateExecutionSummaryError(item)"
                        @keydown.enter.prevent="focusExecutionSummaryItem(item)"
                      />
                      <div class="pointer-events-none relative z-[1] font-mono text-muted-foreground">#{{ item.statementIndex + 1 }}</div>
                      <div class="relative z-[1] min-w-0 cursor-pointer" @click="previewExecutionSummaryItem(item)" @dblclick="locateExecutionSummaryError(item)">
                        <div class="truncate font-mono text-[11px] text-foreground">{{ item.sql || t("executionSummary.noSql") }}</div>
                        <div v-if="item.error" class="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-destructive">
                          <span v-if="item.errorPosition" class="shrink-0 rounded border border-destructive/30 bg-destructive/5 px-1 tabular-nums">{{ t("executionSummary.lineColumn", { line: item.errorPosition.line, column: item.errorPosition.column }) }}</span>
                          <span data-native-clipboard class="min-w-0 flex-1 cursor-text select-text truncate" :title="item.error" @mousedown.stop @click.stop @dblclick.stop>{{ item.error }}</span>
                          <LightTooltip v-if="item.errorPosition" :text="t('editor.locateError', { line: item.errorPosition.line, column: item.errorPosition.column })" side="bottom" :delay="0" :close-delay="0" nowrap>
                            <button
                              type="button"
                              class="pointer-events-auto flex h-5 w-5 shrink-0 items-center justify-center rounded text-destructive/70 hover:bg-destructive/10 hover:text-destructive"
                              :aria-label="t('editor.locateError', { line: item.errorPosition.line, column: item.errorPosition.column })"
                              @mousedown.stop
                              @click.stop="locateExecutionSummaryError(item)"
                            >
                              <LocateFixed class="h-3 w-3" />
                            </button>
                          </LightTooltip>
                          <LightTooltip :text="t('grid.copy')" side="bottom" :delay="0" :close-delay="0" nowrap>
                            <button type="button" class="pointer-events-auto flex h-5 w-5 shrink-0 items-center justify-center rounded text-destructive/70 hover:bg-destructive/10 hover:text-destructive" :aria-label="t('grid.copy')" @mousedown.stop @click.stop="copyExecutionSummaryError(item.error)">
                              <Copy class="h-3 w-3" />
                            </button>
                          </LightTooltip>
                        </div>
                      </div>
                      <div class="pointer-events-none relative z-[1]">
                        <span
                          class="inline-flex h-5 items-center gap-1 rounded-full border px-2 text-[10px]"
                          :class="{
                            'border-primary/35 bg-primary/10 text-primary': item.status === 'running',
                            'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300': item.status === 'success',
                            'border-destructive/40 bg-destructive/10 text-destructive': item.status === 'error',
                            'border-border bg-muted/40 text-muted-foreground': item.status === 'pending' || item.status === 'skipped',
                            'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300': item.status === 'cancelled',
                          }"
                        >
                          <Loader2 v-if="item.status === 'running'" class="h-3 w-3 animate-spin" />
                          <Check v-else-if="item.status === 'success'" class="h-3 w-3" />
                          <X v-else-if="item.status === 'error'" class="h-3 w-3" />
                          <SquareDashed v-else class="h-3 w-3" />
                          {{ t(`executionSummary.statuses.${item.status}`) }}
                        </span>
                      </div>
                      <div class="pointer-events-none relative z-[1] text-right tabular-nums">{{ item.status === "pending" || item.status === "running" || item.status === "skipped" ? "—" : item.rowCount.toLocaleString() }}</div>
                      <div class="pointer-events-none relative z-[1] text-right tabular-nums">{{ summaryItemDurationLabel(item) }}</div>
                    </div>
                  </DynamicScrollerItem>
                </DynamicScroller>
                <div class="shrink-0 px-3 py-2 text-[11px] text-muted-foreground">{{ t("executionSummary.navigationHint") }}</div>
              </div>
            </div>

            <RedisQueryConsoleOutput v-else-if="activeOutputView === 'result' && redisResultViewMode === 'console' && canShowRedisConsoleOutput" :result="activeTab.result" :results="activeTab.results" :loading="activeTab.isExecuting" />

            <template v-else-if="activeOutputView === 'messages'">
              <ObjectSourceCompileErrors
                v-if="objectSourceCompileErrors"
                :messages="objectSourceCompileErrors.messages"
                :object-name="objectSourceCompileErrors.name"
                :write-acknowledged="!objectSourceCompileErrors.executionId"
                @navigate="revealCompileError"
                @fix-with-ai="(instruction) => emit('fixWithAi', activeTab.id, instruction)"
                @dismiss="dismissCompilerErrors"
              />
              <QueryMessagesView v-if="resultMessages.length || !objectSourceCompileErrors" class="flex-1 min-h-0" :messages="resultMessages" />
            </template>

            <template v-else>
              <ElasticsearchJsonResponsePanel
                v-if="activeElasticsearchJsonResponse"
                ref="elasticsearchJsonResponsePanelRef"
                class="flex-1 min-h-0"
                :status="activeElasticsearchJsonResponse.status"
                :body="activeElasticsearchJsonResponse.body"
                :loading="activeResultIsLoading"
                :can-paginate="!!activeTab.resultPageSql && !activeTab.isExecuting"
                :page-offset="activeTab.resultPageOffset ?? 0"
                :page-limit="activeTab.resultPageLimit ?? 0"
                @paginate="(offset: number, limit: number, whereInput?: string, orderBy?: string, appendResult?: boolean) => emit('paginate', activeTab.id, offset, limit, whereInput, orderBy, appendResult)"
              />
              <ElasticsearchJsonResponsePanel
                v-else-if="activeElasticsearchRawBody && (showElasticsearchDocumentSplit || showElasticsearchRawJson)"
                ref="elasticsearchJsonResponsePanelRef"
                class="flex-1 min-h-0"
                :status="200"
                :body="activeElasticsearchRawBody"
                :view="elasticsearchPanelView"
                :loading="activeResultIsLoading"
                :can-paginate="!!activeTab.resultPageSql && !activeTab.isExecuting"
                :page-offset="activeTab.resultPageOffset ?? 0"
                :page-limit="activeTab.resultPageLimit ?? 0"
                can-show-table
                @update:view="onElasticsearchPanelViewChange"
                @show-table="elasticsearchResultView = 'table'"
                @paginate="(offset: number, limit: number, whereInput?: string, orderBy?: string, appendResult?: boolean) => emit('paginate', activeTab.id, offset, limit, whereInput, orderBy, appendResult)"
              />
              <DataGrid
                v-else-if="activeTab.result && hasTabularResult && (!activeResultIsLoading || !isQueryExecutionErrorResult(activeTab.result))"
                ref="dataGridRef"
                @open-dependency-object="(context, target) => emit('openDependencyObject', context, target)"
                :key="activeResultGridInstanceKey"
                :cache-key="activeResultGridCacheKey"
                :column-width-cache-key="activeResultGridColumnWidthCacheKey"
                :column-width-result-key="activeResultColumnWidthKey"
                :pending-state-key="activeResultGridInstanceKey"
                :tab-id="activeTab.id"
                :view-generation="activeTab.resultViewGeneration"
                class="flex-1 min-h-0"
                :result="activeGridResult!"
                :sort-column="hasNeo4jNodes ? activeGridSort?.column : activeTab.resultSortColumn"
                :sort-column-index="hasNeo4jNodes ? activeGridSort?.columnIndex : activeTab.resultSortColumnIndex"
                :sort-direction="hasNeo4jNodes ? activeGridSort?.direction : activeTab.resultSortDirection"
                :sort-mode="hasNeo4jNodes ? 'local' : activeTab.resultSortMode"
                :database-sort-enabled="!hasNeo4jNodes"
                :database-actions-disabled="hasParallelReads(activeTab)"
                :initial-order-by-input="activeTab.orderByInput"
                :sql="activeResultSql"
                :export-sql="activeResultExportSql"
                :page-sql="activeTab.resultPageSql"
                :loading="activeResultIsLoading"
                :busy-started-at="activeResultIsLoading ? activeResultExecution.queryExecutionStartedAt : undefined"
                :editable="!hasNeo4jNodes && (!!activeTab.queryAnalysis || !!mongoQueryResultSaveHandler)"
                :source-columns="hasNeo4jNodes ? undefined : activeTab.querySourceColumns"
                :joined-write-targets="hasNeo4jNodes ? undefined : activeTab.queryWriteTargets"
                :query-multi-source="(activeTab.queryWriteTargets?.length ?? 0) > 1"
                :has-unique-query-insert-target="!!activeTab.tableMeta && activeTab.queryAnalysis?.multiSource !== true && (activeTab.queryAnalysis?.sources?.length ?? 1) === 1 && (activeTab.queryWriteTargets?.length ?? 1) <= 1"
                :readonly-column-indexes="hasNeo4jNodes ? undefined : groupedQueryReadonlyColumnIndexes(activeTab)"
                :result-column-comments="hasNeo4jNodes ? undefined : activeTab.resultColumnComments"
                :result-column-type-labels="hasNeo4jNodes ? undefined : activeTab.resultColumnTypeLabels"
                :query-display-source-columns="hasNeo4jNodes ? undefined : activeTab.queryDisplaySourceColumns"
                :custom-save-handler="mongoQueryResultSaveHandler"
                :mongo-update-target="mongoQueryResultSaveHandler && activeTab.result.mongo_copy_documents?.length === activeTab.result.rows.length ? activeTab.mongoEditTarget : undefined"
                :query-editability-reason="activeTab.queryEditabilityReason"
                :manual-transaction-session-id="activeTab.txnSessionId"
                :ensure-manual-transaction-session="activeTab.autoCommit === false ? () => queryStore.ensureManualTransactionSession(activeTab.id, activeResultDatabase, activeResultSchema) : undefined"
                :on-manual-transaction-mutation="() => queryStore.markManualTransactionDirty(activeTab.id)"
                :allow-insert-rows="activeTab.queryAnalysis?.allowInsert ?? activeTab.queryAnalysis?.allowInsertDelete !== false"
                :allow-delete-rows="activeTab.queryAnalysis?.allowDelete ?? activeTab.queryAnalysis?.allowInsertDelete !== false"
                context="results"
                :colorize-connection="settingsStore.editorSettings.dataGridConnectionColors"
                :reveal-column-request="activeTab.gridRevealColumnRequest"
                :auto-transpose-single-row="settingsStore.editorSettings.dataGridAutoTransposeSingleRow"
                :result-transpose-enabled="activeTab.uiState?.resultTransposeEnabled"
                @update:result-transpose-enabled="(resultTransposeEnabled) => queryStore.updateTabUiState(activeTab.id, { resultTransposeEnabled })"
                :database-type="activeEffectiveDatabaseType"
                :error-hint="queryErrorHint"
                :connection-id="activeResultConnectionId"
                :database="activeResultDatabase"
                :schema="activeResultSchema"
                :table-meta="hasNeo4jNodes ? undefined : activeTab.tableMeta"
                :table-info-tab="activeTab.tableInfoTab"
                :page-offset="activeTab.resultPageOffset"
                :page-limit="activeTab.resultPageLimit"
                :executed-page-offset="activeTab.resultExecutedPageOffset"
                :executed-page-limit="activeTab.resultExecutedPageLimit"
                :query-result-max-rows-override="activeTab.resultQueryResultMaxRowsOverride"
                :count-sql="activeTab.resultCountSql"
                :count-total-rows="activeTab.resultCountSql ? () => queryStore.countTabResultRows(activeTab.id) : undefined"
                :total-row-count="activeTab.resultTotalRowCount"
                :total-row-count-is-exact="activeTab.resultTotalRowCount !== undefined || activeTab.result.total_is_exact !== false"
                :total-row-count-loading="activeTab.resultTotalRowCountLoading"
                :page-jump-progress="activeTab.resultPageJumpProgress"
                :on-execute-sql="async (sql: string) => emit('executeSql', activeTab.id, sql)"
                :full-export-result="fetchGridResultForExport"
                :capture-full-export-result="captureGridResultForExport"
                :capture-query-result-export-request="hasNeo4jNodes ? undefined : (queued: boolean) => queryStore.captureQueryResultExportRequest(activeTab.id, queued)"
                :on-edit-result-filter="createResultFilterTab"
                :on-execute-result-filter="executeResultFilterInNewTab"
                :transfer-query-result="openQueryResultTransfer"
                :query-result-export-request="
                  hasNeo4jNodes
                    ? undefined
                    : (options: {
                        exportId: string;
                        filePath: string;
                        format: 'csv' | 'xlsx' | 'json' | 'txt' | 'sql';
                        includeSqlSheet?: boolean;
                        exportTableName?: string;
                        exportSchema?: string;
                        exportColumnTypes?: Array<string | null | undefined>;
                        exportColumnExtras?: Array<string | null | undefined>;
                        insertMode?: SqlInsertMode;
                      }) => queryStore.buildQueryResultExportRequest(activeTab.id, options)
                "
                :all-export-results="allResultExportSheets"
                :export-file-base-name="activeQueryResultExportBaseName"
                :show-cancel="shouldShowCancelAction(activeTab) && !isCompletedParallelResult(activeTab)"
                :cancelling="activeResultExecution.isCancelling"
                :cancel-disabled="!canCancelQueryExecution(activeResultExecution)"
                @cancel="emit('cancel', activeTab.id)"
                @update:order-by-input="(v: string) => (activeTab.orderByInput = v)"
                @local-column-filters-change="(filters: Record<string, string[]>) => queryStore.updateDataGridLocalColumnFilters(activeTab.id, filters)"
                @reload="(sql?: string, searchText?: string, whereInput?: string, orderBy?: string, limit?: number, offset?: number, intent?: DataGridReloadIntent) => emit('reload', activeTab.id, sql, searchText, whereInput, orderBy, limit, offset, intent)"
                @paginate="(offset: number, limit: number, whereInput?: string, orderBy?: string, appendResult?: boolean, queryResultMaxRowsOverride?: number) => emit('paginate', activeTab.id, offset, limit, whereInput, orderBy, appendResult, queryResultMaxRowsOverride)"
                @sort="sortQueryGrid"
                @change-query-timeout="(connectionId: string) => emit('openConnectionSettings', connectionId, 'advanced')"
              >
                <template #result-toolbar-leading="{ compact }">
                  <QueryResultViewSwitcher
                    :active-view="activeOutputView"
                    :can-show-result="canShowResultOutput"
                    :can-show-summary="hasExecutionSummary"
                    :can-show-chart="hasNumericData && !activeElasticsearchJsonResponse"
                    :can-show-graph="canShowGraphOutput"
                    :can-show-messages="canShowMessagesOutput"
                    :can-show-redis-console="canShowRedisConsoleOutput"
                    :result-mode="redisResultViewMode"
                    :message-count="resultMessageCount"
                    :compact="compact"
                    @select-view="selectOutputView(activeTab.id, $event)"
                    @select-result-mode="setRedisResultViewMode"
                  />
                  <template v-if="hasElasticsearchDocumentView">
                    <div class="mx-1 h-4 w-px shrink-0 bg-border" />
                    <div class="inline-flex h-6 shrink-0 items-center rounded-md border bg-muted/40 p-0.5" role="group" :aria-label="t('esResult.viewSwitch')">
                      <button
                        type="button"
                        class="h-5 rounded-[3px] px-2 text-xs leading-none transition-colors"
                        :class="elasticsearchResultView === 'documents' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                        :aria-pressed="elasticsearchResultView === 'documents'"
                        @click="elasticsearchResultView = 'documents'"
                      >
                        {{ t("esResult.documentsTab") }}
                      </button>
                      <button
                        type="button"
                        class="h-5 rounded-[3px] px-2 text-xs leading-none transition-colors"
                        :class="elasticsearchResultView === 'table' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                        :aria-pressed="elasticsearchResultView === 'table'"
                        @click="elasticsearchResultView = 'table'"
                      >
                        {{ t("tabs.tableData") }}
                      </button>
                      <button
                        type="button"
                        class="h-5 rounded-[3px] px-2 text-xs leading-none transition-colors"
                        :class="elasticsearchResultView === 'json' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                        :aria-pressed="elasticsearchResultView === 'json'"
                        @click="elasticsearchResultView = 'json'"
                      >
                        {{ t("redis.jsonView") }}
                      </button>
                    </div>
                  </template>
                  <template v-else-if="activeElasticsearchRawBody">
                    <div class="mx-1 h-4 w-px bg-border" />
                    <button
                      type="button"
                      class="inline-flex h-5 shrink-0 items-center rounded-sm border border-transparent px-2 text-xs leading-none transition-colors"
                      :class="showElasticsearchRawJson ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:text-foreground'"
                      :aria-pressed="showElasticsearchRawJson"
                      @click="elasticsearchResultView = showElasticsearchRawJson ? 'table' : 'json'"
                    >
                      {{ showElasticsearchRawJson ? t("tabs.tableData") : t("redis.jsonView") }}
                    </button>
                  </template>
                  <template v-else-if="canShowProfile">
                    <div class="mx-1 h-4 w-px bg-border" />
                    <button
                      type="button"
                      class="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-transparent px-2 text-xs leading-none transition-colors"
                      :class="activeOutputView === 'profile' ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:text-foreground'"
                      :aria-pressed="activeOutputView === 'profile'"
                      :aria-label="t('profile.title')"
                      :title="t('profile.title')"
                      @click="selectOutputView(activeTab.id, activeOutputView === 'profile' ? 'result' : 'profile')"
                    >
                      <Gauge class="h-3.5 w-3.5" />
                      <span v-if="!hideToolbarLabels">{{ t("profile.title") }}</span>
                    </button>
                  </template>
                </template>
                <template #result-toolbar-actions="{ compact }">
                  <QueryResultToolbarActions
                    :active-view="activeOutputView"
                    :can-show-explain="canShowExplainOutput"
                    :can-show-profile="canShowProfile"
                    :can-export-archive="canExportResultArchive && settingsStore.editorSettings.showSaveResult"
                    :archive-exporting="resultArchiveExporting"
                    :compact="compact"
                    :has-result="!!activeTab.result"
                    @select-explain="selectOutputView(activeTab.id, 'explain')"
                    @select-profile="selectOutputView(activeTab.id, 'profile')"
                    @export-archive="exportResultArchive"
                    @open-result-view="openPluginResultView"
                  >
                    <template v-if="activeOutputView === 'result' && redisResultViewMode === 'grid' && hasTabularResult && !activeElasticsearchJsonResponse && !showElasticsearchRawJson && dataGridRef">
                      <DataGridExportMenu
                        v-if="settingsStore.editorSettings.dataGridExportInToolbar"
                        :items="dataGridRef.exportMenuItems"
                        :warning="dataGridRef.exportWarning"
                        :all-results-hint="dataGridRef.exportAllResultsHint"
                        :label="t('grid.export')"
                        :compact="compact"
                        :on-select="dataGridRef.selectExportMenuItem"
                      />
                      <Button
                        v-if="settingsStore.editorSettings.dataGridLoadAllInToolbar && dataGridRef.loadAllToolbarState?.visible"
                        variant="ghost"
                        size="sm"
                        class="h-5 shrink-0 gap-1 px-2 text-xs"
                        :disabled="dataGridRef.loadAllToolbarState.disabled"
                        :title="t('grid.loadAllAndGoToLastRow')"
                        :aria-label="t('grid.loadAllAndGoToLastRow')"
                        @click="dataGridRef.loadAllRowsAndGoToLast()"
                      >
                        <ChevronsDown class="h-3.5 w-3.5" /><span v-if="!compact">{{ t("grid.loadAllRows") }}</span>
                      </Button>
                    </template>
                  </QueryResultToolbarActions>
                </template>
                <template v-if="activeTab.result && isQueryExecutionErrorResult(activeTab.result)" #error-actions="{ errorMessage }">
                  <MysqlCollationActions v-if="collationTarget" :target="collationTarget" :can-edit-parameters="collationCanEditParameters" @edit-parameters="(id) => emit('openConnectionSettings', id, 'parameters')" />
                  <QueryErrorActions
                    :error-message="String(errorMessage)"
                    :backend-error="activeTab.result.error"
                    :connection-id="activeResultConnectionId"
                    :error-position="activeResultErrorPosition"
                    @locate-error="locateActiveResultError"
                    @change-connection-timeout="activeResultConnectionId && emit('openConnectionSettings', activeResultConnectionId, 'advanced')"
                    @change-query-timeout="activeResultConnectionId && emit('openConnectionSettings', activeResultConnectionId, 'advanced')"
                    @fix-with-ai="(message) => emit('fixWithAi', activeTab.id, message)"
                  />
                </template>
              </DataGrid>
              <QueryLoadingState
                v-else-if="activeResultIsLoading && (!activeTab.result || !hasTabularResult || isQueryExecutionErrorResult(activeTab.result))"
                class="flex-1 min-h-0"
                :label-key="queryExecutionLabelKey(activeResultExecution)"
                :elapsed-seconds="queryRunningElapsedSeconds"
                show-cancel
                :cancel-disabled="!canCancelQueryExecution(activeResultExecution)"
                :cancelling="activeResultExecution.isCancelling"
                @cancel="emit('cancel', activeTab.id)"
              />
              <div v-else-if="activeTab.resultEvicted && activeTab.resultCacheState === 'missing'" class="flex flex-1 min-h-0 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <div>{{ t("grid.cachedResultUnavailable") }}</div>
                <Button v-if="(activeTab.lastExecutedSql ?? activeTab.sql)?.trim()" variant="secondary" size="sm" @click="reexecuteMissingResult">
                  {{ t("grid.reexecuteQuery") }}
                </Button>
              </div>
              <div v-else-if="!activeTab.result" class="flex-1 min-h-0 flex flex-col items-center justify-center gap-1 text-muted-foreground text-sm">
                <div>{{ t("editor.pressToExecute", { mod: shortcutModifier }) }}</div>
                <div>{{ t("editor.pressToSaveSql", { mod: shortcutModifier }) }}</div>
              </div>
            </template>
          </div>
        </Pane>
      </Splitpanes>
    </template>

    <!-- Data mode: full-height grid -->
    <template v-else-if="activeTab.mode === 'data'">
      <div class="flex-1 min-h-0 flex flex-col">
        <div ref="dataToolbarRef" data-toolbar-row class="h-9 shrink-0 border-b bg-background/80 px-3 flex items-center text-xs overflow-hidden" :class="dataToolbarTight ? 'gap-1' : 'gap-2'">
          <!-- Context breadcrumb. The connection and database segments are
               capped so a long connection name can never eat half the row;
               the table name gets the remaining room and is the only filled
               segment, which keeps the hierarchy obvious at a glance. -->
          <div class="flex flex-1 items-center gap-1 overflow-hidden" :class="dataToolbarTight ? 'min-w-0' : 'min-w-[18rem]'">
            <button
              v-if="activeConnection?.name?.trim()"
              type="button"
              data-data-header-connection
              class="inline-flex max-w-[13rem] shrink items-center gap-1 rounded text-muted-foreground cursor-pointer hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none"
              :class="dataToolbarCompact ? 'w-5 justify-center px-0.5' : 'min-w-[3.5rem] px-1 py-0.5'"
              :title="activeConnection.name"
              :aria-label="activeConnection.name"
              :disabled="!activeTab.connectionId"
              @click="queryStore.openDatabaseBrowser(activeTab.connectionId)"
            >
              <Database class="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
              <span v-if="!dataToolbarCompact" class="truncate">{{ activeConnection.name }}</span>
            </button>
            <span v-if="activeConnection?.name?.trim()" class="shrink-0 text-muted-foreground/40" aria-hidden="true">/</span>
            <button
              type="button"
              data-data-header-database
              class="inline-flex max-w-[12rem] shrink items-center rounded px-1 py-0.5 text-muted-foreground cursor-pointer hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none"
              :class="dataToolbarTight ? 'min-w-0' : 'min-w-[2.5rem]'"
              :title="[activeDataTabTableMeta?.schema, databaseDisplayNameForTab(activeTab.connectionId, activeTab.database, t)].filter(Boolean).join('@')"
              :disabled="!activeTab.connectionId || !activeTab.database"
              @click="queryStore.openObjectBrowser(activeTab.connectionId, activeTab.database, activeDataTabTableMeta?.schema, activeDataTabTableMeta?.catalog)"
            >
              <span class="truncate"
                ><template v-if="activeDataTabTableMeta?.schema">{{ activeDataTabTableMeta.schema }}@</template>{{ databaseDisplayNameForTab(activeTab.connectionId, activeTab.database, t) }}</span
              >
            </button>
            <ChevronRight class="h-3 w-3 shrink-0 text-muted-foreground/40" aria-hidden="true" />
            <span class="inline-flex items-center rounded-md bg-muted/60 px-2 py-0.5 font-medium text-foreground" :class="dataToolbarTight ? 'min-w-0' : 'min-w-[6rem]'" :title="activeDataTabTableMeta?.tableName || activeTab.title">
              <span class="truncate">{{ activeDataTabTableMeta?.tableName || activeTab.title }}</span>
            </span>
            <span v-if="!dataToolbarTight && activeDataTabTableMeta" class="shrink-0 whitespace-nowrap text-muted-foreground tabular-nums">{{ activeDataTabTableMeta.columns.length }} {{ t("tree.columns") }}</span>
          </div>
          <Button
            v-if="activeTab.result && activeDataTabTableMeta && activeTab.connectionId"
            data-toolbar-action="tableInfo"
            variant="ghost"
            size="sm"
            class="h-5 text-xs px-1.5 shrink-0"
            :class="{ 'bg-accent': dataGridRef?.showDdl }"
            :title="dataToolbarCompact || hideToolbarLabels ? t('grid.tableInfo') : undefined"
            :aria-label="t('grid.tableInfo')"
            :aria-pressed="!!dataGridRef?.showDdl"
            @click="dataGridRef?.toggleDdl()"
            ><TableProperties class="h-3.5 w-3.5" /><span v-if="!dataToolbarCompact && !hideToolbarLabels">{{ t("grid.tableInfo") }}</span></Button
          >
          <LightTooltip v-if="dataGridRef?.canOpenTableStructureEditor" :text="t('contextMenu.editStructure')" side="bottom" nowrap>
            <Button data-edit-table-structure variant="ghost" size="sm" class="h-5 text-xs px-1.5 shrink-0" :aria-label="t('contextMenu.editStructure')" @click="dataGridRef?.openTableStructureEditor('columns')">
              <PencilRuler class="h-3.5 w-3.5" />
              <span v-if="!dataToolbarCompact && !hideToolbarLabels">{{ t("contextMenu.editStructure") }}</span>
            </Button>
          </LightTooltip>
          <DataGridColumnLayoutPopover v-if="activeTab.result?.columns.length" :grid="dataGridRef" trigger-class="px-1.5" :compact="dataToolbarCompact || hideToolbarLabels" />
          <LightTooltip v-if="dataGridRef?.goToColumnToolbarCapability?.visible" :text="dataGridRef.goToColumnToolbarCapability.tooltip ?? dataGridRef.goToColumnToolbarCapability.label" side="bottom" nowrap>
            <Button
              data-toolbar-action="navigation"
              variant="ghost"
              size="sm"
              class="h-5 text-xs px-1.5 shrink-0"
              :class="{ 'bg-accent': dataGridRef.goToColumnToolbarCapability.active }"
              :aria-label="dataGridRef.goToColumnToolbarCapability.label"
              :aria-pressed="dataGridRef.goToColumnToolbarCapability.active"
              @click="dataGridRef.goToColumnToolbarCapability.onTrigger()"
            >
              <Columns3 class="h-3.5 w-3.5" /><span v-if="!dataToolbarCompact && !hideToolbarLabels">{{ dataGridRef.goToColumnToolbarCapability.label }}</span>
            </Button>
          </LightTooltip>
          <DropdownMenu v-if="activeTab.result && activeDataTabTableMeta && activeTab.connectionId">
            <DropdownMenuTrigger as-child>
              <Button variant="ghost" size="sm" class="h-5 text-xs px-1.5 shrink-0" :title="t('tableToolbox.title')" :aria-label="t('tableToolbox.title')"
                ><Toolbox class="h-3.5 w-3.5" /><span v-if="!dataToolbarCompact && !hideToolbarLabels">{{ t("tableToolbox.title") }}</span></Button
              >
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-max min-w-44 gap-0 overflow-hidden rounded-md border bg-popover p-0 text-popover-foreground shadow-xl">
              <div class="border-b bg-muted/40 px-3 py-2">
                <div class="text-xs font-semibold">{{ t("tableToolbox.title") }}</div>
              </div>
              <div class="p-1">
                <DropdownMenuItem class="gap-2" @click="handleTableDataGenerate">
                  <Database class="h-4 w-4" />
                  {{ t("tableToolbox.generateData") }}
                </DropdownMenuItem>
                <DropdownMenuItem v-if="canOpenTableImport" class="gap-2" @click="handleTableImport">
                  <Download class="h-4 w-4" />
                  {{ t("tableToolbox.importData") }}
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger class="gap-2">
                    <Upload class="h-4 w-4" />
                    {{ t("tableToolbox.exportData") }}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuPortal>
                    <DropdownMenuSubContent>
                      <DropdownMenuItem @click="dataGridRef?.exportCsv()"> CSV </DropdownMenuItem>
                      <DropdownMenuItem @click="dataGridRef?.exportJson()"> JSON </DropdownMenuItem>
                      <DropdownMenuItem v-if="!mysqlDataCharsetEnabled(activeConnection)" @click="dataGridRef?.exportSql()"> SQL INSERT </DropdownMenuItem>
                      <DropdownMenuItem @click="dataGridRef?.exportXlsx()"> XLSX </DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuPortal>
                </DropdownMenuSub>
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
          <Popover v-if="activeTab.result?.columns.length" v-model:open="dataGridViewOptionsOpen">
            <PopoverTrigger as-child>
              <Button variant="ghost" size="icon" class="h-6 w-7 shrink-0 text-foreground hover:bg-accent" :title="t('grid.viewOptions')" :aria-label="t('grid.viewOptions')">
                <Wrench class="h-4 w-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" :collision-padding="8" class="w-max min-w-44 max-h-[var(--reka-popover-content-available-height)] max-w-[calc(100vw-2rem)] gap-0 overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-0 text-popover-foreground shadow-xl" @click.stop @keydown.stop>
              <div class="border-b bg-muted/40 px-3 py-2">
                <div class="text-xs font-semibold">{{ t("grid.viewOptions") }}</div>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <SquareDashed class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.renderMode") }}</span>
                </div>
                <LightTooltip :text="t('grid.renderModeHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                  <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridRenderMode === 'canvas' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="setDataGridRenderMode('canvas')"
                    >
                      {{ t("grid.canvasRenderMode") }}
                    </button>
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridRenderMode === 'dom' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="setDataGridRenderMode('dom')"
                    >
                      {{ t("grid.domRenderMode") }}
                    </button>
                  </div>
                </LightTooltip>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <Columns3Cog class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.columnWidth") }}</span>
                </div>
                <div class="grid w-48 grid-cols-3 rounded-md border bg-muted/40 p-0.5">
                  <button
                    v-for="density in ['compact', 'standard', 'comfortable'] as const"
                    :key="density"
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-1.5 text-xs transition-colors"
                    :class="columnWidthDensity === density ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setColumnWidthDensity(density)"
                  >
                    {{ t(`grid.columnWidth${density.charAt(0).toUpperCase()}${density.slice(1)}`) }}
                  </button>
                </div>
              </div>
              <DataGridColumnWidthModeControl />
              <DataGridFontFamilyControl />
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[11px] font-semibold text-muted-foreground">A</span>
                  <span>{{ t("grid.tableFontSize") }}</span>
                </div>
                <div class="flex h-6 w-32 items-center rounded-md border bg-muted/40 p-0.5">
                  <button
                    type="button"
                    class="flex h-5 w-8 items-center justify-center rounded-[5px] bg-background text-foreground shadow-sm transition-colors hover:text-foreground disabled:pointer-events-none disabled:bg-muted/40 disabled:text-muted-foreground disabled:opacity-50 disabled:shadow-none"
                    :disabled="tableFontSize <= TABLE_FONT_SIZE_MIN"
                    :aria-label="t('common.decrease')"
                    @click="decreaseTableFontSize"
                  >
                    <Minus class="h-3.5 w-3.5" />
                  </button>
                  <span class="flex-1 text-center text-xs font-semibold tabular-nums">{{ tableFontSize }}</span>
                  <button
                    type="button"
                    class="flex h-5 w-8 items-center justify-center rounded-[5px] bg-background text-foreground shadow-sm transition-colors hover:text-foreground disabled:pointer-events-none disabled:bg-muted/40 disabled:text-muted-foreground disabled:opacity-50 disabled:shadow-none"
                    :disabled="tableFontSize >= TABLE_FONT_SIZE_MAX"
                    :aria-label="t('common.increase')"
                    @click="increaseTableFontSize"
                  >
                    <Plus class="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <Search class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.searchMode") }}</span>
                </div>
                <LightTooltip :text="t('grid.searchModeHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                  <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridSearchMode === 'filter' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="setDataGridSearchMode('filter')"
                    >
                      {{ t("grid.searchModeFilter") }}
                    </button>
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridSearchMode === 'highlight' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="setDataGridSearchMode('highlight')"
                    >
                      {{ t("grid.searchModeHighlight") }}
                    </button>
                  </div>
                </LightTooltip>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <Hash class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.rowNumberMode") }}</span>
                </div>
                <LightTooltip :text="t('grid.rowNumberModeHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                  <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridRowNumberMode === 'view' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="setDataGridRowNumberMode('view')"
                    >
                      {{ t("grid.rowNumberModeView") }}
                    </button>
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridRowNumberMode === 'source' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="setDataGridRowNumberMode('source')"
                    >
                      {{ t("grid.rowNumberModeSource") }}
                    </button>
                  </div>
                </LightTooltip>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <Rows3 class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.transposeMultiRowToggle") }}</span>
                </div>
                <LightTooltip :text="t('grid.transposeMultiRowHint')" side="left" :side-offset="6" :delay="0" :open-on-focus="false">
                  <div class="grid min-w-40 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="!dataGridRef?.multiRowTranspose ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="dataGridRef?.setMultiRowTranspose(false)"
                    >
                      {{ t("grid.transposeSingleRow") }}
                    </button>
                    <button
                      type="button"
                      class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                      :class="dataGridRef?.multiRowTranspose ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                      @click="dataGridRef?.setMultiRowTranspose(true)"
                    >
                      {{ t("grid.transposeMultiRow") }}
                    </button>
                  </div>
                </LightTooltip>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <component :is="numericColumnRightAlign ? AlignRight : AlignLeft" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.numericColumnAlign") }}</span>
                </div>
                <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                  <button
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                    :class="!numericColumnRightAlign ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setNumericColumnRightAlign(false)"
                  >
                    {{ t("grid.numericColumnAlignLeft") }}
                  </button>
                  <button
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                    :class="numericColumnRightAlign ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setNumericColumnRightAlign(true)"
                  >
                    {{ t("grid.numericColumnAlignRight") }}
                  </button>
                </div>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <CheckSquare2 class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.booleanDisplayMode") }}</span>
                </div>
                <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                  <button
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                    :class="booleanDisplayMode === 'dropdown' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setBooleanDisplayMode('dropdown')"
                  >
                    {{ t("grid.booleanDisplayDropdown") }}
                  </button>
                  <button
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors"
                    :class="booleanDisplayMode === 'checkbox' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setBooleanDisplayMode('checkbox')"
                  >
                    {{ t("grid.booleanDisplayCheckbox") }}
                  </button>
                </div>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <Binary class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.booleanValueStyle") }}</span>
                </div>
                <div class="grid w-32 grid-cols-2 rounded-md border bg-muted/40 p-0.5">
                  <button
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50"
                    :disabled="booleanDisplayMode === 'checkbox'"
                    :class="booleanValueStyle === 'true-false' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setBooleanValueStyle('true-false')"
                  >
                    {{ t("grid.booleanValueTrueFalse") }}
                  </button>
                  <button
                    type="button"
                    class="h-5 min-w-0 truncate whitespace-nowrap rounded-[5px] px-2 text-xs transition-colors disabled:pointer-events-none disabled:opacity-50"
                    :disabled="booleanDisplayMode === 'checkbox'"
                    :class="booleanValueStyle === 'zero-one' ? 'bg-background font-semibold text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
                    @click="setBooleanValueStyle('zero-one')"
                  >
                    {{ t("grid.booleanValueZeroOne") }}
                  </button>
                </div>
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                <div class="min-w-0 flex items-center gap-2 font-medium">
                  <Palette class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{{ t("grid.colorizeDataTypes") }}</span>
                </div>
                <Switch size="sm" :model-value="colorizeDataGridCellTypes" :aria-label="t('grid.colorizeDataTypes')" @update:model-value="setColorizeDataGridCellTypes" />
              </div>
              <div class="flex items-center justify-between gap-3 px-3 py-1.5 text-xs" :class="{ 'opacity-60': !dataGridRef?.canToggleAllNullColumns }">
                <span class="min-w-0 flex items-center gap-2 font-medium">
                  <EyeOff class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  {{ t("grid.hideNullColumns") }}
                  <span v-if="(dataGridRef?.allNullColumnCount ?? 0) > 0" class="text-muted-foreground tabular-nums"> ({{ dataGridRef?.allNullColumnCount }}) </span>
                </span>
                <Switch size="sm" :model-value="!!dataGridRef?.nullColumnsHidden" :disabled="!dataGridRef?.canToggleAllNullColumns" :aria-label="t('grid.hideNullColumns')" @update:model-value="dataGridRef?.toggleAllNullColumns()" />
              </div>
              <DataGridEmptyColumnsControl :count="dataGridRef?.allEmptyColumnCount" :column-count="dataGridRef?.displayableColumnCount" />
              <DataGridFreezeFirstColumnControl />
              <DataGridStatusSqlControl />
              <DataGridExportOptionsControl />
              <DataGridCopyFormatControl
                :current-label="dataGridRef?.defaultCopyPreferenceLabel ?? '-'"
                :current-value="dataGridRef?.defaultCopyPreference ?? ''"
                :items="dataGridRef?.copyPreferenceMenuItems ?? []"
                @select="dataGridRef?.setDefaultCopyPreference($event)"
                @configure="openDataGridExtractorConfiguration"
              />
            </PopoverContent>
          </Popover>
        </div>
        <DataGrid
          v-if="activeTab.result && (!activeTab.isExecuting || !isQueryExecutionErrorResult(activeTab.result))"
          ref="dataGridRef"
          @open-dependency-object="(context, target) => emit('openDependencyObject', context, target)"
          class="flex-1 min-h-0"
          :key="activeTab.id"
          :cache-key="activeTab.id"
          :view-generation="activeTab.resultViewGeneration"
          :result="activeTab.result"
          v-model:sort-column="activeTab.resultSortColumn"
          v-model:sort-column-index="activeTab.resultSortColumnIndex"
          v-model:sort-direction="activeTab.resultSortDirection"
          v-model:sort-mode="activeTab.resultSortMode"
          :initial-order-by-input="activeTab.orderByInput"
          :sql="activeTab.sql"
          :page-sql="activeTab.resultPageSql || activeTab.sql"
          :loading="activeTab.isExecuting"
          :busy-started-at="activeTab.isExecuting ? activeTab.queryExecutionStartedAt : undefined"
          :editable="!activeTab.tableMetaPending && (isTableDataEditable(activeEffectiveDatabaseType, activeDataTabTableMeta?.primaryKeys ?? [], activeDataTabTableMeta?.tableType) || !!influxDbV1DeleteSaveHandler)"
          :custom-save-handler="influxDbV1DeleteSaveHandler"
          :tab-id="activeTab.id"
          context="table-data"
          :colorize-connection="settingsStore.editorSettings.dataGridConnectionColors"
          @view-sql="viewTableSql"
          :initial-where-input="activeTab.whereInput"
          :database-type="activeEffectiveDatabaseType"
          :error-hint="queryErrorHint"
          :connection-id="activeTab.connectionId"
          :database="activeTab.database"
          :execution-database="activeDataTabExecutionDatabase"
          :table-meta="activeDataTabTableMeta"
          :table-info-tab="activeTab.tableInfoTab"
          :auto-show-table-info="settingsStore.editorSettings.tableInfoDrawerPinned"
          :page-offset="activeTab.resultPageOffset"
          :page-limit="activeTab.resultPageLimit"
          :executed-page-offset="activeTab.resultExecutedPageOffset"
          :executed-page-limit="activeTab.resultExecutedPageLimit"
          :total-row-count="activeTab.resultTotalRowCount"
          :total-row-count-is-exact="activeTab.resultTotalRowCount !== undefined || activeTab.result.total_is_exact !== false"
          :total-row-count-loading="activeTab.resultTotalRowCountLoading"
          :on-execute-sql="async (sql: string) => emit('executeSql', activeTab.id, sql)"
          :full-export-result="(onProgress?: (info: { rowsExported: number; totalRows: number | null }) => void) => queryStore.fetchTabResultForExport(activeTab.id, onProgress)"
          :capture-full-export-result="() => queryStore.captureTabResultForExport(activeTab.id)"
          :export-file-base-name="activeTab.title"
          :show-cancel="shouldShowCancelAction(activeTab)"
          :cancelling="activeTab.isCancelling"
          :cancel-disabled="!canCancelQueryExecution(activeTab)"
          :reveal-column-request="activeTab.gridRevealColumnRequest"
          @cancel="emit('cancel', activeTab.id)"
          @update:where-input="(v: string) => (activeTab.whereInput = v)"
          @update:order-by-input="(v: string) => (activeTab.orderByInput = v)"
          @update:structured-order-by-input="(v: string) => (activeTab.structuredOrderByInput = v || undefined)"
          @local-column-filters-change="(filters: Record<string, string[]>) => queryStore.updateDataGridLocalColumnFilters(activeTab.id, filters)"
          @reload="(sql?: string, searchText?: string, whereInput?: string, orderBy?: string, limit?: number, offset?: number, intent?: DataGridReloadIntent) => emit('reload', activeTab.id, sql, searchText, whereInput, orderBy, limit, offset, intent)"
          @paginate="(offset: number, limit: number, whereInput?: string, orderBy?: string, appendResult?: boolean) => emit('paginate', activeTab.id, offset, limit, whereInput, orderBy, appendResult)"
          @sort="(column: string, columnIndex: number, direction: 'asc' | 'desc' | null, whereInput?: string, mode?: DataGridSortMode, effectiveOrderBy?: string) => emit('sort', activeTab.id, column, columnIndex, direction, whereInput, mode, effectiveOrderBy)"
          @change-query-timeout="(connectionId: string) => emit('openConnectionSettings', connectionId, 'advanced')"
        >
          <template v-if="activeTab.result && isQueryExecutionErrorResult(activeTab.result)" #error-actions="{ errorMessage }">
            <MysqlCollationActions v-if="collationTarget" :target="collationTarget" :can-edit-parameters="collationCanEditParameters" @edit-parameters="(id) => emit('openConnectionSettings', id, 'parameters')" />
            <QueryErrorActions
              :error-message="String(errorMessage)"
              :backend-error="activeTab.result.error"
              :connection-id="activeResultConnectionId"
              :error-position="activeResultErrorPosition"
              @locate-error="locateActiveResultError"
              @change-connection-timeout="activeResultConnectionId && emit('openConnectionSettings', activeResultConnectionId, 'advanced')"
              @change-query-timeout="activeResultConnectionId && emit('openConnectionSettings', activeResultConnectionId, 'advanced')"
              @fix-with-ai="(message) => emit('fixWithAi', activeTab.id, message)"
            />
          </template>
        </DataGrid>
        <QueryLoadingState
          v-else-if="activeTab.isExecuting"
          class="h-full"
          :label-key="queryExecutionLabelKey(activeTab)"
          :elapsed-seconds="queryRunningElapsedSeconds"
          show-cancel
          :cancel-disabled="!canCancelQueryExecution(activeTab)"
          :cancelling="activeTab.isCancelling"
          @cancel="emit('cancel', activeTab.id)"
        />
        <div v-else class="h-full flex flex-col items-center justify-center gap-3 text-muted-foreground text-sm">
          <Inbox class="h-8 w-8 opacity-60" />
          <div>{{ t("grid.dataUnavailable") }}</div>
          <div class="text-xs text-muted-foreground/70 inline-flex items-center gap-1">
            <span>{{ t("grid.dataUnavailableHintPrefix") }}</span>
            <kbd v-for="key in modRKeys" :key="key" class="min-w-5 rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 text-center font-mono text-[12px] leading-none text-muted-foreground shadow-xs">{{ key }}</kbd>
            <span>{{ t("grid.dataUnavailableHintSuffix") }}</span>
            <HelpTooltip :label="t('settings.autoReloadRestoredDataTabsOnOpen')">
              {{ t("grid.dataUnavailableAutoReloadHint", { setting: t("settings.autoReloadRestoredDataTabsOnOpen"), section: t("settings.navigationTab") }) }}
            </HelpTooltip>
          </div>
          <Button variant="outline" size="sm" class="h-7 gap-1.5" @click="reloadUnavailableDataTab()">
            <RefreshCcw class="h-3.5 w-3.5" />
            {{ t("grid.refresh") }}
          </Button>
        </div>
      </div>
    </template>

    <!-- Redis mode: key browser -->
    <template v-else-if="activeTab.mode === 'redis'">
      <div class="flex-1 min-h-0">
        <RedisKeyBrowser ref="redisKeyBrowserRef" :key="`${activeTab.id}:${activeTab.connectionId}:${activeTab.database}`" :connection-id="activeTab.connectionId" :db="Number(activeTab.database)" :block-dangerous-redis-commands="props.blockDangerousRedisCommands" :state-key="activeTab.id" />
      </div>
    </template>

    <!-- Redis Dashboard: instance info -->
    <template v-else-if="activeTab.mode === 'redis-dashboard'">
      <div class="flex-1 min-h-0">
        <RedisDashboard :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <!-- etcd mode: key browser -->
    <template v-else-if="activeTab.mode === 'etcd'">
      <div class="flex-1 min-h-0">
        <EtcdKeyBrowser ref="etcdKeyBrowserRef" :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <!-- etcd Dashboard: cluster observation -->
    <template v-else-if="activeTab.mode === 'etcd-dashboard'">
      <div class="flex-1 min-h-0">
        <EtcdDashboard v-if="canAccessEtcdAdmin" ref="etcdDashboardRef" :key="activeTab.id" :connection-id="activeTab.connectionId" />
        <div v-else class="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"><ShieldAlert class="h-4 w-4" />{{ t("etcd.adminPermissionRequired") }}</div>
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'etcd-access-control'">
      <div class="flex-1 min-h-0">
        <EtcdAccessControl v-if="canAccessEtcdAdmin" :key="activeTab.id" :connection-id="activeTab.connectionId" />
        <div v-else class="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"><ShieldAlert class="h-4 w-4" />{{ t("etcd.adminPermissionRequired") }}</div>
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'nacos-access-control'">
      <div class="flex-1 min-h-0">
        <NacosAccessControlConsole :key="activeTab.id" :connection-id="activeTab.connectionId" :read-only="connectionIsEffectivelyReadOnly(activeConnection)" />
      </div>
    </template>

    <!-- ZooKeeper mode: znode browser -->
    <template v-else-if="activeTab.mode === 'zookeeper'">
      <div class="flex-1 min-h-0">
        <ZooKeeperKeyBrowser ref="zookeeperKeyBrowserRef" :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'consul-overview'">
      <div class="flex-1 min-h-0">
        <ConsulOverview ref="consulOverviewRef" :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <!-- Consul management workspace -->
    <template v-else-if="activeTab.mode === 'consul'">
      <div class="flex-1 min-h-0">
        <ConsulWorkspace ref="consulWorkspaceRef" :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <!-- Document mode: MongoDB collections and Elasticsearch indices -->
    <template v-else-if="activeTab.mode === 'mongo'">
      <div class="flex-1 min-h-0">
        <DocumentBrowser
          ref="documentBrowserRef"
          :key="`${activeTab.id}:${activeTab.sql}`"
          :connection-id="activeTab.connectionId"
          :database="activeTab.database"
          :collection="activeTab.sql"
          :database-type="activeEffectiveDatabaseType"
          :table-meta="activeTab.tableMeta"
          :reveal-column-request="activeTab.gridRevealColumnRequest"
          :state-key="activeTab.id"
          @dismiss-column-reveal="
            (requestId) => {
              if (activeTab?.gridRevealColumnRequest?.id === requestId) activeTab.gridRevealColumnRequest = undefined;
            }
          "
        />
      </div>
    </template>

    <!-- Meilisearch index detail -->
    <template v-else-if="activeTab.mode === 'meilisearch'">
      <div class="flex-1 min-h-0">
        <MeilisearchIndexView :key="activeTab.id" :connection-id="activeTab.connectionId" :index="activeTab.sql" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'meilisearch-system'">
      <div class="flex-1 min-h-0">
        <MeilisearchSystemWorkspace :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'mongo-gridfs'">
      <div class="flex-1 min-h-0">
        <MongoGridFsBrowser :key="activeTab.id" :connection-id="activeTab.connectionId" :database="activeTab.database" :state-key="activeTab.id" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'mongo-bucket'">
      <div class="flex-1 min-h-0">
        <MongoBucketBrowser :key="activeTab.id" :connection-id="activeTab.connectionId" :database="activeTab.database" :bucket="activeTab.mongoBucket?.bucketName || activeTab.sql" :state-key="activeTab.id" />
      </div>
    </template>

    <!-- Vector mode: Qdrant and Milvus collections -->
    <template v-else-if="activeTab.mode === 'vector'">
      <div class="flex-1 min-h-0">
        <VectorBrowser
          :key="activeTab.id"
          :connection-id="activeTab.connectionId"
          :database="activeTab.database"
          :collection="activeTab.sql"
          :collection-label="activeTab.title"
          :database-type="activeEffectiveDatabaseType"
          :dimension="activeTabDimension"
          :tenant="activeVectorConnection?.username"
          :result="activeTab.result"
          @update:result="queryStore.updateTabPageResult(activeTab.id, activeTab.mode, $event, activeTab)"
        />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'hbase'">
      <div class="flex-1 min-h-0">
        <HBaseBrowser :key="activeTab.id" :tab-id="activeTab.id" :connection-id="activeTab.connectionId" :namespace="activeTab.database" :table="activeTab.sql" :create-table-on-open="activeTab.hbaseCreateTableOnOpen" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'mq'">
      <div class="flex-1 min-h-0">
        <MqAdminConsole :key="activeTab.id" :connection-id="activeTab.connectionId" :initial-tenant="activeTab.mqTenant" :initial-tab="activeTab.mqInitialTab" :read-only="connectionIsEffectivelyReadOnly(activeConnection)" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'mqtt'">
      <div class="flex-1 min-h-0">
        <MqttAdminConsole :key="activeTab.id" :connection-id="activeTab.connectionId" :initial-topic="activeTab.mqttInitialTopic" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'nacos'">
      <div class="flex-1 min-h-0">
        <NacosAdminConsole
          :key="activeTab.id"
          :connection-id="activeTab.connectionId"
          :namespace="activeTab.nacosNamespace"
          :namespace-name="activeTab.nacosNamespaceName"
          :target-data-id="activeTab.nacosTargetDataId"
          :target-group="activeTab.nacosTargetGroup"
          :target-keyword="activeTab.nacosTargetKeyword"
          :target-request-id="activeTab.nacosTargetRequestId"
          :read-only="connectionIsEffectivelyReadOnly(activeConnection)"
          :zen-mode="props.zenMode"
          @toggle-zen-mode="emit('toggleZenMode')"
        />
      </div>
    </template>

    <!-- plugin-workbench tabs render in the always-mounted layer in App.vue
         (v-show visibility): remounting the webview per tab switch would
         reload the plugin iframe and drop its live session state. -->
    <template v-else-if="activeTab.mode === 'plugin-filesystem' && activeTab.pluginFilesystem">
      <div class="flex h-full min-h-0 flex-col">
        <PluginFilesystemTab
          ref="pluginFilesystemTabRef"
          :key="activeTab.id"
          :plugin-id="activeTab.pluginFilesystem.pluginId"
          :provider-id="activeTab.pluginFilesystem.providerId"
          :connection-id="activeTab.connectionId || undefined"
          :root-uri="activeTab.pluginFilesystem.rootUri"
          :initial-uri="activeTab.pluginFilesystem.currentUri"
        />
      </div>
    </template>
    <!-- Database Search mode -->
    <template v-else-if="activeTab.mode === 'database-search'">
      <div class="min-w-0 flex-1 min-h-0">
        <DatabaseSearchPanel
          ref="databaseSearchPanelRef"
          :key="activeTab.id"
          :connection-id="activeTab.connectionId"
          :database="activeTab.database"
          :schema="activeTab.schema"
          :initial-state="activeTab.databaseSearchState"
          @update:state="
            (state) => {
              activeTab.databaseSearchState = state;
              queryStore.updateDatabaseSearchState(activeTab.id, state);
            }
          "
          @open-target="(target) => emit('openDatabaseSearchTarget', activeTab.id, target)"
        />
      </div>
    </template>
    <template v-else-if="activeTab.mode === 'databases' && activeConnection">
      <div class="min-w-0 flex-1 min-h-0">
        <DatabaseBrowser ref="databaseBrowserRef" :key="activeTab.id" :connection="activeConnection" />
      </div>
    </template>

    <!-- Objects mode: virtualized database object browser -->
    <template v-else-if="activeTab.mode === 'objects' && activeConnection">
      <div class="min-w-0 flex-1 min-h-0">
        <ObjectBrowser
          ref="objectBrowserRef"
          :key="`${activeTab.id}-${activeTab.objectBrowser?.schema || ''}`"
          :connection="activeConnection"
          :database="activeTab.database"
          :catalog="activeTab.objectBrowser?.catalog"
          :schema="activeTab.objectBrowser?.schema"
          :initial-event-name="activeTab.objectBrowser?.eventName"
          :initial-event-read-only="activeTab.objectBrowser?.eventReadOnly"
          :initial-event-open-request-id="activeTab.objectBrowser?.eventOpenRequestId"
          :initial-event-create-request-id="activeTab.objectBrowser?.eventCreateRequestId"
          :initial-object-filter="activeTab.objectBrowser?.initialObjectFilter"
          :initial-index-create-request-id="activeTab.objectBrowser?.indexCreateRequestId"
          :initial-view-target="activeTab.objectBrowser?.initialViewTarget"
          :initial-view-request-id="activeTab.objectBrowser?.initialViewRequestId"
          @index-request-consumed="
            (kind) => {
              if (activeTab.objectBrowser) {
                if (kind === 'create') activeTab.objectBrowser.indexCreateRequestId = undefined;
                else {
                  activeTab.objectBrowser.initialViewTarget = undefined;
                  activeTab.objectBrowser.initialViewRequestId = undefined;
                }
              }
            }
          "
          :selected-object-filter="activeTab.objectBrowser?.filter"
          :initial-search-query="activeTab.objectBrowser?.searchQuery"
          :initial-ddl-preferences="activeTab.objectBrowser?.ddlPreferences"
          @ddl-preferences-change="
            (preferences) => {
              if (activeTab.objectBrowser) activeTab.objectBrowser.ddlPreferences = preferences;
            }
          "
          :viewport="activeTab.objectBrowser?.viewport"
          :property-request="activeTab.objectPropertiesRequest"
          @property-request-consumed="
            (id) => {
              if (activeTab.objectPropertiesRequest?.requestId === id) activeTab.objectPropertiesRequest = undefined;
            }
          "
          @open-table="emit('openObjectTable', activeTab.id, $event)"
          @open-dependency-object="(context, target) => emit('openDependencyObject', context, target)"
          @locate-table="onLocateObjectTable"
          @schema-change="emit('objectSchemaChange', activeTab.id, $event)"
          @viewport-change="emit('objectBrowserViewportChange', activeTab.id, $event)"
          @search-change="emit('objectBrowserSearchChange', activeTab.id, $event)"
          @filter-change="emit('objectBrowserFilterChange', activeTab.id, $event)"
          @add-to-ai="emit('addObjectTableToAi', activeTab.id, $event)"
        />
      </div>
    </template>

    <!-- Structure mode: table structure editor -->
    <template v-else-if="activeTab.mode === 'structure'">
      <div class="flex-1 min-h-0">
        <TableStructureEditor
          ref="tableStructureEditorRef"
          :key="`${activeTab.id}-${activeTab.structureTableName || 'new'}`"
          :connection-id="activeTab.connectionId"
          :database="activeTab.database"
          :catalog="activeTab.catalog"
          :schema="activeTab.schema"
          :table-name="activeTab.structureTableName || ''"
          :origin-tab-id="activeTab.id"
          :table-type="activeTab.structureTableType"
          :exact-identity="activeTab.structureExactIdentity"
          :initial-tab="activeTab.structureInitialTab"
          :initial-tab-request-id="activeTab.structureInitialTabRequestId"
          :initial-target="activeTab.structureInitialTarget"
          :draft="activeTab.structureDraft"
          @update:draft="updateStructureDraft"
          @saved="(commentChanged, createdTableName, originTabId) => emit('structureEditorSaved', originTabId || activeTab.id, commentChanged, createdTableName)"
          @close="emit('structureEditorClose', activeTab.id)"
          @open-settings="(initialTab, initialSection) => emit('openSettings', initialTab, initialSection)"
          @view-data="onHandleStructureViewData"
        />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'pl-debug'">
      <PlDebugPanel :key="activeTab.id" class="min-h-0 flex-1" />
    </template>

    <template v-else-if="activeTab.mode === 'pl-routine' && activeTab.routineExecutionTarget">
      <RoutineExecutionPanel :key="activeTab.id" :tab-id="activeTab.id" :target="activeTab.routineExecutionTarget" />
    </template>

    <template v-else-if="activeTab.mode === 'users' && activeConnection">
      <DatabaseUserAdmin :key="activeTab.id" :connection="activeConnection" />
    </template>

    <template v-else-if="activeTab.mode === 'xugu-users' && activeConnection">
      <XuguUserPermissions :key="activeTab.id" :connection="activeConnection" />
    </template>

    <template v-else-if="activeTab.mode === 'processlist' && activeConnection">
      <ProcessListPanel :key="activeTab.id" :connection="activeConnection" />
    </template>

    <template v-else-if="activeTab.mode === 'sqlserver-trace' && activeConnection">
      <SqlServerActivityTracePanel :key="activeTab.id" :connection="activeConnection" :tab-id="activeTab.id" />
    </template>

    <template v-else-if="activeTab.mode === 'mysql-dashboard'">
      <div class="min-h-0 flex-1">
        <MySqlDashboard :key="activeTab.id" :connection-id="activeTab.connectionId" :client-session-id="activeTab.id" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'postgres-dashboard'">
      <div class="min-h-0 flex-1">
        <PostgresDashboard :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'xugu-dashboard'">
      <div class="min-h-0 flex-1">
        <XuguServerDashboard :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'nacos-dashboard'">
      <div class="min-h-0 flex-1">
        <NacosDashboard :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'solr-admin'">
      <div class="min-h-0 flex-1">
        <SolrAdmin :key="activeTab.id" :connection-id="activeTab.connectionId" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'dolt-version-control'">
      <div class="min-h-0 flex-1">
        <DoltVersionControl :key="activeTab.id" :connection-id="activeTab.connectionId" :database="activeTab.database" :initial-branch="activeTab.workspaceBranch" />
      </div>
    </template>

    <template v-else-if="activeTab.mode === 'dameng-jobs' && activeConnection">
      <DamengJobAdmin :key="activeTab.id" :connection="activeConnection" :initial-selection="activeTab.nativeJobAdmin" />
    </template>
    <template v-else-if="activeTab.mode === 'database-jobs' && activeConnection">
      <DatabaseJobAdmin :key="activeTab.id" :connection="activeConnection" :initial-selection="activeTab.nativeJobAdmin" />
    </template>

    <template v-else-if="activeTab.mode === 'dameng-users' && activeConnection">
      <DamengUserAdmin :key="activeTab.id" :connection="activeConnection" />
    </template>

    <template v-else-if="activeTab.mode === 'dameng-roles' && activeConnection">
      <DamengRoleAdmin :key="activeTab.id" :connection="activeConnection" />
    </template>

    <DataGridSqlPreviewDialog v-if="tableSqlPreview" :preview="tableSqlPreview.preview" :can-open-query="!!tableSqlPreview.connectionId" @close="tableSqlPreview = null" @open-query="openTableSqlInNewQuery" />
    <Dialog v-model:open="resultRunRenameOpen">
      <DialogContent class="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>{{ t("tabs.renameResultRun") }}</DialogTitle>
        </DialogHeader>
        <Input v-model="resultRunRenameTitle" data-result-run-name-input :aria-label="t('tabs.resultRunName')" maxlength="120" @keydown.enter.prevent="saveResultRunRename" />
        <DialogFooter>
          <Button variant="outline" @click="resultRunRenameOpen = false">{{ t("common.cancel") }}</Button>
          <Button :disabled="!resultRunRenameTitle.trim()" @click="saveResultRunRename">{{ t("common.save") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <QueryResultTransferDialog
      v-if="activeTab.result"
      v-model:open="queryResultTransferOpen"
      :source-connection-id="activeResultConnectionId"
      :source-database="activeResultDatabase"
      :source-schema="activeResultSourceSchema"
      :source-table="activeResultSourceTable"
      :source-sql="activeResultExportSql"
      :source-database-type="activeEffectiveDatabaseType"
      :result="activeTab.result"
      :load-result="loadQueryResultForTransfer"
      :load-source-ddl="loadQueryResultSourceDdl"
    />
    <QueryTabComparisonDialog v-if="queryComparisonOpen" v-model:open="queryComparisonOpen" :tab="activeTab" />
    <ResultSetComparisonDialog v-if="comparisonOpen" v-model:open="comparisonOpen" :items="comparisonItems" :tab-id="activeTab.id" :connection-id="activeResultConnectionId" :database="activeResultDatabase" :schema="activeResultSchema" :database-type="activeEffectiveDatabaseType" />
  </div>
</template>

<style scoped>
.query-output-splitpanes {
  isolation: isolate;
}

.production-session-shell--active {
  box-shadow: inset 3px 0 0 color-mix(in oklch, var(--destructive) 78%, transparent);
}

.production-session-strip {
  background-image: linear-gradient(90deg, color-mix(in oklch, var(--destructive) 14%, transparent), color-mix(in oklch, var(--destructive) 7%, transparent));
}

.query-output-splitpanes :deep(> .splitpanes__splitter) {
  z-index: 1;
  flex: 0 0 3px;
}

.result-tab-scroll::-webkit-scrollbar {
  display: none;
}

.result-tab-scrollbar {
  position: absolute;
  inset-inline: 0.5rem;
  bottom: 2px;
  z-index: 20;
  height: 8px;
  cursor: pointer;
  touch-action: none;
}

.result-tab-scrollbar::before {
  content: "";
  position: absolute;
  inset-inline: 0;
  top: 3px;
  height: 2px;
  border-radius: 999px;
  background: color-mix(in oklch, var(--foreground) 10%, transparent);
}

.result-tab-scrollbar__thumb {
  position: absolute;
  top: 2px;
  height: 4px;
  min-width: 20px;
  border-radius: 999px;
  background: color-mix(in oklch, var(--foreground) 38%, transparent);
  transition:
    height 120ms ease,
    background-color 120ms ease,
    top 120ms ease;
}

.result-tab-scrollbar:hover .result-tab-scrollbar__thumb,
.result-tab-scrollbar--dragging .result-tab-scrollbar__thumb {
  top: 1px;
  height: 6px;
  background: color-mix(in oklch, var(--foreground) 58%, transparent);
}
</style>
