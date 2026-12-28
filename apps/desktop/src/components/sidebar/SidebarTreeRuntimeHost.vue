<script setup lang="ts">
import { objectContextMenuIcons } from "@/components/objects/objectContextMenuIcons";
import { refreshSavedSqlEditorPositions } from "@/lib/app/savedSqlEditorPosition";
import { sidebarNavigationSettings } from "@/lib/sidebar/sidebarNavigationPreferences";
import { useTableCopyTaskStore } from "@/stores/tableCopyTaskStore";
import { uuid } from "@/lib/common/utils";
import { computed, defineAsyncComponent, nextTick, watch, onBeforeUnmount, onScopeDispose, inject, reactive, ref, shallowRef } from "vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { sidebarDatabaseAlias, sidebarDatabaseAliasKey, sidebarScopeAliasTargets, saveSidebarDatabaseAlias } from "@/lib/sidebar/sidebarDatabaseAlias";
import PluginWorkbenchHost from "@/components/plugins/PluginWorkbenchHost.vue";
import type { PluginWorkbenchContext } from "@/lib/plugins/pluginHostBridge";
import { createRoutedSidebarDialogController, routedCanSetCreateDatabaseCharset } from "./sidebarDialogControllerRouting";
import { useSqlHighlighter } from "@/composables/useSqlHighlighter";
import { useSidebarDataOpenRuntime } from "@/composables/useSidebarDataOpenRuntime";
import { useSidebarConnectionMutationRuntime } from "@/composables/useSidebarConnectionMutationRuntime";
import { useSidebarDatabaseSpecificMutationRuntime } from "@/composables/useSidebarDatabaseSpecificMutationRuntime";
import { useSidebarTableMutationRuntime } from "@/composables/useSidebarTableMutationRuntime";
import { useSidebarTreeExportRuntime } from "@/composables/useSidebarTreeExportRuntime";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { connectionColorOptions } from "@/lib/connection/connectionColors";
import { useSidebarTreeToolRuntime } from "@/composables/useSidebarTreeToolRuntime";
import { canDropDatabaseNode, notifyDatabaseBrowserMutation } from "@/lib/database/databaseBrowserActions";
import { dropDatabaseOtherSessionCount } from "@/lib/database/dropDatabaseError";
import { canDropDatabaseTables, canEmptyDatabaseTables, useDatabaseTableEmpty } from "@/composables/useDatabaseTableEmpty";
import { useI18n } from "vue-i18n";
import { launchPlDebug, openPlDebugRecovery } from "@/components/debug/plDebugLaunch";
import { supportsPlDebugRoutine } from "@/lib/database/databaseFeatureSupport";
import { translateBackendError } from "@/i18n/backend-errors";
import { appendConnectionErrorHints } from "@/lib/connection/connectionErrorHints";
import { exportOracleObjectDdl, supportsOracleObjectExport } from "@/lib/export/oracleObjectExport";
import { normalizeBackendError } from "@/lib/backend/errorUtils";
import { isConnectionTimeoutErrorMessage } from "@/lib/sql/queryError";
import {
  Ban,
  BarChart3,
  BookOpen,
  Braces,
  Database,
  ChevronsDown,
  ChevronsUp,
  FolderOpen,
  Trash2,
  TerminalSquare,
  RefreshCw,
  Copy,
  ClipboardCopy,
  TableProperties,
  ListTree,
  Pencil,
  Play,
  BugPlay,
  Plug,
  Unplug,
  Pin,
  Package,
  PackageOpen,
  PanelTopOpen,
  PlugZap,
  ArrowRightLeft,
  Download,
  Eye,
  Upload,
  FileCode,
  FileText,
  Network,
  Columns3,
  FilePlus2,
  PencilRuler,
  Search,
  FolderInput,
  FolderPlus,
  Eraser,
  Scissors,
  CopyPlus,
  Plus,
  ScrollText,
  Code2,
  Wrench,
  ListFilter,
  ListPlus,
  Clipboard,
  UsersRound,
  ShieldCheck,
  Activity,
  Gauge,
  CalendarClock,
  HardDriveDownload,
  FilePlus,
  SquarePen,
  ListX,
  Info,
  X,
  Settings2,
  GitBranch,
  Sparkles,
  Link2,
  Palette,
  Circle,
} from "@lucide/vue";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { CONNECTION_ATTEMPT_CANCELLED_MESSAGE, useConnectionStore } from "@/stores/connectionStore";
import { getTableMutationHistoryStoreOrNull, recordTableMutationHistory } from "@/lib/history/tableMutationHistory";
import { useQueryStore } from "@/stores/queryStore";
import { otherTabWindowsMayUseSchema } from "@/lib/tabs/tabWindowTransfer";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { useToast } from "@/composables/useToast";
import { createFrontendPluginRegistry } from "@/lib/plugins/frontendPlugin";
import { activatePluginContextMenuItem, buildPluginConnectionContextMenuInvocation, buildPluginRoutineContextMenuInvocation, buildPluginTableContextMenuInvocation } from "@/lib/plugins/pluginContext";
import { parseDynamicMenuResponse, renderDynamicMenuEntries, type DynamicMenuAction } from "@/lib/plugins/dynamicContextMenu";
import type { PluginContextMenuInvocation } from "@/lib/plugins/pluginContext";
import type { InstalledPlugin, PluginContextMenuContribution, PluginWorkbenchContribution } from "@/types/database";
import { useDatabaseOptions } from "@/composables/useDatabaseOptions";
import type { ColumnInfo, ConnectionConfig, DatabaseType, TreeNode, TreeNodeType, TriggerInfo } from "@/types/database";
import * as api from "@/lib/backend/api";
import type { ElasticsearchIndexMetadataKind } from "@/lib/backend/tauri";
import { queryTimeoutSecsForConnection } from "@/lib/sql/queryTimeout";
import { canClearDefaultDatabase, resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { supportsShowCreateDatabase } from "@/lib/database/databaseDdl";
import { connectionUsesVisibleSchemaFilter } from "@/lib/database/visibleDatabases";
import { canSidebarTreeNodeShowExpander, canTreeNodeExpand, canTreeNodePin } from "@/lib/sidebar/sidebarTreeItemLayout";
import { canRenamePostgresSchema as postgresSchemaCanBeRenamed, postgresScopeRenameTargets, resolvePostgresSchemaRenameNode } from "@/lib/sidebar/postgresSchemaRenameTarget";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { sidebarConnectionVisibleFilterMenu } from "@/lib/sidebar/sidebarVisibleFilterMenu";
import { supportsSidebarObjectNameFilter } from "@/lib/sidebar/sidebarObjectNameFilter";
import { connectionGroupDestinationRows } from "@/lib/sidebar/sidebarLayout";
import {
  hasTableTreeLoadMore,
  isDatabaseVGroupMember,
  resolveDatabaseVGroupScope,
  vgroupMemberName,
  hasTableVGroupEntries,
  isTableVGroupContainerNode,
  isTableVGroupGroupableRowType,
  resolveTableVGroupScopeFromNode,
  selectedTableVGroupMoveTargets,
  tableVGroupDestinationRows,
  tableVGroupPathForTable,
  tableVGroupScopeKey,
  tableVGroupsEnabled,
} from "@/lib/table/tableVGroup";
import { objectTypesForGroupNode } from "@/lib/table/tableTree";
import { loadSidebarObjectGroup } from "@/lib/sidebar/sidebarObjectGroupRouting";
import { requestObjectBrowserSearchFocus } from "@/lib/tabs/objectBrowserSearchFocus";
import { isXuguTypeMemberContainer } from "@/lib/sidebar/xuguTypeMembers";
import { isXuguSyntheticTreeNode } from "@/lib/sidebar/xuguPublicSynonyms";
import { buildXuguSchedulerJobSql, type XuguSchedulerJobAction } from "@/lib/database/xuguSchedulerJobSql";
import { nativeJobAdminSupported } from "@/lib/database/nativeJobAdmin";
import { canViewDatabaseObjectDependencies, databaseDependencyProviderFor } from "@/lib/database/databaseObjectDependencies";
import { oracleTarget } from "@/lib/database/oracleObjectDependencies";
import { exactOracleTriggerNodeMetadata, oracleTriggerReadOptions } from "@/lib/database/oracleTriggerIdentity";
import type { OracleTriggerSqlBinding } from "@/lib/database/oracleTriggerSql";
import {
  prepareOracleTriggerPlan,
  prepareOracleTriggerDropBatchPlan,
  executeOracleTriggerDropBatchPlan,
  readOracleTriggerSnapshot,
  verifyOracleTriggerDeletion,
  type OracleTriggerAction,
  type OracleTriggerPlan,
  type OracleTriggerDropBatchPlan,
  type OracleTriggerExecutionResult,
} from "@/lib/database/oracleTriggerPlan";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { confirmOracleTriggerPlan } from "@/lib/database/oracleTriggerActions";
import { oracleCompileUnsupportedReason } from "@/lib/database/oracleInvalidObjects";
import type { ObjectDetailsSection } from "@/lib/database/objectDependencyDetails";
import { elasticsearchClearIndexPreview, isElasticsearchClearConfirmed, isElasticsearchIndexPattern, isElasticsearchIndexRequestName } from "@/lib/sidebar/elasticsearchIndexActions";
import { sidebarObjectTemplateForGroup, sidebarObjectTemplateSource, sidebarViewTemplateSql } from "@/lib/sidebar/databaseObjectTemplates";
import { buildColumnSelectTemplate, buildTableDeleteTemplate, buildTableInsertTemplate, buildTableSelectTemplate, buildTableUpdateTemplate, insertTemplatePrimaryKeyConflicts } from "@/lib/table/tableSqlTemplates";
import SqlTemplateInsertRowsDialog from "@/components/sidebar/SqlTemplateInsertRowsDialog.vue";
import { joinExportedDdls } from "@/lib/export/ddlExport";
import { quoteTableIdentifier } from "@/lib/table/tableSelectSql";
import { driverStoreFocusForInstallError } from "@/lib/connection/agentDriverInstallHint";
import {
  canCreateConnectionNamespace,
  canCreateDatabaseNodeNamespace,
  canEditDatabaseProperties as canEditDatabasePropertiesForNode,
  connectionNamespaceCreationTarget,
  editableDatabasePropertyGroups,
  supportsDatabaseSearch,
  supportsConnectionDatabaseBrowser,
  supportsConnectionQueryActions,
  supportsAiAssistantContext,
  supportsFieldLineage,
  supportsObjectBrowserTreeNode,
  supportsDataDictionary,
  supportsSchemaDiagram,
  supportsSqlFileExecution,
  supportsTableImport,
  supportsTableTruncate,
  supportsTableStructureEditing,
  supportsTransfer,
  supportsPackageMemberExpansion,
  usesTreeSchemaMode,
  isSingleDatabase,
  schemaNodeHasLoadableName,
} from "@/lib/database/databaseCapabilities";
import {
  copyDisplayPathForTreeNode,
  copyNameForTreeNode,
  isDirectNavigationTreeNode,
  isDocumentBrowserTreeNode,
  isRepeatableNavigationTreeNode,
  objectBrowserFilterForGroupNode,
  objectSourceTargetForTreeNode,
  packageMemberFocusForTreeNode,
  shouldOpenQueryOnTreeNodeActivation,
  shouldRunTreeNodeRowAction,
  sidebarTablePointerClickPolicy,
  sidebarTablePointerDoubleClickPolicy,
  treeNodeRowAction,
  treeNodeRowDoubleClickAction,
} from "@/lib/sidebar/treeNodeClick";
import { customTypeCapabilities, sidebarObjectKindsForDatabase, supportsOracleFamilyTypeManagement, supportsTypeObjectSource, supportsSchemaIndexManagement } from "@/lib/database/databaseObjectCapabilities";
import { requestOracleTypeManagement } from "@/lib/table/oracleTypeManagementRequest";
import { qualifiedNameForSidebarNode } from "@/lib/sidebar/sidebarTableNameCopy";
import { schemaIndexIsSameOwner, schemaIndexNodeIdentity } from "@/lib/table/schemaIndexNavigation";
import { mongoCollectionTableTypeFromNode, mongoCreateDatabasePreview, mongoDropIndexFailureCount } from "@/lib/sidebar/mongoCollectionMutation";
import { dataTabOpenModeFromTreeClick, isSameHBaseTable, isSameTable, type DataTabOpenMode } from "@/lib/sidebar/dataTabOpenPolicy";
import { supersedeSidebarDataNavigation } from "@/lib/sidebar/sidebarDataOpenCoordinator";
import { isCopySidebarSelectionShortcut, isDisconnectSidebarConnectionShortcut, isEditSidebarConnectionShortcut, isEditSidebarTableStructureShortcut, isPasteSidebarSelectionShortcut, isSidebarRefreshShortcut } from "@/lib/editor/keyboardShortcuts";
import { handleSidebarTreeDeleteShortcut } from "@/lib/sidebar/sidebarTreeDeleteShortcut";
import { sidebarNodeSupportsStructureEdit } from "@/lib/sidebar/sidebarTreeStructureShortcut";
import { canActivateExistingDataTableTab, dataTableDoubleClickAction } from "@/lib/tabs/dataTabActivation";
import { attachedDatabaseNameFromPath, buildCreateDatabaseSql, buildDuckDbAttachDatabaseSql, buildSqliteAttachDatabaseSql, supportsCreateDatabaseCharset, supportsCreateDatabaseLocale, uniqueAttachedDatabaseName } from "@/lib/database/createDatabaseSql";
import { appendCreateDatabaseErrorHint } from "@/lib/database/createDatabaseErrorHints";
import { SQLITE_DATABASE_FILE_EXTENSIONS } from "@/lib/database/databaseFileDetection";
import {
  buildCreateSchemaSql,
  buildDropDatabaseSql,
  buildDropObjectSql,
  buildDropSchemaSql,
  buildRenamePostgresSchemaSql,
  damengDropSchemaExecutionSchema,
  buildGetDatabaseCommentSql,
  buildGetSchemaCommentSql,
  buildUpdateDatabasePropertiesSql,
  buildDropTableSql,
  buildDropTableChildObjectSql,
  buildDuplicateTableStructurePlan,
  buildCopyTableDataSql,
  buildEmptyTableSql,
  buildTruncateTableSql,
  buildMysqlAutoIncrementSql,
  kingbaseDuplicateStructureTransaction,
  MYSQL_TABLE_MAINTENANCE_OPERATIONS,
  supportsDropDatabaseCloseConnections,
  supportsDropTableCascade,
  supportsTruncateTableCascade,
  supportsMysqlAutoIncrement as connectionSupportsMysqlAutoIncrement,
  supportsSchemaComment,
  type DropTableChildObjectSqlOptions,
  type DropObjectSqlOptions,
  type MysqlAutoIncrementSqlOptions,
  type TableChildObjectType,
} from "@/lib/database/dbAdminSql";
import { executeOceanbaseTableClone, executeOceanbaseTableCloneData, oceanbaseCloneDataPreparationError, OceanbaseTableCloneError, type OceanbaseTableClone } from "@/lib/database/oceanbaseTableClone";
import type { DuplicateTableStructurePlan } from "@/lib/database/dbAdminSql";
import { useOceanbaseCloneDialog } from "@/composables/useOceanbaseCloneDialog";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { redisFlushDbPreview } from "@/lib/redis/redisCommandPreview";
import { buildRenameObjectSql, buildRenameDatabaseSql, buildRenameDatabasePreflightSql, databaseRenameMaintenanceDatabase, isMysqlDatabaseRename, supportsDatabaseRename, supportsObjectRename, type RenameableObjectType } from "@/lib/table/objectRenameSql";
import { prepareOracleViewRename, executeOracleViewRename, OracleViewRenameFailure, type OracleViewRenamePlan } from "@/lib/table/oracleViewRename";
import { prepareOracleRoutineRename, executeOracleRoutineRename, OracleRoutineRenameFailure, type OracleRoutineRenamePlan } from "@/lib/table/oracleRoutineRename";
import { prepareOracleTableRename, executeOracleTableRename, OracleTableRenameFailure, type OracleTableRenamePlan } from "@/lib/table/oracleTableRename";
import { executeMysqlDatabaseRename, formatMysqlDatabaseRenameBlockers, loadMysqlDatabaseInventory, MysqlDatabaseRenameBlockedError, MysqlDatabaseRenameIncompleteError, prepareMysqlDatabaseRename, type MysqlDatabaseInventory } from "@/lib/table/mysqlDatabaseRename";
import { prepareOraclePackageSaveAsExecution, OraclePackageSaveAsFailure, prepareOraclePackageSaveAs, type OraclePackageSaveAsPlan } from "@/lib/table/oraclePackageSaveAs";
import { buildRoutineRenameObjectSourceStatements, executeObjectSourceSave, supportsSourceBackedRoutineRename } from "@/lib/table/objectSourceEditor";
import { freezeSourceIdentities } from "@/lib/table/objectSourceIdentity";
import { buildViewDdl } from "@/lib/table/viewDdl";
import { formatSqlForDisplay, sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { getTableStructureCapabilities, hasTableStructureDatabaseContext } from "@/lib/table/tableStructureCapabilities";
import {
  connectionObjectTreeNodeSchema,
  connectionObjectTreeQuerySchema,
  connectionTableSqlSchema,
  connectionUsesDatabaseObjectTreeMode,
  effectiveDatabaseTypeForConnection,
  quoteFoldingDatabaseTypeForConnection,
  tableStructureDatabaseTypeForConnection,
  transferDatabaseTypeForConnection,
} from "@/lib/database/jdbcDialect";
import { transferObjectKindsForDatabase } from "@/lib/database/transferObjectKinds";
import { isObjectCacheInvalidationError } from "@/lib/metadata/objectCacheInvalidationError";
import { hasTreeNodeDatabaseContext } from "@/lib/sidebar/treeNodeContext";
import {
  defaultPasteTableMode,
  pasteTableModeCopiesData,
  supportsWholeRowTableDataCopy,
  tableClipboardMatchesTarget,
  tableClipboardMenuState,
  tableClipboardSourceContext,
  tableDataCopyColumnOptions,
  tablePasteFeedback,
  type TableClipboardContext,
  type TableClipboardTableContext,
} from "@/lib/table/tableClipboard";
import { selectedSidebarBatchTargets, selectedTreeNodesInVisibleOrder as orderSelectedTreeNodes } from "@/lib/sidebar/sidebarTreeSelection";
import { connectionPasteTargetGroupId, selectedConnectionClipboardTargets, selectedConnectionEditTarget, selectedConnectionMoveTargets, selectedConnectionTestTargets, selectedConnectionDisconnectTargets } from "@/lib/sidebar/sidebarConnectionSelection";
import { connectionSupportsDatabaseUserAdmin, resolveDatabaseUserAdminProviderForConnection, type DatabaseUserIdentity } from "@/lib/database/databaseUserAdmin";
import { authorizationPlanSql, authorizationPlanStatus, buildCreateDatabaseAuthorizationPlan, executeAuthorizationPlan, type AuthorizationPlan, type AuthorizationStepResult } from "@/lib/database/databaseAuthorizationPlan";
import { connectionSupportsProcessList } from "@/lib/database/processListDrivers";
import { connectionSupportsServerDashboard } from "@/lib/database/mysqlServerStatus";
import { connectionSupportsServerDashboard as connectionSupportsPgServerDashboard } from "@/lib/database/postgresServerStatus";
import { connectionSupportsXuguServerDashboard } from "@/lib/database/xuguServerStatus";
import { sidebarTreeContextKey } from "@/lib/sidebar/sidebarTreeContext";
import { sidebarTreeArrowAction } from "@/lib/sidebar/sidebarTreeArrowNavigation";
import { batchTableEmptyFeedback, runBatchTableEmpty } from "@/lib/sidebar/batchTableEmpty";
import { runBatchTableTruncate } from "@/lib/table/batchTableTruncate";
import { runBatchTableDrop } from "@/lib/table/batchTableDrop";
import { FOREIGN_KEY_CHECKS_MODES, foreignKeyChecksPreview, foreignKeyChecksTargetResults, isForeignKeyChecksOverride, runForeignKeyChecksBatch, supportsForeignKeyChecksOption, type ForeignKeyChecksMode } from "@/lib/table/foreignKeyChecks";
import type { SidebarDangerDialogOption, SidebarDangerDialogSelect } from "@/lib/sidebar/sidebarDangerDialog";
import { buildSidebarDdlTemplateSql, formatSidebarDdlTemplateForDisplay } from "@/lib/sidebar/sidebarDdlTemplate";
import { resolveSidebarDdlTargets } from "@/lib/sidebar/sidebarDdlTargets";
import { sidebarTableDataExportTargets } from "@/lib/sidebar/sidebarExportRuntime";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { BuildSingleColumnAlterSqlOptions } from "@/lib/table/tableStructureEditorSql";
import { formatSidebarTableCopyText, type FormatSidebarTableNamesOptions } from "@/lib/sidebar/sidebarTableNameCopy";
import { supportsScheduledDatabaseBackup } from "@/lib/backup/scheduledDatabaseBackup";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { supportsExportReadBatches } from "@/lib/table/tableDataExport";
import { passwordViewerEnabled } from "@/lib/security/passwordViewer";
import { copyToClipboard } from "@/lib/common/clipboard";
import { buildConnectionUrlCopy, CONNECTION_URL_COPY_WITH_PASSWORD_FORMATS, connectionUrlCopyFormats, type ConnectionUrlCopyFormat } from "@/lib/connection/connectionUrlBuilder";
import { rankSavedSqlHistory, type SavedSqlHistoryScope } from "@/lib/savedSql/savedSqlHistory";
import { savedSqlClipboardFileIds, savedSqlPasteTargetForNode } from "@/lib/savedSql/savedSqlClipboard";
import { copySavedSqlFilesToSystemClipboard, markFileClipboardCopyHandled } from "@/lib/savedSql/savedSqlFileClipboard";
import { exportSavedSqlFileContent } from "@/lib/savedSql/savedSqlExport";
import { isSqlServerLinkedNode } from "@/lib/database/sqlServerLinkedServers";
import { flattenTree } from "@/composables/useFlatTree";
import {
  createDatabaseCollationOptionsForCharset,
  DEFAULT_GBASE8S_DATABASE_LOCALE,
  defaultGbase8sDatabaseLocale,
  GBASE8S_DATABASE_LOCALES,
  nextCreateDatabaseCollation,
  normalizeCreateDatabaseCharset,
  parseCreateDatabaseCharsetMetadata,
  POSTGRES_DATABASE_ENCODINGS,
} from "@/lib/database/createDatabaseCharsetOptions";
import { executeWithProductionContextGuard, executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { buildXuguCompileSql } from "@/lib/database/xuguCompileSql";
import { buildDamengCompileViewSql } from "@/lib/database/damengCompileSql";
import { buildTriggerToggleSql, supportsTriggerToggle } from "@/lib/database/triggerToggleSql";
import type { SidebarDataOpenRequest } from "@/lib/sidebar/sidebarDataOpenCoordinator";
import { createSidebarActionRequest, createSidebarActionTarget, findSidebarActionTarget, matchesSidebarActionTarget, releaseRemovedSidebarActionTarget, type SidebarActionRequest, type SidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { collapseSubtreeDescendants } from "@/lib/sidebar/sidebarTreeCollapse";
import { createSidebarMenuContext, normalizeSidebarMenuDescriptors } from "@/lib/sidebar/sidebarTreeMenuDescriptors";
import { driverProfileDatabaseWorkspace } from "@/lib/database/driverProfileExtensions";
import { canPrepareSidebarTableMutation, type SidebarDangerDialogRequest } from "@/lib/sidebar/sidebarDangerDialog";
import {
  fallbackCreateDatabaseCharset,
  sidebarTreeDialogOwner,
  sidebarDangerTarget,
  sidebarDangerRunningCancel,
  sidebarFormTarget,
  showDeleteConfirm,
  showTableVGroupDialog,
  showTableVGroupDeleteConfirm,
  tableVGroupDeleteTarget,
  tableVGroupName,
  tableVGroupDialogScope,
  tableVGroupDialogParentGroupId,
  tableVGroupDialogTableNames,
  showDropTableConfirm,
  showDropTableChildObjectConfirm,
  showBatchDropConfirm,
  showBatchEmptyConfirm,
  showBatchTruncateConfirm,
  showStructurePreviewDialog,
  showStructureDocCopyDialog,
  structurePreviewSql,
  structurePreviewTitle,
  structurePreviewDefaultFileName,
  structurePreviewDdlStorageType,
  structurePreviewError,
  structureDocCopyText,
  structureDocCopyTitle,
  isLoadingStructurePreview,
  showEmptyTableConfirm,
  showTruncateTableConfirm,
  showVacuumTableConfirm,
  showMysqlAutoIncrementConfirm,
  showBatchMysqlAutoIncrementConfirm,
  batchMysqlAutoIncrementTargets,
  batchMysqlAutoIncrementPreviewSql,
  showRenameObjectDialog,
  renameObjectName,
  renameObjectError,
  renameObjectWarning,
  renameObjectPreviewSql,
  dropTablePreviewSql,
  dropTableCascade,
  batchDropCascade,
  batchDropContinueOnError,
  emptyTablePreviewSql,
  truncateTablePreviewSql,
  truncateTableCascade,
  vacuumTableFull,
  vacuumTableAnalyze,
  vacuumTablePreviewSql,
  vacuumTableExecuting,
  mysqlAutoIncrementValue,
  mysqlAutoIncrementPreviewSql,
  dropObjectPreviewSql,
  showDropObjectConfirm,
  dropTableChildObjectPreviewSql,
  batchDropPreviewSql,
  batchEmptyPreviewSql,
  batchEmptyTargets,
  batchDropTargets,
  batchTruncateTargets,
  batchTruncatePreviewSql,
  batchTruncateCascade,
  dropDatabasePreviewSql,
  dropDatabaseCloseExistingConnections,
  dropSchemaPreviewSql,
  showDuplicateDialog,
  duplicateTableName,
  duplicateStructureSource,
  showPasteDialog,
  pasteTableMode,
  pasteTableEntries,
  pasteTableFromClipboard,
  showCreateDatabaseDialog,
  createDatabaseName,
  createDatabaseCharset,
  createDatabaseCollation,
  createDatabaseUsers,
  createDatabaseSelectedUsers,
  createDatabaseUsersLoading,
  showCreateDatabasePreviewDialog,
  createDatabaseAuthorizationPlan,
  createDatabasePreviewSql,
  createDatabaseAuthorizationResults,
  createDatabaseAuthorizationApplying,
  showCreateNacosNamespaceDialog,
  createNacosNamespaceId,
  createNacosNamespaceName,
  createNacosNamespaceDesc,
  createNacosNamespaceLoading,
  showEditNacosNamespaceDialog,
  editNacosNamespaceName,
  editNacosNamespaceDesc,
  editNacosNamespaceLoading,
  showDeleteNacosNamespaceConfirm,
  deleteNacosNamespaceLoading,
  createDatabaseCharsetOptions,
  createDatabaseCollationsByCharset,
  createDatabaseCharsetLoading,
  showDropDatabaseConfirm,
  dropDatabaseLoading,
  showDropMongoCollectionConfirm,
  dropMongoCollectionLoading,
  showClearMongoCollectionConfirm,
  clearMongoCollectionLoading,
  showDropMongoIndexConfirm,
  dropMongoIndexLoading,
  showDropAllMongoIndexesConfirm,
  dropAllMongoIndexesLoading,
  showCreateMongoIndexDialog,
  showCreateMeilisearchIndexDialog,
  meilisearchCreateIndexUid,
  meilisearchCreateIndexPrimaryKey,
  meilisearchCreateIndexError,
  meilisearchCreateIndexLoading,
  mongoCreateIndexForm,
  mongoCreateIndexFieldOptions,
  mongoCreateIndexError,
  mongoCreateIndexLoading,
  showMongoIndexManagerDialog,
  mongoIndexManagerRows,
  mongoIndexManagerLoading,
  mongoIndexManagerError,
  mongoIndexManagerSelectedName,
  mongoIndexManagerMode,
  mongoEditIndexOriginalName,
  showClearElasticsearchIndexConfirm,
  clearElasticsearchIndexLoading,
  clearElasticsearchIndexTypedName,
  showFlushRedisDbConfirm,
  showCreateSchemaDialog,
  createSchemaName,
  showDropSchemaConfirm,
  showEditDatabasePropertiesDialog,
  editDatabasePropertiesLoading,
  editDatabasePropertiesPreviewSql,
  editDatabaseCharset,
  editDatabaseCollation,
  editDatabaseCommentText,
  showEditSchemaCommentDialog,
  showCompileErrorDialog,
  compileErrorTitle,
  compileErrorMessage,
  schemaCommentText,
  schemaCommentLoading,
  schemaCommentPreviewSql,
  showDeleteGroupConfirm,
  deleteConnectionsWithGroup,
  showMoveToNewGroupDialog,
  moveToNewGroupName,
  type DuplicateStructureSource,
} from "./sidebarTreeDialogState";

const { t, locale: appLocale } = useI18n();
const cloneDialog = useOceanbaseCloneDialog(t);
const { state: cloneDialogState, open: cloneDialogOpen } = cloneDialog;

const connectionStore = useConnectionStore();

const queryStore = useQueryStore();

const settingsStore = useSettingsStore();

const savedSqlStore = useSavedSqlStore();

const { toast, dismissToast } = useToast();
const mongoCreateCollectionTarget = ref<{ connectionId: string; database: string } | null>(null);
const mongoCreateCollectionOpen = ref(false);

const canCreateMongoCollection = computed(() => supportsMongoCollectionCreation.value && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(activeNode.value.connectionId!)));

function prepareCreateMongoCollectionDialog() {
  const node = activeNode.value;
  if (!node.connectionId || !node.database || !canCreateMongoCollection.value) return;
  mongoCreateCollectionTarget.value = { connectionId: node.connectionId, database: node.database };
  mongoCreateCollectionOpen.value = true;
}
const installedPlugins = ref<InstalledPlugin[]>([]);
const sidebarPluginRegistry = computed(() => createFrontendPluginRegistry(installedPlugins.value, appLocale.value));
const pluginDialog = shallowRef<{ plugin: InstalledPlugin; contribution: PluginWorkbenchContribution; context: PluginWorkbenchContext; title: string } | null>(null);

async function refreshInstalledPlugins() {
  try {
    const plugins = await api.listPlugins();
    installedPlugins.value = plugins.filter((plugin) => plugin.compatibility.compatible);
  } catch {
    // Keep the previous list: an empty registry would drop live plugin context-menu entries.
  }
}

// Plugin install/update/uninstall from the Plugin Center broadcasts this event;
// without it the sidebar registry keeps the mount-time snapshot and the Table /
// Connection context menus stay empty until DBX restarts.
const onPluginsChanged = () => void refreshInstalledPlugins();
window.addEventListener("dbx:plugins-changed", onPluginsChanged);
onScopeDispose(() => window.removeEventListener("dbx:plugins-changed", onPluginsChanged));
void refreshInstalledPlugins();

const { highlight } = useSqlHighlighter();

const { openData } = useSidebarDataOpenRuntime();

const { getDatabaseOptions } = useDatabaseOptions();

const props = defineProps<{
  node: TreeNode;
  depth: number;
  dragDisabled?: boolean;
  pendingRename?: boolean;
  highlighted?: boolean;
}>();

const SidebarBatchConnectionTestDialog = defineAsyncComponent(() => import("./SidebarBatchConnectionTestDialog.vue"));
const ModelGenerateDialog = defineAsyncComponent(() => import("@/components/generate/ModelGenerateDialog.vue"));
const MongoCreateCollectionDialog = defineAsyncComponent(() => import("./MongoCreateCollectionDialog.vue"));
const OracleTableGrantsDialog = defineAsyncComponent(() => import("@/components/objects/OracleTableGrantsDialog.vue"));
const SqlServerReplicaHealthDialog = defineAsyncComponent(() => import("@/components/admin/SqlServerReplicaHealthDialog.vue"));
const replicaHealthConnection = shallowRef<Pick<ConnectionConfig, "id" | "name"> | null>(null);
const modelGenerationTarget = shallowRef<TreeNode | null>(null);
const oracleTableGrantsTarget = shallowRef<{ connectionId: string; database: string; schema: string; tableName: string; catalog?: string } | null>(null);
function openModelGeneration() {
  modelGenerationTarget.value = { ...activeNode.value };
}
const activeNode = shallowRef<TreeNode>(props.node);
let acceptedSelectionIds: readonly string[] | null = null;
let latestNavigationRequestId = 0;

function beginNavigationRequest(): number {
  latestNavigationRequestId += 1;
  return latestNavigationRequestId;
}

function isCurrentNavigationRequest(requestId: number): boolean {
  return requestId === latestNavigationRequestId;
}

function releaseActiveNodeReference(nodeIds: readonly string[]) {
  activeNode.value = releaseRemovedSidebarActionTarget(activeNode.value, nodeIds);
}

watch(
  () => connectionStore.treeNodes,
  (nodes) => {
    const liveNode = findSidebarActionTarget(nodes, createSidebarActionTarget(activeNode.value));
    activeNode.value = liveNode ?? releaseRemovedSidebarActionTarget(activeNode.value, [activeNode.value.id]);
  },
  { flush: "post" },
);

const { copyStructureAs, copyStructureDocText, copyStructurePreview, exportData, exportDataXlsx, exportMongoCollection, exportStructure, saveStructurePreview, selectTextareaContent } = useSidebarTreeExportRuntime({
  activeNode,
  connectionStore,
  settingsStore,
  acceptedSelectionIds: () => acceptedSelectionIds,
});

const {
  openAllDatabasesExport,
  openDamengDump,
  openOracleDatapump,
  openDataCompare,
  openDatabaseExport,
  openDatabaseSearch,
  openDataDictionary,
  openDiagram,
  openDocs,
  openFieldLineage,
  openMongoImport,
  openMongoDatabaseDump,
  openScheduledBackups,
  openSchemaDiff,
  openSchemaDiffForRoutine,
  openSqlFileExecution,
  openStructureEditor,
  openTableImport,
  openTransfer,
} = useSidebarTreeToolRuntime({
  activeNode,
  connectionStore,
  queryStore,
  settingsStore,
  tableChildObjectName: tableChildDropObjectName,
  acceptedSelectionIds: () => acceptedSelectionIds,
});

const emit = defineEmits<{
  "new-connection": [];
  "rename-started": [];
  "request-connection-rename": [connectionId: string];
  "request-group-rename": [groupId: string];
  "request-saved-sql-rename": [nodeId: string];
  "node-toggled": [node: TreeNode, expanded: boolean];
  "search-toggle": [node: TreeNode];
  "context-menu": [event: MouseEvent, node: TreeNode, items: ContextMenuItem[]];
  "open-ddl": [node: TreeNode];
  "open-database-ddl": [node: TreeNode];
  "peek-structure": [node: TreeNode];
  "create-elasticsearch-index": [connectionId: string];
  "open-elasticsearch-index-metadata": [node: TreeNode, kind: ElasticsearchIndexMetadataKind];
  "open-object-source": [node: TreeNode, initialEditing: boolean, initialSection?: ObjectDetailsSection, createTrigger?: SidebarActionRequest<OracleTriggerSqlBinding>];
  "open-sundb-sequence": [node: TreeNode, ddl?: boolean];
  "open-postgres-sequence": [node: TreeNode, fallbackToSource?: () => void];
  "open-procedure": [node: TreeNode];
  "open-settings": [initialTab: string];
  "open-connection-settings": [connectionId: string];
  "open-data": [node: TreeNode, requireSelection: boolean, openMode: DataTabOpenMode, runner: (node: TreeNode, request: SidebarDataOpenRequest) => Promise<void>];
  "open-visible-databases": [node: TreeNode];
  "open-visible-schemas": [node: TreeNode];
  "open-visible-nacos-namespaces": [node: TreeNode];
  "open-table-name-filters": [node: TreeNode];
  "add-to-ai": [nodes: TreeNode | TreeNode[]];
  "open-danger-dialog": [request: SidebarDangerDialogRequest];
  "open-dialog-controller": [controller: Record<string, any> | null];
  "open-install-extension": [node: TreeNode];
  "open-extension-details": [node: TreeNode];
  "open-event-trigger-details": [node: TreeNode];
}>();

const { requestEmptyDatabaseTables, requestDropDatabaseTables } = useDatabaseTableEmpty((request) => emit("open-danger-dialog", request));

const {
  setNodeAsDefaultDatabase,
  clearNodeDefaultDatabase,
  setNodeAsDefaultSchema,
  clearNodeDefaultSchema,
  connectionDeleteMenuLabel,
  connectionDuplicateMenuLabel,
  connectionDeleteConfirmMessage,
  deleteConnection,
  confirmDelete,
  copyFinalProxyPort,
  duplicateConnection,
  editConnection,
  revealConnectionFilePath,
  revealDatabaseFile,
  canBackupSqliteDatabase,
  backupSqliteDatabase,
  restoreSqliteDatabase,
  reconnectConnection,
  disconnectConnection,
  connectionDisconnectMenuLabel,
  canDisconnectConnection,
  connectionGroupDisconnectMenuLabel,
  canDisconnectConnectionGroup,
  disconnectConnectionGroup,
  connectionGroupConnectMenuLabel,
  canConnectConnectionGroup,
  connectConnectionGroup,
  canForgetSessionCredential,
  disconnectAndForgetConnectionPassword,
  cancelConnectionAttempt,
  closeDatabaseConnection,
  isPinned,
  isNodeDefaultDatabase,
  isNodeDefaultSchema,
  isConnected,
  isConnecting,
  canCloseDatabaseConnection,
  canConfigureVisibleDatabases,
  canConfigureVisibleSchemas,
  canCopyFinalProxyPort,
  togglePin,
  openVisibleDatabasesDialog,
  openVisibleSchemasDialog,
  startRenameGroup,
  connectionGroupDeleteMenuLabel,
  connectionGroupDeleteConfirmMessage,
  deleteConnectionGroup,
  newConnectionInGroup,
  newSubgroup,
  confirmDeleteGroup,
  deletingConnectionGroups,
  moveToGroup,
  createGroupAndMoveConnection,
} = useSidebarConnectionMutationRuntime({
  activeNode,
  releaseActiveNodeReference,
  selectedTreeNodesInVisibleOrder,
  connectionStore,
  queryStore,
  requestGroupRename: (groupId) => emit("request-group-rename", groupId),
  openVisibleDatabases: (node) => emit("open-visible-databases", node),
  openVisibleSchemas: (node) => emit("open-visible-schemas", node),
});

const {
  canDropMongoDatabase,
  canDropMilvusDatabase,
  canDropMongoCollection,
  canClearMongoCollection,
  canDropMilvusCollection,
  canRenameMongoCollection,
  canCloneMongoCollection,
  prepareRenameMongoCollectionDialog,
  confirmRenameMongoCollection,
  showRenameMongoCollectionDialog,
  renameMongoCollectionName,
  renameMongoCollectionError,
  renameMongoCollectionPreview,
  renameMongoCollectionLoading,
  prepareCloneMongoCollectionDialog,
  confirmCloneMongoCollection,
  showCloneMongoCollectionDialog,
  cloneMongoCollectionName,
  cloneMongoCollectionError,
  cloneMongoCollectionLoading,
  canCreateMongoCollection: supportsMongoCollectionCreation,
  confirmCreateMongoCollection,
  showCreateMongoCollectionDialog,
  createMongoCollectionName,
  createMongoCollectionError,
  createMongoCollectionLoading,
  mongoIndexNameForNode,
  canDropMongoIndexNode,
  canDropMongoIndex,
  canDropAllMongoIndexes,
  mongoIndexDropPreview,
  mongoDropAllIndexesPreview,
  refreshMongoIndexTreeAfterMutation,
  canCreateMongoIndex,
  mongoIndexKeyTypes,
  mongoCreateIndexCanSubmit,
  mongoCreateIndexCanAddField,
  prepareCreateMongoIndexDialog,
  canCreateMeilisearchIndex,
  prepareCreateMeilisearchIndexDialog,
  confirmCreateMeilisearchIndex,
  addMongoCreateIndexField,
  removeMongoCreateIndexField,
  confirmCreateMongoIndex,
  canManageMongoIndexes,
  prepareMongoIndexManagerDialog,
  loadMongoIndexManagerRows,
  mongoIndexManagerSelected,
  mongoIndexManagerCollectionName,
  selectMongoIndexRow,
  startCreateMongoIndexDraft,
  startEditMongoIndexDraft,
  cancelMongoIndexDraft,
  dropSelectedMongoIndexRow,
  canDropSelectedMongoIndexRow,
  canEditSelectedMongoIndexRow,
  confirmEditMongoIndex,
  openCreateNacosNamespaceDialog,
  confirmCreateNacosNamespace,
  openEditNacosNamespaceDialog,
  confirmEditNacosNamespace,
  openDeleteNacosNamespaceConfirm,
  confirmDeleteNacosNamespace,
  dropMongoCollection,
  clearMongoCollection,
  dropMilvusCollection,
  dropMongoIndex,
  dropAllMongoIndexes,
  canManageElasticsearchIndex,
  clearElasticsearchIndex,
  confirmClearElasticsearchIndex,
  flushRedisDb,
  prepareRedisDatabaseAliasDialog,
  confirmRedisDatabaseAlias,
  clearRedisDatabaseAlias,
  showRedisDatabaseAliasDialog,
  redisDatabaseAliasInput,
  redisDatabaseAliasSaving,
  confirmFlushRedisDb,
  confirmDropMongoDatabase,
  confirmDropMongoCollection,
  confirmClearMongoCollection,
  confirmDropMilvusDatabase,
  confirmDropMilvusCollection,
  confirmDropMongoIndex,
  confirmDropAllMongoIndexes,
} = useSidebarDatabaseSpecificMutationRuntime({
  activeNode,
  connectionStore,
  refreshDataTabsForTable: (target) => queryStore.refreshDataTabsForTable(target),
});

const {
  isTableNotView,
  supportsTruncate,
  supportsVacuum,
  supportsMysqlAutoIncrement,
  supportsMysqlTableMaintenance,
  canDropTableCascade,
  canTruncateTableCascade,
  refreshDropTablePreviewSql,
  refreshTruncateTablePreviewSql,
  dropTable,
  refreshTableList,
  confirmDropTable,
  emptyTable,
  confirmEmptyTable,
  truncateTable,
  confirmTruncateTable,
  vacuumTable,
  refreshVacuumPreviewForOptions,
  confirmVacuumTable,
  mysqlAutoIncrement,
  refreshMysqlAutoIncrementPreviewSql,
  confirmMysqlAutoIncrement,
  mysqlTableMaintenance,
} = useSidebarTableMutationRuntime({
  activeNode,
  releaseActiveNodeReference,
  connectionStore,
  currentDatabaseType,
  databaseTypeForNode,
  executeWithProductionGuard: executeTreeNodeSqlWithProductionGuard,
  closeDroppedTableObjectTabsForNode,
  refreshMutatedTableDataTabsForNode,
  historyStore: {
    add: (entry) => getTableMutationHistoryStoreOrNull()?.add(entry) ?? Promise.resolve(),
  },
});

const batchDropProgress = ref({ completed: 0, total: 0 });

// Navicat-style "Foreign Key Checks: Default / Enable / Disable" for batch truncate / empty / drop.
const batchForeignKeyChecks = ref<ForeignKeyChecksMode>("default");

/** A non-default mode applies only when every target shares one MySQL connection + database (one session). */
function batchForeignKeyChecksScope(targets: readonly TreeNode[]): { connectionId: string; database: string } | undefined {
  const first = targets[0];
  if (!first?.connectionId || !first.database) return undefined;
  if (!supportsForeignKeyChecksOption(databaseTypeForNode(first))) return undefined;
  if (!targets.every((node) => node.type === "table" && node.connectionId === first.connectionId && node.database === first.database)) return undefined;
  return { connectionId: first.connectionId, database: first.database };
}

function batchForeignKeyChecksActive(targets: readonly TreeNode[]): boolean {
  return !!batchForeignKeyChecksScope(targets) && isForeignKeyChecksOverride(batchForeignKeyChecks.value, "mysql");
}

function batchForeignKeyChecksDisplaySql(targets: readonly TreeNode[], previewSql: string): string {
  return batchForeignKeyChecksScope(targets) ? foreignKeyChecksPreview(previewSql, batchForeignKeyChecks.value, "mysql") : previewSql;
}

function batchForeignKeyChecksSelect(targets: readonly TreeNode[]): SidebarDangerDialogSelect | undefined {
  if (!batchForeignKeyChecksScope(targets)) return undefined;
  const labels: Record<ForeignKeyChecksMode, string> = {
    default: t("contextMenu.foreignKeyChecksDefault"),
    enable: t("contextMenu.foreignKeyChecksEnable"),
    disable: t("contextMenu.foreignKeyChecksDisable"),
  };
  return {
    value: batchForeignKeyChecks.value,
    label: t("contextMenu.foreignKeyChecks"),
    hint: t("contextMenu.foreignKeyChecksHint"),
    choices: FOREIGN_KEY_CHECKS_MODES.map((value) => ({ value, label: labels[value] })),
    onChange: (value) => {
      batchForeignKeyChecks.value = value as ForeignKeyChecksMode;
    },
  };
}

/** Run one statement per target with the chosen FOREIGN_KEY_CHECKS on one session. */
async function runSidebarForeignKeyChecksBatch<T>(scope: { connectionId: string; database: string }, plan: readonly { target: T; sql: string }[], onProgress?: (completed: number) => void, batchOptions?: { continueOnError: boolean }) {
  const mode = batchForeignKeyChecks.value;
  if (mode === "default") throw new Error("Foreign key checks override is not selected");
  const clientSessionId = `foreign-key-checks:${uuid()}`;
  const results = await runForeignKeyChecksBatch(
    plan.map(({ sql }) => sql),
    mode,
    {
      open: () => api.prewarmConnection(scope.connectionId, scope.database, undefined, clientSessionId),
      execute: (sql, progress, options) => api.executeMultiWithProgress(scope.connectionId, scope.database, sql, progress, undefined, { continueOnError: options.continueOnError, clientSessionId }),
      close: async () => {
        await api.closeClientConnectionSession(scope.connectionId, scope.database, clientSessionId);
      },
    },
    (progress) => onProgress?.(progress.completed),
    batchOptions,
  );
  return foreignKeyChecksTargetResults(plan, results);
}

const treeItemDialogOwner = Symbol("sidebar-tree-dialog-owner");

function claimTreeItemDialogOwnership() {
  sidebarTreeDialogOwner.value = treeItemDialogOwner;
}

function routeTreeItemDialogController(node = activeNode.value) {
  const controller = getTreeItemDialogController();
  const target = createSidebarActionTarget(node);
  sidebarFormTarget.value = target;
  const routedController = createRoutedSidebarDialogController(controller, {
    node: target,
    wrapAction: (action) => {
      return (...args: unknown[]) => {
        activateActionTarget(target);
        return action(...args);
      };
    },
  });
  routedController.pasteTableDataCopySupported = pasteTableDataCopySupported.value;
  routedController.canSetCreateDatabaseCharset = routedCanSetCreateDatabaseCharset(canSetCreateDatabaseCharset.value, canSetCreateDatabaseLocale.value);
  routedController.canSetCreatePostgresEncoding = canSetCreatePostgresEncoding.value;
  routedController.canEditDatabaseCharsetCollation = canEditDatabaseCharsetCollation.value;
  routedController.canEditDatabaseComment = canEditDatabaseComment.value;
  emit("open-dialog-controller", routedController);
}

const sidebarTreeContext = inject(sidebarTreeContextKey, null);

function shouldReleaseCollapsedTreeNodeChildren(): boolean {
  return !connectionStore.sidebarSearchQuery && !sidebarTreeContext?.isSearchProjectionActive?.();
}

function currentDatabaseType(): DatabaseType | undefined {
  return activeNode.value.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(activeNode.value.connectionId)) : undefined;
}

function currentTableStructureDatabaseType(): DatabaseType | undefined {
  return activeNode.value.connectionId ? tableStructureDatabaseTypeForConnection(connectionStore.getConfig(activeNode.value.connectionId)) : undefined;
}

function rawDatabaseType(): DatabaseType | undefined {
  return activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId)?.db_type : undefined;
}

function databaseTypeForNode(node: TreeNode): DatabaseType | undefined {
  return node.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) : undefined;
}

function sidebarTableCopyFormatOptions(node: TreeNode = activeNode.value): FormatSidebarTableNamesOptions {
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  return {
    separator: settingsStore.editorSettings.sidebarCopyTableNameSeparator,
    includeSchema: settingsStore.editorSettings.sidebarCopyTableNameIncludeSchema,
    databaseType: node.connectionId ? effectiveDatabaseTypeForConnection(config) : undefined,
    driverProfile: config?.driver_profile,
    identifierQuote: node.connectionId ? connectionStore.connectionIdentifierQuote?.(node.connectionId) : undefined,
  };
}

function formatSelectedTableNamesForClipboard(selectedNodes: readonly TreeNode[] = selectedTreeNodesInVisibleOrder()): string {
  return formatSidebarTableCopyText(activeNode.value, selectedNodes, sidebarTableCopyFormatOptions());
}

function tableStructureDatabaseTypeForNode(node: TreeNode): DatabaseType | undefined {
  return node.connectionId ? tableStructureDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) : undefined;
}

function hasNodeDatabaseContext(node: TreeNode): node is TreeNode & { connectionId: string; database: string } {
  return !!node.connectionId && hasTreeNodeDatabaseContext(node);
}

const groupTypes: Set<TreeNodeType> = new Set([
  "group-columns",
  "group-indexes",
  "group-database-indexes",
  "group-fkeys",
  "group-triggers",
  "group-events",
  "group-constraints",
  "group-table-partitions",
  "group-table-subpartitions",
  "group-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-internal-functions",
  "group-udf-functions",
  "group-sequences",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
  "group-partitions",
  "group-extensions",
  "group-event-triggers",
  "group-tablespaces",
  "group-datafiles",
]);

function isGroupLabel(node: TreeNode): boolean {
  return groupTypes.has(node.type);
}

async function openDirectNavigationNode(node: TreeNode, requestId: number) {
  if (!node.connectionId) return;
  const isNacosNavigation = node.type === "nacos-namespace" || node.type === "nacos-access-control";
  const isEtcdNavigation = node.type === "etcd-root" || node.type === "etcd-dashboard" || node.type === "etcd-access-control";
  await connectionStore.ensureConnected(node.connectionId, isNacosNavigation || isEtcdNavigation ? { verifyHealth: false } : undefined);
  if (!isCurrentNavigationRequest(requestId)) return;
  if (node.type === "redis-db" && node.database !== undefined) {
    const alias = connectionStore.getRedisDatabaseAlias(node.connectionId, node.database);
    const databaseLabel = alias ? `db${node.database} · ${alias}` : `db${node.database}`;
    const tabTitle = `${connectionStore.getConfig(node.connectionId)?.name || "Redis"}:${databaseLabel}`;
    queryStore.createTab(node.connectionId, node.database, tabTitle, "redis");
    return;
  }
  if ((node.type === "etcd-dashboard" || node.type === "etcd-access-control") && !connectionStore.getEtcdAccessCapabilities(node.connectionId).admin) return;
  const connectionName = connectionStore.getConfig(node.connectionId)?.name || (isNacosNavigation ? "Nacos" : isEtcdNavigation ? "etcd" : "Consul");
  if (node.type === "consul-root") {
    queryStore.createTab(node.connectionId, "", `${connectionName}:keys`, "consul");
    refreshActiveKvBrowserAfterOpen("consul", node.connectionId);
  } else if (node.type === "consul-overview") {
    queryStore.createTab(node.connectionId, "", `${connectionName}:${t("consul.ui.overview")}`, "consul-overview");
  } else if (node.type === "etcd-root") {
    queryStore.createTab(node.connectionId, "", `${connectionName}:keys`, "etcd");
    refreshActiveKvBrowserAfterOpen("etcd", node.connectionId);
  } else if (node.type === "etcd-dashboard") {
    queryStore.createTab(node.connectionId, "", `${connectionName}:dashboard`, "etcd-dashboard");
  } else if (node.type === "etcd-access-control") {
    queryStore.createTab(node.connectionId, "", `${connectionName}:access-control`, "etcd-access-control");
  } else if (node.type === "nacos-namespace") {
    queryStore.openNacosAdmin(node.connectionId, { namespace: node.nacosNamespace || "", namespaceName: node.nacosNamespaceName || node.label });
  } else if (node.type === "nacos-access-control") {
    queryStore.createTab(node.connectionId, "", `${connectionName}:access-control`, "nacos-access-control");
  } else if (node.type === "meilisearch-system") {
    queryStore.createTab(node.connectionId, "default", t("meilisearch.systemManagement"), "meilisearch-system");
  } else if (node.type === "postgres-aggregate-functions") {
    await openPostgresAggregateFunctions(node, requestId);
  }
}

async function openPostgresAggregateFunctions(node: TreeNode, requestId: number) {
  if (!node.connectionId || !node.database || !node.schema || databaseTypeForNode(node) !== "postgres") return;
  // Escape strings are interpreted consistently regardless of standard_conforming_strings.
  const schemaLiteral = `E'${node.schema.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
  const sql = `SELECT p.proname AS aggregate_name,
       pg_catalog.pg_get_function_arguments(p.oid) AS argument_types,
       pg_catalog.pg_get_function_result(p.oid) AS return_type,
       pg_catalog.obj_description(p.oid, 'pg_proc') AS comment
FROM pg_catalog.pg_aggregate AS a
JOIN pg_catalog.pg_proc AS p ON p.oid = a.aggfnoid
JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
WHERE n.nspname = ${schemaLiteral}
ORDER BY p.proname, argument_types;`;
  if (!isCurrentNavigationRequest(requestId)) return;
  const tabId = queryStore.createTab(node.connectionId, node.database, `${t("tree.aggregateFunctions")} - ${node.schema}`, "query", node.schema, sql, node.catalog, { forceNew: true, sourceView: true });
  await queryStore.executeTabSql(tabId, sql);
}

async function toggle(requestId = beginNavigationRequest()) {
  const node = activeNode.value;
  if (node.relationalNavigationSources) {
    if (connectionStore.relationalNavigationExpandedIds.has(node.id)) connectionStore.relationalNavigationExpandedIds.delete(node.id);
    else {
      connectionStore.relationalNavigationExpandedIds.add(node.id);
      await connectionStore.loadRelationalNavigationGroup(node);
    }
    return;
  }
  // Remote sidebar search intentionally descends into one active connection.
  // Keep that scope aligned even when this toggle is satisfied entirely from
  // already-loaded children and therefore performs no connection request.
  if (node.connectionId && connectionStore.connectedIds.has(node.connectionId)) {
    connectionStore.activeConnectionId = node.connectionId;
  }
  const treeLoadSearchOptions = sidebarTreeContext?.getTreeLoadSearchOptions?.(node);
  if (node.type === "redis-db" || isDirectNavigationTreeNode(node.type)) {
    try {
      await openDirectNavigationNode(node, requestId);
    } catch (e: any) {
      if (!isCurrentNavigationRequest(requestId)) return;
      const errMsg = e?.message || String(e);
      if (errMsg.includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE)) return;
      toastConnectFailed(node.connectionId, e);
      openDriverStoreForInstallError(errMsg, node);
    }
    return;
  }
  // 从 MQTT 连接行直接打开工作台，不再生成控制台子节点。
  if (node.type === "connection" && node.connectionId && currentDatabaseType() === "mqtt") {
    try {
      await connectionStore.loadMqttTopics(node.connectionId);
      if (isCurrentNavigationRequest(requestId)) queryStore.openMqttAdmin(node.connectionId);
    } catch (e: any) {
      if (!isCurrentNavigationRequest(requestId)) return;
      const errMsg = e?.message || String(e);
      if (errMsg.includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE)) return;
      toastConnectFailed(node.connectionId, e);
      openDriverStoreForInstallError(errMsg, node);
    }
    return;
  }
  // PostgreSQL-family custom types without members (enum/domain/range/base) do
  // not toggle; only composite types expand into their member list.
  if (node.type === "type" && customTypeCapabilities(currentDatabaseType()).details && node.hasMembers === false) return;
  if (node.isLoading) {
    if (node.isExpanded) {
      node.isExpanded = false;
      collapseSubtreeDescendants(node);
      if (shouldReleaseCollapsedTreeNodeChildren()) connectionStore.releaseCollapsedTreeNodeChildren(node.id);
      connectionStore.cancelTreeNodeLoad(node.id);
      emitNodeToggled(node, true, false);
    } else {
      node.isExpanded = true;
      emitNodeToggled(node, false);
    }
    return;
  }
  emit("search-toggle", node);
  const wasExpanded = !!node.isExpanded;

  // Skip loading only when removing the collapsed marker actually expanded
  // the projection. Descendants of a matching connection retain their live
  // expansion state and still need the normal lazy-load path. A saved-SQL
  // shortcut alone also does not mean a database's objects have been loaded.
  if (!wasExpanded && node.children?.some((child) => child.type !== "saved-sql-root") && sidebarTreeContext?.isSearchProjectionActive?.()) {
    const visible = sidebarTreeContext.getVisibleNodes();
    const index = sidebarTreeContext.getVisibleNodeIndex(node.id);
    const indexed = visible[index];
    // Database names containing ':' can share an id with a schema in another database.
    const projected = indexed && matchesSidebarActionTarget(indexed, node) ? indexed : visible.find((candidate) => matchesSidebarActionTarget(candidate, node));
    if (projected?.isExpanded) return;
  }

  if (node.type === "connection-group") {
    if (!node.children?.length) return;
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    connectionStore.toggleConnectionGroupCollapsed(node.id);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.type === "group-partitions") {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.type === "table-vgroup") {
    if (!node.children?.length) return;
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    if (node.vgroupId) connectionStore.toggleTableVGroupCollapsed(node, node.vgroupId);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.type === "type" && customTypeCapabilities(currentDatabaseType()).details && node.children !== undefined && node.hasMembers !== undefined) {
    node.isExpanded = node.children.length > 0 ? !node.isExpanded : false;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  // Xugu package members are represented with the same visual group types as
  // schema-level procedures/functions, but their children are already loaded
  // from the owning package specification.  Keep this scoped group local:
  // routing it through loadSidebarObjectGroup would query every routine in the
  // schema and replace the package's member list with unrelated objects.
  if (currentDatabaseType() === "xugu" && (node.type === "group-procedures" || node.type === "group-functions") && node.parentType === "package") {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    // Package member groups have no group-level reload path: their children
    // are hydrated together with the owning package. Releasing a large group
    // here would leave it empty on the next local-only expand.
    emitNodeToggled(node, wasExpanded);
    return;
  }

  // Keep the click path aligned with every object-group definition. In
  // particular, schema-level trigger/type groups have no tableName, so they
  // must use the generic object loader rather than the table-trigger loader.
  // !node.tableName is generic: table-level structure groups (columns/indexes/fkeys/constraints/partitions/table triggers)
  // stay off the schema-level object-group loader, not just triggers.
  const databaseObjectGroup = !!objectTypesForGroupNode(node.type) && !node.tableName;
  const needsConfiguredTablePageDrain = node.type === "group-tables" && connectionStore.getConfig(node.connectionId || "")?.sidebar_auto_load_all_tables === true && hasTableTreeLoadMore(node.children ?? []);
  if (databaseObjectGroup && connectionStore.canUseLoadedTreeNodeToggle(node) && !needsConfiguredTablePageDrain) {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    if (wasExpanded && shouldReleaseCollapsedTreeNodeChildren()) connectionStore.releaseCollapsedTreeNodeChildren(node.id);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.type === "type-attributes" || node.type === "type-methods") {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.type === "saved-sql-root" || node.type === "saved-sql-folder" || node.type === "oracle-shared-objects" || node.type === "native-job-scheduler") {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if ((node.type === "group-extensions" || node.type === "group-event-triggers") && connectionStore.canUseLoadedTreeNodeToggle(node)) {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    if (wasExpanded && shouldReleaseCollapsedTreeNodeChildren()) connectionStore.releaseCollapsedTreeNodeChildren(node.id);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  // Xugu tablespace rows and their datafile groups are eagerly materialized
  // with the tablespace listing; expanding them is a pure local toggle.
  if (node.type === "tablespace" || node.type === "group-datafiles") {
    node.isExpanded = !node.isExpanded;
    if (!node.isExpanded) collapseSubtreeDescendants(node);
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.type === "group-tablespaces") {
    if (connectionStore.canUseLoadedTreeNodeToggle(node)) {
      node.isExpanded = !node.isExpanded;
      if (!node.isExpanded) collapseSubtreeDescendants(node);
      if (wasExpanded && shouldReleaseCollapsedTreeNodeChildren()) connectionStore.releaseCollapsedTreeNodeChildren(node.id);
      emitNodeToggled(node, wasExpanded);
      return;
    }
    try {
      await connectionStore.loadXuguTablespaces(node, { preserveCollapsedChildren: !shouldReleaseCollapsedTreeNodeChildren() });
      emitNodeToggled(node, wasExpanded);
    } catch (e: any) {
      if (!isCurrentNavigationRequest(requestId)) return;
      if (!wasExpanded) {
        node.isExpanded = false;
        collapseSubtreeDescendants(node);
      }
      const errMsg = e?.message || String(e);
      if (errMsg.includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE)) return;
      toastConnectFailed(node.connectionId, e);
      openDriverStoreForInstallError(errMsg);
    }
    return;
  }

  if (isXuguTypeMemberContainer(node, connectionStore.getConfig(node.connectionId || "")?.db_type)) {
    await connectionStore.loadXuguTypeMembers(node, { preserveCollapsedChildren: !shouldReleaseCollapsedTreeNodeChildren() });
    emitNodeToggled(node, wasExpanded);
    return;
  }

  if (node.isExpanded) {
    node.isExpanded = false;
    collapseSubtreeDescendants(node);
    if (shouldReleaseCollapsedTreeNodeChildren()) connectionStore.releaseCollapsedTreeNodeChildren(node.id);
    emitNodeToggled(node, wasExpanded, false);
    return;
  }

  try {
    if (node.type === "type" && customTypeCapabilities(currentDatabaseType()).details) {
      await connectionStore.loadCustomTypeChildren(node);
      emitNodeToggled(node, wasExpanded);
      return;
    }

    if (await loadSidebarObjectGroup(node, connectionStore, treeLoadSearchOptions)) {
      emitNodeToggled(node, wasExpanded);
      return;
    }

    const packageDatabaseType = currentDatabaseType();
    if (node.type === "package" && node.connectionId && supportsPackageMemberExpansion(packageDatabaseType, packageDatabaseType === "opengauss" ? connectionStore.databaseCompatibilityMode(node.connectionId, node.database) : undefined)) {
      await connectionStore.loadPackageMembers(node);
      emitNodeToggled(node, wasExpanded);
      return;
    }

    if (node.type === "connection" && node.connectionId) {
      const config = connectionStore.getConfig(node.connectionId);
      if (config?.db_type === "redis") {
        await connectionStore.loadRedisDatabases(node.connectionId);
      } else if (config?.db_type === "etcd") {
        await connectionStore.loadEtcdRoot(node.connectionId);
      } else if (config?.db_type === "zookeeper") {
        await connectionStore.loadZooKeeperRoot(node.connectionId);
      } else if (config?.db_type === "consul") {
        await connectionStore.loadConsulRoot(node.connectionId);
      } else if (config?.db_type === "mongodb") {
        await connectionStore.loadMongoDatabases(node.connectionId);
      } else if (config?.db_type === "dynamodb") {
        await connectionStore.loadDynamoDbTables(node.connectionId);
      } else if (config?.db_type === "elasticsearch" || config?.db_type === "easysearch" || config?.db_type === "meilisearch" || config?.db_type === "solr" || config?.db_type === "couchdb") {
        // Expand: list indices/cores (like other db types list databases).
        await connectionStore.loadElasticsearchIndices(node.connectionId);
      } else if (config?.db_type === "milvus") {
        await connectionStore.loadMilvusDatabases(node.connectionId);
      } else if (config?.db_type === "qdrant" || config?.db_type === "weaviate" || config?.db_type === "chromadb") {
        await connectionStore.loadVectorCollections(node.connectionId);
      } else if (config?.db_type === "mq") {
        await connectionStore.loadMqTenants(node.connectionId);
      } else if (config?.db_type === "nacos") {
        await connectionStore.loadNacosNamespaces(node.connectionId, treeLoadSearchOptions);
      } else if (config?.db_type === "mqtt") {
        await connectionStore.loadMqttTopics(node.connectionId);
      } else if (config?.db_type === "plugin") {
        await queryStore.openPluginConnection(node.connectionId);
        return;
      } else {
        await connectionStore.loadDatabases(node.connectionId, treeLoadSearchOptions);
      }
      node.isExpanded = true;
      const liveNode = findSidebarActionTarget(connectionStore.treeNodes, createSidebarActionTarget(node));
      if (liveNode) liveNode.isExpanded = true;
    } else if (node.type === "mq-tenant" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      queryStore.openMqAdmin(node.connectionId, { tenant: node.mqTenant || node.label, initialTab: node.mqInitialTab });
    } else if (node.type === "mqtt-topic" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      const topicFromId = node.id.endsWith(":mqtt-topic:__console__") ? undefined : node.id.split(":mqtt-topic:")[1] || node.label;
      queryStore.openMqttAdmin(node.connectionId, topicFromId ? { initialTopic: topicFromId } : undefined);
    } else if (node.type === "zookeeper-root" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      const tabTitle = `${connectionStore.getConfig(node.connectionId)?.name || "ZooKeeper"}:keys`;
      queryStore.createTab(node.connectionId, "", tabTitle, "zookeeper");
      refreshActiveKvBrowserAfterOpen("zookeeper", node.connectionId);
    } else if (node.type === "process-list" && node.connectionId) {
      await openProcessList(node);
    } else if (node.type === "server-dashboard" && node.connectionId) {
      await openServerDashboard(node);
    } else if (node.type === "user-admin" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      queryStore.openUserAdmin(node.connectionId);
    } else if (node.type === "xugu-user-admin" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      queryStore.openXuguUserAdmin(node.connectionId);
    } else if (node.type === "dameng-users" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      queryStore.openDamengUsers(node.connectionId);
    } else if (node.type === "dameng-roles" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      queryStore.openDamengRoles(node.connectionId);
    } else if (node.type === "dameng-job-admin" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      if (!isCurrentNavigationRequest(requestId)) return;
      queryStore.openDamengJobAdmin(node.connectionId);
    } else if (node.type === "database-job-admin" && node.connectionId) {
      await openDatabaseJobAdmin(node, false, requestId);
    } else if (node.type === "mongo-db" && node.connectionId && node.database) {
      await connectionStore.loadMongoCollections(node.connectionId, node.database);
    } else if (node.type === "vector-database" && node.connectionId && node.database) {
      await connectionStore.loadVectorCollections(node.connectionId, node.database);
    } else if (node.type === "mongo-collection" && node.connectionId && node.database) {
      await connectionStore.loadTableGroups(node.connectionId, node.database, node.label, node.schema, node.id);
    } else if (node.type === "elasticsearch-index" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      if (connectionStore.getConfig(node.connectionId)?.db_type === "meilisearch") {
        const tab = queryStore.createTab(node.connectionId, node.database || "default", node.label, "meilisearch");
        queryStore.updateSql(tab, node.label);
      } else {
        const tab = queryStore.createTab(node.connectionId, node.database || "default", node.label, "mongo");
        queryStore.updateSql(tab, node.label);
      }
    } else if (node.type === "vector-collection" && node.connectionId) {
      await connectionStore.ensureConnected(node.connectionId);
      const collectionRef = (node.meta as { collectionId?: string } | undefined)?.collectionId ?? node.label;
      const tab = queryStore.createTab(node.connectionId, node.database || "default", node.label, "vector");
      queryStore.updateSql(tab, collectionRef);
      if (connectionStore.getConfig(node.connectionId)?.db_type !== "milvus") {
        api
          .vectorGetCollectionDetail(node.connectionId, node.database || "default", collectionRef)
          .then((info) => {
            if (info.dimension == null) return;
            if (node.meta) {
              (node.meta as Record<string, unknown>).dimension = info.dimension;
            } else {
              node.meta = { dimension: info.dimension } as any;
            }
          })
          .catch(() => {});
      }
    } else if (node.type === "database" && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      if (node.catalog && node.catalog !== "internal") {
        await connectionStore.loadDorisCatalogTables(node, treeLoadSearchOptions);
      } else {
        const config = connectionStore.getConfig(node.connectionId);
        const effectiveDbType = effectiveDatabaseTypeForConnection(config);
        if (config?.db_type === "sqlserver") {
          await connectionStore.loadSqlServerDatabaseObjects(node.connectionId, node.database, treeLoadSearchOptions);
        } else if (usesTreeSchemaMode(effectiveDbType) && !connectionUsesDatabaseObjectTreeMode(config)) {
          await connectionStore.loadSchemas(node.connectionId, node.database, treeLoadSearchOptions);
        } else {
          await connectionStore.loadTables(node.connectionId, node.database, undefined, treeLoadSearchOptions);
        }
      }
    } else if (node.type === "doris-catalog" && node.connectionId) {
      await connectionStore.loadDorisCatalogDatabases(node, treeLoadSearchOptions);
    } else if (node.type === "schema" && node.connectionId && hasTreeNodeDatabaseContext(node) && schemaNodeHasLoadableName(effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)), node.schema)) {
      await connectionStore.loadTables(node.connectionId, node.database, node.schema, treeLoadSearchOptions);
    } else if (node.type === "oracle-db-links" || node.type === "native-job-group") {
      await connectionStore.loadTreeNodeChildren(node, treeLoadSearchOptions);
    } else if (node.type === "linked-server-root" && node.connectionId) {
      await connectionStore.loadSqlServerLinkedServers(node.connectionId, treeLoadSearchOptions);
    } else if (node.type === "linked-server" && node.connectionId) {
      await connectionStore.loadSqlServerLinkedServerCatalogs(node, treeLoadSearchOptions);
    } else if (node.type === "linked-server-catalog" && node.connectionId) {
      await connectionStore.loadSqlServerLinkedServerSchemas(node, treeLoadSearchOptions);
    } else if (node.type === "linked-server-schema" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.schema) {
      await connectionStore.loadTables(node.connectionId, node.database, node.schema, treeLoadSearchOptions);
    } else if ((node.type === "table" || node.type === "view" || node.type === "materialized_view") && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      sidebarTreeContext?.retainSearchDetailTable?.(node);
      await connectionStore.loadTableGroups(node.connectionId, node.database, node.label, node.schema, node.id, node.catalog);
    } else if (node.type === "oracle-db-link") {
      sidebarTreeContext?.openOracleDatabaseLinks?.(node);
    } else if (node.type === "native-job") {
      await openDatabaseJobAdmin(node);
    } else if (node.type === "group-columns" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadColumns(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-indexes" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadIndexes(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-fkeys" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadForeignKeys(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-triggers" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadTriggers(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-constraints" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadConstraints(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-table-partitions" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadPartitions(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-table-subpartitions" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await connectionStore.loadSubpartitions(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-extensions" && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      await connectionStore.refreshTreeNode(node);
    } else if (node.type === "group-event-triggers" && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      await connectionStore.refreshTreeNode(node);
    }
    emitNodeToggled(node, wasExpanded);
  } catch (e: any) {
    if (!isCurrentNavigationRequest(requestId)) return;
    if (!wasExpanded) node.isExpanded = false;
    const errMsg = e?.message || String(e);
    if (errMsg.includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE)) return;
    toastConnectFailed(node.connectionId, e);
    openDriverStoreForInstallError(errMsg);
  }
}

function runRowClickAction(clickDetail: number) {
  const node = activeNode.value;
  if (node.type === "load-more") {
    if (clickDetail > 1) return;
    beginNavigationRequest();
    void loadMoreObjectGroupChildren();
    return;
  }
  if (node.type === "object-browser") {
    if (clickDetail > 1) return;
    beginNavigationRequest();
    void openObjectBrowser();
    return;
  }
  if (node.type === "mongo-gridfs") {
    beginNavigationRequest();
    openMongoTreeData(node);
    return;
  }
  if (node.type === "event") {
    beginNavigationRequest();
    void openObjectBrowser(false, true);
    return;
  }
  const action = treeNodeRowAction(
    node.type,
    canExpand.value,
    settingsStore.editorSettings.sidebarActivation,
    currentDatabaseType(),
    settingsStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation,
    canOpenObjectBrowser.value,
    settingsStore.editorSettings.sidebarAutoExpandOnDatabaseActivation,
  );
  // WebKit can keep incrementing click.detail while the pointer moves quickly
  // between adjacent rows. Nacos entries are idempotent navigation targets, so
  // do not mistake that rapid one-click switching for a double-click toggle.
  if (!shouldRunTreeNodeRowAction(action, clickDetail, isGroupLabel(node) || isRepeatableNavigationTreeNode(node.type))) return;
  // A double click emits click(detail=2) before dblclick. Claim ownership only
  // after that follow-up click has resolved to a real action, otherwise it
  // makes the first click's pending connection/expansion request look stale.
  const requestId = beginNavigationRequest();
  // Activation preference: single-click activation also opens (or focuses)
  // the connection's query page. It must stay behind the activation gate
  // above so "double" activation keeps single clicks inert, and it must not
  // return early: the native row action (expand, browse objects) still runs.
  if (shouldOpenQueryOnActivation(node)) {
    void newQuery({ reuseQueryTabByScope: true });
  }
  if (action === "open-data") {
    scheduleOpenData(node);
  } else if (action === "open-mongo-field") {
    openMongoField(node);
  } else if (action === "locate-column") {
    locateColumnInDataGrid(node);
  } else if (action === "open-object-browser") {
    void openObjectBrowser(false, false, true);
  } else if (action === "open-object-browser-and-expand") {
    void openObjectBrowser(false, false, true);
    if (!node.isExpanded) void toggle(requestId);
  } else if (action === "open-source") {
    openObjectFromRow(requestId);
  } else if (action === "open-extension-details") {
    emit("open-extension-details", node);
  } else if (action === "open-event-trigger-details") {
    emit("open-event-trigger-details", node);
  } else if (action === "open-saved-sql") {
    void openSavedSqlFile();
  } else if (isDocumentBrowserTreeNode(node.type)) {
    openMongoTreeData(node);
  } else if (action === "toggle") {
    void toggle(requestId);
  }
}

function refreshActiveKvBrowserAfterOpen(mode: "etcd" | "zookeeper" | "consul", connectionId: string) {
  void nextTick(() => {
    window.dispatchEvent(new CustomEvent("dbx-refresh-active-kv-browser", { detail: { mode, connectionId } }));
  });
}

function openDriverStoreForInstallError(errMsg: string, node: TreeNode = activeNode.value) {
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  const focus = driverStoreFocusForInstallError(errMsg, config?.db_type, config?.driver_profile);
  if (focus) window.dispatchEvent(new CustomEvent("dbx-open-driver-store", { detail: focus }));
}

// 连接/取数失败的统一 toast（issue #13233）：命中「连接超时」类错误时附带「修改超时时间」
// 动作，点击后经 open-connection-settings 事件链打开该连接的编辑对话框高级页（与查询结果
// 错误区的同名入口一致）。非超时错误保持原有纯提示行为，不带动作。
function toastConnectFailed(connectionId: string | undefined, error: unknown) {
  const rawMessage = (error as { message?: string } | undefined)?.message || String(error);
  const action = connectionId && isConnectionTimeoutErrorMessage(rawMessage, normalizeBackendError(error) ?? undefined) ? { label: t("editor.changeConnectionTimeout"), onClick: () => emit("open-connection-settings", connectionId) } : undefined;
  const config = connectionId ? connectionStore.getConfig(connectionId) : undefined;
  toast(t("connection.connectFailed", { message: appendConnectionErrorHints(config, translateBackendError(t, error), t) }), 5000, action);
}

async function loadMoreObjectGroupChildren() {
  const node = activeNode.value;
  const searchFilter = node.loadMore?.parentId ? connectionStore.sidebarTableSearchQueries[node.loadMore.parentId]?.trim() || "" : "";
  try {
    await connectionStore.loadMoreObjectGroupChildren(node, { searchFilter });
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function loadAllObjectGroupChildren() {
  const node = activeNode.value;
  try {
    await connectionStore.loadAllObjectGroupChildren(node);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

function visibleTreeNodes(): TreeNode[] {
  if (sidebarTreeContext) return sidebarTreeContext.getVisibleNodes();
  return flattenTree(connectionStore.treeNodes).map((item) => item.node);
}

function selectedTreeNodesInVisibleOrder(): TreeNode[] {
  return orderSelectedTreeNodes(visibleTreeNodes(), acceptedSelectionIds ?? connectionStore.selectedTreeNodeIds);
}

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable || !!target.closest("[contenteditable='true']");
}

function onKeydown(event: KeyboardEvent) {
  claimTreeItemDialogOwnership();
  if ((!isSelected.value && !isMultiSelected.value) || isEditableShortcutTarget(event.target)) return;
  if (isPasteTreeClipboardShortcut(event)) {
    if (!requestPasteTreeClipboard()) return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (isEditConnectionShortcut(event)) {
    if (!requestEditSelectedConnection()) return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (isDisconnectConnectionShortcut(event)) {
    if (!requestDisconnectSelectedConnection()) return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (isEditSidebarTableStructureShortcut(event, settingsStore.editorSettings.shortcuts)) {
    if (canOpenStructureEditor.value) {
      openStructureEditor();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
  if (settingsStore.editorSettings.sidebarEmacsNavigation && !event.isComposing && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === "n" || key === "p") {
      handleSidebarTreeArrowKey(key === "n" ? "ArrowDown" : "ArrowUp");
      event.preventDefault();
      event.stopPropagation();
      return;
    }
  }
  if (isSidebarTreeArrowKey(event) && handleSidebarTreeArrowKey(event.key)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "F2") {
    if (!requestRenameSelectedNode()) return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (isSidebarRefreshShortcut(event, settingsStore.editorSettings.shortcuts)) {
    if (!requestRefreshSelectedNode()) return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (
    handleSidebarTreeDeleteShortcut(event, {
      activeNode: activeNode.value,
      selectedNodes: selectedTreeNodesInVisibleOrder(),
      databaseTypeForNode,
      requestHBaseTableDelete: () => {
        ensureDangerDialogRouting();
        routeTreeItemDialogController();
        requestDeleteHBaseTable();
        return true;
      },
      requestDefaultDelete: requestDeleteSelectedNode,
    })
  ) {
    return;
  }
  if (!isCopyTreeSelectionShortcut(event)) return;
  event.preventDefault();
  event.stopPropagation();
  copySelectedNames();
}

function isPasteTreeClipboardShortcut(event: KeyboardEvent): boolean {
  return isPasteSidebarSelectionShortcut(event, settingsStore.editorSettings.shortcuts);
}

function isSidebarTreeArrowKey(event: KeyboardEvent): boolean {
  return !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "ArrowLeft" || event.key === "ArrowRight");
}

function handleSidebarTreeArrowKey(key: string): boolean {
  const rows = sidebarTreeContext?.getVisibleFlatNodes?.();
  if (!rows?.length) return false;
  const action = sidebarTreeArrowAction(rows, activeNode.value.id, key, {
    databaseType: currentDatabaseType(),
    isChildrenLoaded: connectionStore.isTreeNodeChildrenLoaded,
    hasActiveChildSearch: (nodeId) => Boolean(connectionStore.sidebarTableSearchQueries?.[nodeId]?.trim()),
  });
  if (action.kind === "none") return false;
  if (action.kind === "toggle") {
    toggleNode(activeNode.value);
    return true;
  }
  connectionStore.connectionMultiSelectActive = false;
  connectionStore.selectedTreeNodeId = action.nodeId;
  connectionStore.selectedTreeNodeIds = [action.nodeId];
  connectionStore.treeSelectionAnchorId = action.nodeId;
  sidebarTreeContext?.focusTreeNode?.(action.nodeId);
  return true;
}

function isEditConnectionShortcut(event: KeyboardEvent): boolean {
  return isEditSidebarConnectionShortcut(event, settingsStore.editorSettings.shortcuts);
}

function isDisconnectConnectionShortcut(event: KeyboardEvent): boolean {
  return isDisconnectSidebarConnectionShortcut(event, settingsStore.editorSettings.shortcuts);
}

function isCopyTreeSelectionShortcut(event: KeyboardEvent): boolean {
  return isCopySidebarSelectionShortcut(event, settingsStore.editorSettings.shortcuts);
}

function pasteTableTargetContext(): TableClipboardContext | null {
  if (!activeNode.value.connectionId || !activeNode.value.database) return null;
  return {
    connectionId: activeNode.value.connectionId,
    database: activeNode.value.database,
    schema: normalizeTreeClipboardSchema(activeNode.value.connectionId, activeNode.value.database, activeNode.value.schema),
  };
}

function normalizeTreeClipboardSchema(connectionId: string, database: string, schema?: string): string | undefined {
  return connectionObjectTreeNodeSchema(connectionStore.getConfig(connectionId), database, schema);
}

function normalizedTreeClipboardTableEntries(): TableClipboardTableContext[] {
  const clipboard = connectionStore.treeClipboard;
  if (clipboard?.kind !== "table-copy") return [];
  return clipboard.tables.map((entry) => ({
    ...entry,
    schema: normalizeTreeClipboardSchema(entry.connectionId, entry.database, entry.schema),
  }));
}

function viewTransferPrefill() {
  const clipboard = connectionStore.treeClipboard;
  const node = activeNode.value;
  if (clipboard?.kind !== "view-copy" || node.catalog || (node.type !== "database" && node.type !== "schema" && node.type !== "group-views")) return null;
  const target = pasteTableTargetContext();
  if (!target) return null;

  const sourceConfig = connectionStore.getConfig(clipboard.connectionId);
  const targetConfig = connectionStore.getConfig(target.connectionId);
  if (!sourceConfig || !targetConfig || connectionIsEffectivelyReadOnly(targetConfig)) return null;
  const sourceType = transferDatabaseTypeForConnection(sourceConfig);
  if (!supportsTransfer(sourceType) || !transferObjectKindsForDatabase(sourceType).includes("VIEW") || sourceType !== transferDatabaseTypeForConnection(targetConfig) || effectiveDatabaseTypeForConnection(sourceConfig) !== effectiveDatabaseTypeForConnection(targetConfig)) return null;

  const sourceSchema = normalizeTreeClipboardSchema(clipboard.connectionId, clipboard.database, clipboard.schema);
  const targetSchema = target.schema ?? undefined;
  if (clipboard.connectionId === target.connectionId && clipboard.database === target.database && sourceSchema === targetSchema) return null;

  return {
    connectionId: clipboard.connectionId,
    database: clipboard.database,
    schema: sourceSchema,
    views: [clipboard.viewName],
    targetConnectionId: target.connectionId,
    targetDatabase: target.database,
    targetSchema,
  };
}

function viewClipboardMenuItem(node: TreeNode): ContextMenuItem | null {
  if (node.type === "view" && node.connectionId && node.database && !node.catalog) {
    const config = connectionStore.getConfig(node.connectionId);
    const type = transferDatabaseTypeForConnection(config);
    if (!supportsTransfer(type) || !transferObjectKindsForDatabase(type).includes("VIEW")) return null;
    const source = { kind: "view-copy" as const, connectionId: node.connectionId, database: node.database, schema: node.schema, viewName: node.objectName || node.label };
    return {
      sidebarActionId: "contextMenu.copyView",
      label: t("contextMenu.copyView"),
      icon: Copy,
      action: () => {
        connectionStore.treeClipboard = source;
        toast(t("connection.copied"), 2000);
      },
    };
  }

  return viewTransferPrefill() ? { sidebarActionId: "contextMenu.pasteView", label: t("contextMenu.pasteView"), icon: Clipboard, action: requestPasteTreeClipboard } : null;
}

function canPasteTreeClipboardToCurrentNode(): boolean {
  return currentDatabaseType() !== "victoriametrics" && tableClipboardMatchesTarget(normalizedTreeClipboardTableEntries(), pasteTableTargetContext());
}

function canTransferTreeClipboardToCurrentNode(): boolean {
  const entries = normalizedTreeClipboardTableEntries();
  const target = pasteTableTargetContext();
  if (!target || entries.length === 0) return false;
  const source = tableClipboardSourceContext(entries);
  const sourceConfig = source ? connectionStore.getConfig(source.connectionId) : undefined;
  const targetConfig = connectionStore.getConfig(target.connectionId);
  return !!source && !!sourceConfig && !!targetConfig && supportsTransfer(sourceConfig.db_type) && supportsTransfer(targetConfig.db_type) && !connectionIsEffectivelyReadOnly(targetConfig) && !tableClipboardMatchesTarget(entries, target);
}

function openTransferFromTreeClipboard(): boolean {
  const clipboard = connectionStore.treeClipboard;
  const entries = normalizedTreeClipboardTableEntries();
  const target = pasteTableTargetContext();
  if (clipboard?.kind !== "table-copy" || !target) return false;
  const source = tableClipboardSourceContext(entries);
  if (!source || tableClipboardMatchesTarget(entries, target)) return false;
  connectionStore.transferSource = {
    connectionId: source.connectionId,
    database: source.database,
    schema: source.schema ?? undefined,
    tables: clipboard.tables.map((entry) => entry.tableName),
    targetConnectionId: target.connectionId,
    targetDatabase: target.database,
    targetSchema: target.schema ?? undefined,
  };
  return true;
}

function requestPasteTreeClipboard(): boolean {
  claimTreeItemDialogOwnership();
  ensureDangerDialogRouting();
  routeTreeItemDialogController();
  const clipboard = connectionStore.treeClipboard;
  if (clipboard?.kind === "saved-sql-copy") {
    const target = savedSqlPasteTargetForNode(activeNode.value);
    if (!target || clipboard.fileIds.length === 0) return false;
    void savedSqlStore
      .copyFilesToDatabase(clipboard.fileIds, target)
      .then((files) => {
        if (files.length > 0) toast(t("savedSql.pasted", { count: files.length }), 2000);
        else toast(t("savedSql.nothingToPaste"), 3000);
      })
      .catch((e: unknown) => toast(t("savedSql.pasteFailed", { message: savedSqlErrorMessage(e, t) }), 5000));
    return true;
  }
  if (currentDatabaseType() === "victoriametrics") return false;
  if (clipboard?.kind === "connection-copy") {
    const targetGroupId = connectionPasteTargetGroupId(activeNode.value, (connectionId) => connectionStore.groupIdForConnection(connectionId));
    void connectionStore
      .pasteConnectionClipboard(targetGroupId)
      .then((count) => {
        if (count > 0) toast(count > 1 ? t("connection.duplicatedSelected", { count }) : t("connection.duplicated"), 2000);
      })
      .catch((e: any) => toast(t("connection.saveFailed", { message: e?.message || String(e) }), 5000));
    return true;
  }
  if (clipboard?.kind === "view-copy") {
    const prefill = viewTransferPrefill();
    if (!prefill) return false;
    connectionStore.transferSource = prefill;
    return true;
  }
  if (clipboard?.kind !== "table-copy") return false;
  if (canTransferTreeClipboardToCurrentNode()) return openTransferFromTreeClipboard();
  if (!canPasteTreeClipboardToCurrentNode()) return false;
  pasteTableFromClipboard.value = true;
  pasteTableMode.value = defaultPasteTableMode(currentDatabaseType());
  pasteTableEntries.value = clipboard.tables.map((entry) => ({
    sourceName: entry.tableName,
    targetName: `${entry.tableName}_copy`,
    connectionId: entry.connectionId,
    database: entry.database,
    schema: normalizeTreeClipboardSchema(entry.connectionId, entry.database, entry.schema),
    tableComment: entry.tableComment,
  }));
  showPasteDialog.value = true;
  return true;
}

function requestRefreshSelectedNode(): boolean {
  if (!canRefreshTreeNodeShortcut()) return false;
  void refresh();
  return true;
}

function refreshNode(targetNode?: TreeNode): boolean {
  const node = targetNode ?? (connectionStore.selectedTreeNodeId ? findSidebarActionTarget(connectionStore.treeNodes, createSidebarActionTarget({ id: connectionStore.selectedTreeNodeId } as TreeNode)) : null) ?? activeNode.value;
  if (!node) return false;
  activateRuntimeNode(node);
  return requestRefreshSelectedNode();
}

function canRefreshTreeNodeShortcut(): boolean {
  const type = activeNode.value.type;
  if (type === "oracle-db-link" || type === "oracle-db-links" || type === "native-job" || type === "native-job-group") return true;
  if (type === "connection" || type === "database" || type === "schema" || type === "table" || type === "view" || type === "materialized_view" || type === "sequence" || type === "trigger" || type === "event" || type === "package" || type === "procedure" || type === "function") {
    return true;
  }
  return isGroupLabel(activeNode.value) && type !== "group-partitions";
}

function requestRenameSelectedNode(): boolean {
  const selected = selectedTreeNodesInVisibleOrder();
  if (selected.length > 1 && selected.some((node) => node.id === activeNode.value.id)) return false;
  const editTarget = selectedConnectionEditTarget(activeNode.value, selected);
  if (editTarget) {
    emit("request-connection-rename", editTarget.connectionId);
    return true;
  }
  if (canRenameMongoCollection.value) {
    openRenameMongoCollectionDialog();
    return true;
  }
  if (canRenameDatabase.value) {
    openRenameDatabaseDialog();
    return true;
  }
  if (canRenamePostgresSchema(activeNode.value)) {
    openPostgresSchemaRenameDialog(capturePostgresSchemaRenameTarget(activeNode.value));
    return true;
  }
  if (canRenameObject.value) {
    openRenameObjectDialog();
    return true;
  }
  if (activeNode.value.type === "connection-group") {
    startRenameGroup();
    return true;
  }
  if (activeNode.value.type === "table-vgroup" && activeNode.value.vgroupId) {
    emit("request-group-rename", activeNode.value.id);
    return true;
  }
  if (activeNode.value.type === "saved-sql-file" && activeNode.value.savedSqlId) {
    emit("request-saved-sql-rename", activeNode.value.id);
    return true;
  }
  return false;
}

function openRenameMongoCollectionDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  prepareRenameMongoCollectionDialog();
}

function openCloneMongoCollectionDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  prepareCloneMongoCollectionDialog();
}

function openCreateMongoIndexDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  prepareCreateMongoIndexDialog();
}

function openCreateMeilisearchIndexDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  prepareCreateMeilisearchIndexDialog();
}

function openMongoIndexManagerDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  prepareMongoIndexManagerDialog();
}

function openRedisDatabaseAliasDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  prepareRedisDatabaseAliasDialog();
}

function requestEditSelectedConnection(): boolean {
  const editTarget = selectedConnectionEditTarget(activeNode.value, selectedTreeNodesInVisibleOrder());
  if (!editTarget) return false;
  connectionStore.startEditing(editTarget.connectionId);
  return true;
}

function requestDisconnectSelectedConnection(): boolean {
  if (canDisconnectConnection()) {
    void disconnectConnection();
    return true;
  }
  if (canDisconnectConnectionGroup()) {
    void disconnectConnectionGroup();
    return true;
  }
  return false;
}

function requestDeleteSelectedNode(): boolean {
  claimTreeItemDialogOwnership();
  ensureDangerDialogRouting();
  routeTreeItemDialogController();
  if (activeNode.value.type === "saved-sql-file" && activeNode.value.savedSqlId) {
    showDeleteSavedSqlConfirm.value = true;
    return true;
  }
  if (requestDropSelectedNodes()) return true;
  if (activeNode.value.type === "connection") {
    deleteConnection();
    return true;
  }
  if (activeNode.value.type === "connection-group") {
    deleteConnectionGroup();
    return true;
  }
  if (activeNode.value.type === "table-vgroup") {
    requestTableVGroupDelete(activeNode.value);
    return true;
  }
  if (canDropDatabase.value) {
    dropDatabase();
    return true;
  }
  if (canDropMongoDatabase.value) {
    dropDatabase();
    return true;
  }
  if (canDropMilvusDatabase.value) {
    dropDatabase();
    return true;
  }
  if (canDropMongoCollection.value) {
    dropMongoCollection();
    return true;
  }
  if (canDropMilvusCollection.value) {
    dropMilvusCollection();
    return true;
  }
  if (canDropSchema.value) {
    dropSchema();
    return true;
  }
  return false;
}

function onDoubleClick(event: MouseEvent) {
  // In double-click activation mode the dblclick is the activation moment, so
  // the query page opens here once. In single-click activation mode the first
  // click of the sequence already opened it, and the trailing dblclick must
  // keep its native gestures (for example the connection database browser).
  if (settingsStore.editorSettings.sidebarActivation === "double" && shouldOpenQueryOnActivation(activeNode.value)) {
    beginNavigationRequest();
    void newQuery({ reuseQueryTabByScope: true });
  }
  if (dataTabOpenModeFromTreeClick(activeNode.value.type, event, settingsStore.editorSettings.shortcuts.openDataInNewTab) === "new-tab") return;
  const tableDoubleClickPolicy = sidebarTablePointerDoubleClickPolicy(settingsStore.editorSettings.sidebarTableDoubleClickAction, canOpenStructureEditor.value);
  if (activeNode.value.type === "table" && tableDoubleClickPolicy !== "default") {
    beginNavigationRequest();
    if (tableDoubleClickPolicy === "open-structure") {
      openStructureEditor();
    } else {
      openTableDataWithReusePolicy(activeNode.value);
    }
    return;
  }
  if (activeNode.value.type === "column" && currentDatabaseType() !== "mongodb" && settingsStore.editorSettings.sidebarColumnDoubleClickAction === "query" && supportsSqlFileExecution(currentDatabaseType())) {
    void newColumnQuery(beginNavigationRequest());
    return;
  }
  if (activeNode.value.type === "event") {
    beginNavigationRequest();
    void openObjectBrowser(false, true);
    return;
  }
  // 双击对象分组行：与数据库行共用“激活时浏览对象”设置，开启时打开对象浏览器并直接选中该分组的分类；
  // 关闭时走后面的通用逻辑（双击激活模式下展开/折叠）。
  // 表级触发器分组带 tableName，属于表节点自身，继续走后面的展开逻辑。
  const groupObjectFilter = settingsStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation ? objectBrowserFilterForGroupNode(activeNode.value.type, activeNode.value.tableName) : undefined;
  if (groupObjectFilter) {
    const requestId = beginNavigationRequest();
    void openObjectBrowser(false, false, true, groupObjectFilter, requestId);
    if (settingsStore.editorSettings.sidebarActivation === "double" && settingsStore.editorSettings.sidebarAutoExpandOnDatabaseActivation && canExpand.value && !activeNode.value.isExpanded) {
      void toggle(requestId);
    }
    return;
  }
  // “查询”分组不是数据库对象，没有对应分类；单击激活模式下首次单击已切换过展开状态，
  // 尾随的双击只保证列表处于展开状态。双击激活模式下走通用的展开/折叠逻辑。
  if (activeNode.value.type === "saved-sql-root" && settingsStore.editorSettings.sidebarActivation !== "double") {
    if (!activeNode.value.isExpanded) void toggle(beginNavigationRequest());
    return;
  }
  const action = treeNodeRowDoubleClickAction(
    activeNode.value.type,
    canOpenObjectBrowser.value,
    settingsStore.editorSettings.sidebarActivation,
    canExpand.value,
    currentDatabaseType(),
    canOpenConnectionDatabaseBrowser.value,
    settingsStore.editorSettings.sidebarBrowseObjectsOnDatabaseActivation,
    settingsStore.editorSettings.sidebarAutoExpandOnDatabaseActivation,
  );
  // Most trailing dblclick events are intentionally inert in single-click
  // mode, but field and index rows have an explicit editor action.
  if (action === "none") return;
  const requestId = beginNavigationRequest();
  if (action === "open-database-browser") {
    void openDatabaseBrowser();
  } else if (action === "open-object-browser") {
    void openObjectBrowser(false, false, true);
  } else if (action === "open-object-browser-and-expand") {
    void openObjectBrowser(false, false, true);
    void toggle(requestId);
  } else if (action === "open-data") {
    openDataImmediately(activeNode.value);
  } else if (action === "activate-data") {
    activateDataTableFromDoubleClick();
  } else if (action === "open-mongo-field") {
    openMongoField(activeNode.value);
  } else if (action === "locate-column") {
    locateColumnInDataGrid(activeNode.value);
  } else if (action === "open-structure-editor") {
    if (canOpenStructureEditor.value) openStructureEditor();
  } else if (action === "open-source") {
    openObjectFromRow(requestId);
  } else if (action === "open-extension-details") {
    emit("open-extension-details", activeNode.value);
  } else if (action === "open-event-trigger-details") {
    emit("open-event-trigger-details", activeNode.value);
  } else if (action === "open-saved-sql") {
    openSavedSqlFile();
  } else if (action === "toggle" && (activeNode.value.type === "mongo-gridfs" || isDocumentBrowserTreeNode(activeNode.value.type))) {
    openMongoTreeData(activeNode.value);
  } else if (action === "toggle") {
    void toggle(requestId);
  }
}

function activateDataTableFromDoubleClick() {
  const node = activeNode.value;
  if (node.type !== "table" || !hasNodeDatabaseContext(node)) return;
  const activation = settingsStore.editorSettings.sidebarActivation;
  const existingSameTableTab = findExistingTableDataTab(node);
  const action = dataTableDoubleClickAction(existingSameTableTab, activation, settingsStore.editorSettings.dataTabReuseMode);
  if (action === "none") return;
  if (action === "open") {
    openDataImmediately(node);
    return;
  }
  if (!existingSameTableTab) return;
  // Reopening an available table follows DBeaver's editor reuse model: only
  // activate the existing tab so filters, result rows, and in-flight work stay intact.
  queryStore.switchTab(existingSameTableTab.id);
}

function findExistingTableDataTab(node: TreeNode = activeNode.value) {
  if (node.type !== "table" || !hasNodeDatabaseContext(node)) return undefined;
  const config = connectionStore.getConfig(node.connectionId);
  const target = {
    connectionId: node.connectionId,
    database: node.database,
    catalog: node.catalog,
    schema: connectionObjectTreeNodeSchema(config, node.database, node.schema),
    tableName: node.label,
  };
  return queryStore.tabs.find((tab) => (config?.db_type === "hbase" ? isSameHBaseTable(tab, target) : isSameTable(tab, target)));
}

function openTableDataWithReusePolicy(node: TreeNode = activeNode.value) {
  if (node.type !== "table" || !hasNodeDatabaseContext(node)) return;
  if (settingsStore.editorSettings.dataTabReuseMode === "always-new") {
    openDataInNewTabImmediately(node);
    return;
  }
  const config = connectionStore.getConfig(node.connectionId);
  const existing = findExistingTableDataTab(node);
  if (existing && (config?.db_type === "hbase" || canActivateExistingDataTableTab(existing))) {
    supersedeSidebarDataNavigation(node.id);
    queryStore.switchTab(existing.id);
    return;
  }
  openDataImmediately(node);
}

function extractColumnNameFromTreeNode(node: TreeNode): string {
  if (node.meta && typeof node.meta === "object" && "name" in node.meta && typeof (node.meta as any).name === "string") {
    return (node.meta as any).name;
  }
  return node.label.replace(/\s+\(.+\)$/, "").trim();
}

function findTableNodeForColumn(columnNode: TreeNode, mongo = false): TreeNode | undefined {
  if (!columnNode.tableName) return undefined;
  const match = (n: TreeNode): boolean => {
    return (
      (mongo ? n.type === "mongo-collection" : n.type === "table" || n.type === "view" || n.type === "materialized_view") &&
      n.connectionId === columnNode.connectionId &&
      n.database === columnNode.database &&
      (n.schema || "") === (columnNode.schema || "") &&
      (n.catalog || "") === (columnNode.catalog || "") &&
      (n.label === columnNode.tableName || n.tableName === columnNode.tableName)
    );
  };
  const search = (nodes: TreeNode[]): TreeNode | undefined => {
    for (const n of nodes) {
      if (match(n)) return n;
      if (n.children?.length) {
        const found = search(n.children);
        if (found) return found;
      }
    }
    return undefined;
  };
  return search(connectionStore.treeNodes);
}

function locateColumnInDataGrid(columnNode: TreeNode) {
  if (!columnNode.tableName || !hasNodeDatabaseContext(columnNode)) return;
  const columnName = extractColumnNameFromTreeNode(columnNode);
  if (!columnName) return;

  const tableNode = findTableNodeForColumn(columnNode) ?? {
    id: columnNode.schema ? `${columnNode.connectionId}:${columnNode.database}:${columnNode.schema}:${columnNode.tableName}` : `${columnNode.connectionId}:${columnNode.database}:${columnNode.tableName}`,
    label: columnNode.tableName,
    type: "table" as const,
    connectionId: columnNode.connectionId,
    database: columnNode.database,
    schema: columnNode.schema,
    catalog: columnNode.catalog,
    tableName: columnNode.tableName,
  };

  emit("open-data", tableNode, false, "default", (target, request) => openData(target, request, "default", { revealColumn: columnName }));
}

function openMongoField(node: TreeNode) {
  if (!node.tableName || !node.database || !node.connectionId) return;
  const collection = findTableNodeForColumn(node, true) ?? {
    id: `${node.connectionId}:${node.database}:${node.tableName}`,
    type: "mongo-collection" as const,
    connectionId: node.connectionId,
    database: node.database,
    label: node.tableName,
  };
  openMongoTreeData(collection, extractColumnNameFromTreeNode(node));
}

function openMongoTreeData(node: TreeNode, fieldName?: string) {
  if (!node.connectionId || !node.database) return;
  if (node.type === "mongo-gridfs") {
    queryStore.openMongoGridFs(node.connectionId, node.database);
    return;
  }
  const tabTitle = `${node.database}.${node.label}`;
  if (node.type === "mongo-bucket") {
    queryStore.openMongoBucket(node.connectionId, node.database, node.label);
    return;
  }
  if (node.type === "dynamodb-table") {
    const tab = queryStore.createTab(node.connectionId, node.database, `${node.database}.${node.label}`, "mongo");
    queryStore.updateSql(tab, node.label);
    queryStore.setTableMeta(tab, {
      database: node.database,
      tableName: node.label,
      tableType: "DYNAMODB TABLE",
      columns: [],
      primaryKeys: [],
    });
    return;
  }
  if (node.type !== "mongo-collection") return;
  const existing = queryStore.tabs.find((tab) => tab.mode === "mongo" && tab.connectionId === node.connectionId && tab.database === node.database && tab.tableMeta?.tableName === node.label);
  if (existing) {
    queryStore.switchTab(existing.id);
    if (fieldName) queryStore.requestGridRevealColumn(existing.id, fieldName);
    return;
  }
  const tab = queryStore.createTab(node.connectionId, node.database, tabTitle, "mongo");
  queryStore.updateSql(tab, node.label);
  queryStore.setTableMeta(tab, {
    database: node.database,
    tableName: node.label,
    tableType: mongoCollectionTableTypeFromNode(node),
    columns: [],
    primaryKeys: [],
  });
  if (fieldName) queryStore.requestGridRevealColumn(tab, fieldName);
}

async function openSavedSqlFile() {
  const node = activeNode.value;
  if (node.type !== "saved-sql-file" || !node.savedSqlId) return;
  const file = await savedSqlStore.ensureFileContent(node.savedSqlId);
  if (!file) return;
  await refreshSavedSqlEditorPositions();
  const tabId = queryStore.openSavedSql(file);
  connectionStore.activeConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? file.connectionId;
  void savedSqlStore.recordFileUsage(file.id);
}

async function copySavedSqlFiles() {
  const selected = selectedTreeNodesInVisibleOrder();
  const nodes = selected.length > 1 && selected.some((node) => node.id === activeNode.value.id) ? selected : [activeNode.value];
  const fileIds = savedSqlClipboardFileIds(nodes);
  if (fileIds.length === 0) return;
  connectionStore.treeClipboard = { kind: "saved-sql-copy", fileIds };
  let copiedCount = 0;
  try {
    const files = (await Promise.all(fileIds.map((id) => savedSqlStore.ensureFileContent(id)))).filter((file): file is NonNullable<typeof file> => Boolean(file));
    if (files.length === 0) return;
    copiedCount = files.length;
    await copySavedSqlFilesToSystemClipboard(files.map((file) => ({ fileName: file.name, sql: file.sql })));
  } catch (error) {
    toast(t("grid.copyFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
    return;
  }
  toast(t("savedSql.copied", { count: copiedCount }), 2000);
}

async function exportSavedSqlFile() {
  const node = activeNode.value;
  if (node.type !== "saved-sql-file" || !node.savedSqlId) return;
  try {
    const file = await savedSqlStore.ensureFileContent(node.savedSqlId);
    if (!file) return;
    const result = await exportSavedSqlFileContent(file.sql, file.name);
    if (result === "saved") toast(t("sqlLibrary.exported"), 2000);
  } catch (e: any) {
    toast(t("sqlLibrary.exportFailed", { message: e?.message || String(e) }), 5000);
  }
}

function renameSavedSqlFile() {
  const node = activeNode.value;
  if (node.type === "saved-sql-file" && node.savedSqlId) emit("request-saved-sql-rename", node.id);
}

function deleteSavedSqlFile() {
  const node = activeNode.value;
  if (node.type !== "saved-sql-file" || !node.savedSqlId) return;
  claimTreeItemDialogOwnership();
  ensureDangerDialogRouting();
  showDeleteSavedSqlConfirm.value = true;
}

async function confirmDeleteSavedSqlFile() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  if (node.type !== "saved-sql-file" || !node.savedSqlId) return;
  await savedSqlStore.deleteFile(node.savedSqlId);
  connectionStore.removeTreeNode(node.id);
  releaseActiveNodeReference([node.id]);
}

async function openObjectBrowser(eventReadOnly = false, openEventEditor: boolean | "create" = false, focusSearch = false, filterOverride?: import("@/types/database").ObjectBrowserFilter, requestId?: number) {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    if (requestId !== undefined && !isCurrentNavigationRequest(requestId)) return;
    connectionStore.activeConnectionId = node.connectionId;

    const eventName = openEventEditor === true && node.type === "event" ? node.objectName || node.label : undefined;
    const eventCreateRequestId = openEventEditor === "create" && node.type === "group-events" ? ++mysqlEventCreateRequestSeq : undefined;
    const objectFilter = filterOverride ?? (node.type === "event" || node.type === "group-events" ? "events" : undefined);

    const connection = connectionStore.getConfig(node.connectionId);
    if (!connection) return;
    if (connection.db_type === "plugin") {
      await queryStore.openPluginConnection(node.connectionId);
      return;
    }
    if (hasTreeNodeDatabaseContext(node)) {
      const database = node.schema && connectionUsesVisibleSchemaFilter(connection) ? connection.database || node.database : node.database;
      const tabId = queryStore.openObjectBrowser(node.connectionId, database, node.schema, node.catalog, eventName, eventReadOnly, objectFilter, eventCreateRequestId);
      if (focusSearch) await nextTick(() => requestObjectBrowserSearchFocus(tabId));
      return;
    }
    const options = await getDatabaseOptions(node.connectionId);
    if (requestId !== undefined && !isCurrentNavigationRequest(requestId)) return;
    const database = resolveDefaultDatabase(connection, options);
    if (database) {
      const tabId = queryStore.openObjectBrowser(node.connectionId, database, undefined, undefined, eventName, eventReadOnly, objectFilter, eventCreateRequestId);
      if (focusSearch) await nextTick(() => requestObjectBrowserSearchFocus(tabId));
    } else {
      await toggle();
    }
  } catch (e: any) {
    if (requestId !== undefined && !isCurrentNavigationRequest(requestId)) return;
    toastConnectFailed(node.connectionId, e);
    openDriverStoreForInstallError(e?.message || String(e));
  }
}

function isSchemaIndexNode(node: TreeNode): boolean {
  return node.type === "index" && node.objectScope === "schema";
}

function canEditSchemaIndex(node: TreeNode): boolean {
  return !!node.connectionId && !!node.database && supportsSchemaIndexManagement(databaseTypeForNode(node)) && schemaIndexIsSameOwner(schemaIndexNodeIdentity(node)) && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId));
}

function openSchemaIndexInfo(node: TreeNode) {
  const target = schemaIndexNodeIdentity(node);
  if (!target || !node.connectionId || !node.database || !supportsSchemaIndexManagement(databaseTypeForNode(node))) return;
  queryStore.openObjectBrowser(node.connectionId, node.database, target.schema, node.catalog, undefined, false, "indexes", undefined, { view: target });
}

async function openSchemaIndexCreate() {
  const node = activeNode.value;
  if (node.type !== "group-database-indexes" || !node.connectionId || !node.database || !supportsSchemaIndexManagement(databaseTypeForNode(node)) || connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId))) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    queryStore.openObjectBrowser(node.connectionId, node.database, node.schema, node.catalog, undefined, false, "indexes", undefined, { create: true });
  } catch (error) {
    toast(translateBackendError(t, error), 5000);
  }
}

function requestSchemaIndexDelete(node: TreeNode): boolean {
  const target = schemaIndexNodeIdentity(node);
  if (!canEditSchemaIndex(node) || !target || !node.connectionId || !node.database) return false;
  queryStore.openTableStructure(node.connectionId, node.database, target.parentSchema, target.parentName, "indexes", { kind: "index", name: target.name, owner: target.schema, action: "delete" }, node.catalog, "table", true);
  return true;
}

function hasSchemaIndexBatchSelection(): boolean {
  const selected = selectedTreeNodesInVisibleOrder();
  return selected.length > 1 && selected.some((node) => node.id === activeNode.value.id) && selected.some(isSchemaIndexNode);
}

function explainIndividualIndexEditing() {
  toast(t("schemaIndex.editIndividually"), 4000);
}

// 每次"新建事件"菜单点击都会分配一个单调递增的请求号，保证同一个
// ObjectBrowser tab 被复用时也能重新进入 MySQL Event 的 CREATE 编辑器。
let mysqlEventCreateRequestSeq = 0;

function openMysqlEventCreateEditor() {
  void openObjectBrowser(false, "create");
}

async function openDatabaseBrowser() {
  const node = activeNode.value;
  if (node.type !== "connection" || !node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openDatabaseBrowser(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
    openDriverStoreForInstallError(e?.message || String(e));
  }
}

async function openProfileDatabaseWorkspace() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  const config = connectionStore.getConfig(node.connectionId);
  const workspace = driverProfileDatabaseWorkspace(config?.driver_profile);
  if (!workspace?.entryScopes.includes("database") || node.type !== "database" || !node.database) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    const target = workspace.resolveTarget?.(node.database, "database") ?? { database: node.database };
    queryStore.openDriverProfileWorkspace(node.connectionId, target.database, t(workspace.tabTitleKey), workspace.mode, workspace.tabScope, target.branch);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openProfileConnectionWorkspace() {
  const node = activeNode.value;
  if (node.type !== "connection" || !node.connectionId) return;
  const config = connectionStore.getConfig(node.connectionId);
  const workspace = driverProfileDatabaseWorkspace(config?.driver_profile);
  if (!workspace?.entryScopes.includes("connection")) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    const options = await getDatabaseOptions(node.connectionId);
    const database = resolveDefaultDatabase(config!, options);
    if (!database) return;
    const target = workspace.resolveTarget?.(database, "connection") ?? { database };
    queryStore.openDriverProfileWorkspace(node.connectionId, target.database, t(workspace.tabTitleKey), workspace.mode, workspace.tabScope, target.branch);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openUserAdmin() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openUserAdmin(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openXuguUserPermissions() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openXuguUserAdmin(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e?.message || String(e));
  }
}

async function openProcessList(node: TreeNode = activeNode.value) {
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openProcessList(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openSqlServerActivityTrace() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openSqlServerActivityTrace(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openSqlServerReplicaHealth() {
  const connection = connectionStore.getConfig(activeNode.value.connectionId || "");
  if (!connection || effectiveDatabaseTypeForConnection(connection) !== "sqlserver") return;
  try {
    await connectionStore.ensureConnected(connection.id);
    replicaHealthConnection.value = { id: connection.id, name: connection.name };
  } catch (error) {
    toastConnectFailed(connection.id, error);
  }
}

async function openServerDashboard(node: TreeNode = activeNode.value) {
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    const databaseType = effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId));
    if (databaseType === "nacos") {
      queryStore.openNacosDashboard(node.connectionId);
    } else if (databaseType === "solr") {
      queryStore.openSolrAdmin(node.connectionId);
    } else if (connectionSupportsXuguServerDashboard(connectionStore.getConfig(node.connectionId))) {
      queryStore.openXuguDashboard(node.connectionId);
    } else if (connectionSupportsPgServerDashboard(connectionStore.getConfig(node.connectionId))) {
      queryStore.openPostgresDashboard(node.connectionId);
    } else {
      queryStore.openMysqlDashboard(node.connectionId);
    }
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openDamengUsers() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openDamengUsers(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openDamengRoles() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openDamengRoles(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openDamengJobAdmin() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    queryStore.openDamengJobAdmin(node.connectionId);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
  }
}

async function openDatabaseJobAdmin(node: TreeNode = activeNode.value, create = false, requestId?: number) {
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    if (requestId !== undefined && !isCurrentNavigationRequest(requestId)) return;
    connectionStore.activeConnectionId = node.connectionId;
    const tabId = node.nativeJobPage ? queryStore.openDatabaseJobAdmin(node.connectionId, node.nativeJobSelection, { ...node.nativeJobPage, database: node.database || "" }) : queryStore.openDatabaseJobAdmin(node.connectionId);
    if (create && tabId) {
      const tab = queryStore.tabs.find((tab) => tab.id === tabId);
      if (tab) tab.nativeJobCreateRequest = (tab.nativeJobCreateRequest || 0) + 1;
    }
  } catch (error) {
    toast(t("connection.connectFailed", { message: appendConnectionErrorHints(connectionStore.getConfig(node.connectionId), translateBackendError(t, error), t) }), 5000);
  }
}

function scheduleOpenData(node: TreeNode) {
  emit("open-data", node, true, "default", openData);
}

function openDataImmediately(node: TreeNode = activeNode.value) {
  emit("open-data", node, false, "default", openData);
}

function openDataInNewTabImmediately(node: TreeNode = activeNode.value) {
  emit("open-data", node, false, "new-tab", (target, request) => openData(target, request, "new-tab"));
}

function shouldOpenQueryOnActivation(node: TreeNode): boolean {
  // The db-type gate matches the context menu's "New Query" entry, so
  // specialized workbench connections keep their dedicated surfaces.
  return shouldOpenQueryOnTreeNodeActivation(node, currentDatabaseType(), settingsStore.editorSettings.openQueryOnConnectionOpen);
}

async function newQuery(options: { reuseQueryTabByScope?: boolean } = {}) {
  const node = activeNode.value;
  if (!node.connectionId) return;
  // Activation opens the persistent default SQL file for this database;
  // the context-menu entry keeps creating a fresh tab per invocation.
  const openDefault = options.reuseQueryTabByScope === true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    if (hasTreeNodeDatabaseContext(node)) {
      if (node.type === "table" || node.type === "view" || node.type === "materialized_view") {
        const config = connectionStore.getConfig(node.connectionId);
        const dbType = config ? effectiveDatabaseTypeForConnection(config) : undefined;
        const identifierQuote = connectionStore.connectionIdentifierQuote(node.connectionId);
        const sql = buildTableSelectTemplate({
          databaseType: dbType,
          identifierQuote,
          catalog: node.catalog,
          database: node.database,
          schema: node.schema,
          includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
          defaultSchema: config?.default_schema,
          quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
          quoteFoldingDatabaseType: quoteFoldingDatabaseTypeForConnection(config),
          keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
          tableName: node.label,
          columns: [],
        });
        openSqlTemplateTab(node.connectionId, node.database, node.schema, node.catalog, sql);
        return;
      }
      if (openDefault) await queryStore.openDefaultQuery({ connectionId: node.connectionId, database: node.database, catalog: node.catalog });
      else queryStore.createTab(node.connectionId, node.database, undefined, "query", node.schema, undefined, node.catalog, { schemaQualifiesSql: true });
      return;
    }
    const connection = connectionStore.getConfig(node.connectionId);
    if (!connection) return;
    const databaseOptions = await getDatabaseOptions(node.connectionId);
    const database = resolveDefaultDatabase(connection, databaseOptions);
    if (openDefault) await queryStore.openDefaultQuery({ connectionId: node.connectionId, database });
    else queryStore.createTab(node.connectionId, database, undefined, "query", connection.default_schema);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
    openDriverStoreForInstallError(e?.message || String(e));
  }
}

// SQL template helpers have been extracted to @/lib/tableSqlTemplates.ts
// ---- Template actions ----

function openRedisInstanceInfo() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  const config = connectionStore.getConfig(node.connectionId);
  const dbName = config?.name || "Redis";
  queryStore.createTab(node.connectionId, "0", `${dbName} - ${t("contextMenu.instanceInfo")}`, "redis-dashboard");
}

async function loadTemplateContext(allowView = false, node: TreeNode = activeNode.value) {
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node)) return null;
  const isTableNode = node.type === "table";
  const isReadableObject = isTableNode || (allowView && (node.type === "view" || node.type === "materialized_view"));
  if (!isReadableObject) return null;

  await connectionStore.ensureConnected(node.connectionId);
  connectionStore.activeConnectionId = node.connectionId;
  const config = connectionStore.getConfig(node.connectionId);
  const dbType = config ? effectiveDatabaseTypeForConnection(config) : undefined;
  const tableSchema = node.schema || node.database;
  let columns: ColumnInfo[] = [];
  try {
    const querySchema = connectionObjectTreeQuerySchema(config, node.database, tableSchema);
    columns = await api.getColumns(node.connectionId, node.database, querySchema, node.label, node.catalog);
  } catch (e) {
    console.warn("[DBX][tableSqlTemplate:getColumns:error]", e);
  }

  let tableType = node.tableType;
  if (dbType === "tdengine") {
    try {
      const querySchema = connectionObjectTreeQuerySchema(config, node.database, tableSchema);
      const tables = await api.listTables(node.connectionId, node.database, querySchema, node.label, 200, undefined, undefined, node.catalog);
      const matched = tables.find((table) => table.name.toLowerCase() === node.label.toLowerCase());
      if (matched?.table_type) tableType = matched.table_type;
    } catch (e) {
      console.warn("[DBX][tableSqlTemplate:listTables:error]", e);
    }
  }

  const identifierQuote = connectionStore.connectionIdentifierQuote(node.connectionId);
  return { node, dbType, driverProfile: config?.driver_profile, identifierQuote, quoteFoldingDatabaseType: quoteFoldingDatabaseTypeForConnection(config), tableSchema, columns, tableType, defaultSchema: config?.default_schema };
}

type TableTemplateContext = NonNullable<Awaited<ReturnType<typeof loadTemplateContext>>>;
type SqlTemplateDestination = "editor" | "clipboard";

async function presentMultiTableSqlTemplate(targets: Array<TreeNode & { connectionId: string; database: string }>, buildSql: (context: TableTemplateContext) => string, allowView: boolean, titlePrefix: string, destination: SqlTemplateDestination) {
  const contexts = (await Promise.all(targets.map((target) => loadTemplateContext(allowView, target)))).filter((context): context is TableTemplateContext => context !== null);
  const parts = contexts.map((context) => buildSql(context));
  if (!parts.length) return;
  const sql = parts.length === 1 ? parts[0]! : joinExportedDdls(parts);
  const title = targets.length === 1 ? undefined : `${titlePrefix} - ${targets.map((target) => target.label).join(", ")}`;
  const tabTarget = targets.find((target) => target.id === activeNode.value.id) ?? targets[0]!;
  await presentSqlTemplate(tabTarget, sql, destination, title);
}

async function newColumnQuery(requestId: number) {
  const node = activeNode.value;
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node) || !node.tableName) return;
  const columnName = extractColumnNameFromTreeNode(node);
  if (!columnName) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    if (!isCurrentNavigationRequest(requestId)) return;
    const config = connectionStore.getConfig(node.connectionId);
    const sql = buildColumnSelectTemplate(
      {
        databaseType: effectiveDatabaseTypeForConnection(config),
        driverProfile: config?.driver_profile,
        identifierQuote: connectionStore.connectionIdentifierQuote(node.connectionId),
        catalog: node.catalog,
        database: node.database,
        schema: node.schema || node.database,
        defaultSchema: config?.default_schema,
        includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
        quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
        quoteFoldingDatabaseType: quoteFoldingDatabaseTypeForConnection(config),
        keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
        tableName: node.tableName,
      },
      columnName,
    );
    openSqlTemplateTab(node.connectionId, node.database, node.schema, node.catalog, sql);
  } catch (error) {
    toastConnectFailed(node.connectionId, error);
  }
}

function openSqlTemplateTab(connectionId: string, database: string, schema: string | undefined, catalog: string | undefined, sql: string, title?: string) {
  const tabId = queryStore.createTab(connectionId, database, title, "query", schema, undefined, catalog, { forceWordWrap: true, schemaQualifiesSql: true });
  queryStore.updateSql(tabId, sql);
}

async function presentSqlTemplate(target: TreeNode, sql: string, destination: SqlTemplateDestination, title?: string) {
  if (destination === "editor") {
    if (target.connectionId && target.database !== undefined) openSqlTemplateTab(target.connectionId, target.database, target.schema, target.catalog, sql, title);
    return;
  }
  if (!sql.trim()) return;
  try {
    await copyToClipboard(sql);
    toast(t("connection.copied"), 2000);
  } catch (error) {
    toast(t("grid.copyFailed", { message: translateBackendError(t, error) }), 5000);
  }
}

async function newSelectTemplate(destination: SqlTemplateDestination) {
  try {
    const targets = selectedDdlTargets().filter((target) => target.type === "table" || target.type === "view" || target.type === "materialized_view");
    if (targets.length > 1) {
      await presentMultiTableSqlTemplate(
        targets,
        (context) =>
          buildTableSelectTemplate({
            databaseType: context.dbType,
            driverProfile: context.driverProfile,
            identifierQuote: context.identifierQuote,
            catalog: context.node.catalog,
            database: context.node.database,
            schema: context.tableSchema,
            includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
            defaultSchema: context.defaultSchema,
            quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
            quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
            keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
            tableName: context.node.label,
            columns: context.columns,
          }),
        true,
        "SELECT",
        destination,
      );
      return;
    }
    const context = await loadTemplateContext(true);
    if (!context) return;
    const sql = buildTableSelectTemplate({
      databaseType: context.dbType,
      driverProfile: context.driverProfile,
      identifierQuote: context.identifierQuote,
      catalog: context.node.catalog,
      database: context.node.database,
      schema: context.tableSchema,
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      defaultSchema: context.defaultSchema,
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
      keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
      tableName: context.node.label,
      columns: context.columns,
    });
    await presentSqlTemplate(context.node, sql, destination);
  } catch (e: any) {
    toastConnectFailed(activeNode.value.connectionId, e);
  }
}

async function newInsertTemplate(destination: SqlTemplateDestination) {
  await runInsertTemplate(1, destination);
}

const insertTemplateRowsOpen = ref(false);
let insertTemplateRowsPrefetch: Promise<TableTemplateContext[] | null> | null = null;

async function loadInsertTemplateContexts(): Promise<TableTemplateContext[]> {
  const targets = selectedDdlTargets().filter((target) => target.type === "table");
  if (targets.length > 1) {
    const contexts = await Promise.all(targets.map((target) => loadTemplateContext(false, target)));
    return contexts.filter((context): context is TableTemplateContext => context !== null);
  }
  const context = await loadTemplateContext(false);
  return context ? [context] : [];
}

function openInsertTemplateRowsDialog() {
  insertTemplateRowsOpen.value = true;
  // Run the health check + getColumns roundtrips while the user picks a row
  // count, so confirming the dialog does not wait on them again.
  insertTemplateRowsPrefetch = loadInsertTemplateContexts().catch((e) => {
    console.warn("[DBX][tableSqlTemplate:prefetch:error]", e);
    return null;
  });
}

async function confirmInsertTemplateRows(count: number) {
  const prefetched = insertTemplateRowsPrefetch;
  insertTemplateRowsPrefetch = null;
  await runInsertTemplate(count, "editor", prefetched ? await prefetched : null);
}

function insertTemplateOptions(context: TableTemplateContext, rowCount: number) {
  return {
    databaseType: context.dbType,
    driverProfile: context.driverProfile,
    identifierQuote: context.identifierQuote,
    catalog: context.node.catalog,
    database: context.node.database,
    schema: context.tableSchema,
    includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
    defaultSchema: context.defaultSchema,
    quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
    quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
    keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
    tableName: context.node.label,
    columns: context.columns,
    tableType: context.tableType,
    rowCount,
  };
}

function warnInsertTemplatePkConflicts(contexts: TableTemplateContext[], rowCount: number) {
  const conflicts = contexts.flatMap((context) => insertTemplatePrimaryKeyConflicts(context.columns, rowCount));
  if (conflicts.length) {
    toast(t("contextMenu.insertRowsPkConflictWarning", { columns: conflicts.map((conflict) => conflict.column).join(", "), rows: rowCount }), 6000);
  }
}

async function runInsertTemplate(rowCount: number, destination: SqlTemplateDestination, prefetchedContexts?: TableTemplateContext[] | null) {
  try {
    const contexts = prefetchedContexts ?? (await loadInsertTemplateContexts());
    if (!contexts.length) return;
    warnInsertTemplatePkConflicts(contexts, rowCount);
    const parts = contexts.map((context) => buildTableInsertTemplate(insertTemplateOptions(context, rowCount)));
    const sql = parts.length === 1 ? parts[0]! : joinExportedDdls(parts);
    const tabTarget = contexts.find((context) => context.node.id === activeNode.value.id)?.node ?? contexts[0]!.node;
    const title = contexts.length === 1 ? undefined : `INSERT - ${contexts.map((context) => context.node.label).join(", ")}`;
    await presentSqlTemplate(tabTarget, sql, destination, title);
  } catch (e: any) {
    toastConnectFailed(activeNode.value.connectionId, e);
  }
}

async function newUpdateTemplate(destination: SqlTemplateDestination) {
  try {
    const targets = selectedDdlTargets().filter((target) => target.type === "table");
    if (targets.length > 1) {
      await presentMultiTableSqlTemplate(
        targets,
        (context) =>
          buildTableUpdateTemplate({
            databaseType: context.dbType,
            driverProfile: context.driverProfile,
            identifierQuote: context.identifierQuote,
            catalog: context.node.catalog,
            database: context.node.database,
            schema: context.tableSchema,
            includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
            defaultSchema: context.defaultSchema,
            quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
            quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
            keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
            tableName: context.node.label,
            columns: context.columns,
          }),
        false,
        "UPDATE",
        destination,
      );
      return;
    }
    const context = await loadTemplateContext(false);
    if (!context) return;
    const sql = buildTableUpdateTemplate({
      databaseType: context.dbType,
      driverProfile: context.driverProfile,
      identifierQuote: context.identifierQuote,
      catalog: context.node.catalog,
      database: context.node.database,
      schema: context.tableSchema,
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      defaultSchema: context.defaultSchema,
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
      keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
      tableName: context.node.label,
      columns: context.columns,
    });
    await presentSqlTemplate(context.node, sql, destination);
  } catch (e: any) {
    toastConnectFailed(activeNode.value.connectionId, e);
  }
}

async function newDeleteTemplate(destination: SqlTemplateDestination) {
  try {
    const targets = selectedDdlTargets().filter((target) => target.type === "table");
    if (targets.length > 1) {
      await presentMultiTableSqlTemplate(
        targets,
        (context) =>
          buildTableDeleteTemplate({
            databaseType: context.dbType,
            driverProfile: context.driverProfile,
            identifierQuote: context.identifierQuote,
            catalog: context.node.catalog,
            database: context.node.database,
            schema: context.tableSchema,
            includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
            defaultSchema: context.defaultSchema,
            quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
            quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
            keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
            tableName: context.node.label,
            columns: context.columns,
          }),
        false,
        "DELETE",
        destination,
      );
      return;
    }
    const context = await loadTemplateContext(false);
    if (!context) return;
    const sql = buildTableDeleteTemplate({
      databaseType: context.dbType,
      driverProfile: context.driverProfile,
      identifierQuote: context.identifierQuote,
      catalog: context.node.catalog,
      database: context.node.database,
      schema: context.tableSchema,
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      defaultSchema: context.defaultSchema,
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
      quoteFoldingDatabaseType: context.quoteFoldingDatabaseType,
      keywordCase: settingsStore.editorSettings.sqlFormatter.keywordCase,
      tableName: context.node.label,
      columns: context.columns,
    });
    await presentSqlTemplate(context.node, sql, destination);
  } catch (e: any) {
    toastConnectFailed(activeNode.value.connectionId, e);
  }
}

async function presentSidebarDdlTemplate(targets: Array<TreeNode & { connectionId: string; database: string }>, destination: SqlTemplateDestination = "editor") {
  const tabTarget = targets.find((target) => target.id === activeNode.value.id) ?? targets[0]!;
  const sql = await buildSidebarDdlTemplateSql(
    targets,
    async (target) => {
      await connectionStore.ensureConnected(target.connectionId);
      const schema = target.schema || target.database;
      if (target.type === "table") return api.getTableDisplayDdl(target.connectionId, target.database, schema, target.label, undefined, target.catalog);
      if (target.type === "materialized_view") return api.getTableDisplayDdl(target.connectionId, target.database, schema, target.label, "MATERIALIZED_VIEW", target.catalog);
      const result = await api.getObjectSource(target.connectionId, target.database, schema, target.label, "VIEW");
      return buildViewDdl({
        databaseType: databaseTypeForNode(target),
        identifierQuote: connectionStore.connectionIdentifierQuote?.(target.connectionId),
        schema: connectionTableSqlSchema(connectionStore.getConfig(target.connectionId), schema),
        name: target.label,
        source: result.source,
      });
    },
    async (ddl, target) => {
      const targetConfig = connectionStore.getConfig(target.connectionId);
      const formatDialect = sqlFormatDialectForDbType(databaseTypeForNode(target));
      // Kingbase compatibility modes fold identifiers like their mode dialect;
      // removing optional quotes must follow that folding (#17260).
      const quoteFoldingDialect = sqlFormatDialectForDbType(quoteFoldingDatabaseTypeForConnection(targetConfig) ?? databaseTypeForNode(target));
      const formatted = await formatSqlForDisplay(ddl, formatDialect, settingsStore.editorSettings.sqlFormatter);
      return formatSidebarDdlTemplateForDisplay(
        formatted,
        formatDialect,
        databaseTypeForNode(target),
        settingsStore.editorSettings.generateSqlIncludeDatabaseName,
        target.database,
        settingsStore.editorSettings.generateSqlQuoteIdentifiers,
        settingsStore.editorSettings,
        target.catalog,
        quoteFoldingDialect,
      );
    },
  );
  if (destination === "editor") connectionStore.activeConnectionId = tabTarget.connectionId;
  const title = `DDL - ${targets.map((target) => target.label).join(", ")}`;
  await presentSqlTemplate(tabTarget, sql, destination, title);
}

async function generateDdlTemplate(destination: SqlTemplateDestination) {
  if (currentDatabaseType() === "victoriametrics") return;
  const targets = selectedDdlTargets();
  if (!targets.length) return;
  try {
    await presentSidebarDdlTemplate(targets, destination);
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  }
}

function openStructurePeek() {
  const node = activeNode.value;
  if (!node) return;
  emit("peek-structure", node);
}

function selectedDdlTargets() {
  return resolveSidebarDdlTargets(activeNode.value, connectionStore.treeNodes, acceptedSelectionIds ?? connectionStore.selectedTreeNodeIds);
}

function generatedSqlMenuItems(isTable: boolean, destination: SqlTemplateDestination): ContextMenuItem[] {
  const items: ContextMenuItem[] = [{ label: "SELECT", action: () => newSelectTemplate(destination), icon: TerminalSquare }];
  if (isTable) {
    items.push({ label: "INSERT", action: () => newInsertTemplate(destination), icon: FilePlus });
    if (destination === "editor") items.push({ label: "INSERT (N)…", action: openInsertTemplateRowsDialog, icon: ListPlus });
    items.push({ label: "UPDATE", action: () => newUpdateTemplate(destination), icon: SquarePen }, { label: "DELETE", action: () => newDeleteTemplate(destination), icon: ListX });
  }
  items.push({ label: "DDL", action: () => generateDdlTemplate(destination), icon: FileCode });
  return items;
}

async function openDdl() {
  if (currentDatabaseType() === "victoriametrics") return;
  const targets = selectedDdlTargets();
  if (!targets.length) return;
  if (targets.length > 1) {
    try {
      await presentSidebarDdlTemplate(targets);
    } catch (e: any) {
      toast(e?.message || String(e), 5000);
    }
    return;
  }
  emit("open-ddl", targets[0]!);
}

const canViewDatabaseDdl = computed(() => {
  const node = activeNode.value;
  if (node.type !== "database" || !node.database || !node.connectionId) return false;
  return supportsShowCreateDatabase(connectionStore.getConfig(node.connectionId));
});

function openDatabaseDdl() {
  if (canViewDatabaseDdl.value) emit("open-database-ddl", activeNode.value);
}

async function openDdlForSelection(node: TreeNode, selectedNodeIds: readonly string[]): Promise<boolean> {
  if (node.type !== "table" && node.type !== "view" && node.type !== "materialized_view") return false;
  activateRuntimeNode(node);
  const dbType = node.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) : undefined;
  if (dbType === "victoriametrics") return false;
  const targets = resolveSidebarDdlTargets(node, connectionStore.treeNodes, selectedNodeIds);
  if (!targets.length) return false;
  if (targets.length > 1) {
    try {
      await presentSidebarDdlTemplate(targets);
    } catch (e: any) {
      toast(e?.message || String(e), 5000);
    }
    return true;
  }
  emit("open-ddl", targets[0]!);
  return true;
}

function openStructureEditorForSelection(node: TreeNode): boolean {
  activateRuntimeNode(node);
  if (!canOpenStructureEditor.value) return false;
  openStructureEditor();
  return true;
}

function selectedColumnNodes(node: TreeNode): Array<TreeNode & { connectionId: string; database: string; tableName: string }> {
  if (node.type !== "column" || !node.connectionId || !node.database || !node.tableName) return [];
  const selectedIds = acceptedSelectionIds ?? connectionStore.selectedTreeNodeIds;
  const selected = orderSelectedTreeNodes(visibleTreeNodes(), selectedIds).filter(
    (candidate): candidate is TreeNode & { connectionId: string; database: string; tableName: string } =>
      candidate.type === "column" &&
      (candidate.id === node.id || (candidate.connectionId === node.connectionId && candidate.database === node.database && (candidate.schema || "") === (node.schema || "") && (candidate.catalog || "") === (node.catalog || "") && candidate.tableName === node.tableName)),
  );
  return selected.length > 0 ? selected : [node as TreeNode & { connectionId: string; database: string; tableName: string }];
}

async function openColumnDdl() {
  const node = activeNode.value;
  const columnNodes = selectedColumnNodes(node);
  if (!columnNodes.length) return;
  const firstNode = columnNodes[0]!;
  const config = connectionStore.getConfig(firstNode.connectionId);
  const databaseType = effectiveDatabaseTypeForConnection(config);
  const columns = columnNodes.map((columnNode) => columnNode.meta as ColumnInfo | undefined);
  if (columns.some((column) => !column)) return;
  const drafts = createColumnDrafts(columns as ColumnInfo[], databaseType);
  if (!drafts.length || drafts.length !== columnNodes.length) return;
  for (const draft of drafts) {
    // Keep the original snapshot so MySQL generated-column expressions remain
    // available to the SQL builder. The internal id marks this request as an
    // ADD preview without changing the meaning of originalPosition.
    draft.id = `ddl-preview:${draft.id}`;
    draft.markedForDrop = false;
  }

  const tableSchema = connectionObjectTreeNodeSchema(config, firstNode.database, firstNode.schema);
  const options: BuildSingleColumnAlterSqlOptions[] = drafts.map((columnDraft) => ({
    databaseType,
    driverProfile: config?.driver_profile,
    schema: tableSchema,
    tableName: firstNode.tableName,
    column: columnDraft,
  }));
  const names = drafts.map((draft) => draft.name).join(", ");
  const tableLabel = `${firstNode.tableName}.${names}`;
  structurePreviewTitle.value = t("contextMenu.exportStructurePreviewTitle", { name: tableLabel });
  structurePreviewDefaultFileName.value = `${firstNode.tableName}.columns.sql`;
  structurePreviewDdlStorageType.value = undefined;
  structurePreviewError.value = "";
  structurePreviewSql.value = "";
  isLoadingStructurePreview.value = true;
  showStructurePreviewDialog.value = true;

  try {
    await connectionStore.ensureConnected(firstNode.connectionId);
    const identifierQuote =
      databaseType === "kingbase" ? ((await connectionStore.ensureConnectionIdentifierQuote?.(firstNode.connectionId, firstNode.database)) ?? connectionStore.connectionIdentifierQuote?.(firstNode.connectionId)) : connectionStore.connectionIdentifierQuote?.(firstNode.connectionId);
    const results = await Promise.all(
      options.map((option) =>
        api.buildSingleColumnAlterSql({
          ...option,
          ...(identifierQuote !== undefined ? { identifierQuote } : {}),
        }),
      ),
    );
    structurePreviewSql.value = joinExportedDdls(results.flatMap((result) => result.statements));
    const warnings = results.flatMap((result) => result.warnings);
    if (!structurePreviewSql.value) {
      structurePreviewError.value = warnings.join("\n") || t("customType.ddl.empty");
    } else if (warnings.length > 0) {
      toast(warnings.join("\n"), 5000);
    }
  } catch (error: any) {
    structurePreviewError.value = translateBackendError(t, error);
  } finally {
    isLoadingStructurePreview.value = false;
  }
}

async function openElasticsearchAlias(node: TreeNode, alias: string) {
  if (!node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    // Query the alias itself so Elasticsearch applies its filters and routing.
    const sql = `SELECT * FROM ${quoteTableIdentifier("elasticsearch", alias)}`;
    const tabId = queryStore.createTab(node.connectionId, node.database || "default", alias, "query", undefined, sql, undefined, { forceNew: true });
    await queryStore.executeTabSql(tabId, sql);
  } catch (error) {
    toast(t("contextMenu.tableOperationFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  }
}

function openElasticsearchIndexMetadata(kind: ElasticsearchIndexMetadataKind) {
  emit("open-elasticsearch-index-metadata", createSidebarActionTarget(activeNode.value), kind);
}

async function refresh() {
  const node = activeNode.value;
  if (node.type === "connection" && node.connectionId) {
    try {
      await connectionStore.refreshConnectionTreeNode(node);
    } catch (e: any) {
      if (isObjectCacheInvalidationError(e)) {
        toast(t("connection.objectCacheRefreshFailed", { message: translateBackendError(t, e) }), 5000);
        return;
      }
      toastConnectFailed(node.connectionId, e);
      openDriverStoreForInstallError(e?.message || String(e), node);
    }
    return;
  }
  try {
    if (node.type === "oracle-db-link" && node.connectionId) {
      await connectionStore.refreshOracleDatabaseLinks(node.connectionId, node.database || "", node.databaseLinkScope);
      return;
    }
    if (node.type === "native-job" && node.connectionId && node.nativeJobPage) {
      await connectionStore.refreshNativeJobTree(node.connectionId, node.database || "", node.nativeJobPage);
      return;
    }
    if (node.relationalNavigationSources) await connectionStore.loadRelationalNavigationGroup(node, true);
    else await connectionStore.refreshTreeNode(node);
  } catch (e: any) {
    toastConnectFailed(node.connectionId, e);
    openDriverStoreForInstallError(e?.message || String(e), node);
  }
}

async function copyName() {
  try {
    await copyToClipboard(formatSelectedTableNamesForClipboard());
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function copyDisplayPath() {
  const node = activeNode.value;
  const connectionName = node.connectionId ? connectionStore.getConfig(node.connectionId)?.name || "" : "";
  const path = copyDisplayPathForTreeNode(node, connectionName);
  if (!path) return;
  try {
    await copyToClipboard(path);
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function copyQualifiedName() {
  const active = activeNode.value;
  const selected = selectedTreeNodesInVisibleOrder();
  const targets = selected.some((node) => node.id === active.id) ? selected : [active];
  const connectionId = active.connectionId;
  if (!connectionId || targets.some((node) => node.connectionId !== connectionId)) {
    toast(t("contextMenu.copyQualifiedNameSameConnection"), 4000);
    return;
  }
  const options = sidebarTableCopyFormatOptions(active);
  const names = targets.map((node) => qualifiedNameForSidebarNode(node, options));
  const invalid = names.findIndex((name) => !name);
  if (invalid >= 0) {
    toast(t("contextMenu.copyQualifiedNameUnavailable", { name: targets[invalid]?.label ?? "" }), 4000);
    return;
  }
  try {
    await copyToClipboard(names.join("\n"));
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

function copyNameMenuItem(): ContextMenuItem {
  const node = activeNode.value;
  const connectionName = node.connectionId ? connectionStore.getConfig(node.connectionId)?.name || "" : "";
  const displayPath = copyDisplayPathForTreeNode(node, connectionName);
  const qualifiedName = qualifiedNameForSidebarNode(node, sidebarTableCopyFormatOptions(node));
  if (displayPath || qualifiedName) {
    return {
      sidebarActionId: "contextMenu.copyName",
      label: t("contextMenu.copyName"),
      icon: Copy,
      children: [
        { sidebarActionId: "contextMenu.name", label: t("contextMenu.name"), action: copyName, icon: Copy },
        ...(displayPath ? [{ sidebarActionId: "contextMenu.fullPath", label: t("contextMenu.fullPath"), action: copyDisplayPath, icon: Copy }] : []),
        ...(qualifiedName ? [{ sidebarActionId: "contextMenu.copyQualifiedName", label: t("contextMenu.copyQualifiedName"), action: copyQualifiedName, icon: Copy }] : []),
      ],
    };
  }
  return { sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value };
}

function selectedConnectionCopyTargets(): TreeNode[] {
  // Multi-select parity with delete/move/duplicate: all selected rows must be connections.
  return selectedConnectionClipboardTargets(activeNode.value, selectedTreeNodesInVisibleOrder());
}

function connectionGroupNamePath(connectionId: string): string[] {
  return connectionStore.connectionGroupPaths.get(connectionId) ?? [];
}

function connectionFullPathText(node: TreeNode): string {
  // Sidebar path convention is " / " (AppSidebar group titles, connectionGroupOptions).
  const connectionId = node.connectionId;
  const name = (connectionId ? connectionStore.getConfig(connectionId)?.name?.trim() : "") || copyNameForTreeNode(node);
  return connectionId ? [...connectionGroupNamePath(connectionId), name].join(" / ") : name;
}

async function copyConnectionFullPath() {
  const targets = selectedConnectionCopyTargets();
  const nodes: TreeNode[] = targets.length > 0 ? targets : [activeNode.value];
  try {
    await copyToClipboard(nodes.map(connectionFullPathText).join("\n"));
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function copyConnectionId() {
  const targets = selectedConnectionCopyTargets();
  const nodes: TreeNode[] = targets.length > 0 ? targets : [activeNode.value];
  const ids = nodes.map((node) => node.connectionId).filter((id): id is string => !!id);
  if (ids.length === 0) return;
  try {
    await copyToClipboard(ids.join("\n"));
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

/** Connection rows copy an unambiguous identifier: name, group path + name, or the MCP connection id. */
function connectionCopyNameMenuItem(): ContextMenuItem {
  const node = activeNode.value;
  if (!node.connectionId) return { sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value };
  const targets = selectedConnectionCopyTargets();
  const candidates: TreeNode[] = targets.length > 0 ? targets : [node];
  const grouped = candidates.some((target) => !!target.connectionId && connectionGroupNamePath(target.connectionId).length > 0);
  return {
    sidebarActionId: "contextMenu.copyName",
    label: t("contextMenu.copyName"),
    icon: Copy,
    children: [
      // The parent is a submenu trigger, so the Mod+C hint must live on the real copy entry.
      { sidebarActionId: "contextMenu.name", label: t("contextMenu.name"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value },
      ...(grouped ? [{ sidebarActionId: "contextMenu.fullPath", label: t("contextMenu.fullPath"), action: copyConnectionFullPath, icon: Copy }] : []),
      { sidebarActionId: "contextMenu.copyConnectionId", label: t("contextMenu.copyConnectionId"), action: copyConnectionId, icon: Copy },
    ],
  };
}

const CONNECTION_URL_COPY_LABEL_KEYS: Record<ConnectionUrlCopyFormat, string> = {
  url: "contextMenu.copyConnectionUrl",
  urlWithPassword: "contextMenu.copyConnectionUrlWithPassword",
  jdbcUrl: "contextMenu.copyJdbcUrl",
  jdbcUrlWithCredentials: "contextMenu.copyJdbcUrlWithCredentials",
  hostPort: "contextMenu.copyHostPort",
  dsn: "contextMenu.copyDsn",
  dsnWithPassword: "contextMenu.copyDsnWithPassword",
  psqlCommand: "contextMenu.copyPsqlCommand",
  password: "contextMenu.copyPasswordText",
};

/**
 * "Copy Connection Info" submenu for connection/database nodes: standard URL,
 * JDBC URL, host:port, libpq DSN and psql command, trimmed to what the
 * connection's dialect actually supports. The primary entries never embed the
 * stored password; password-inclusive entries say so in their label and are
 * gated behind a confirmation dialog. `databaseOverride` lets a database node
 * copy the URL for that specific database instead of the default one.
 */
function connectionUrlCopyMenuItem(databaseOverride?: string): ContextMenuItem | null {
  const node = activeNode.value;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  if (!config) return null;
  const formats = connectionUrlCopyFormats(config).filter((format) => passwordViewerEnabled.value || !CONNECTION_URL_COPY_WITH_PASSWORD_FORMATS.has(format));
  if (formats.length === 0) return null;
  return {
    sidebarActionId: "contextMenu.copyConnectionInfo",
    label: t("contextMenu.copyConnectionInfo"),
    icon: Link2,
    children: formats.map((format) => ({
      label: t(CONNECTION_URL_COPY_LABEL_KEYS[format]),
      action: () => copyConnectionUrlFormat(config, format, databaseOverride),
    })),
  };
}

const showCopyConnectionSecretConfirm = shallowRef(false);
let pendingConnectionSecretCopy: { config: ConnectionConfig; format: ConnectionUrlCopyFormat; databaseOverride?: string } | null = null;

function copyConnectionUrlFormat(config: ConnectionConfig, format: ConnectionUrlCopyFormat, databaseOverride?: string) {
  if (CONNECTION_URL_COPY_WITH_PASSWORD_FORMATS.has(format)) {
    pendingConnectionSecretCopy = { config, format, databaseOverride };
    showCopyConnectionSecretConfirm.value = true;
    return;
  }
  return performConnectionUrlCopy(config, format, databaseOverride);
}

async function performConnectionUrlCopy(config: ConnectionConfig, format: ConnectionUrlCopyFormat, databaseOverride?: string) {
  const text = buildConnectionUrlCopy(config, format, { database: databaseOverride });
  if (!text) return;
  try {
    await copyToClipboard(text);
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function copyCustomTypeDdl() {
  const node = createSidebarActionTarget(activeNode.value);
  if (!node.connectionId || !node.database) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const details = await api.getCustomTypeDetails(node.connectionId, node.database, node.schema || node.database, node.objectName || node.label);
    const sql = details.ddl?.sql?.trim();
    if (!sql) {
      toast(t("customType.ddl.empty"), 3000);
      return;
    }
    if (!details.ddl?.complete) {
      toast(t("customType.ddl.incomplete"), 5000);
      return;
    }
    await copyToClipboard(sql);
    toast(t("contextMenu.ddlCopied"), 2000);
  } catch (error: any) {
    toast(t("grid.copyFailed", { message: translateBackendError(t, error) }), 5000);
  }
}

async function copySelectedNames() {
  const selectedNodes = selectedTreeNodesInVisibleOrder();
  const nodes = selectedNodes.length > 1 && selectedNodes.some((node) => node.id === activeNode.value.id) ? selectedNodes : [activeNode.value];
  const connectionTargets = selectedConnectionClipboardTargets(activeNode.value, nodes);
  if (connectionTargets.length > 0) {
    const copiedCount = connectionStore.copyConnectionsToTreeClipboard(connectionTargets.map((node) => node.connectionId));
    if (copiedCount > 0) {
      try {
        await copyToClipboard(connectionTargets.map(copyNameForTreeNode).join("\n"));
      } catch {
        /* system clipboard copy is best-effort */
      }
      toast(t("connection.copied"), 2000);
    }
    return;
  }
  const savedSqlFileIds = savedSqlClipboardFileIds(nodes);
  if (savedSqlFileIds.length > 0) {
    markFileClipboardCopyHandled();
    connectionStore.treeClipboard = { kind: "saved-sql-copy", fileIds: savedSqlFileIds };
    let copiedCount = 0;
    try {
      const files = (await Promise.all(savedSqlFileIds.map((id) => savedSqlStore.ensureFileContent(id)))).filter((file): file is NonNullable<typeof file> => Boolean(file));
      if (files.length === 0) return;
      copiedCount = files.length;
      await copySavedSqlFilesToSystemClipboard(files.map((file) => ({ fileName: file.name, sql: file.sql })));
    } catch (error) {
      toast(t("grid.copyFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
      return;
    }
    toast(t("savedSql.copied", { count: copiedCount }), 2000);
    return;
  }
  updateTreeClipboardForNodes(nodes);
  try {
    await copyToClipboard(formatSelectedTableNamesForClipboard(selectedNodes));
    toast(t("connection.copied"), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

function updateTreeClipboardForNodes(nodes: TreeNode[]) {
  const tableNodes = nodes.filter((node): node is DuplicateStructureSource => node.type === "table" && !!node.connectionId && !!node.database && typeof node.label === "string");
  if (tableNodes.length === 0) {
    connectionStore.treeClipboard = null;
    return;
  }
  if (tableNodes.some((node) => databaseTypeForNode(node) === "victoriametrics")) {
    connectionStore.treeClipboard = null;
    return;
  }
  connectionStore.treeClipboard = {
    kind: "table-copy",
    tables: tableNodes.map((node) => ({
      connectionId: node.connectionId,
      database: node.database,
      schema: normalizeTreeClipboardSchema(node.connectionId, node.database, node.schema),
      tableName: node.label,
      tableComment: node.comment,
    })),
  };
}

// --- Table Management Operations ---
const pasteTableDataCopySupported = computed(() => supportsWholeRowTableDataCopy(currentDatabaseType()));

// --- Extension Management ---
function openInstallExtensionDialog(node: TreeNode) {
  emit("open-install-extension", node);
}

// --- Procedure / Function Management ---
function dropObjectSqlOptions(): DropObjectSqlOptions | null {
  return dropObjectSqlOptionsForNode(activeNode.value);
}

function dropObjectSqlOptionsForNode(node: TreeNode): DropObjectSqlOptions | null {
  if (node.type !== "view" && node.type !== "materialized_view" && node.type !== "procedure" && node.type !== "function" && node.type !== "event" && node.type !== "sequence") return null;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  return {
    databaseType: tableStructureDatabaseTypeForNode(node),
    objectType: node.type === "view" ? "VIEW" : node.type === "materialized_view" ? "MATERIALIZED_VIEW" : node.type === "procedure" ? "PROCEDURE" : node.type === "function" ? "FUNCTION" : node.type === "sequence" ? "SEQUENCE" : "EVENT",
    schema: connectionTableSqlSchema(config, node.schema),
    name: node.objectName || node.label,
    signature: node.signature,
    // Cloud Spanner's dialect decides the quote; the static per-type mapping cannot.
    identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
  };
}

function tableChildDropObjectType(type: TreeNodeType): TableChildObjectType | null {
  if (type === "column") return "COLUMN";
  if (type === "index") return "INDEX";
  if (type === "fkey") return "FOREIGN_KEY";
  if (type === "trigger") return "TRIGGER";
  return null;
}

function tableChildDropObjectName(node: TreeNode): string {
  if (node.type === "column") return node.meta && "name" in node.meta ? node.meta.name : node.label.replace(/\s+\(.+\)$/, "");
  if (node.type === "index") return node.meta && "name" in node.meta ? node.meta.name : node.label.replace(/\s+\(.+\)$/, "");
  if (node.type === "fkey") return node.meta && "name" in node.meta ? node.meta.name : node.label;
  if (node.type === "trigger") return node.meta && "name" in node.meta ? node.meta.name : node.label.replace(/\s+\(.+\)$/, "");
  return node.label;
}

function dropTableChildObjectSqlOptions(): DropTableChildObjectSqlOptions | null {
  return dropTableChildObjectSqlOptionsForNode(activeNode.value);
}

function dropTableChildObjectSqlOptionsForNode(node: TreeNode): DropTableChildObjectSqlOptions | null {
  // Schema indexes must use the structure editor's preflight and readback.
  if (isSchemaIndexNode(node)) return null;
  const objectType = tableChildDropObjectType(node.type);
  if (!objectType || !node.tableName) return null;
  const name = tableChildDropObjectName(node).trim();
  if (!name) return null;
  return {
    databaseType: databaseTypeForNode(node),
    objectType,
    schema: node.schema,
    tableName: node.tableName,
    name,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
  };
}

const canDropTableChildObject = computed(() => {
  return canDropTableChildObjectNode(activeNode.value);
});

function canDropTableChildObjectNode(node: TreeNode): boolean {
  const options = dropTableChildObjectSqlOptionsForNode(node);
  if (!options) return false;
  const capabilities = getTableStructureCapabilities(options.databaseType);
  if (options.objectType === "COLUMN") return capabilities.dropColumn;
  if (options.objectType === "INDEX") return capabilities.dropIndex;
  return true;
}

function dropObjectMenuLabel(): string {
  if (activeNode.value.type === "view") return t("contextMenu.dropView");
  if (activeNode.value.type === "materialized_view") return t("contextMenu.dropView");
  if (activeNode.value.type === "procedure") return t("contextMenu.dropProcedure");
  if (activeNode.value.type === "function") return t("contextMenu.dropFunction");
  if (activeNode.value.type === "event") return t("contextMenu.dropObject");
  return t("contextMenu.dropObject");
}

function dropObjectConfirmTitle(): string {
  if (activeNode.value.type === "view") return t("contextMenu.confirmDropViewTitle");
  if (activeNode.value.type === "materialized_view") return t("contextMenu.confirmDropViewTitle");
  if (activeNode.value.type === "procedure") return t("contextMenu.confirmDropProcedureTitle");
  if (activeNode.value.type === "function") return t("contextMenu.confirmDropFunctionTitle");
  return t("contextMenu.confirmDropObjectTitle");
}

function dropObjectConfirmMessage(): string {
  if (activeNode.value.type === "view") return t("contextMenu.confirmDropViewMessage", { name: activeNode.value.label });
  if (activeNode.value.type === "materialized_view") return t("contextMenu.confirmDropViewMessage", { name: activeNode.value.label });
  if (activeNode.value.type === "procedure") return t("contextMenu.confirmDropProcedureMessage", { name: activeNode.value.label });
  if (activeNode.value.type === "function") return t("contextMenu.confirmDropFunctionMessage", { name: activeNode.value.label });
  return t("contextMenu.confirmDropObjectMessage", { name: activeNode.value.label });
}

function dropTableChildObjectMenuLabel(): string {
  if (activeNode.value.type === "column") return t("contextMenu.dropColumn");
  if (activeNode.value.type === "index") return t("contextMenu.dropIndex");
  if (activeNode.value.type === "fkey") return t("contextMenu.dropForeignKey");
  if (activeNode.value.type === "trigger") return t("contextMenu.dropTrigger");
  return t("contextMenu.dropObject");
}

function dropTableChildObjectConfirmTitle(): string {
  if (activeNode.value.type === "column") return t("contextMenu.confirmDropColumnTitle");
  if (activeNode.value.type === "index") return t("contextMenu.confirmDropIndexTitle");
  if (activeNode.value.type === "fkey") return t("contextMenu.confirmDropForeignKeyTitle");
  if (activeNode.value.type === "trigger") return t("contextMenu.confirmDropTriggerTitle");
  return t("contextMenu.confirmDropObjectTitle");
}

function dropTableChildObjectConfirmMessage(): string {
  return t("contextMenu.confirmDropTableChildObjectMessage", {
    name: tableChildDropObjectName(activeNode.value),
    table: activeNode.value.tableName || "",
  });
}

async function refreshDropObjectPreviewSql() {
  const options = dropObjectSqlOptions();
  dropObjectPreviewSql.value = "";
  dropObjectPreviewSql.value = options ? await buildDropObjectSql(options).catch(() => "") : "";
}

async function refreshDropTableChildObjectPreviewSql() {
  const options = dropTableChildObjectSqlOptions();
  dropTableChildObjectPreviewSql.value = "";
  dropTableChildObjectPreviewSql.value = options ? await buildDropTableChildObjectSql(options).catch(() => "") : "";
}

function canOpenPostgresSequenceProperties(node: TreeNode): boolean {
  return node.type === "sequence" && node.postgresSequenceExactIdentity === true && !!node.objectName && !!node.connectionId && !!node.database && !!node.schema && connectionStore.getConfig(node.connectionId)?.db_type === "postgres";
}

function canOpenSundbSequence(node: TreeNode) {
  return node.type === "sequence" && hasNodeDatabaseContext(node) && !!node.schema && !!node.objectName && connectionStore.getConfig(node.connectionId)?.db_type === "sundb";
}

function openObjectFromRow(requestId: number) {
  const node = activeNode.value;
  if (canOpenSundbSequence(node)) {
    emit("open-sundb-sequence", createSidebarActionTarget(node));
    return;
  }
  if (canOpenPostgresSequenceProperties(node)) {
    emit("open-postgres-sequence", createSidebarActionTarget(node), () => {
      if (isCurrentNavigationRequest(requestId) && activeNode.value.id === node.id) openObjectSourceDialog(false);
    });
    return;
  }
  openObjectSourceDialog(false);
}

function openObjectSourceDialog(initialEditing: boolean, viewPackageBody = false, dependencyNode?: TreeNode) {
  const node = dependencyNode || activeNode.value;
  const initialSection = dependencyNode ? "dependencies" : undefined;
  // JOB has native catalog identity, not GET_DDL source. Keep Xugu's existing source path.
  if (node.type === "job" && node.connectionId && nativeJobAdminSupported(connectionStore.getConfig(node.connectionId))) {
    if (currentDatabaseType() === "dameng") queryStore.openDamengJobAdmin(node.connectionId);
    else if (node.schema) queryStore.openDatabaseJobAdmin(node.connectionId, { kind: "scheduler", owner: node.schema, name: node.objectName || node.label }, { database: node.database || "", schema: node.schema, kind: "scheduler" });
    return;
  }
  if (!hasNodeDatabaseContext(node)) return;
  if (viewPackageBody && (node.type !== "package" || node.xuguPackageBodyAvailable !== true || currentDatabaseType() !== "xugu")) return;
  const sourceNode: TreeNode = viewPackageBody ? { ...node, type: "package-body" } : node;
  // TYPE/TYPE_BODY source is available for Oracle-family databases and Xugu;
  // PostgreSQL-family connections list user-defined types without a getter.
  if ((sourceNode.type === "type" || sourceNode.type === "type-body") && !supportsTypeObjectSource(currentDatabaseType())) return;
  const connectionId = node.connectionId;
  const database = node.database;
  const sourceTarget = objectSourceTargetForTreeNode(sourceNode);
  if (!sourceTarget) return;
  const schema = sourceTarget.schema || database;
  // 包成员打开的是整个包体，标题就该是那个包：成员名放进标题的话，复用同一个
  // tab 打开第二个成员时标题还停在第一个成员上，反而指错了内容。
  const focusMember = packageMemberFocusForTreeNode(sourceNode);
  const title = `Source - ${focusMember ? sourceTarget.name : node.label}`;
  // issue #9035：两个分支都不再 await 连接与取源。先把容器挂出来（源码 tab /
  // 源码弹窗），ensureConnected 与 getObjectSource 都发生在已挂载的 UI 之内，
  // 加载中有状态、失败就地重试，而不是点击后一段时间毫无反应。
  if (settingsStore.editorSettings.routineSourceOpenMode === "query-tab") {
    queryStore.openObjectSourceTabPending({
      connectionId,
      database,
      title,
      schema,
      catalog: node.catalog,
      initialEditing,
      initialSection,
      request: { name: sourceTarget.name, objectType: sourceTarget.objectType, signature: sourceTarget.signature },
      ...(focusMember ? { focusMember } : {}),
    });
    return;
  }
  emit("open-object-source", sourceNode, initialEditing, initialSection);
}

let routineOpen: object | undefined;
async function openProcedureExecution() {
  const node = activeNode.value;
  if (!["procedure", "function"].includes(node.type) || !hasNodeDatabaseContext(node)) return;
  const opening = {};
  routineOpen = opening;
  const current = () => routineOpen === opening && activeNode.value === node;
  const target = {
    connectionId: node.connectionId,
    database: node.database,
    schema: node.schema,
    objectType: node.type === "procedure" ? "PROCEDURE" : "FUNCTION",
    objectName: node.objectName || node.label,
    packageName: node.parentType === "package" ? node.parentName : undefined,
  };
  if ((currentDatabaseType() === "oracle" || currentDatabaseType() === "oceanbase-oracle") && (connectionStore.getConfig(target.connectionId)?.driver_profile ?? "").trim().toLowerCase() !== "oci") {
    try {
      const supported = await api.plRoutineSupports(target.connectionId, target.database);
      if (!current()) return;
      if (supported) {
        queryStore.openRoutineExecution(target);
        return;
      }
    } catch (error) {
      if (current()) toast(String(error));
      return;
    }
  }
  if (node.parentType === "package") {
    const qualifiedName = [target.schema, target.packageName, target.objectName].filter(Boolean).join(".");
    toast(`${t("common.unsupported")} (${qualifiedName})`);
    return;
  }
  if (node.type !== "procedure") {
    toast(t("routineExecution.signatureUnavailable"));
    return;
  }
  emit("open-procedure", node);
}

async function openDatabaseObjectDependencies() {
  const node = activeNode.value;
  const provider = databaseDependencyProviderFor(currentDatabaseType());
  if (!provider || !node.connectionId || !node.database || !provider.supports(node)) return;
  if (currentDatabaseType() === "oracle" || currentDatabaseType() === "oceanbase-oracle" || (currentDatabaseType() === "dameng" && node.type === "trigger")) {
    const target = oracleTarget(node);
    if (!target) return;
    const connection = connectionStore.getConfig(node.connectionId);
    const propertyDatabase = connection && node.schema && connectionUsesVisibleSchemaFilter(connection) ? connection.database || node.database : node.database;
    if (target.type === "TABLE" || target.type === "VIEW" || target.type === "MATERIALIZED_VIEW") {
      queryStore.openObjectProperties({ connectionId: node.connectionId, database: propertyDatabase, catalog: node.catalog, schema: target.schema, name: target.name, objectType: target.type, initialTab: "relations" });
      return;
    }
    // TYPE lifecycle belongs to its dedicated integration; do not bypass its source guard.
    if (target.type === "TYPE" || target.type === "TYPE_BODY") return;
    if (target.type === "INDEX") {
      if (node.parentName && node.parentSchema)
        queryStore.openObjectProperties({ connectionId: node.connectionId, database: propertyDatabase, catalog: node.catalog, schema: node.parentSchema, name: node.parentName, objectType: "TABLE", initialTab: "relations", focusObject: { owner: target.schema, name: target.name, type: "INDEX" } });
      return;
    }
    openObjectSourceDialog(false, false, { ...node, type: target.type.toLowerCase() as "procedure" | "function" | "package" | "trigger", schema: target.schema, objectName: target.name, label: target.name, parentType: undefined, parentName: undefined, parentSchema: undefined });
    return;
  }
  const sql = provider.buildQuery(node);
  if (!sql) return;

  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    const target = provider.targetLabel?.(node);
    const objectName = target ? `${target.packageScope ? `${t("common.package")} ` : ""}${target.name}` : node.objectName || node.label;
    const tabId = queryStore.createTab(node.connectionId, node.database, `${t("contextMenu.viewDependencies")} - ${objectName}`, "query", node.schema, undefined, node.catalog, { forceNew: true });
    queryStore.updateSql(tabId, sql);
    await queryStore.executeTabSql(tabId, sql);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function openPostgresRowLevelSecurity(node: TreeNode) {
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node) || (node.type === "schema" && !node.schema)) return;
  // An escape string keeps schema names containing backslashes safe with either
  // setting of standard_conforming_strings.
  const schemaFilter = node.type === "schema" && node.schema ? `\n  AND n.nspname = E'${node.schema.replaceAll("\\", "\\\\").replaceAll("'", "''")}'` : "";
  const sql = `SELECT n.nspname AS schema_name, c.relname AS table_name,
       c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
       p.policyname AS policy_name, p.permissive, p.roles, p.cmd AS command,
       p.qual AS using_expression, p.with_check AS check_expression
FROM pg_catalog.pg_class AS c
JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_policies AS p ON p.schemaname = n.nspname AND p.tablename = c.relname
WHERE (c.relrowsecurity OR c.relforcerowsecurity OR p.policyname IS NOT NULL)${schemaFilter}
ORDER BY n.nspname, c.relname, p.policyname;`;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    connectionStore.activeConnectionId = node.connectionId;
    const title = `${t("contextMenu.viewPostgresRowLevelSecurity")} - ${node.label}`;
    const tabId = queryStore.createTab(node.connectionId, node.database, title, "query", node.schema, sql, node.catalog, { forceNew: true });
    await queryStore.executeTabSql(tabId, sql);
  } catch (error) {
    toast(t("contextMenu.tableOperationFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
  }
}

async function compileXuguObject() {
  const node = activeNode.value;
  if (currentDatabaseType() !== "xugu" || !node.connectionId || !node.database) return;
  const sql = buildXuguCompileSql({ objectType: node.type, schema: node.schema, name: node.objectName || node.label });
  if (!sql) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    if (!executed) return;
    toast(t("contextMenu.compileObjectSuccess", { name: node.label }), 3000);
    await connectionStore.refreshTreeNode(node);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function compileDamengView() {
  const node = activeNode.value;
  if (currentDatabaseType() !== "dameng" || node.type !== "view" || !node.connectionId || !node.database) return;
  const sql = buildDamengCompileViewSql({ schema: node.schema, name: node.objectName || node.label });
  if (!sql) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    if (!executed) return;
    toast(t("contextMenu.compileObjectSuccess", { name: node.label }), 3000);
    await connectionStore.refreshObjectListTreeNode(node.connectionId, node.database, node.schema);
    window.dispatchEvent(
      new CustomEvent("dbx-refresh-object-browser", {
        detail: {
          connectionId: node.connectionId,
          database: node.database,
          schema: node.schema,
          catalog: node.catalog,
        },
      }),
    );
  } catch (e: any) {
    compileErrorTitle.value = t("contextMenu.compileObjectFailedTitle");
    compileErrorMessage.value = t("contextMenu.compileObjectFailedMessage", { name: node.label, message: e?.message || String(e) });
    claimTreeItemDialogOwnership();
    routeTreeItemDialogController();
    showCompileErrorDialog.value = true;
  }
}

async function executeXuguSchedulerJobAction(action: XuguSchedulerJobAction) {
  const node = activeNode.value;
  if (currentDatabaseType() !== "xugu" || node.type !== "job" || !node.connectionId || !node.database) return;
  const sql = buildXuguSchedulerJobSql(action, node.objectName || node.label);
  if (!sql) return;
  if (action === "drop" && !window.confirm(t("xuguSchedulerJob.confirmDrop", { name: node.label }))) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    if (!executed) return;
    toast(t("xuguSchedulerJob.actionSuccess", { action: t(`xuguSchedulerJob.${action}`), name: node.label }), 3000);
    // A job belongs to the synthetic scheduler-job group. `refreshTreeNode`
    // already walks a child back to that group, so this refreshes the list
    // after a destructive action without retaining a stale job node.
    await connectionStore.refreshTreeNode(node);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

function findTreeNodeById(nodes: readonly TreeNode[], id: string): TreeNode | null {
  for (const item of nodes) {
    if (item.id === id) return item;
    if (item.children?.length) {
      const found = findTreeNodeById(item.children, id);
      if (found) return found;
    }
  }
  return null;
}

async function toggleTriggerState(node: TreeNode, enabled: boolean) {
  if (exactOracleTriggerNodeMetadata(node)) {
    await runExactTriggerNodeAction(node, enabled ? "enable" : "disable");
    return;
  }
  if (!node.connectionId || !node.database) return;
  const databaseType = databaseTypeForNode(node);
  const triggerName = node.meta && "name" in node.meta ? (node.meta as TriggerInfo).name : node.objectName || node.label.replace(/\s+\(.+\)$/, "");
  if (!triggerName) return;

  const sql = buildTriggerToggleSql({
    databaseType,
    schema: node.schema,
    tableName: node.tableName,
    triggerName,
    enabled,
  });
  if (!sql) return;

  try {
    await connectionStore.ensureConnected(node.connectionId);
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    if (!executed) return;
    const updatedMeta: TriggerInfo = {
      // The fallback must satisfy TriggerInfo; the spread ternary's narrower
      // arm is what tripped vue-tsc (TS2322) in CI.
      ...(node.meta && typeof node.meta === "object" ? (node.meta as TriggerInfo) : { name: triggerName, event: "", timing: "" }),
      enabled,
    };
    // `node` may be a frozen action-target copy (createSidebarActionTarget);
    // assigning to it throws in strict mode, and the live node below is the
    // only assignment that matters.
    const liveNode = findSidebarActionTarget(connectionStore.treeNodes, createSidebarActionTarget(node)) ?? findTreeNodeById(connectionStore.treeNodes, node.id);
    if (liveNode) {
      liveNode.meta = updatedMeta;
    }
    toast(t(enabled ? "contextMenu.enableTriggerSuccess" : "contextMenu.disableTriggerSuccess", { name: triggerName }), 3000);
    await connectionStore.refreshTreeNode(node);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

const triggerActionBusy = new Set<string>();
const triggerActionHostActive = ref(true);
const triggerActionFeedback = shallowRef<{ node: TreeNode; plan: OracleTriggerPlan; message: string }>();
const triggerRecoveryBusy = ref(false);
const hasTriggerActionFeedback = computed(() => !!triggerActionFeedback.value && sidebarTreeDialogOwner.value === treeItemDialogOwner && compileErrorMessage.value === triggerActionFeedback.value.message);
watch(showCompileErrorDialog, (open) => {
  if (!open) triggerActionFeedback.value = undefined;
});

function removeVerifiedTriggerNode(node: TreeNode, plan: OracleTriggerPlan) {
  const live = findSidebarActionTarget(visibleTreeNodes(), createSidebarActionTarget(node));
  if (!live || exactOracleTriggerNodeMetadata(live)?.objectId !== plan.before.metadata.objectId) return;
  closeDroppedTableObjectTabsForNode(live);
  connectionStore.removeTreeNode(live.id);
  sidebarTreeContext?.removeVerifiedTriggerNode?.(live);
  releaseActiveNodeReference([live.id]);
}

async function refreshTriggerActionFeedback() {
  const feedback = triggerActionFeedback.value;
  if (!feedback || !hasTriggerActionFeedback.value || triggerRecoveryBusy.value) return;
  const current = () => triggerActionHostActive.value && showCompileErrorDialog.value && triggerActionFeedback.value === feedback && hasTriggerActionFeedback.value;
  triggerRecoveryBusy.value = true;
  try {
    let detail: string;
    if (feedback.plan.action === "delete") {
      await verifyOracleTriggerDeletion(feedback.plan.target, feedback.plan);
      if (!current()) return;
      removeVerifiedTriggerNode(feedback.node, feedback.plan);
      detail = t("processList.oracleInvalidObjects.batchStatus.deleted");
    } else {
      const snapshot = await readOracleTriggerSnapshot(feedback.plan.target);
      if (!current()) return;
      if (!snapshot.exists || snapshot.metadata.objectId !== feedback.plan.before.metadata.objectId) throw new Error(t("oracleTrigger.reloadBaseline"));
      const live = findSidebarActionTarget(visibleTreeNodes(), createSidebarActionTarget(feedback.node));
      const trigger = snapshot.raw.trigger;
      if (live && trigger && exactOracleTriggerNodeMetadata(live)?.objectId === feedback.plan.before.metadata.objectId) live.meta = trigger;
      detail = `${t("eventTrigger.enabled")}: ${snapshot.metadata.reads.enabled?.state === "available" && typeof trigger?.enabled === "boolean" ? t(trigger.enabled ? "objects.enabled" : "objects.disabled") : t("oracleTrigger.unknown")}\n${t("objects.validity")}: ${snapshot.metadata.reads.validity?.state === "available" && typeof trigger?.valid === "boolean" ? (trigger.valid ? "VALID" : "INVALID") : t("oracleTrigger.unknown")}\n${snapshot.metadata.errors?.map((error) => `${error.line ?? "?"}:${error.position ?? "?"} ${error.text}`).join("\n") ?? ""}`;
    }
    feedback.message += `\n\n${t("oracleTrigger.verifyReadOnly")}\n${detail}`;
    compileErrorMessage.value = feedback.message;
  } catch (error) {
    if (current()) {
      feedback.message += `\n\n${error instanceof Error ? error.message : String(error)}`;
      compileErrorMessage.value = feedback.message;
    }
  } finally {
    triggerRecoveryBusy.value = false;
  }
}

function viewTriggerActionSource() {
  const feedback = triggerActionFeedback.value;
  if (!feedback || !hasTriggerActionFeedback.value) return;
  showCompileErrorDialog.value = false;
  activateActionTarget(feedback.node);
  openObjectSourceDialog(false);
}

function reportExactTriggerResult(node: TreeNode, plan: OracleTriggerPlan, result: OracleTriggerExecutionResult) {
  if (result.cancelled || !triggerActionHostActive.value) return;
  const successful = result.steps.every((step) => step.state === "committed") && !result.steps.some((step) => step.verification === "invalid");
  const snapshot = result.snapshot;
  if (snapshot?.exists && snapshot.raw.trigger && snapshot.metadata.objectId === plan.before.metadata.objectId) {
    const live = findSidebarActionTarget(visibleTreeNodes(), createSidebarActionTarget(node));
    if (live && exactOracleTriggerNodeMetadata(live)?.objectId === plan.before.metadata.objectId) live.meta = snapshot.raw.trigger;
  }
  if (successful && !result.refreshError) {
    toast(
      plan.action === "delete"
        ? t("contextMenu.dropTableChildObjectSuccess", { name: plan.target.name })
        : plan.action === "compile"
          ? t("contextMenu.compileObjectSuccess", { name: plan.target.name })
          : plan.action === "enable" || plan.action === "disable"
            ? t(plan.action === "enable" ? "contextMenu.enableTriggerSuccess" : "contextMenu.disableTriggerSuccess", { name: plan.target.name })
            : t("objects.sourceSaved"),
      2500,
    );
    return;
  }
  // The existing operation-error dialog retains the fixed target, SQL, native
  // errors and per-step outcomes instead of reducing unknown to a success toast.
  compileErrorTitle.value = t("oracleStructureResult.resultTitle");
  compileErrorMessage.value = `${plan.target.owner}.${plan.target.name}\n\n${result.steps.map((step) => `${t(`oceanbasePrimaryKey.${step.state}`)} · ${step.verification}\n${step.sql}\n${[step.error, step.readbackError].filter(Boolean).join("\n")}`).join("\n\n")}\n${result.refreshError ?? ""}\n${snapshot?.metadata.errors?.map((error) => `${error.line ?? "?"}:${error.position ?? "?"} ${error.text}`).join("\n") ?? ""}`;
  triggerActionFeedback.value = { node: createSidebarActionTarget(node), plan, message: compileErrorMessage.value };
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController(node);
  showCompileErrorDialog.value = true;
}

async function prepareExactTriggerNodePlan(node: TreeNode, action: OracleTriggerAction): Promise<OracleTriggerPlan> {
  const exact = exactOracleTriggerNodeMetadata(node);
  if (!exact || !node.connectionId || !node.database) throw new Error(t("oracleTrigger.reloadBaseline"));
  const target = { connectionId: node.connectionId, database: node.database, catalog: node.catalog, owner: exact.owner, name: exact.name, executionSchema: node.schema || exact.owner };
  const expectedObjectId = exact.objectId ?? undefined;
  await connectionStore.ensureConnected(target.connectionId);
  return prepareOracleTriggerPlan({ target, action, expectedObjectId });
}

async function runExactTriggerNodeAction(node: TreeNode, action: OracleTriggerAction) {
  if (triggerActionBusy.has(node.id)) return;
  triggerActionBusy.add(node.id);
  const selection = JSON.stringify([connectionStore.selectedTreeNodeId, connectionStore.selectedTreeNodeIds]);
  const target = createSidebarActionTarget(node);
  const expectedObjectId = exactOracleTriggerNodeMetadata(node)?.objectId;
  const current = () => {
    const live = findSidebarActionTarget(visibleTreeNodes(), target);
    return triggerActionHostActive.value && !!live && JSON.stringify([connectionStore.selectedTreeNodeId, connectionStore.selectedTreeNodeIds]) === selection && exactOracleTriggerNodeMetadata(live)?.objectId === expectedObjectId;
  };
  try {
    const plan = await prepareExactTriggerNodePlan(node, action);
    if (!current()) return;
    const result = await confirmOracleTriggerPlan(plan, { isCurrent: current });
    if (action !== "delete" && triggerActionHostActive.value && result.snapshot?.metadata.objectId === plan.before.metadata.objectId && !result.cancelled && result.steps.every((step) => step.state === "committed")) {
      try {
        await connectionStore.refreshTreeNode(node, { skipObjectCacheInvalidation: true });
      } catch (error) {
        result.refreshError = [result.refreshError, error instanceof Error ? error.message : String(error)].filter(Boolean).join("\n");
      }
    }
    if (action === "delete" && result.steps.some((step) => step.state === "committed" && step.verification === "deleted")) removeVerifiedTriggerNode(node, plan);
    reportExactTriggerResult(node, plan, result);
  } catch (error) {
    if (triggerActionHostActive.value) toast(t("contextMenu.tableOperationFailed", { message: error instanceof Error ? error.message : String(error) }), { persistent: true });
  } finally {
    triggerActionBusy.delete(node.id);
  }
}

function triggerToggleMenuItems(node: TreeNode): ContextMenuItem[] {
  const exact = exactOracleTriggerNodeMetadata(node);
  const dbType = exact ? (exact.engine === "dm" ? "dameng" : exact.engine) : databaseTypeForNode(node);
  if (!supportsTriggerToggle(dbType)) return [];
  const triggerName = node.meta && "name" in node.meta ? (node.meta as TriggerInfo).name : node.objectName || node.label.replace(/\s+\(.+\)$/, "");
  if (!triggerName) return [];
  if (["postgres", "kingbase", "opengauss", "vastbase", "highgo", "uxdb", "gaussdb", "kwdb"].includes(dbType || "") && !node.tableName) {
    return [];
  }

  const trigger = node.meta as TriggerInfo | undefined;
  const currentEnabled = trigger?.enabled;
  const items: ContextMenuItem[] = [];

  if (currentEnabled === false) {
    items.push({
      sidebarActionId: "contextMenu.enableTrigger",
      label: t("contextMenu.enableTrigger"),
      action: () => toggleTriggerState(node, true),
      icon: Play,
    });
  } else if (currentEnabled === true) {
    items.push({
      sidebarActionId: "contextMenu.disableTrigger",
      label: t("contextMenu.disableTrigger"),
      action: () => toggleTriggerState(node, false),
      icon: Ban,
    });
  } else {
    items.push(
      {
        sidebarActionId: "contextMenu.enableTrigger",
        label: t("contextMenu.enableTrigger"),
        action: () => toggleTriggerState(node, true),
        icon: Play,
      },
      {
        sidebarActionId: "contextMenu.disableTrigger",
        label: t("contextMenu.disableTrigger"),
        action: () => toggleTriggerState(node, false),
        icon: Ban,
      },
    );
  }

  return items;
}

function requestDropObject() {
  if (isManagedTypeNode(activeNode.value)) {
    void manageTypeDropNode(activeNode.value);
    return;
  }
  void refreshDropObjectPreviewSql();
  showDropObjectConfirm.value = true;
}

function isManagedTypeNode(node: TreeNode) {
  return (node.type === "type" || node.type === "type-body") && supportsOracleFamilyTypeManagement(databaseTypeForNode(node));
}

async function manageTypeDropNode(node: TreeNode): Promise<boolean> {
  if (!node.connectionId || !node.database || !isManagedTypeNode(node)) return false;
  const connectionId = node.connectionId,
    database = node.database,
    owner = node.schema || database,
    name = node.objectName || node.label;
  const databaseType = databaseTypeForNode(node) as "oracle" | "oceanbase-oracle" | "dameng";
  const activeId = activeNode.value.id;
  try {
    const result = await requestOracleTypeManagement({
      target: { connectionId, database, owner, name, databaseType },
      operation: node.type === "type-body" ? "delete-body" : "delete-spec",
      isCurrent: () => activeNode.value.id === activeId && databaseTypeForNode(node) === databaseType && !!connectionStore.getConfig(connectionId),
    });
    if (!result.complete) return false;
    const removed: TreeNode[] = [node];
    const visit = (nodes: TreeNode[]) => {
      for (const item of nodes) {
        if (item.connectionId === connectionId && item.database === database && (item.schema || database) === owner && (item.objectName || item.label) === name && (item.type === node.type || (node.type === "type" && item.type === "type-body"))) removed.push(item);
        if (item.children) visit(item.children);
      }
    };
    visit(connectionStore.treeNodes);
    connectionStore.removePinnedTreeNodes(removed);
    for (const item of removed) connectionStore.removeTreeNode(item.id);
    releaseActiveNodeReference(removed.map((item) => item.id));
    return true;
  } catch (error) {
    toast(t("contextMenu.tableOperationFailed", { message: String(error) }), { persistent: true });
    return false;
  }
}

function requestDropTableChildObject() {
  if (isSchemaIndexNode(activeNode.value)) {
    requestSchemaIndexDelete(activeNode.value);
    return;
  }
  if (!canDropTableChildObject.value) return;
  void refreshDropTableChildObjectPreviewSql();
  showDropTableChildObjectConfirm.value = true;
}

function canDropTreeNode(node: TreeNode): boolean {
  if (exactOracleTriggerNodeMetadata(node)) return !!node.connectionId && !!node.database;
  if (["neo4j", "nebula"].includes(databaseTypeForNode(node) || "")) return false;
  if (isSqlServerLinkedNode(node)) return false;
  if (isManagedTypeNode(node)) return !!node.connectionId && !!node.database;
  if (node.type === "table") return !!node.connectionId && !!node.database;
  if (node.type === "view" || node.type === "materialized_view" || node.type === "procedure" || node.type === "function" || node.type === "event" || node.type === "sequence") {
    return !!node.connectionId && !!node.database && !!dropObjectSqlOptionsForNode(node);
  }
  if (canDropMongoIndexNode(node)) return true;
  return canDropTableChildObjectNode(node);
}

function droppedTableObjectTypeForNode(node: TreeNode): "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | null {
  if (node.type === "table") return "TABLE";
  if (node.type === "view") return "VIEW";
  if (node.type === "materialized_view") return "MATERIALIZED_VIEW";
  return null;
}

function closeDroppedTableObjectTabsForNode(node: TreeNode, options?: { skipPendingChanges?: boolean }) {
  const objectType = droppedTableObjectTypeForNode(node);
  if (!objectType || !node.connectionId || !node.database) return;
  const config = connectionStore.getConfig(node.connectionId);
  const dataTabSchema = connectionObjectTreeNodeSchema(config, node.database, node.schema);
  queryStore.closeDroppedTableObjectTabs(
    {
      connectionId: node.connectionId,
      database: node.database,
      schema: dataTabSchema,
      schemaCandidates: [node.schema, dataTabSchema],
      name: node.label,
      objectType,
    },
    options,
  );
}

function tableDataRefreshTargetForNode(node: TreeNode) {
  if (!node.connectionId || !node.database) return null;
  const config = connectionStore.getConfig(node.connectionId);
  const dataTabSchema = connectionObjectTreeNodeSchema(config, node.database, node.schema);
  return {
    connectionId: node.connectionId,
    database: node.database,
    schema: dataTabSchema,
    schemaCandidates: [node.schema, dataTabSchema],
    catalog: node.catalog,
    name: node.label,
  };
}

async function refreshMutatedTableDataTabsForNode(node: TreeNode, options?: { skipPendingChanges?: boolean }) {
  const target = tableDataRefreshTargetForNode(node);
  if (!target) return;
  try {
    await queryStore.refreshDataTabsForTable(target, options);
  } catch (error) {
    console.warn("[DBX][table-data-refresh-after-mutation:error]", { target, error });
  }
}

async function refreshMutatedTableDataTabsForNodes(nodes: readonly TreeNode[]) {
  for (const target of nodes) {
    await refreshMutatedTableDataTabsForNode(target);
  }
}

function selectedBatchDropTargets(): TreeNode[] {
  return selectedSidebarBatchTargets(activeNode.value, selectedTreeNodesInVisibleOrder(), canDropTreeNode);
}

function selectedBatchTableTargets(): TreeNode[] {
  const targets = selectedBatchDropTargets();
  return targets.length > 1 && targets.every((node) => node.type === "table") ? targets : [];
}

function selectedBatchTruncateTargets(): TreeNode[] {
  const targets = selectedBatchTableTargets();
  return targets.every((node) => supportsTableTruncate(databaseTypeForNode(node))) ? targets : [];
}

function selectedBatchEmptyTargets(): TreeNode[] {
  return selectedBatchTableTargets();
}

function selectedBatchIndexTableName(targets: TreeNode[]): string | null {
  const first = targets[0];
  if (!first) return null;
  const table = first.tableName || first.label;
  return table && targets.every((node) => (node.tableName || node.label) === table) ? table : null;
}

function batchDropMenuLabel(): string {
  const targets = selectedBatchDropTargets();
  if (targets.length > 1 && targets.every((node) => node.type === "index")) {
    return t("contextMenu.batchDropIndexes", { count: targets.length });
  }
  return t("contextMenu.batchDrop", { count: targets.length });
}

function batchDropConfirmTitle(): string {
  const targets = batchDropTargets.value;
  if (targets.length > 1 && targets.every((node) => node.type === "index")) {
    return t("contextMenu.confirmDropIndexTitle");
  }
  return t("contextMenu.confirmBatchDropTitle", { count: targets.length });
}

function batchDropConfirmMessage(): string {
  const targets = batchDropTargets.value;
  const table = selectedBatchIndexTableName(targets);
  if (targets.length > 1 && targets.every((node) => node.type === "index") && table) {
    return t("contextMenu.confirmDropBatchIndexesMessage", { count: targets.length, table });
  }
  return t("contextMenu.confirmBatchDropMessage", { count: targets.length });
}

function batchTruncateMenuLabel(): string {
  return t("contextMenu.batchTruncate", { count: selectedBatchTruncateTargets().length });
}

function batchEmptyMenuLabel(): string {
  return t("contextMenu.batchEmpty", { count: selectedBatchEmptyTargets().length });
}

function batchEmptyConfirmTitle(): string {
  return t("contextMenu.confirmBatchEmptyTitle", { count: batchEmptyTargets.value.length });
}

function batchEmptyConfirmMessage(): string {
  return t("contextMenu.confirmBatchEmptyMessage", { count: batchEmptyTargets.value.length });
}

function batchEmptyConfirmLabel(): string {
  return t("contextMenu.batchEmpty", { count: batchEmptyTargets.value.length });
}

function batchTruncateConfirmTitle(): string {
  return t("contextMenu.confirmBatchTruncateTitle", { count: batchTruncateTargets.value.length });
}

function batchTruncateConfirmMessage(): string {
  return t("contextMenu.confirmBatchTruncateMessage", { count: batchTruncateTargets.value.length });
}

async function dropSqlForTreeNode(node: TreeNode, options?: { cascade?: boolean }): Promise<string | null> {
  if (isManagedTypeNode(node)) throw new Error(t("objects.typeManagementUseSave"));
  if (node.type === "table" && node.connectionId && node.database) {
    const config = connectionStore.getConfig(node.connectionId);
    return buildDropTableSql({
      databaseType: databaseTypeForNode(node),
      schema: connectionTableSqlSchema(config, node.schema),
      tableName: node.label,
      cascade: options?.cascade && supportsDropTableCascade(databaseTypeForNode(node)),
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      // PostgreSQL needs `DROP FOREIGN TABLE` for relkind = 'f' (#14717).
      foreignTable: node.tableType?.toUpperCase() === "FOREIGN TABLE",
    });
  }
  const objectOptions = dropObjectSqlOptionsForNode(node);
  if (objectOptions) return buildDropObjectSql(objectOptions);
  if (canDropMongoIndexNode(node)) {
    return `db.getCollection("${(node.tableName || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}").dropIndex(${JSON.stringify(mongoIndexNameForNode(node))})`;
  }
  const childOptions = dropTableChildObjectSqlOptionsForNode(node);
  if (childOptions && canDropTableChildObjectNode(node)) return buildDropTableChildObjectSql(childOptions);
  return null;
}

async function truncateSqlForTreeNode(node: TreeNode, options?: { cascade?: boolean }): Promise<string | null> {
  if (node.type !== "table" || !node.connectionId || !node.database || !supportsTableTruncate(databaseTypeForNode(node))) return null;
  return buildTruncateTableSql({
    databaseType: databaseTypeForNode(node),
    schema: node.schema,
    tableName: node.label,
    cascade: options?.cascade && supportsTruncateTableCascade(databaseTypeForNode(node)),
  });
}

async function emptySqlForTreeNode(node: TreeNode): Promise<string | null> {
  if (node.type !== "table" || !node.connectionId || !node.database) return null;
  return buildEmptyTableSql({
    databaseType: databaseTypeForNode(node),
    schema: node.schema,
    tableName: node.label,
  });
}

const exactBatchDropPreview = shallowRef<{ targets: TreeNode[]; selection: string; entries: { node: TreeNode; sql: string; trigger?: OracleTriggerPlan }[]; plan: OracleTriggerDropBatchPlan }>();
const exactBatchDropLoading = ref(false);
const exactBatchDropError = ref("");
const exactBatchDropExecuting = ref(false);
let exactBatchDropSerial = 0;

function isExactBatchDropPreviewCurrent(preview: NonNullable<typeof exactBatchDropPreview.value>): boolean {
  return (
    triggerActionHostActive.value &&
    sidebarTreeDialogOwner.value === treeItemDialogOwner &&
    exactBatchDropPreview.value === preview &&
    preview.targets === batchDropTargets.value &&
    JSON.stringify([connectionStore.selectedTreeNodeId, connectionStore.selectedTreeNodeIds]) === preview.selection &&
    preview.entries.every(({ node, trigger }) => {
      const live = findSidebarActionTarget(visibleTreeNodes(), createSidebarActionTarget(node));
      return !!live && (!trigger || exactOracleTriggerNodeMetadata(live)?.objectId === trigger.before.metadata.objectId);
    })
  );
}
async function refreshBatchDropPreviewSql() {
  const targets = batchDropTargets.value;
  const serial = ++exactBatchDropSerial;
  exactBatchDropPreview.value = undefined;
  exactBatchDropError.value = "";
  if (targets.some((target) => !!exactOracleTriggerNodeMetadata(target))) {
    exactBatchDropLoading.value = true;
    batchDropPreviewSql.value = "";
    const selection = JSON.stringify([connectionStore.selectedTreeNodeId, connectionStore.selectedTreeNodeIds]);
    try {
      const entries: { node: TreeNode; sql: string; trigger?: OracleTriggerPlan }[] = [];
      for (const node of targets) {
        const trigger = exactOracleTriggerNodeMetadata(node) ? await prepareExactTriggerNodePlan(node, "delete") : undefined;
        const sql = trigger?.steps[0]?.sql ?? (await dropSqlForTreeNode(node, { cascade: canBatchDropCascade.value && batchDropCascade.value }));
        if (!sql) throw new Error("Drop SQL preview is unavailable");
        entries.push({ node, sql, trigger });
      }
      if (serial !== exactBatchDropSerial || targets !== batchDropTargets.value) return;
      const first = entries.find((entry) => entry.trigger)!.trigger!;
      if (entries.some(({ node }) => node.connectionId !== first.target.connectionId || node.database !== first.target.database || node.catalog !== first.target.catalog)) throw new Error("Select trigger deletions within the same connection, database and catalog");
      const plan = prepareOracleTriggerDropBatchPlan({ target: first.target, engine: first.before.metadata.engine, entries: entries.map(({ node, sql, trigger }) => ({ id: node.id, sql, ...(trigger ? { triggerPlan: trigger } : { executionSchema: node.schema }) })) });
      exactBatchDropPreview.value = { targets, selection, entries, plan };
      batchDropPreviewSql.value = entries.map((entry) => entry.sql).join("\n\n");
    } catch (error) {
      if (serial === exactBatchDropSerial) exactBatchDropError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (serial === exactBatchDropSerial) exactBatchDropLoading.value = false;
    }
    return;
  }
  exactBatchDropLoading.value = false;
  const mongoIndexTargets = targets.filter(canDropMongoIndexNode);
  if (mongoIndexTargets.length) {
    batchDropPreviewSql.value = mongoIndexTargets.map((target) => mongoIndexDropPreview(target, mongoIndexNameForNode(target))).join("\n");
    return;
  }
  const statements: string[] = [];
  const useCascade = canBatchDropCascade.value && batchDropCascade.value;
  for (const target of targets) {
    const sql = await dropSqlForTreeNode(target, { cascade: useCascade });
    if (sql) statements.push(sql);
  }
  batchDropPreviewSql.value = statements.join("\n");
}

async function refreshBatchTruncatePreviewSql() {
  const targets = batchTruncateTargets.value;
  const statements: string[] = [];
  const useCascade = canBatchTruncateCascade.value && batchTruncateCascade.value;
  for (const target of targets) {
    const sql = await truncateSqlForTreeNode(target, { cascade: useCascade });
    if (sql) statements.push(sql);
  }
  batchTruncatePreviewSql.value = statements.join("\n");
}

async function refreshBatchEmptyPreviewSql(targets: TreeNode[]) {
  const statements: string[] = [];
  for (const target of targets) {
    const sql = await emptySqlForTreeNode(target);
    if (sql) statements.push(sql);
  }
  batchEmptyPreviewSql.value = statements.join("\n");
}

function requestBatchDrop() {
  if (hasSchemaIndexBatchSelection()) {
    explainIndividualIndexEditing();
    return;
  }
  const selected = selectedBatchDropTargets();
  if (!selected.length) return;
  const targets = selected.some((target) => !!exactOracleTriggerNodeMetadata(target)) ? selected.map(createSidebarActionTarget) : selected.slice();
  if (!canPrepareSidebarTableMutation(activeNode.value, targets)) return;
  const managed = targets.filter(isManagedTypeNode);
  if (managed.length) {
    void (async () => {
      const unique = managed.filter(
        (node) => node.type !== "type-body" || !managed.some((other) => other.type === "type" && other.connectionId === node.connectionId && other.database === node.database && other.schema === node.schema && (other.objectName || other.label) === (node.objectName || node.label)),
      );
      for (const node of unique) if (!(await manageTypeDropNode(node))) return;
      const remaining = targets.filter((node) => !managed.includes(node));
      if (!remaining.length || !canPrepareSidebarTableMutation(activeNode.value, remaining)) return;
      batchDropTargets.value = remaining;
      batchDropCascade.value = false;
      batchDropContinueOnError.value = false;
      batchForeignKeyChecks.value = "default";
      batchDropProgress.value = { completed: 0, total: 0 };
      await refreshBatchDropPreviewSql();
      showBatchDropConfirm.value = true;
    })().catch((error) => toast(t("contextMenu.tableOperationFailed", { message: String(error) }), { persistent: true }));
    return;
  }
  batchDropTargets.value = targets.slice();
  batchDropCascade.value = false;
  batchDropContinueOnError.value = false;
  batchForeignKeyChecks.value = "default";
  batchDropProgress.value = { completed: 0, total: 0 };
  void refreshBatchDropPreviewSql();
  showBatchDropConfirm.value = true;
}

function requestBatchTruncate() {
  const targets = selectedBatchTruncateTargets();
  if (!targets.length || !canPrepareSidebarTableMutation(activeNode.value, targets)) return;
  batchTruncateTargets.value = targets.slice();
  batchTruncateCascade.value = false;
  batchForeignKeyChecks.value = "default";
  void refreshBatchTruncatePreviewSql();
  showBatchTruncateConfirm.value = true;
}

function requestBatchEmpty() {
  const targets = selectedBatchEmptyTargets();
  if (!targets.length || !canPrepareSidebarTableMutation(activeNode.value, targets)) return;
  batchEmptyTargets.value = targets.slice();
  batchEmptyPreviewSql.value = "";
  batchForeignKeyChecks.value = "default";
  void refreshBatchEmptyPreviewSql(batchEmptyTargets.value)
    .then(() => {
      if (!batchEmptyPreviewSql.value.trim()) throw new Error("Empty table SQL preview is unavailable");
      showBatchEmptyConfirm.value = true;
    })
    .catch((e: any) => {
      batchEmptyTargets.value = [];
      toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
    });
}

function selectedBatchMysqlAutoIncrementTargets(): TreeNode[] {
  const targets = selectedBatchTableTargets();
  return targets.filter((node) => {
    const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
    return connectionSupportsMysqlAutoIncrement(config);
  });
}

function batchMysqlAutoIncrementMenuLabel(): string {
  return t("contextMenu.batchMysqlAutoIncrement", { count: selectedBatchMysqlAutoIncrementTargets().length });
}

function batchMysqlAutoIncrementSqlOptionsForNode(node: TreeNode): MysqlAutoIncrementSqlOptions {
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  return {
    databaseType: config?.db_type ?? databaseTypeForNode(node) ?? "mysql",
    driverProfile: config?.driver_profile,
    schema: node.database || node.schema,
    tableName: node.label,
    value: mysqlAutoIncrementValue.value,
  };
}

async function refreshBatchMysqlAutoIncrementPreviewSql() {
  const targets = batchMysqlAutoIncrementTargets.value;
  const statements: string[] = [];
  for (const target of targets) {
    const sql = await buildMysqlAutoIncrementSql(batchMysqlAutoIncrementSqlOptionsForNode(target)).catch(() => "");
    if (sql) statements.push(sql);
  }
  batchMysqlAutoIncrementPreviewSql.value = statements.join("\n");
}

function requestBatchMysqlAutoIncrement() {
  const targets = selectedBatchMysqlAutoIncrementTargets();
  if (!targets.length || !canPrepareSidebarTableMutation(activeNode.value, targets)) return;
  batchMysqlAutoIncrementTargets.value = targets.slice();
  mysqlAutoIncrementValue.value = "1";
  batchMysqlAutoIncrementPreviewSql.value = "";
  void refreshBatchMysqlAutoIncrementPreviewSql();
  showBatchMysqlAutoIncrementConfirm.value = true;
}

async function confirmBatchMysqlAutoIncrement() {
  const targets = batchMysqlAutoIncrementTargets.value.slice();
  if (!targets.length) return;
  const succeeded: TreeNode[] = [];
  let failedCount = 0;
  let firstError: unknown;
  for (const target of targets) {
    if (!target.connectionId || !target.database) {
      failedCount++;
      continue;
    }
    try {
      const config = connectionStore.getConfig(target.connectionId);
      if (!connectionSupportsMysqlAutoIncrement(config)) throw new Error("Setting AUTO_INCREMENT is supported only for compatible MySQL-family connections.");
      await connectionStore.ensureConnected(target.connectionId);
      const sqlOptions = batchMysqlAutoIncrementSqlOptionsForNode(target);
      const sql = await buildMysqlAutoIncrementSql(sqlOptions);
      await executeTreeNodeSqlWithProductionGuard(target, sql, { database: target.database, schema: target.schema });
      succeeded.push(target);
    } catch (error) {
      failedCount++;
      firstError ??= error;
    }
  }
  if (succeeded.length > 0) {
    await refreshMutatedTableDataTabsForNodes(succeeded);
  }
  if (failedCount > 0 && firstError) {
    toast(t("contextMenu.batchMysqlAutoIncrementPartialFail", { success: succeeded.length, failed: failedCount }), { persistent: true });
  } else if (succeeded.length > 0) {
    toast(t("contextMenu.batchMysqlAutoIncrementSuccess", { count: succeeded.length, value: mysqlAutoIncrementValue.value }), 3000);
  } else if (firstError) {
    toast(t("contextMenu.tableOperationFailed", { message: (firstError as any)?.message || String(firstError) }), { persistent: true });
  }
  batchMysqlAutoIncrementTargets.value = [];
  showBatchMysqlAutoIncrementConfirm.value = false;
}

function requestDropSelectedNodes(): boolean {
  if (hasSchemaIndexBatchSelection()) {
    explainIndividualIndexEditing();
    return true;
  }
  const selected = selectedTreeNodesInVisibleOrder();
  if (selected.length > 1 && selected.some((node) => node.id === activeNode.value.id)) {
    if (!selectedBatchDropTargets().length) return false;
    requestBatchDrop();
    return true;
  }
  return requestDropSelectedNode();
}

function requestDropSelectedNode(): boolean {
  if (exactOracleTriggerNodeMetadata(activeNode.value)) {
    void runExactTriggerNodeAction(createSidebarActionTarget(activeNode.value), "delete");
    return true;
  }
  if (isSchemaIndexNode(activeNode.value)) return requestSchemaIndexDelete(activeNode.value);
  if (["neo4j", "nebula"].includes(currentDatabaseType() || "")) return false;
  if (activeNode.value.type === "table") {
    dropTable();
    return true;
  }
  if (isManagedTypeNode(activeNode.value) || activeNode.value.type === "view" || activeNode.value.type === "procedure" || activeNode.value.type === "function" || activeNode.value.type === "sequence") {
    requestDropObject();
    return true;
  }
  if (canDropMongoIndex.value) {
    dropMongoIndex();
    return true;
  }
  if (canDropTableChildObject.value) {
    requestDropTableChildObject();
    return true;
  }
  return false;
}

function nodeRenameObjectType(node: TreeNode = activeNode.value): RenameableObjectType | null {
  if (node.type === "table") return "TABLE";
  if (node.type === "view") return "VIEW";
  if (node.type === "materialized_view") return "MATERIALIZED_VIEW";
  if (node.type === "procedure") return "PROCEDURE";
  if (node.type === "function") return "FUNCTION";
  return null;
}

const canRenameObject = computed(() => {
  const node = activeNode.value;
  const objectType = nodeRenameObjectType(node);
  return !!objectType && (supportsObjectRename(currentDatabaseType(), objectType) || (databaseTypeForNode(node) === "oceanbase-oracle" && (objectType === "PROCEDURE" || objectType === "FUNCTION")) || supportsSourceBackedRoutineRename(currentDatabaseType(), objectType as any));
});

function canRenamePostgresSchema(node: TreeNode): boolean {
  return postgresSchemaCanBeRenamed(node, node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined);
}

type PostgresSchemaRenameTarget = {
  node: SidebarActionTarget & { connectionId: string; database: string; schema: string };
  fingerprint: string;
  revision: number;
};

let postgresSchemaRenameTarget: PostgresSchemaRenameTarget | undefined;

function capturePostgresSchemaRenameTarget(node: TreeNode): PostgresSchemaRenameTarget | undefined {
  const live = resolvePostgresSchemaRenameNode(connectionStore.treeNodes, node);
  const config = live?.connectionId ? connectionStore.getConfig(live.connectionId) : undefined;
  if (!live?.connectionId || !live.database || !live.schema || !config || !postgresSchemaCanBeRenamed(live, config)) return;
  return {
    node: { ...createSidebarActionTarget(live), connectionId: live.connectionId, database: live.database, schema: live.schema },
    fingerprint: connectionConfigFingerprint(config),
    revision: connectionStore.connectionStateRevision(live.connectionId),
  };
}

function currentPostgresSchemaRenameConnection(target: PostgresSchemaRenameTarget) {
  const config = connectionStore.getConfig(target.node.connectionId);
  if (!config || connectionIsEffectivelyReadOnly(config) || connectionConfigFingerprint(config) !== target.fingerprint || !connectionStore.isCurrentConnectionStateRevision(target.node.connectionId, target.revision)) return;
  return config;
}

function currentPostgresSchemaRenameNode(target: PostgresSchemaRenameTarget) {
  const config = currentPostgresSchemaRenameConnection(target);
  if (!config) return;
  const live = resolvePostgresSchemaRenameNode(connectionStore.treeNodes, target.node);
  return live && postgresSchemaCanBeRenamed(live, config) ? live : undefined;
}

function openPostgresSchemaRenameDialog(target: PostgresSchemaRenameTarget | undefined) {
  const live = target && currentPostgresSchemaRenameNode(target);
  if (!live) {
    toast(t("contextMenu.renameSchemaTargetChanged"), 5000);
    return;
  }
  activeNode.value = live;
  openRenameObjectDialog();
  postgresSchemaRenameTarget = target;
}

function isValidPostgresSchemaRenameName(name: string): boolean {
  return !name.startsWith("pg_") && !name.includes("\0") && new TextEncoder().encode(name).length <= 63;
}

// Target whose name the rename dialog last showed. Kept apart from currentSidebarViewRenameTargetKey,
// which follows the selected node even while the dialog is closed.
let renameObjectDialogTargetKey = "";
function openRenameObjectDialog() {
  postgresSchemaRenameTarget = undefined;
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  const node = sidebarFormTarget.value ?? activeNode.value;
  const targetKey = JSON.stringify([node.connectionId, node.database, node.schema || node.database, node.type, node.objectName || node.label, databaseTypeForNode(node)]);
  if (targetKey !== renameObjectDialogTargetKey) renameObjectName.value = node.objectName || node.label;
  renameObjectDialogTargetKey = targetKey;
  renameObjectError.value = "";
  renameObjectWarning.value = "";
  renameObjectPreviewSql.value = "";
  viewRenamePlan.value = undefined;
  routineRenamePlan.value = undefined;
  tableRenamePlan.value = undefined;
  showRenameObjectDialog.value = true;
}

let currentPackageSaveAsSourceKey = "";
function openPackageSaveAsDialog(node = activeNode.value) {
  if ((databaseTypeForNode(node) !== "oracle" && databaseTypeForNode(node) !== "oceanbase-oracle") || (node.type !== "package" && node.type !== "package-body")) return;
  const oldName = node.objectName || node.label;
  const sourceKey = JSON.stringify([node.connectionId, node.database, node.schema || node.database, oldName, databaseTypeForNode(node)]);
  const sameTarget = sourceKey === currentPackageSaveAsSourceKey;
  currentPackageSaveAsSourceKey = sourceKey;
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  packageSaveAsTarget.value = node;
  if (!sameTarget) {
    packageSaveAsName.value = `${oldName}_COPY`;
    packageSaveAsDrafts.value = {};
  }
  packageSaveAsPlan.value = undefined;
  packageSaveAsError.value = "";
  packageSaveAsDiagnostic.value = "";
  packageSaveAsOpen.value = true;
}

function openRenameDatabaseDialog() {
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController();
  renameObjectName.value = activeNode.value.label;
  renameObjectDialogTargetKey = "";
  renameObjectError.value = "";
  renameObjectWarning.value = "";
  renameObjectPreviewSql.value = "";
  viewRenamePlan.value = undefined;
  viewRenameDrafts.value = {};
  routineRenamePlan.value = undefined;
  mysqlDatabaseRenameInventory = undefined;
  showRenameObjectDialog.value = true;
}

function isMysqlDatabaseRenameNode(node: TreeNode): boolean {
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  return node.type === "database" && !!config && isMysqlDatabaseRename(config.db_type, config.driver_profile);
}

function cachedMysqlDatabaseRenameInventory(connectionId: string, database: string): Promise<MysqlDatabaseInventory> {
  const key = JSON.stringify([connectionId, database]);
  if (mysqlDatabaseRenameInventory?.key !== key) {
    const inventory = loadMysqlDatabaseInventory(connectionId, database);
    mysqlDatabaseRenameInventory = { key, inventory };
    inventory.catch(() => {
      if (mysqlDatabaseRenameInventory?.inventory === inventory) mysqlDatabaseRenameInventory = undefined;
    });
  }
  return mysqlDatabaseRenameInventory.inventory;
}

const MYSQL_RENAME_GRANTEE_PREVIEW_LIMIT = 5;

function mysqlDatabaseRenameGrantWarning(database: string, grantees: readonly string[]): string {
  if (grantees.length === 0) return "";
  const shown = grantees.slice(0, MYSQL_RENAME_GRANTEE_PREVIEW_LIMIT).join(", ");
  const hidden = grantees.length - MYSQL_RENAME_GRANTEE_PREVIEW_LIMIT;
  return t("contextMenu.renameDatabaseMysqlGrantsNotMigrated", { name: database, grantees: hidden > 0 ? `${shown} (+${hidden})` : shown });
}

function mysqlDatabaseRenameErrorMessage(error: unknown): string {
  if (error instanceof MysqlDatabaseRenameBlockedError) return t("contextMenu.renameDatabaseMysqlUnsupportedObjects", { name: error.database, objects: formatMysqlDatabaseRenameBlockers(error.blockers) });
  if (error instanceof MysqlDatabaseRenameIncompleteError) return t("contextMenu.renameDatabaseMysqlIncomplete", { oldName: error.oldName, newName: error.newName, objects: formatMysqlDatabaseRenameBlockers(error.remaining) });
  return error instanceof Error ? error.message : String(error);
}

async function executeTreeNodeSqlWithProductionGuard(
  node: Pick<TreeNode, "connectionId" | "database" | "schema">,
  sql: string,
  options: {
    database?: string;
    schema?: string | null;
    executeAsScript?: boolean;
    executionId?: string;
    isCancelledBeforeDispatch?: () => boolean;
    beforeExecute?: () => Promise<void>;
    markDispatched?: () => void;
    timeoutSecs?: number;
    execute?: (timeoutSecs: number) => ReturnType<typeof api.executeQuery>;
  } = {},
) {
  if (!node.connectionId) return undefined;
  const database = options.database ?? node.database ?? "";
  // Explicit `null` clears `node.schema`; legacy `""` is also omitted while
  // preserving explicit whitespace-only identifiers such as PostgreSQL `" "`.
  const rawSchema = options.schema === null ? undefined : (options.schema ?? node.schema);
  const schema = rawSchema === "" ? undefined : rawSchema;
  const config = connectionStore.getConfig(node.connectionId);
  // Always resolve the connection's configured timeout the same way the
  // main editor does — independent of whether this call also wires up
  // Cancel-button UI. Gating this behind an opt-in flag previously left
  // every non-danger-dialog caller falling back to the backend's hardcoded
  // 30s default instead of the user's configured (or unlimited) timeout.
  const timeoutSecs = queryTimeoutSecsForConnection(config, settingsStore.editorSettings.globalQueryTimeoutSecs);
  const executionId = options.executionId;
  return executeWithProductionSqlGuard({
    connection: config,
    database,
    sql,
    source: t("production.sourceSidebar"),
    execute: async () => {
      // The caller may have observed a cancel click while we were still
      // waiting on connection setup or the production-safety confirmation
      // above — if so, never actually dispatch the SQL to the backend.
      if (options.isCancelledBeforeDispatch?.()) throw new Error("Operation cancelled before it was sent to the database.");
      await options.beforeExecute?.();
      if (options.isCancelledBeforeDispatch?.()) throw new Error("Operation cancelled before it was sent to the database.");
      options.markDispatched?.();
      if (options.execute) return options.execute(options.timeoutSecs ?? timeoutSecs);
      return options.executeAsScript ? api.executeScript(node.connectionId!, database, sql, schema) : api.executeQuery(node.connectionId!, database, sql, schema, executionId, { timeoutSecs: options.timeoutSecs ?? timeoutSecs });
    },
  });
}

let renameObjectPreviewRequestId = 0;
let currentSidebarViewRenameTargetKey = "";
const viewRenamePlan = ref<OracleViewRenamePlan>();
const viewRenameDrafts = ref<Record<string, string>>({});
const routineRenamePlan = ref<OracleRoutineRenamePlan>();
const routineRenameDrafts = ref<Record<string, string>>({});
const tableRenamePlan = ref<OracleTableRenamePlan>();
// MySQL database rename: the source inventory does not depend on the new name, so it is loaded once per dialog.
let mysqlDatabaseRenameInventory: { key: string; inventory: Promise<MysqlDatabaseInventory> } | undefined;
const tableRenameDrafts = ref<Record<string, string>>({});
const packageSaveAsOpen = ref(false);
const packageSaveAsTarget = ref<TreeNode | null>(null);
const packageSaveAsName = ref("");
const packageSaveAsPlan = ref<OraclePackageSaveAsPlan>();
const packageSaveAsDrafts = ref<{ spec?: string; body?: string }>({});
const packageSaveAsLoading = ref(false);
const packageSaveAsExecuting = ref(false);
const packageSaveAsError = ref("");
const packageSaveAsDiagnostic = ref("");
const viewRenameLoading = ref(false);
const viewRenameValidating = ref(false);
const packageSaveAsValidating = ref(false);
const viewRenameExecuting = ref(false);

async function refreshRenameObjectPreviewSql() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  const requestId = ++renameObjectPreviewRequestId;
  const newName = renameObjectName.value.trim();
  if (!showRenameObjectDialog.value || !newName || newName === (node.objectName || node.label)) {
    renameObjectPreviewSql.value = "";
    viewRenamePlan.value = undefined;
    routineRenamePlan.value = undefined;
    tableRenamePlan.value = undefined;
    return;
  }
  if (node.type === "schema") {
    const valid = isValidPostgresSchemaRenameName(newName);
    renameObjectPreviewSql.value = valid && node.schema ? buildRenamePostgresSchemaSql(node.schema, newName) : "";
    renameObjectError.value = valid ? "" : t("contextMenu.renameSchemaInvalidName");
    return;
  }
  // Database rename path
  if (node.type === "database" && isMysqlDatabaseRenameNode(node) && node.connectionId) {
    try {
      const inventory = await cachedMysqlDatabaseRenameInventory(node.connectionId, node.label);
      const plan = await prepareMysqlDatabaseRename({ connectionId: node.connectionId, oldName: node.label, newName }, inventory);
      if (requestId === renameObjectPreviewRequestId) {
        renameObjectError.value = "";
        renameObjectWarning.value = mysqlDatabaseRenameGrantWarning(node.label, inventory.grantees);
        renameObjectPreviewSql.value = plan.previewSql;
      }
    } catch (error) {
      if (requestId === renameObjectPreviewRequestId) {
        renameObjectPreviewSql.value = "";
        renameObjectWarning.value = "";
        renameObjectError.value = mysqlDatabaseRenameErrorMessage(error);
      }
    }
    return;
  }
  if (node.type === "database") {
    try {
      const sql = await buildRenameDatabaseSql({
        databaseType: currentDatabaseType(),
        oldName: node.label,
        newName,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      });
      if (requestId === renameObjectPreviewRequestId) renameObjectPreviewSql.value = sql;
    } catch {
      if (requestId === renameObjectPreviewRequestId) renameObjectPreviewSql.value = "";
    }
    return;
  }
  const objectType = nodeRenameObjectType(node);
  if (!objectType) {
    renameObjectPreviewSql.value = "";
    return;
  }
  if ((databaseTypeForNode(node) === "oracle" || databaseTypeForNode(node) === "oceanbase-oracle") && (objectType === "PROCEDURE" || objectType === "FUNCTION") && node.connectionId && node.database) {
    const targetKey = JSON.stringify([node.connectionId, node.database, node.schema || node.database, objectType, node.objectName || node.label, newName]);
    const drafts = { ...routineRenameDrafts.value };
    viewRenameLoading.value = true;
    try {
      const plan = await prepareOracleRoutineRename({ connectionId: node.connectionId, database: node.database, databaseType: databaseTypeForNode(node) as "oracle" | "oceanbase-oracle", schema: node.schema || node.database, objectType, oldName: node.objectName || node.label, newName }, drafts);
      const currentNode = sidebarFormTarget.value ?? activeNode.value;
      const currentTargetKey = JSON.stringify([currentNode.connectionId, currentNode.database, currentNode.schema || currentNode.database, nodeRenameObjectType(currentNode), currentNode.objectName || currentNode.label, renameObjectName.value.trim()]);
      if (requestId === renameObjectPreviewRequestId && showRenameObjectDialog.value && targetKey === currentTargetKey && JSON.stringify(drafts) === JSON.stringify(routineRenameDrafts.value)) {
        routineRenamePlan.value = plan;
        renameObjectError.value = "";
        renameObjectPreviewSql.value = plan.statements.join("\n\n");
      }
    } catch (error) {
      if (requestId === renameObjectPreviewRequestId) renameObjectError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (requestId === renameObjectPreviewRequestId) viewRenameLoading.value = false;
    }
    return;
  }
  if ((databaseTypeForNode(node) === "oracle" || databaseTypeForNode(node) === "oceanbase-oracle") && objectType === "TABLE" && node.connectionId && node.database) {
    viewRenameLoading.value = true;
    try {
      const databaseType = databaseTypeForNode(node) as "oracle" | "oceanbase-oracle";
      const plan = await prepareOracleTableRename({ connectionId: node.connectionId, database: node.database, databaseType, schema: node.schema || node.database, oldName: node.objectName || node.label, newName }, tableRenameDrafts.value);
      if (requestId === renameObjectPreviewRequestId) {
        tableRenamePlan.value = plan;
        renameObjectError.value = "";
        renameObjectPreviewSql.value = `-- ${t("objects.tableRenameCoverage")}\n\n${plan.statements.join("\n\n")}`;
      }
    } catch (error) {
      if (requestId === renameObjectPreviewRequestId) renameObjectError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (requestId === renameObjectPreviewRequestId) viewRenameLoading.value = false;
    }
    return;
  }
  if (supportsSourceBackedRoutineRename(currentDatabaseType(), objectType as any)) {
    renameObjectPreviewSql.value = t("objects.routineRenamePreview");
    return;
  }
  try {
    if (databaseTypeForNode(node) === "oceanbase-oracle" && objectType === "VIEW" && node.connectionId && node.database) {
      viewRenameLoading.value = true;
      const plan = await prepareOracleViewRename({ connectionId: node.connectionId, database: node.database, schema: node.schema || node.database, oldName: node.objectName || node.label, newName }, viewRenameDrafts.value);
      if (requestId === renameObjectPreviewRequestId) {
        viewRenamePlan.value = plan;
        renameObjectError.value = "";
        renameObjectPreviewSql.value = `-- ${t("objects.viewRenameCoverage")}\n\n${plan.statements.join("\n\n")}`;
      }
      return;
    }
    const sql = await buildRenameObjectSql({
      databaseType: currentDatabaseType(),
      objectType,
      schema: node.schema,
      oldName: node.label,
      newName,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    });
    if (requestId === renameObjectPreviewRequestId) renameObjectPreviewSql.value = sql;
  } catch (error) {
    if (requestId === renameObjectPreviewRequestId) {
      renameObjectPreviewSql.value = "";
      if (databaseTypeForNode(node) === "oceanbase-oracle" && objectType === "VIEW") renameObjectError.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (requestId === renameObjectPreviewRequestId) viewRenameLoading.value = false;
  }
}

function editSidebarViewRenameDraft(name: string, source: string) {
  viewRenameDrafts.value = { ...viewRenameDrafts.value, [name]: source };
  if (viewRenamePlan.value) viewRenamePlan.value = { ...viewRenamePlan.value, executable: false };
}

function editSidebarTableRenameDraft(name: string, source: string) {
  tableRenameDrafts.value = { ...tableRenameDrafts.value, [name]: source };
  if (tableRenamePlan.value) tableRenamePlan.value = { ...tableRenamePlan.value, executable: false };
}

function editSidebarRoutineRenameDraft(name: string, source: string) {
  routineRenameDrafts.value = { ...routineRenameDrafts.value, [name]: source };
  ++renameObjectPreviewRequestId;
  if (routineRenamePlan.value) routineRenamePlan.value = { ...routineRenamePlan.value, executable: false };
}

async function validateSidebarRoutineRenameDrafts() {
  if (routineRenamePlan.value) routineRenamePlan.value = { ...routineRenamePlan.value, executable: false };
  viewRenameValidating.value = true;
  try {
    await refreshRenameObjectPreviewSql();
  } finally {
    viewRenameValidating.value = false;
  }
}

async function validateSidebarTableRenameDrafts(clearDrafts = false) {
  if (clearDrafts) tableRenameDrafts.value = {};
  viewRenameValidating.value = true;
  try {
    await refreshRenameObjectPreviewSql();
  } finally {
    viewRenameValidating.value = false;
  }
}

async function validateSidebarViewRenameDrafts(clearDrafts = false) {
  if (clearDrafts) viewRenameDrafts.value = {};
  viewRenameValidating.value = true;
  try {
    await refreshRenameObjectPreviewSql();
  } finally {
    viewRenameValidating.value = false;
  }
}

watch(
  () => {
    const target = sidebarFormTarget.value ?? activeNode.value;
    return [showRenameObjectDialog.value, renameObjectName.value, target.connectionId, target.database, target.schema, target.type, target.objectName, target.label, databaseTypeForNode(target)];
  },
  (_value, _oldValue, onCleanup) => {
    ++renameObjectPreviewRequestId;
    const target = sidebarFormTarget.value ?? activeNode.value;
    const targetKey =
      ((databaseTypeForNode(target) === "oracle" || databaseTypeForNode(target) === "oceanbase-oracle") && ["procedure", "function", "table"].includes(target.type)) || (databaseTypeForNode(target) === "oceanbase-oracle" && target.type === "view")
        ? JSON.stringify([target.connectionId, target.database, target.schema || target.database, target.type, target.objectName || target.label, databaseTypeForNode(target)])
        : "";
    if (targetKey !== currentSidebarViewRenameTargetKey) {
      currentSidebarViewRenameTargetKey = targetKey;
      viewRenameDrafts.value = {};
      viewRenamePlan.value = undefined;
      routineRenamePlan.value = undefined;
      tableRenamePlan.value = undefined;
      routineRenameDrafts.value = {};
      tableRenameDrafts.value = {};
    } else if (viewRenamePlan.value) viewRenamePlan.value = { ...viewRenamePlan.value, executable: false };
    if (routineRenamePlan.value) routineRenamePlan.value = { ...routineRenamePlan.value, executable: false };
    if (tableRenamePlan.value) tableRenamePlan.value = { ...tableRenamePlan.value, executable: false };
    const databaseType = databaseTypeForNode(target);
    const supportedTarget = ((databaseType === "oracle" || databaseType === "oceanbase-oracle") && (target.type === "table" || target.type === "procedure" || target.type === "function")) || (databaseType === "oceanbase-oracle" && target.type === "view");
    if (!supportedTarget) {
      viewRenamePlan.value = undefined;
      routineRenamePlan.value = undefined;
      tableRenamePlan.value = undefined;
      void refreshRenameObjectPreviewSql();
      return;
    }
    const timer = setTimeout(() => void refreshRenameObjectPreviewSql(), 250);
    onCleanup(() => clearTimeout(timer));
  },
);

let packageSaveAsPreviewRequestId = 0;
watch(
  () => {
    const target = packageSaveAsTarget.value;
    return [packageSaveAsOpen.value, packageSaveAsName.value, target?.connectionId, target?.database, target?.schema, target?.type, target?.objectName, target?.label, target ? databaseTypeForNode(target) : undefined];
  },
  (_value, _oldValue, onCleanup) => {
    const requestId = ++packageSaveAsPreviewRequestId;
    const target = packageSaveAsTarget.value;
    const newName = packageSaveAsName.value.trim();
    const oldName = target?.objectName || target?.label || "";
    const sourceKey = target ? JSON.stringify([target.connectionId, target.database, target.schema || target.database, oldName, databaseTypeForNode(target)]) : "";
    if (sourceKey && sourceKey !== currentPackageSaveAsSourceKey) {
      currentPackageSaveAsSourceKey = sourceKey;
      packageSaveAsDrafts.value = {};
    }
    packageSaveAsPlan.value = undefined;
    packageSaveAsError.value = "";
    packageSaveAsDiagnostic.value = "";
    if (!packageSaveAsOpen.value || !target || !target.connectionId || !target.database || !newName) return;
    const databaseType = databaseTypeForNode(target);
    if ((databaseType !== "oracle" && databaseType !== "oceanbase-oracle") || (target.type !== "package" && target.type !== "package-body") || newName === oldName) return;
    const timer = setTimeout(async () => {
      packageSaveAsLoading.value = true;
      const drafts = { ...packageSaveAsDrafts.value };
      try {
        const plan = await prepareOraclePackageSaveAs({ connectionId: target.connectionId!, database: target.database!, databaseType, schema: target.schema || target.database!, oldName, newName }, drafts);
        if (requestId === packageSaveAsPreviewRequestId && packageSaveAsTarget.value === target && packageSaveAsName.value.trim() === newName && JSON.stringify(packageSaveAsDrafts.value) === JSON.stringify(drafts)) packageSaveAsPlan.value = plan;
      } catch (error) {
        if (requestId === packageSaveAsPreviewRequestId) packageSaveAsDiagnostic.value = error instanceof Error ? error.message : String(error);
      } finally {
        if (requestId === packageSaveAsPreviewRequestId) packageSaveAsLoading.value = false;
      }
    }, 250);
    onCleanup(() => clearTimeout(timer));
  },
);

function editPackageSaveAsDraft(part: "spec" | "body", source: string) {
  packageSaveAsDrafts.value = { ...packageSaveAsDrafts.value, [part]: source };
  ++packageSaveAsPreviewRequestId;
  if (packageSaveAsPlan.value) packageSaveAsPlan.value = { ...packageSaveAsPlan.value, executable: false };
}

async function validatePackageSaveAsDrafts() {
  const target = packageSaveAsTarget.value;
  const newName = packageSaveAsName.value.trim();
  if (!target?.connectionId || !target.database || !newName) return;
  const databaseType = databaseTypeForNode(target);
  if (databaseType !== "oracle" && databaseType !== "oceanbase-oracle") return;
  const oldName = target.objectName || target.label;
  if (newName === oldName) return;
  const requestId = ++packageSaveAsPreviewRequestId;
  const drafts = { ...packageSaveAsDrafts.value };
  const targetKey = JSON.stringify([target.connectionId, target.database, target.schema || target.database, oldName, databaseType]);
  packageSaveAsValidating.value = true;
  try {
    const plan = await prepareOraclePackageSaveAs({ connectionId: target.connectionId, database: target.database, databaseType, schema: target.schema || target.database, oldName, newName }, drafts);
    const current = packageSaveAsTarget.value;
    const currentKey = current ? JSON.stringify([current.connectionId, current.database, current.schema || current.database, current.objectName || current.label, databaseTypeForNode(current)]) : "";
    if (requestId === packageSaveAsPreviewRequestId && packageSaveAsTarget.value === target && packageSaveAsOpen.value && packageSaveAsName.value.trim() === newName && targetKey === currentKey && JSON.stringify(packageSaveAsDrafts.value) === JSON.stringify(drafts)) packageSaveAsPlan.value = plan;
  } catch (error) {
    packageSaveAsDiagnostic.value = error instanceof Error ? error.message : String(error);
  } finally {
    packageSaveAsValidating.value = false;
  }
}

async function confirmPackageSaveAs() {
  const target = packageSaveAsTarget.value;
  const plan = packageSaveAsPlan.value;
  if (!target || !target.connectionId || !target.database || !plan?.executable || !packageSaveAsOpen.value) return;
  if (plan.target.connectionId !== target.connectionId || plan.target.database !== target.database || plan.target.schema !== (target.schema || target.database) || plan.target.oldName !== (target.objectName || target.label) || plan.target.newName !== packageSaveAsName.value.trim()) {
    packageSaveAsError.value = t("objects.packageSaveAsMetadataProblem");
    return;
  }
  packageSaveAsExecuting.value = true;
  packageSaveAsError.value = "";
  packageSaveAsDiagnostic.value = "";
  const isCurrentPlan = () => {
    const current = packageSaveAsTarget.value;
    return (
      packageSaveAsOpen.value &&
      packageSaveAsPlan.value === plan &&
      !!current &&
      current.connectionId === plan.target.connectionId &&
      current.database === plan.target.database &&
      (current.schema || current.database) === plan.target.schema &&
      (current.objectName || current.label) === plan.target.oldName &&
      databaseTypeForNode(current) === plan.target.databaseType &&
      packageSaveAsName.value.trim() === plan.target.newName
    );
  };
  let prepared: Awaited<ReturnType<typeof prepareOraclePackageSaveAsExecution>> | undefined;
  try {
    await connectionStore.ensureConnected(target.connectionId);
    prepared = await prepareOraclePackageSaveAsExecution(plan, isCurrentPlan);
    const execute = prepared;
    const executed = await executeTreeNodeSqlWithProductionGuard(target, plan.statements.join("\n\n"), {
      execute: async () => {
        await execute();
        return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
      },
    });
    if (!executed) return;
    toast(t("objects.packageSaveAsSuccess", { oldName: plan.target.oldName, newName: plan.canonicalNewName }));
    packageSaveAsOpen.value = false;
    await connectionStore.refreshObjectListTreeNode(target.connectionId, target.database, target.schema || target.database);
  } catch (error) {
    if (isCurrentPlan()) {
      packageSaveAsError.value = t("objects.packageSaveAsFailed");
      packageSaveAsDiagnostic.value = error instanceof Error ? error.message : String(error);
      packageSaveAsPlan.value = { ...plan, executable: false };
    }
    if (error instanceof OraclePackageSaveAsFailure && error.dispatched) {
      try {
        await connectionStore.refreshObjectListTreeNode(plan.target.connectionId, plan.target.database, plan.target.schema);
      } catch {
        // Keep the package DDL failure visible when metadata refresh also fails.
      }
    }
  } finally {
    await prepared?.dispose();
    packageSaveAsExecuting.value = false;
  }
}

async function renamePostgresSchema(node: TreeNode, newName: string) {
  if (viewRenameExecuting.value) return;
  const target = postgresSchemaRenameTarget;
  if (!target || !matchesSidebarActionTarget(node, target.node) || !currentPostgresSchemaRenameNode(target)) {
    renameObjectError.value = t("contextMenu.renameSchemaTargetChanged");
    return;
  }
  if (!isValidPostgresSchemaRenameName(newName)) {
    renameObjectError.value = t("contextMenu.renameSchemaInvalidName");
    return;
  }

  const { connectionId, database, schema, catalog } = target.node;
  const scope = { connectionId, database, schema };
  const requireCurrentTarget = () => {
    const config = currentPostgresSchemaRenameConnection(target);
    if (!config || !currentPostgresSchemaRenameNode(target)) throw new Error(t("contextMenu.renameSchemaTargetChanged"));
    return config;
  };
  async function ensureSchemaTabsAreClosed() {
    if (queryStore.schemaIsInUse(scope) || (await otherTabWindowsMayUseSchema(scope)) || queryStore.schemaIsInUse(scope)) {
      throw new Error(t("contextMenu.renameSchemaCloseTabs"));
    }
  }

  viewRenameExecuting.value = true;
  let stamp: string | undefined;
  try {
    await ensureSchemaTabsAreClosed();
    requireCurrentTarget();
    await connectionStore.ensureConnected(connectionId);
    stamp = await connectionStore.captureSidebarSchemaRenameTarget(requireCurrentTarget());
    requireCurrentTarget();
    const sql = buildRenamePostgresSchemaSql(schema, newName);
    const executed = await executeTreeNodeSqlWithProductionGuard({ connectionId, database }, sql, {
      schema: null,
      beforeExecute: async () => {
        requireCurrentTarget();
        await ensureSchemaTabsAreClosed();
        const config = requireCurrentTarget();
        if (stamp && (await connectionStore.captureSidebarSchemaRenameTarget(config)) !== stamp) throw new Error(t("contextMenu.renameSchemaTargetChanged"));
      },
      markDispatched: requireCurrentTarget,
    });
    if (executed === undefined) return;
  } catch (error) {
    renameObjectError.value = translateBackendError(t, error);
    return;
  } finally {
    viewRenameExecuting.value = false;
  }

  showRenameObjectDialog.value = false;
  toast(t("contextMenu.renameObjectSuccess", { oldName: schema, newName }), 3000);
  if (!currentPostgresSchemaRenameConnection(target)) return;
  connectionStore.invalidateMetadataCache(connectionId, database, schema);
  try {
    await connectionStore.updateSidebarPreferencesAfterSchemaRename(connectionId, database, schema, newName, catalog, { fingerprint: target.fingerprint, revision: target.revision, stamp });
  } catch (error) {
    toast(t("connection.saveFailed", { message: translateBackendError(t, error) }), { persistent: true });
  }
  if (!currentPostgresSchemaRenameConnection(target)) return;
  try {
    await connectionStore.loadSchemas(connectionId, database, { force: true });
    if (currentPostgresSchemaRenameConnection(target)) connectionStore.replacePinnedTreeNode(node, { ...node, label: newName, schema: newName });
  } catch (error) {
    if (!currentPostgresSchemaRenameConnection(target)) return;
    connectionStore.removeTreeNode(node.id);
    toast(t("contextMenu.renameSchemaRefreshFailed", { message: translateBackendError(t, error) }), { persistent: true });
  }
}

async function predictMysqlDatabaseName(connectionId: string, requested: string, timeoutSecs: number) {
  const lower = requested.toLowerCase();
  if (lower === requested) return requested;
  // Mode 2 compares case-insensitively but preserves the original spelling on disk.
  const result = await api.executeQuery(connectionId, "", "SELECT @@lower_case_table_names", undefined, undefined, { timeoutSecs }).catch(() => null);
  if (!result || result.execution_error) return undefined;
  const mode = result.rows[0]?.[0];
  if (mode === 1 || mode === "1") return lower;
  if (mode === 0 || mode === "0" || mode === 2 || mode === "2") return requested;
  return undefined;
}

async function resolveRenamedMysqlDatabase(connectionId: string, requested: string) {
  // Read the server list directly: the sidebar may still be filtered by the old name.
  const databases = await api.listDatabases(connectionId);
  if (databases.some(({ name }) => name === requested)) return requested;
  const lower = requested.toLowerCase();
  const matches = databases.filter(({ name }) => name.toLowerCase() === lower);
  return matches.length === 1 ? matches[0].name : requested;
}

async function applyDatabaseRenameToTree(node: TreeNode, newName: string) {
  const { connectionId } = node;
  if (!connectionId || !node.database) return;
  toast(t("contextMenu.renameObjectSuccess", { oldName: node.label, newName }), 3000);
  showRenameObjectDialog.value = false;
  const previousDatabaseNode = createSidebarActionTarget(node);
  try {
    await connectionStore.updateSidebarPreferencesAfterDatabaseRename(previousDatabaseNode, newName);
  } catch (error) {
    toast(t("connection.saveFailed", { message: translateBackendError(t, error) }), { persistent: true });
  }
  const liveNode = findSidebarActionTarget(connectionStore.treeNodes, previousDatabaseNode);
  // Both table and schema loaders locate the database by its current connection:name key.
  const renamed = { id: `${connectionId}:${newName}`, label: newName, database: newName };
  if (liveNode) Object.assign(liveNode, renamed, { children: [], hiddenChildren: undefined, isLoading: false });
  connectionStore.updateDatabaseVGroupMember(previousDatabaseNode, newName);
  try {
    if (!liveNode) {
      await connectionStore.loadDatabases(connectionId, { force: true, connectedOnly: true });
      await connectionStore.revealPagedDatabase(connectionId, newName);
    }
    const replacement = { ...previousDatabaseNode, ...renamed };
    connectionStore.replacePinnedTreeNode(previousDatabaseNode, replacement);
    const target = liveNode ?? findSidebarActionTarget(connectionStore.treeNodes, replacement);
    if (target) {
      const oldId = previousDatabaseNode.id;
      if (connectionStore.selectedTreeNodeId === oldId) connectionStore.selectedTreeNodeId = renamed.id;
      if (connectionStore.treeSelectionAnchorId === oldId) connectionStore.treeSelectionAnchorId = renamed.id;
      if (connectionStore.selectedTreeNodeIds.includes(oldId)) connectionStore.selectedTreeNodeIds = [...new Set(connectionStore.selectedTreeNodeIds.map((id) => (id === oldId ? renamed.id : id)))];
      await connectionStore.refreshTreeNode(target);
    }
  } catch (error) {
    if (!liveNode) connectionStore.removePinnedTreeNodes([previousDatabaseNode]);
    toast(t("contextMenu.objectMutationRefreshFailed", { message: translateBackendError(t, error) }), { persistent: true });
  }
}

async function confirmRenameObject() {
  if (viewRenameExecuting.value) return;
  const node = sidebarFormTarget.value ?? activeNode.value;
  let newName = renameObjectName.value.trim();
  if (!newName || newName === (node.objectName || node.label) || !node.connectionId || !node.database) return;
  renameObjectError.value = "";
  if (node.type === "schema") {
    await renamePostgresSchema(node, newName);
    return;
  }
  const releaseDatabaseMember = node.type === "database" ? connectionStore.retainDatabaseVGroupMemberDuringRename(node) : undefined;
  if (node.type === "database") viewRenameExecuting.value = true;
  let renameApplied = false;
  let updatedViewDependencies: number | undefined;
  let updatedTableDependencies: number | undefined;
  let tableRenameFreeze: ReturnType<typeof freezeSourceIdentities> | undefined;
  try {
    const dbType = databaseTypeForNode(node);
    if (node.type === "table" && dbType === "dameng") {
      tableRenameFreeze = freezeSourceIdentities([{ connectionId: node.connectionId, database: node.database, schema: node.schema || node.database, objectType: "TABLE", name: node.label }]);
    }
    await connectionStore.ensureConnected(node.connectionId);

    // Database rename path
    if (node.type === "database" && isMysqlDatabaseRenameNode(node)) {
      const connectionId = node.connectionId;
      let storedName: string | undefined;
      let moveStarted = false;
      try {
        // Re-inventory at execution time: the dialog preview may be stale.
        const plan = await prepareMysqlDatabaseRename({ connectionId, oldName: node.label, newName });
        renameObjectPreviewSql.value = plan.previewSql;
        const executed = await executeTreeNodeSqlWithProductionGuard(node, plan.previewSql, {
          database: "",
          beforeExecute: () => connectionStore.closeDatabaseConnection(connectionId, node.label),
          execute: async (timeoutSecs) => {
            // Read the setting before dropping the old default database. Keep the approved SQL intact.
            storedName = await predictMysqlDatabaseName(connectionId, newName, timeoutSecs);
            moveStarted = true;
            await executeMysqlDatabaseRename(plan);
            return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
          },
        });
        if (executed === undefined) return;
      } catch (error) {
        // The server state may have changed (e.g. tables moved but the source kept); resync the database list.
        if (moveStarted) void connectionStore.loadDatabases(connectionId, { force: true }).catch(() => undefined);
        throw new Error(mysqlDatabaseRenameErrorMessage(error));
      }
      renameApplied = true;
      if (storedName === undefined) {
        storedName = await resolveRenamedMysqlDatabase(connectionId, newName).catch((error) => {
          toast(t("contextMenu.objectMutationRefreshFailed", { message: translateBackendError(t, error) }), { persistent: true });
          return newName;
        });
      }
      await applyDatabaseRenameToTree(node, storedName);
      return;
    }
    if (node.type === "database") {
      const maintenanceDatabase = databaseRenameMaintenanceDatabase(connectionStore.getConfig(node.connectionId)?.database, node.label);
      // Preflight: check permissions, prepared transactions, and active connections
      const preflightSql = await buildRenameDatabasePreflightSql({
        databaseType: dbType,
        databaseName: node.label,
      });
      const preflightResult = await api.executeQuery(node.connectionId, maintenanceDatabase, preflightSql);
      let activeConnections = 0;
      let preparedTransactions = 0;
      let isOwner = false;
      if (preflightResult && preflightResult.rows.length > 0) {
        const row = preflightResult.rows[0] as any[];
        activeConnections = Number(row[0]) || 0;
        preparedTransactions = Number(row[1]) || 0;
        isOwner = row[2] === true || row[2] === "t" || String(row[2]) === "true";
      }

      if (!isOwner) {
        renameObjectError.value = t("contextMenu.renameDatabaseNotOwner", { name: node.label });
        return;
      }
      if (preparedTransactions > 0) {
        renameObjectError.value = t("contextMenu.renameDatabasePreparedTransactions", { name: node.label, count: preparedTransactions });
        return;
      }

      const sql = await buildRenameDatabaseSql({
        databaseType: dbType,
        oldName: node.label,
        newName,
        terminateConnections: activeConnections > 0,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      });
      const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, {
        database: maintenanceDatabase,
        executeAsScript: true,
        beforeExecute: () => connectionStore.closeDatabaseConnection(node.connectionId!, node.label),
      });
      if (executed === undefined) return;
      renameApplied = true;
      await applyDatabaseRenameToTree(node, newName);
      return;
    }

    const objectType = nodeRenameObjectType(node);
    if (!objectType) return;
    if ((dbType === "oracle" || dbType === "oceanbase-oracle") && objectType === "TABLE") {
      const plan = tableRenamePlan.value;
      const schema = node.schema || node.database;
      if (!plan || plan.target.newName !== newName || plan.target.oldName !== (node.objectName || node.label) || plan.target.schema !== schema || plan.target.connectionId !== node.connectionId || plan.target.database !== node.database) throw new Error(t("objects.viewRenameRefresh"));
      if (!plan.executable) throw new Error(t("objects.viewRenameValidationPending"));
      viewRenameExecuting.value = true;
      const executed = await executeTreeNodeSqlWithProductionGuard(node, plan.statements.join("\n\n"), {
        database: node.database,
        schema,
        execute: async () => {
          await executeOracleTableRename(plan, tableRenameDrafts.value, () => {
            const current = sidebarFormTarget.value ?? activeNode.value;
            return (
              tableRenamePlan.value === plan &&
              showRenameObjectDialog.value &&
              current.connectionId === plan.target.connectionId &&
              current.database === plan.target.database &&
              (current.schema || current.database) === plan.target.schema &&
              (current.objectName || current.label) === plan.target.oldName
            );
          });
          return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
        },
      });
      if (executed === undefined) return;
      newName = plan.canonicalNewName;
      updatedTableDependencies = plan.dependents.length;
    } else if (dbType === "oceanbase-oracle" && objectType === "VIEW") {
      const plan = viewRenamePlan.value;
      if (!plan || plan.target.newName !== newName || plan.target.oldName !== (node.objectName || node.label) || plan.target.schema !== (node.schema || node.database) || plan.target.connectionId !== node.connectionId || plan.target.database !== node.database)
        throw new Error(t("objects.viewRenameRefresh"));
      if (!plan.executable) throw new Error(t("objects.viewRenameValidationPending"));
      viewRenameExecuting.value = true;
      const executed = await executeTreeNodeSqlWithProductionGuard(node, plan.statements.join("\n"), {
        execute: async () => {
          await executeOracleViewRename(plan, () => viewRenamePlan.value === plan && showRenameObjectDialog.value && (sidebarFormTarget.value ?? activeNode.value).connectionId === plan.target.connectionId && (sidebarFormTarget.value ?? activeNode.value).database === plan.target.database);
          return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
        },
      });
      if (executed === undefined) return;
      newName = plan.canonicalNewName;
      updatedViewDependencies = plan.views.length - 1;
    } else if ((dbType === "oracle" || dbType === "oceanbase-oracle") && (objectType === "PROCEDURE" || objectType === "FUNCTION")) {
      const plan = routineRenamePlan.value;
      const schema = node.schema || node.database;
      if (!plan || plan.target.newName !== newName || plan.target.oldName !== (node.objectName || node.label) || plan.target.schema !== schema || plan.target.connectionId !== node.connectionId || plan.target.database !== node.database) throw new Error(t("objects.viewRenameRefresh"));
      if (!plan.executable) throw new Error(t("objects.viewRenameValidationPending"));
      viewRenameExecuting.value = true;
      const executed = await executeTreeNodeSqlWithProductionGuard(node, plan.statements.join("\n\n"), {
        database: node.database,
        schema,
        execute: async () => {
          await executeOracleRoutineRename(plan, () => {
            const current = sidebarFormTarget.value ?? activeNode.value;
            const currentType = nodeRenameObjectType(current);
            return (
              routineRenamePlan.value === plan &&
              showRenameObjectDialog.value &&
              current.connectionId === plan.target.connectionId &&
              current.database === plan.target.database &&
              (current.schema || current.database) === plan.target.schema &&
              (current.objectName || current.label) === plan.target.oldName &&
              currentType === plan.target.objectType
            );
          });
          return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
        },
      });
      if (executed === undefined) return;
      newName = plan.canonicalNewName;
    } else if (supportsSourceBackedRoutineRename(dbType, objectType as any)) {
      const schema = node.schema || node.database;
      const source = await api.getObjectSource(node.connectionId, node.database, schema, node.objectName || node.label, objectType as any, node.signature);
      const statements = await buildRoutineRenameObjectSourceStatements({
        databaseType: dbType!,
        objectType: objectType as any,
        schema,
        name: node.objectName || node.label,
        newName,
        source: source.source,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      });
      const executed = await executeTreeNodeSqlWithProductionGuard(node, statements.join(";\n"), {
        database: node.database,
        schema,
        execute: async (timeoutSecs) => {
          await executeObjectSourceSave(node.connectionId!, node.database!, dbType!, statements, schema, timeoutSecs);
          return { columns: [], rows: [], affected_rows: 0, execution_time_ms: 0 };
        },
      });
      if (executed === undefined) return;
    } else {
      const sql = await buildRenameObjectSql({
        databaseType: dbType,
        objectType,
        schema: node.schema,
        oldName: node.label,
        newName,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      });
      const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, {
        database: node.database,
        schema: node.schema,
        markDispatched: () => tableRenameFreeze?.markDispatched(),
      });
      if (executed === undefined) return;
    }
    renameApplied = true;
    toast(
      updatedTableDependencies !== undefined
        ? t("objects.tableRenameSuccess", { oldName: node.label, newName, count: updatedTableDependencies })
        : updatedViewDependencies !== undefined
          ? t("objects.viewRenameSuccess", { oldName: node.label, newName, count: updatedViewDependencies })
          : t("contextMenu.renameObjectSuccess", { oldName: node.label, newName }),
      3000,
    );
    showRenameObjectDialog.value = false;
    const renamedNode: TreeNode = { ...node, label: newName, objectName: newName, tableName: newName };
    await refreshTableList(node);
    connectionStore.replacePinnedTreeNode(node, renamedNode);
  } catch (e: any) {
    if (e instanceof OracleViewRenameFailure) {
      connectionStore.removePinnedTreeNodes([node]);
      renameObjectPreviewSql.value += `\n\n-- ${t("objects.viewRenameRecovery")}\n${e.plan.views.map((view) => view.source).join("\n\n")}`;
    }
    if (e instanceof OracleRoutineRenameFailure) {
      renameObjectError.value = e.message;
      if (routineRenamePlan.value) routineRenamePlan.value = { ...routineRenamePlan.value, executable: false };
    }
    if (e instanceof OracleTableRenameFailure) {
      renameObjectError.value = e.message;
      if (tableRenamePlan.value) tableRenamePlan.value = { ...tableRenamePlan.value, executable: false };
      if (e.completed.some((step) => step.startsWith("TABLE "))) connectionStore.removePinnedTreeNodes([node]);
    }
    if (viewRenamePlan.value) viewRenamePlan.value = { ...viewRenamePlan.value, executable: false, issues: [...viewRenamePlan.value.issues, { code: "metadata_drift", message: e?.message || String(e), repairable: false }] };
    if (renameApplied) {
      // The database mutation succeeded even when metadata refresh did not;
      // remove the old pin instead of allowing it to revive later.
      connectionStore.removePinnedTreeNodes([node]);
    }
    renameObjectError.value = e?.message || String(e);
  } finally {
    releaseDatabaseMember?.();
    tableRenameFreeze?.cancel();
    tableRenameFreeze?.finish();
    viewRenameExecuting.value = false;
  }
}

async function confirmDropObject() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  if (isManagedTypeNode(node)) {
    await manageTypeDropNode(node);
    return;
  }
  if (!node.connectionId || !node.database) return;
  const options = dropObjectSqlOptionsForNode(node);
  if (!options) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const sql = dropObjectPreviewSql.value || (await buildDropObjectSql(options));
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    if (executed === undefined) return;
    const msgKey =
      node.type === "view" || node.type === "materialized_view"
        ? "contextMenu.dropViewSuccess"
        : node.type === "procedure"
          ? "contextMenu.dropProcedureSuccess"
          : node.type === "function"
            ? "contextMenu.dropFunctionSuccess"
            : node.type === "event"
              ? "contextMenu.dropEventSuccess"
              : "contextMenu.dropTableChildObjectSuccess";
    toast(t(msgKey, { name: node.label }), 3000);
    closeDroppedTableObjectTabsForNode(node);
    // Refresh the parent object list so group badges and children stay in sync.
    // Clear the pin first — refresh rebuilds nodes and the old identity must not survive.
    connectionStore.removePinnedTreeNodes([node]);
    try {
      await refreshTableList(node);
    } catch (error: any) {
      // DROP already succeeded; keep the sidebar consistent if metadata refresh fails.
      connectionStore.removeTreeNode(node.id);
      toast(t("contextMenu.objectDropRefreshFailed", { message: error?.message || String(error) }), { persistent: true });
    }
    releaseActiveNodeReference([node.id]);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function confirmDropTableChildObject() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  if (!node.connectionId || !node.database) return;
  const options = dropTableChildObjectSqlOptionsForNode(node);
  if (!options) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const sql = dropTableChildObjectPreviewSql.value || (await buildDropTableChildObjectSql(options));
    await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    toast(t("contextMenu.dropTableChildObjectSuccess", { name: options.name }), 3000);
    connectionStore.removeTreeNode(node.id);
    releaseActiveNodeReference([node.id]);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function confirmBatchDrop() {
  const targets = batchDropTargets.value.slice();
  if (!targets.length) return;
  if (targets.some(isSchemaIndexNode)) {
    showBatchDropConfirm.value = false;
    explainIndividualIndexEditing();
    return;
  }
  if (targets.some((target) => !!exactOracleTriggerNodeMetadata(target))) {
    await confirmExactBatchTriggerDrop();
    return;
  }
  try {
    const mongoIndexTargets = targets.filter(canDropMongoIndexNode);
    if (mongoIndexTargets.length) {
      const grouped = new Map<string, TreeNode[]>();
      for (const target of mongoIndexTargets) {
        const key = JSON.stringify([target.connectionId, target.database, target.tableName || ""]);
        const list = grouped.get(key) ?? [];
        list.push(target);
        grouped.set(key, list);
      }
      const mongoIndexGroups = [...grouped.values()];
      // Confirm every production target before changing any collection so a
      // cancellation cannot leave a cross-database batch partially applied.
      for (const groupTargets of mongoIndexGroups) {
        const groupFirst = groupTargets[0];
        if (!groupFirst?.connectionId || !groupFirst.database || !groupFirst.tableName) return;
        const confirmed = await executeWithProductionContextGuard({
          connection: connectionStore.getConfig(groupFirst.connectionId),
          database: groupFirst.database,
          reviewText: groupTargets.map((target) => mongoIndexDropPreview(target, mongoIndexNameForNode(target))).join("\n"),
          source: t("production.sourceSidebar"),
          execute: async () => ({ confirmed: true }),
        });
        if (confirmed === undefined) return;
      }

      let droppedCount = 0;
      let failedCount = 0;
      let firstGroupError: unknown;
      for (const groupTargets of mongoIndexGroups) {
        const groupFirst = groupTargets[0];
        if (!groupFirst?.connectionId || !groupFirst.database || !groupFirst.tableName) continue;
        const names = groupTargets.map((target) => mongoIndexNameForNode(target));
        try {
          await connectionStore.ensureConnected(groupFirst.connectionId);
          const result = await api.mongoDropIndexes(groupFirst.connectionId, groupFirst.database, groupFirst.tableName, JSON.stringify(names.length === 1 ? names[0] : names), names.length === 1);
          const dropped = new Set(result.dropped_names);
          droppedCount += result.dropped_names.length;
          failedCount += mongoDropIndexFailureCount(result);
          for (const target of groupTargets) {
            const indexName = mongoIndexNameForNode(target);
            if (!dropped.has(indexName)) continue;
            connectionStore.removeTreeNode(target.id);
            releaseActiveNodeReference([target.id]);
          }
        } catch (error) {
          // A transport-level failure has no per-index payload; retain prior
          // successes and continue with independent collection groups.
          failedCount += groupTargets.length;
          firstGroupError ??= error;
        } finally {
          await refreshMongoIndexTreeAfterMutation(groupFirst);
        }
      }
      if (droppedCount === 0 && firstGroupError && failedCount === mongoIndexTargets.length) throw firstGroupError;
      if (failedCount > 0) {
        toast(t("contextMenu.dropIndexesPartialFailure", { success: droppedCount, failed: failedCount }), { persistent: true });
      } else {
        toast(t("contextMenu.batchDropSuccess", { count: droppedCount }), 3000);
      }
      showBatchDropConfirm.value = false;
      return;
    }
    const useCascade = batchDropCascade.value && targets.every((node) => node.type !== "table" || supportsDropTableCascade(databaseTypeForNode(node)));
    if (targets.every((node) => node.type === "table" && node.connectionId && node.database)) {
      const first = targets[0]!;
      await connectionStore.ensureConnected(first.connectionId!);
      batchDropProgress.value = { completed: 0, total: targets.length };
      const plan = await Promise.all(
        targets.map(async (target) => {
          const sql = await dropSqlForTreeNode(target, { cascade: useCascade });
          if (!sql) throw new Error("Drop table SQL is unavailable");
          return { target, sql };
        }),
      );
      const foreignKeyScope = batchForeignKeyChecksActive(targets) ? batchForeignKeyChecksScope(targets) : undefined;
      const batchSql = foreignKeyScope ? batchForeignKeyChecksDisplaySql(targets, plan.map(({ sql }) => sql).join("\n")) : plan.map(({ sql }) => sql).join(";\n");
      const startTime = Date.now();
      const result = await executeWithProductionSqlGuard({
        connection: connectionStore.getConfig(first.connectionId!),
        database: first.database!,
        sql: batchSql,
        source: t("production.sourceSidebar"),
        execute: async () => {
          if (foreignKeyScope) {
            const outcome = await runSidebarForeignKeyChecksBatch(
              foreignKeyScope,
              plan,
              (completed) => {
                batchDropProgress.value = { completed, total: targets.length };
              },
              { continueOnError: batchDropContinueOnError.value },
            );
            return { succeeded: outcome.succeeded, failures: outcome.failed, failed: outcome.failed[0]?.error };
          }
          return runBatchTableDrop({
            databaseType: databaseTypeForNode(first),
            plan,
            continueOnError: batchDropContinueOnError.value,
            executeStatement: (sql) => api.executeQuery(first.connectionId!, first.database!, sql),
            executeBatch: (sql, onProgress, options) => api.executeMultiWithProgress(first.connectionId!, first.database!, sql, onProgress, undefined, options?.continueOnError ? { continueOnError: true } : undefined),
            onProgress: (progress) => {
              batchDropProgress.value = { completed: Math.min(progress.completed, targets.length), total: targets.length };
            },
          });
        },
      });
      if (!result) return;

      await recordTableMutationHistory(getTableMutationHistoryStoreOrNull(), {
        connectionId: first.connectionId!,
        connectionName: connectionStore.getConfig(first.connectionId!)?.name,
        database: first.database!,
        sql: batchSql,
        elapsedMs: Date.now() - startTime,
        success: !result.failed,
        error: result.failed ? String(result.failed.message || result.failed) : undefined,
        target: targets.map((t) => t.label).join(", "),
      }).catch((err) => console.warn("[DBX] failed to record batch drop history", err));

      for (const target of result.succeeded) {
        closeDroppedTableObjectTabsForNode(target);
        connectionStore.removeTreeNode(target.id);
        releaseActiveNodeReference([target.id]);
      }
      if (result.failed) {
        if (batchDropContinueOnError.value && result.succeeded.length > 0 && result.failures?.length) {
          toast(
            t("contextMenu.batchDropPartialFailure", {
              success: result.succeeded.length,
              failed: result.failures.length,
              message: result.failed.message || String(result.failed),
            }),
            { persistent: true },
          );
          showBatchDropConfirm.value = false;
          return;
        }
        throw result.failed;
      }
      toast(t("contextMenu.batchDropSuccess", { count: result.succeeded.length }), 3000);
      showBatchDropConfirm.value = false;
      return;
    }
    const refreshScopes = new Map<string, TreeNode>();
    let droppedCount = 0;
    for (const target of targets) {
      if (!target.connectionId || !target.database) continue;
      await connectionStore.ensureConnected(target.connectionId);
      const sql = await dropSqlForTreeNode(target, { cascade: useCascade });
      if (!sql) continue;
      const startTime = Date.now();
      const guardResult = await executeTreeNodeSqlWithProductionGuard(target, sql, { database: target.database, schema: target.schema });
      if (guardResult === undefined) {
        // The production guard declined the SQL: it was never sent, so keep the
        // node, skip the history record, and move on to the next target.
        continue;
      }
      droppedCount++;
      await recordTableMutationHistory(getTableMutationHistoryStoreOrNull(), {
        connectionId: target.connectionId,
        connectionName: connectionStore.getConfig(target.connectionId)?.name,
        database: target.database,
        sql,
        elapsedMs: Date.now() - startTime,
        success: true,
        target: target.label,
      }).catch((err) => console.warn("[DBX] failed to record drop history", err));
      closeDroppedTableObjectTabsForNode(target);
      // Remove immediately so a later failure cannot leave dropped objects in the tree.
      connectionStore.removePinnedTreeNodes([target]);
      connectionStore.removeTreeNode(target.id);
      releaseActiveNodeReference([target.id]);
      refreshScopes.set(`${target.connectionId}:${target.database}:${target.schema ?? ""}`, target);
    }
    if (droppedCount > 0) {
      toast(t("contextMenu.batchDropSuccess", { count: droppedCount }), 3000);
    }
    showBatchDropConfirm.value = false;
    const refreshResults = await Promise.allSettled([...refreshScopes.values()].map((target) => refreshTableList(target)));
    const refreshFailure = refreshResults.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (refreshFailure) {
      toast(t("contextMenu.objectDropRefreshFailed", { message: refreshFailure.reason?.message || String(refreshFailure.reason) }), { persistent: true });
    }
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function confirmExactBatchTriggerDrop() {
  const preview = exactBatchDropPreview.value;
  if (!preview || exactBatchDropExecuting.value || exactBatchDropLoading.value || exactBatchDropError.value || !isExactBatchDropPreviewCurrent(preview)) return false;
  const scope = `oracle-trigger-tree-drop:${uuid()}`;
  const production = useProductionSafetyStore();
  const current = () => isExactBatchDropPreviewCurrent(preview);
  const ownsView = () => triggerActionHostActive.value && sidebarTreeDialogOwner.value === treeItemDialogOwner && exactBatchDropPreview.value === preview;
  const stop = watch(
    current,
    (fresh) => {
      if (!fresh) production.cancelScope(scope);
    },
    { flush: "sync" },
  );
  exactBatchDropExecuting.value = true;
  batchDropProgress.value = { completed: 0, total: preview.entries.length };
  let retirePreview = false;
  try {
    const result = await executeOracleTriggerDropBatchPlan(preview.plan, {
      confirmed: true,
      confirmationScope: scope,
      isCurrent: current,
      timeoutSecs: queryTimeoutSecsForConnection(connectionStore.getConfig(preview.plan.target.connectionId), settingsStore.editorSettings.globalQueryTimeoutSecs),
      onProgress: (completed) => {
        if (ownsView()) batchDropProgress.value = { completed, total: preview.entries.length };
      },
    });
    if (!triggerActionHostActive.value) return false;
    if (result.cancelled && result.steps.every((step) => step.state === "notExecuted")) return false;
    retirePreview = true;
    for (const [index, step] of result.steps.entries()) {
      const entry = preview.entries[index];
      if (step.state !== "committed") continue;
      if (entry.trigger) {
        if (step.trigger?.verification === "deleted") removeVerifiedTriggerNode(entry.node, entry.trigger);
      } else {
        const live = findSidebarActionTarget(connectionStore.treeNodes, createSidebarActionTarget(entry.node));
        if (live) {
          closeDroppedTableObjectTabsForNode(live);
          connectionStore.removeTreeNode(live.id);
          releaseActiveNodeReference([live.id]);
        }
        await recordTableMutationHistory(getTableMutationHistoryStoreOrNull(), {
          connectionId: entry.node.connectionId!,
          connectionName: connectionStore.getConfig(entry.node.connectionId!)?.name,
          database: entry.node.database!,
          sql: entry.sql,
          elapsedMs: step.elapsedMs!,
          success: true,
          target: entry.node.label,
        }).catch(() => undefined);
      }
    }
    if (!ownsView()) return false;
    const attention = result.triggerResults.some((outcome) => !!outcome.result.refreshError);
    if (result.steps.every((step) => step.state === "committed") && !attention) {
      toast(t("contextMenu.batchDropSuccess", { count: result.steps.length }), 3000);
      showBatchDropConfirm.value = false;
      return true;
    }
    const message = result.steps
      .map((step, index) => {
        const entry = preview.entries[index];
        const native = result.triggerResults.find((outcome) => outcome.draftId === entry.node.id)?.result;
        return `${t(`oceanbasePrimaryKey.${step.state}`)} · ${entry.node.schema ?? ""}.${entry.node.objectName || entry.node.label}\n${step.sql}\n${[step.trigger?.verification, step.error, native?.refreshError, step.state !== "committed" ? entry.trigger?.before.raw.source : undefined].filter(Boolean).join("\n")}`;
      })
      .join("\n\n");
    const failure = preview.entries.find((entry, index) => entry.trigger && result.steps[index].state !== "committed");
    compileErrorTitle.value = t("oracleStructureResult.resultTitle");
    compileErrorMessage.value = message;
    triggerActionFeedback.value = failure?.trigger ? { node: failure.node, plan: failure.trigger, message } : undefined;
    claimTreeItemDialogOwnership();
    routeTreeItemDialogController(failure?.node);
    showCompileErrorDialog.value = true;
    showBatchDropConfirm.value = false;
    return false;
  } catch (error) {
    if (ownsView()) exactBatchDropError.value = error instanceof Error ? error.message : String(error);
    return false;
  } finally {
    stop();
    production.cancelScope(scope);
    exactBatchDropExecuting.value = false;
    if (retirePreview && exactBatchDropPreview.value === preview) exactBatchDropPreview.value = undefined;
  }
}

/**
 * Truncate / empty several tables of one MySQL database as a single FOREIGN_KEY_CHECKS-wrapped
 * batch behind one production confirmation. Returns `undefined` when the guard was declined.
 */
async function executeSidebarForeignKeyChecksTableBatch(targets: TreeNode[], buildSql: (target: TreeNode) => Promise<string | null | undefined>) {
  const scope = batchForeignKeyChecksScope(targets)!;
  await connectionStore.ensureConnected(scope.connectionId);
  const plan = await Promise.all(
    targets.map(async (target) => {
      const sql = await buildSql(target);
      if (!sql) throw new Error(`SQL is unavailable for ${target.label}`);
      return { target, sql };
    }),
  );
  const script = batchForeignKeyChecksDisplaySql(targets, plan.map(({ sql }) => sql).join("\n"));
  const startTime = Date.now();
  const outcome = await executeWithProductionSqlGuard({
    connection: connectionStore.getConfig(scope.connectionId),
    database: scope.database,
    sql: script,
    source: t("production.sourceSidebar"),
    execute: () => runSidebarForeignKeyChecksBatch(scope, plan),
  });
  if (!outcome) return undefined;
  await recordTableMutationHistory(getTableMutationHistoryStoreOrNull(), {
    connectionId: scope.connectionId,
    connectionName: connectionStore.getConfig(scope.connectionId)?.name,
    database: scope.database,
    sql: script,
    elapsedMs: Date.now() - startTime,
    success: outcome.failed.length === 0,
    error: outcome.failed.length ? outcome.failed.map(({ target, error }) => `${target.label}: ${error.message}`).join("; ") : undefined,
    target: targets.map((target) => target.label).join(", "),
  }).catch((err) => console.warn("[DBX] failed to record foreign key checks batch history", err));
  if (outcome.succeeded.length) await refreshMutatedTableDataTabsForNodes(outcome.succeeded);
  return outcome;
}

async function confirmBatchTruncate() {
  const targets = batchTruncateTargets.value.slice();
  if (!targets.length) return;
  try {
    const useCascade = batchTruncateCascade.value && targets.every((node) => supportsTruncateTableCascade(databaseTypeForNode(node)));
    if (batchForeignKeyChecksActive(targets)) {
      const outcome = await executeSidebarForeignKeyChecksTableBatch(targets, (target) => truncateSqlForTreeNode(target, { cascade: useCascade }));
      if (!outcome) return;
      const failure = outcome.failed[0];
      if (failure) throw new Error(`${failure.target.label}: ${failure.error.message}`);
      toast(t("contextMenu.batchTruncateSuccess", { count: targets.length }), 3000);
      showBatchTruncateConfirm.value = false;
      return;
    }
    await runBatchTableTruncate(
      targets,
      async (target) => {
        if (!target.connectionId || !target.database) return false;
        await connectionStore.ensureConnected(target.connectionId);
        const sql = await truncateSqlForTreeNode(target, { cascade: useCascade });
        if (!sql) return false;
        const startTime = Date.now();
        const result = await executeTreeNodeSqlWithProductionGuard(target, sql, { database: target.database, schema: target.schema });
        if (result === undefined) return false;
        await recordTableMutationHistory(getTableMutationHistoryStoreOrNull(), {
          connectionId: target.connectionId,
          connectionName: connectionStore.getConfig(target.connectionId)?.name,
          database: target.database,
          sql,
          elapsedMs: Date.now() - startTime,
          success: true,
          target: target.label,
        }).catch((err) => console.warn("[DBX] failed to record batch truncate history", err));
        return undefined;
      },
      refreshMutatedTableDataTabsForNodes,
    );
    toast(t("contextMenu.batchTruncateSuccess", { count: targets.length }), 3000);
    showBatchTruncateConfirm.value = false;
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function confirmBatchEmpty() {
  const targets = batchEmptyTargets.value.slice();
  if (!targets.length) return;
  const asynchronousMutation = targets.every((target) => databaseTypeForNode(target) === "clickhouse");
  if (batchForeignKeyChecksActive(targets)) {
    try {
      const outcome = await executeSidebarForeignKeyChecksTableBatch(targets, emptySqlForTreeNode);
      if (!outcome) return;
      const feedback = batchTableEmptyFeedback(outcome, false);
      if (feedback === "success") toast(t("contextMenu.batchEmptySuccess", { count: outcome.succeeded.length }), 3000);
      else toast(t("contextMenu.batchEmptyPartialFail", { success: outcome.succeeded.length, failed: outcome.failed.length }), 5000);
      batchEmptyTargets.value = [];
      showBatchEmptyConfirm.value = false;
    } catch (e: any) {
      toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), 5000);
    }
    return;
  }
  const result = await runBatchTableEmpty(targets, async (target) => {
    if (!target.connectionId || !target.database) throw new Error("Missing table connection context");
    await connectionStore.ensureConnected(target.connectionId);
    const sql = await emptySqlForTreeNode(target);
    if (!sql) throw new Error("Empty table SQL is unavailable");
    const startTime = Date.now();
    const guardResult = await executeTreeNodeSqlWithProductionGuard(target, sql, { database: target.database, schema: target.schema });
    if (guardResult === undefined) {
      // The production guard declined the SQL: it was never sent, so this must
      // not be recorded as a success nor counted as an emptied table.
      throw new Error("Production safety confirmation declined");
    }
    await recordTableMutationHistory(getTableMutationHistoryStoreOrNull(), {
      connectionId: target.connectionId,
      connectionName: connectionStore.getConfig(target.connectionId)?.name,
      database: target.database,
      sql,
      elapsedMs: Date.now() - startTime,
      success: true,
      target: target.label,
    }).catch((err) => console.warn("[DBX] failed to record batch empty history", err));
  });
  for (const failure of result.failed) {
    console.error(`Failed to empty table "${failure.target.label}":`, failure.error);
  }
  const feedback = batchTableEmptyFeedback(result, asynchronousMutation);
  if (feedback === "success") {
    toast(t("contextMenu.batchEmptySuccess", { count: result.succeeded.length }), 3000);
  } else if (feedback === "submitted") {
    toast(t("contextMenu.batchEmptySubmitted", { count: result.succeeded.length }), 3000);
  } else if (feedback === "submitted-partial") {
    toast(t("contextMenu.batchEmptySubmittedPartial", { success: result.succeeded.length, failed: result.failed.length }), { persistent: true });
  } else {
    toast(t("contextMenu.batchEmptyPartialFail", { success: result.succeeded.length, failed: result.failed.length }), { persistent: true });
  }
  await refreshMutatedTableDataTabsForNodes(result.succeeded);
  batchEmptyTargets.value = [];
  showBatchEmptyConfirm.value = false;
}

const canCreateTable = computed(() => {
  const node = activeNode.value;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  const databaseType = tableStructureDatabaseTypeForConnection(config);
  const supportsHBaseTableCreation = config?.db_type === "hbase" && !connectionIsEffectivelyReadOnly(config);
  return (
    (node.type === "database" || node.type === "schema" || node.type === "group-tables") &&
    !isSqlServerLinkedNode(node) &&
    (hasTableStructureDatabaseContext(databaseType, node.database, node.schema) || isSundbDefaultDatabaseForCreate(node, databaseType)) &&
    (supportsHBaseTableCreation || supportsTableStructureEditing(databaseType))
  );
});

function isSundbDefaultDatabaseForCreate(node: TreeNode, databaseType?: DatabaseType): boolean {
  return databaseType === "sundb" && node.type === "database" && node.database === "";
}

const canCreateDatabase = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return activeNode.value.type === "connection" && canCreateConnectionNamespace(config);
});

function canCreateDatabaseFromNode(node: TreeNode): boolean {
  if (node.type !== "connection" && node.type !== "database" && node.type !== "mongo-db") return false;
  if (!node.connectionId || isSqlServerLinkedNode(node)) return false;
  const target = connectionNamespaceCreationTarget(connectionStore.getConfig(node.connectionId));
  return target === "database" || target === "special";
}

const canCreateNacosNamespace = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return activeNode.value.type === "connection" && config?.db_type === "nacos" && !connectionIsEffectivelyReadOnly(config);
});

const canEditNacosNamespace = computed(() => {
  if (activeNode.value.type !== "nacos-namespace" || !activeNode.value.connectionId || !activeNode.value.nacosNamespace) return false;
  const config = connectionStore.getConfig(activeNode.value.connectionId);
  return config?.db_type === "nacos" && !connectionIsEffectivelyReadOnly(config);
});

const canDeleteNacosNamespace = computed(() => canEditNacosNamespace.value);

const isDuckDbConnection = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return activeNode.value.type === "connection" && config?.db_type === "duckdb" && connectionNamespaceCreationTarget(config) === "attach";
});

const isSqliteAttachConnection = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return activeNode.value.type === "connection" && config?.db_type === "sqlite" && connectionNamespaceCreationTarget(config) === "attach";
});

const isConnectionSchemaCreation = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return activeNode.value.type === "connection" && connectionNamespaceCreationTarget(config) === "schema";
});

const canSetCreateDatabaseCharset = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return connectionNamespaceCreationTarget(config) === "database" && supportsCreateDatabaseCharset(config?.db_type, config?.driver_profile);
});

const canSetCreateDatabaseLocale = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return connectionNamespaceCreationTarget(config) === "database" && supportsCreateDatabaseLocale(config?.db_type);
});

const canSetCreatePostgresEncoding = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return config?.db_type === "postgres" && effectiveDatabaseTypeForConnection(config) === "postgres" && connectionNamespaceCreationTarget(config) === "database";
});

const canDropDatabase = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return canDropDatabaseNode(activeNode.value, config);
});

const databasePropertyGroups = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return editableDatabasePropertyGroups(config, activeNode.value);
});

const canEditDatabaseProperties = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return canEditDatabasePropertiesForNode(config, activeNode.value) && !isSqlServerLinkedNode(activeNode.value);
});

const canEditDatabaseCharsetCollation = computed(() => databasePropertyGroups.value.includes("charsetCollation"));

const canEditDatabaseComment = computed(() => databasePropertyGroups.value.includes("databaseComment"));

const canRenameDatabase = computed(() => {
  const node = activeNode.value;
  if (node.type !== "database" || !node.database) return false;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  return !!config && !connectionIsEffectivelyReadOnly(config) && supportsDatabaseRename(config.db_type, config.driver_profile);
});

const renameObjectDialogTitle = computed(() => {
  const node = sidebarFormTarget.value ?? activeNode.value;
  if (node.type === "schema") return t("contextMenu.renameSchema");
  if (node.type === "database") return t("contextMenu.renameDatabaseTitle");
  return t("contextMenu.renameObjectTitle");
});

const canCreateSchema = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return canCreateDatabaseNodeNamespace(config, activeNode.value) && !isSqlServerLinkedNode(activeNode.value) && !connectionUsesDatabaseObjectTreeMode(config);
});

const canDropSchema = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  const dbType = effectiveDatabaseTypeForConnection(config);
  return activeNode.value.type === "schema" && !isXuguSyntheticTreeNode(config?.db_type, activeNode.value.type, activeNode.value.schema) && !isSqlServerLinkedNode(activeNode.value) && (usesTreeSchemaMode(dbType) || dbType === "dameng") && !connectionUsesDatabaseObjectTreeMode(config);
});

const canEditSchemaComment = computed(() => {
  const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
  return activeNode.value.type === "schema" && !!activeNode.value.database && !isXuguSyntheticTreeNode(config?.db_type, activeNode.value.type, activeNode.value.schema) && !connectionIsEffectivelyReadOnly(config) && supportsSchemaComment(effectiveDatabaseTypeForConnection(config));
});

const canBatchDropCascade = computed(() => {
  const targets = selectedBatchTableTargets();
  return targets.length > 1 && targets.every((node) => supportsDropTableCascade(databaseTypeForNode(node)));
});

const canBatchTruncateCascade = computed(() => {
  const targets = selectedBatchTruncateTargets();
  return targets.length > 1 && targets.every((node) => supportsTruncateTableCascade(databaseTypeForNode(node)));
});

async function refreshDropDatabasePreviewSql() {
  const node = activeNode.value;
  if (node.type === "mongo-db") {
    dropDatabasePreviewSql.value = `db.getSiblingDB(${JSON.stringify(node.label)}).dropDatabase();`;
    return;
  }
  if (node.type === "vector-database") {
    dropDatabasePreviewSql.value = `POST /v2/vectordb/databases/drop\n{"dbName":${JSON.stringify(node.database || node.label)}}`;
    return;
  }
  dropDatabasePreviewSql.value = "";
  dropDatabasePreviewSql.value = await buildDropDatabaseSql({
    databaseType: currentDatabaseType(),
    name: node.label,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    closeExistingConnections: dropDatabaseCloseExistingConnections.value,
  }).catch(() => "");
}

async function refreshDropSchemaPreviewSql() {
  const node = activeNode.value;
  dropSchemaPreviewSql.value = "";
  dropSchemaPreviewSql.value = await buildDropSchemaSql({
    databaseType: currentDatabaseType(),
    name: node.label,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
  }).catch(() => "");
}

function databasePropertyName(): string {
  return activeNode.value.database || activeNode.value.label;
}

function resultColumnValue(result: { columns?: string[]; rows?: unknown[] }, names: string[]): string {
  const firstRow = result.rows?.[0];
  if (Array.isArray(firstRow)) {
    const lowerNames = names.map((name) => name.toLowerCase());
    const index = Math.max(0, result.columns?.findIndex((column) => lowerNames.includes(column.toLowerCase())) ?? 0);
    return firstRow[index] == null ? "" : String(firstRow[index]);
  }
  if (firstRow && typeof firstRow === "object") {
    const record = firstRow as Record<string, unknown>;
    const key = Object.keys(record).find((column) => names.some((name) => name.toLowerCase() === column.toLowerCase()));
    const value = key ? record[key] : undefined;
    return value == null ? "" : String(value);
  }
  return "";
}

function databasePropertyEditOptions() {
  if (!canEditDatabaseProperties.value) return null;
  const base = {
    databaseType: currentDatabaseType(),
    driverProfile: activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId)?.driver_profile : undefined,
    target: "database" as const,
    name: databasePropertyName(),
    identifierQuote: connectionStore.connectionIdentifierQuote?.(activeNode.value.connectionId),
  };
  if (canEditDatabaseCharsetCollation.value) {
    return {
      ...base,
      charset: editDatabaseCharset.value,
      collation: editDatabaseCollation.value,
    };
  }
  if (canEditDatabaseComment.value) {
    return {
      ...base,
      comment: editDatabaseCommentText.value,
    };
  }
  return null;
}

async function refreshEditDatabasePropertiesPreviewSql() {
  editDatabasePropertiesPreviewSql.value = "";
  const options = databasePropertyEditOptions();
  if (!options) return;
  editDatabasePropertiesPreviewSql.value = await buildUpdateDatabasePropertiesSql(options).catch(() => "");
}

async function loadDatabaseCharsetProperties() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  const sql = `SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${databasePropertyName().replace(/'/g, "''")}';`;
  const result = await api.executeQuery(node.connectionId, databasePropertyName(), sql, undefined, undefined, { maxRows: 1 });
  const charset = resultColumnValue(result, ["charset", "DEFAULT_CHARACTER_SET_NAME"]);
  const collation = resultColumnValue(result, ["collation", "DEFAULT_COLLATION_NAME"]);
  if (charset) editDatabaseCharset.value = charset;
  if (collation) editDatabaseCollation.value = collation;
}

async function loadDatabaseCommentProperty() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  const sql = buildGetDatabaseCommentSql({
    databaseType: currentDatabaseType(),
    name: databasePropertyName(),
  });
  const result = await api.executeQuery(node.connectionId, databasePropertyName(), sql, undefined, undefined, { maxRows: 1 });
  editDatabaseCommentText.value = resultColumnValue(result, ["comment"]);
}

async function openEditDatabasePropertiesDialog() {
  const node = activeNode.value;
  if (!canEditDatabaseProperties.value || !node.connectionId) return;
  editDatabasePropertiesLoading.value = true;
  editDatabaseCharset.value = "utf8mb4";
  editDatabaseCollation.value = "utf8mb4_unicode_ci";
  editDatabaseCommentText.value = "";
  editDatabasePropertiesPreviewSql.value = "";
  createDatabaseCharsetOptions.value = fallbackCreateDatabaseCharset.charsets;
  createDatabaseCollationsByCharset.value = fallbackCreateDatabaseCharset.collationsByCharset;
  showEditDatabasePropertiesDialog.value = true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    if (canEditDatabaseCharsetCollation.value) {
      await loadCreateDatabaseCharsetMetadata("edit");
      await loadDatabaseCharsetProperties().catch(() => undefined);
    } else if (canEditDatabaseComment.value) {
      await loadDatabaseCommentProperty().catch(() => undefined);
    }
    await refreshEditDatabasePropertiesPreviewSql();
  } finally {
    editDatabasePropertiesLoading.value = false;
  }
}

async function confirmEditDatabaseProperties() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  const propertyGroups = editableDatabasePropertyGroups(config, node);
  if (!propertyGroups.length || !node.connectionId || editDatabasePropertiesLoading.value) return;
  editDatabasePropertiesLoading.value = true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const base = {
      databaseType: databaseTypeForNode(node),
      driverProfile: config?.driver_profile,
      target: "database" as const,
      name: node.database || node.label,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    };
    const options = propertyGroups.includes("charsetCollation") ? { ...base, charset: editDatabaseCharset.value, collation: editDatabaseCollation.value } : propertyGroups.includes("databaseComment") ? { ...base, comment: editDatabaseCommentText.value } : null;
    if (!options) return;
    const sql = await buildUpdateDatabasePropertiesSql(options);
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database || node.label });
    // The shared production gate declined the DDL (confirmation cancelled or a
    // read-only connection), so nothing was sent and nothing succeeded.
    if (!executed) return;
    toast(t("contextMenu.editDatabasePropertiesSuccess", { name: node.label }), 3000);
    showEditDatabasePropertiesDialog.value = false;
    await connectionStore.loadDatabases(node.connectionId, { force: true });
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: translateBackendError(t, e) }), { persistent: true });
  } finally {
    editDatabasePropertiesLoading.value = false;
  }
}

watch([editDatabaseCharset, editDatabaseCollation, editDatabaseCommentText], () => {
  if (showEditDatabasePropertiesDialog.value) void refreshEditDatabasePropertiesPreviewSql();
});

async function refreshSchemaCommentPreviewSql() {
  const node = activeNode.value;
  if (!canEditSchemaComment.value) {
    schemaCommentPreviewSql.value = "";
    return;
  }
  schemaCommentPreviewSql.value = await buildUpdateDatabasePropertiesSql({
    databaseType: currentDatabaseType(),
    target: "schema",
    name: node.schema || node.label,
    comment: schemaCommentText.value,
    identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
  }).catch(() => "");
}

watch(schemaCommentText, () => {
  if (showEditSchemaCommentDialog.value) void refreshSchemaCommentPreviewSql();
});

function schemaCommentFromResult(result: { columns?: string[]; rows?: unknown[] }): string {
  return resultColumnValue(result, ["comment"]);
}

async function openEditSchemaCommentDialog() {
  const node = activeNode.value;
  if (!canEditSchemaComment.value || !node.connectionId || !node.database) return;
  schemaCommentText.value = "";
  schemaCommentLoading.value = true;
  showEditSchemaCommentDialog.value = true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const sql = buildGetSchemaCommentSql({
      databaseType: currentDatabaseType(),
      name: node.schema || node.label,
    });
    const result = await api.executeQuery(node.connectionId, node.database, sql, node.schema, undefined, { maxRows: 1 });
    schemaCommentText.value = schemaCommentFromResult(result);
    await refreshSchemaCommentPreviewSql();
  } catch {
    schemaCommentText.value = "";
    await refreshSchemaCommentPreviewSql();
  } finally {
    schemaCommentLoading.value = false;
  }
}

async function confirmEditSchemaComment() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  if (!canEditSchemaComment.value || !node.connectionId || !node.database || schemaCommentLoading.value) return;
  schemaCommentLoading.value = true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const sql = await buildUpdateDatabasePropertiesSql({
      databaseType: databaseTypeForNode(node),
      target: "schema",
      name: node.schema || node.label,
      comment: schemaCommentText.value,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    });
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: node.schema });
    if (!executed) return;
    toast(t("contextMenu.editSchemaCommentSuccess", { name: node.label }), 3000);
    showEditSchemaCommentDialog.value = false;
    await connectionStore.loadSchemas(node.connectionId, node.database, { force: true });
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: translateBackendError(t, e) }), { persistent: true });
  } finally {
    schemaCommentLoading.value = false;
  }
}

async function openCreateDatabase() {
  if (isDuckDbConnection.value) {
    await createDuckDbAttachedDatabaseFile();
    return;
  }
  if (isSqliteAttachConnection.value) {
    await attachSqliteDatabaseFile();
    return;
  }
  openCreateDatabaseDialog();
}

function openCreateDatabaseDialog() {
  createDatabaseName.value = "";
  createDatabaseCharset.value = "utf8mb4";
  createDatabaseCollation.value = "utf8mb4_unicode_ci";
  createDatabaseUsers.value = [];
  createDatabaseSelectedUsers.value = [];
  createDatabaseUsersLoading.value = false;
  createDatabaseAuthorizationPlan.value = undefined;
  createDatabasePreviewSql.value = "";
  createDatabaseAuthorizationResults.value = [];
  createDatabaseCharsetOptions.value = fallbackCreateDatabaseCharset.charsets;
  createDatabaseCollationsByCharset.value = fallbackCreateDatabaseCharset.collationsByCharset;
  showCreateDatabaseDialog.value = true;
  if (canSetCreatePostgresEncoding.value) {
    createDatabaseCharsetOptions.value = ["", ...POSTGRES_DATABASE_ENCODINGS];
    createDatabaseCollationsByCharset.value = {};
    createDatabaseCharset.value = "";
    createDatabaseCollation.value = "";
  } else if (canSetCreateDatabaseLocale.value) {
    // GBase 8s / Informix: the "charset" control selects the new database's DB_LOCALE, which the
    // agent applies by opening the CREATE DATABASE session with it. Seed a UTF-8 default, then
    // repopulate the options with the collations already present on the connected instance.
    createDatabaseCharsetOptions.value = [...GBASE8S_DATABASE_LOCALES];
    createDatabaseCollationsByCharset.value = {};
    createDatabaseCharset.value = DEFAULT_GBASE8S_DATABASE_LOCALE;
    createDatabaseCollation.value = "";
    void loadGbase8sDatabaseLocales();
  } else if (canSetCreateDatabaseCharset.value) {
    void loadCreateDatabaseCharsetMetadata();
  }
  void loadCreateDatabaseUsers();
}

let createDatabaseUsersRequestId = 0;

async function loadCreateDatabaseUsers() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  if (!node.connectionId) return;
  const connectionId = node.connectionId;
  const requestId = ++createDatabaseUsersRequestId;
  const requestOwner = sidebarTreeDialogOwner.value;
  const requestIsActive = () => requestId === createDatabaseUsersRequestId && sidebarTreeDialogOwner.value === requestOwner && sidebarFormTarget.value?.connectionId === connectionId && showCreateDatabaseDialog.value;
  const config = connectionStore.getConfig(node.connectionId);
  const userProvider = resolveDatabaseUserAdminProviderForConnection(config);
  if (!userProvider) return;
  createDatabaseUsersLoading.value = true;
  try {
    await connectionStore.ensureConnected(connectionId);
    try {
      const result = await api.executeQuery(connectionId, "", userProvider.listUsersSql(), undefined, undefined, { maxRows: 5000 });
      if (requestIsActive()) createDatabaseUsers.value = userProvider.parseUsers(result);
    } catch (error) {
      if (!userProvider.fallbackListUsersSql || !userProvider.parseFallbackUsers) throw error;
      const result = await api.executeQuery(connectionId, "", userProvider.fallbackListUsersSql(), undefined, undefined, { maxRows: 5000 });
      if (requestIsActive()) createDatabaseUsers.value = userProvider.parseFallbackUsers(result);
    }
  } catch (error: any) {
    if (requestIsActive()) {
      createDatabaseUsers.value = [];
      toast(t("contextMenu.createDatabaseUsersLoadFailed", { message: error?.message || String(error) }), 5000);
    }
  } finally {
    if (requestIsActive()) createDatabaseUsersLoading.value = false;
  }
}

function createDatabaseUserKey(user: DatabaseUserIdentity): string {
  return `${user.user}\u0000${user.host}`;
}

function createDatabaseUserLabel(user: DatabaseUserIdentity): string {
  const node = sidebarFormTarget.value ?? activeNode.value;
  const provider = resolveDatabaseUserAdminProviderForConnection(connectionStore.getConfig(node.connectionId || ""));
  return provider?.label(user) ?? user.user;
}

function createDatabaseUserSelected(user: DatabaseUserIdentity): boolean {
  const key = createDatabaseUserKey(user);
  return createDatabaseSelectedUsers.value.some((selected) => createDatabaseUserKey(selected) === key);
}

function toggleCreateDatabaseUser(user: DatabaseUserIdentity) {
  const key = createDatabaseUserKey(user);
  if (createDatabaseSelectedUsers.value.some((selected) => createDatabaseUserKey(selected) === key)) {
    createDatabaseSelectedUsers.value = createDatabaseSelectedUsers.value.filter((selected) => createDatabaseUserKey(selected) !== key);
  } else {
    createDatabaseSelectedUsers.value = [...createDatabaseSelectedUsers.value, user];
  }
}

function openConnectionNamespaceCreation() {
  if (isConnectionSchemaCreation.value) {
    openCreateSchemaDialog();
    return;
  }
  void openCreateDatabase();
}

function createDatabaseForSelection(node: TreeNode): boolean {
  if (!canCreateDatabaseFromNode(node)) return false;
  activateRuntimeNode(node);
  claimTreeItemDialogOwnership();
  routeTreeItemDialogController(node);
  openCreateDatabaseDialog();
  return true;
}

function createDatabaseMenuItem(node: TreeNode): ContextMenuItem {
  return {
    sidebarActionId: "contextMenu.createDatabase",
    label: node.type === "connection" ? connectionNamespaceCreationLabel() : t("contextMenu.createDatabase"),
    action: node.type === "connection" ? openConnectionNamespaceCreation : openCreateDatabaseDialog,
    icon: Plus,
    shortcut: canCreateDatabaseFromNode(node) ? settingsStore.editorSettings.shortcuts.createSidebarDatabase : undefined,
  };
}

function connectionNamespaceCreationLabel() {
  if (isDuckDbConnection.value) return t("contextMenu.createDuckDbFile");
  if (isSqliteAttachConnection.value) return t("contextMenu.attachSqliteDatabase");
  if (isConnectionSchemaCreation.value) return t("contextMenu.createSchema");
  return t("contextMenu.createDatabase");
}

function updateCreateDatabaseCharset(value: string) {
  const previousCharset = createDatabaseCharset.value;
  createDatabaseCharset.value = value;
  createDatabaseCollation.value = nextCreateDatabaseCollation(value, previousCharset, createDatabaseCollation.value, createDatabaseCollationsByCharset.value);
}

function updateEditDatabaseCharset(value: string) {
  const previousCharset = editDatabaseCharset.value;
  editDatabaseCharset.value = value;
  editDatabaseCollation.value = nextCreateDatabaseCollation(value, previousCharset, editDatabaseCollation.value, createDatabaseCollationsByCharset.value);
}

async function loadCreateDatabaseCharsetMetadata(target: "create" | "edit" = "create") {
  const node = activeNode.value;
  if (!node.connectionId || createDatabaseCharsetLoading.value) return;
  createDatabaseCharsetLoading.value = true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const [charsetResult, collationResult] = await Promise.all([api.executeQuery(node.connectionId, "", "SHOW CHARACTER SET", undefined, undefined, { maxRows: 1000 }), api.executeQuery(node.connectionId, "", "SHOW COLLATION", undefined, undefined, { maxRows: 10000 })]);
    if (target === "create" && !showCreateDatabaseDialog.value) return;
    if (target === "edit" && !showEditDatabasePropertiesDialog.value) return;
    const metadata = parseCreateDatabaseCharsetMetadata(charsetResult, collationResult);
    createDatabaseCharsetOptions.value = metadata.charsets;
    createDatabaseCollationsByCharset.value = metadata.collationsByCharset;
    const selectedCharset = target === "create" ? createDatabaseCharset.value : editDatabaseCharset.value;
    if (!createDatabaseCharsetOptions.value.includes(selectedCharset) && createDatabaseCharsetOptions.value.length) {
      if (target === "create") {
        updateCreateDatabaseCharset(createDatabaseCharsetOptions.value[0]);
      } else {
        updateEditDatabaseCharset(createDatabaseCharsetOptions.value[0]);
      }
    } else {
      if (target === "create") {
        createDatabaseCollation.value = nextCreateDatabaseCollation(createDatabaseCharset.value, createDatabaseCharset.value, createDatabaseCollation.value, createDatabaseCollationsByCharset.value);
      } else {
        editDatabaseCollation.value = nextCreateDatabaseCollation(editDatabaseCharset.value, editDatabaseCharset.value, editDatabaseCollation.value, createDatabaseCollationsByCharset.value);
      }
    }
  } catch {
    createDatabaseCharsetOptions.value = fallbackCreateDatabaseCharset.charsets;
    createDatabaseCollationsByCharset.value = fallbackCreateDatabaseCharset.collationsByCharset;
  } finally {
    createDatabaseCharsetLoading.value = false;
  }
}

async function loadGbase8sDatabaseLocales() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  createDatabaseCharsetLoading.value = true;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const result = await api.executeQuery(node.connectionId, "", "SELECT DISTINCT dbs_collate FROM sysmaster:sysdbslocale ORDER BY 1", undefined, undefined, { maxRows: 500 });
    if (!showCreateDatabaseDialog.value) return;
    const idx = result.columns.findIndex((column) => column.trim().toLowerCase() === "dbs_collate");
    const locales = [...new Set(result.rows.map((row) => String(row[idx >= 0 ? idx : 0] ?? "").trim()).filter(Boolean))];
    if (!locales.length) throw new Error("no collations");
    createDatabaseCharsetOptions.value = locales;
    createDatabaseCollationsByCharset.value = {};
    if (!locales.includes(createDatabaseCharset.value)) {
      updateCreateDatabaseCharset(defaultGbase8sDatabaseLocale(locales));
    }
  } catch {
    createDatabaseCharsetOptions.value = [...GBASE8S_DATABASE_LOCALES];
    createDatabaseCollationsByCharset.value = {};
    if (!createDatabaseCharsetOptions.value.includes(createDatabaseCharset.value)) {
      updateCreateDatabaseCharset(DEFAULT_GBASE8S_DATABASE_LOCALE);
    }
  } finally {
    createDatabaseCharsetLoading.value = false;
  }
}

function ensureDuckDbFileExtension(path: string): string {
  return /\.(duckdb|db)$/i.test(path) ? path : `${path}.duckdb`;
}

async function createDuckDbAttachedDatabaseFile() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  if (!isTauriRuntime()) {
    toast(t("contextMenu.createDuckDbFileDesktopOnly"), 4000);
    return;
  }

  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const selectedPath = await save({
      defaultPath: "database.duckdb",
      filters: [{ name: "DuckDB", extensions: ["duckdb", "db"] }],
    });
    if (!selectedPath) return;

    const path = ensureDuckDbFileExtension(selectedPath);
    await connectionStore.ensureConnected(node.connectionId);
    const existingDatabases = await api.listDatabases(node.connectionId);
    const name = uniqueAttachedDatabaseName(
      attachedDatabaseNameFromPath(path, "duckdb_database"),
      existingDatabases.map((database) => database.name),
    );
    const sql = await buildDuckDbAttachDatabaseSql(path, name);
    const executionResult = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: "" });
    if (executionResult === undefined) return;

    const config = connectionStore.getConfig(node.connectionId);
    if (config) {
      await connectionStore.updateConnection({
        ...config,
        attached_databases: [...(config.attached_databases ?? []), { name, path }],
      });
    }
    await connectionStore.ensureVisibleDatabase(node.connectionId, name);
    await connectionStore.loadDatabases(node.connectionId, { force: true });
    const nodeId = `${node.connectionId}:${name}`;
    connectionStore.connectionMultiSelectActive = false;
    connectionStore.selectedTreeNodeId = nodeId;
    connectionStore.selectedTreeNodeIds = [nodeId];
    connectionStore.treeSelectionAnchorId = nodeId;
    toast(t("contextMenu.createDuckDbFileSuccess", { name }), 3000);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function attachSqliteDatabaseFile() {
  const node = activeNode.value;
  if (!node.connectionId) return;
  if (!isTauriRuntime()) {
    toast(t("contextMenu.attachSqliteDatabaseDesktopOnly"), 4000);
    return;
  }

  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      title: t("contextMenu.attachSqliteDatabase"),
      multiple: false,
      filters: [{ name: "SQLite", extensions: SQLITE_DATABASE_FILE_EXTENSIONS }],
    });
    const path = Array.isArray(selected) ? selected[0] : selected;
    if (!path || typeof path !== "string") return;

    await connectionStore.ensureConnected(node.connectionId);
    const existingDatabases = await api.listDatabases(node.connectionId);
    const name = uniqueAttachedDatabaseName(
      attachedDatabaseNameFromPath(path, "sqlite_database"),
      existingDatabases.map((database) => database.name),
      ["main", "temp"],
    );
    const sql = await buildSqliteAttachDatabaseSql(path, name);
    const executionResult = await executeTreeNodeSqlWithProductionGuard(node, sql, { database: "" });
    if (executionResult === undefined) return;

    const config = connectionStore.getConfig(node.connectionId);
    if (config) {
      await connectionStore.updateConnection({
        ...config,
        attached_databases: [...(config.attached_databases ?? []), { name, path }],
      });
    }
    await connectionStore.ensureVisibleDatabase(node.connectionId, name);
    await connectionStore.loadDatabases(node.connectionId, { force: true });
    const nodeId = `${node.connectionId}:${name}`;
    connectionStore.connectionMultiSelectActive = false;
    connectionStore.selectedTreeNodeId = nodeId;
    connectionStore.selectedTreeNodeIds = [nodeId];
    connectionStore.treeSelectionAnchorId = nodeId;
    toast(t("contextMenu.attachSqliteDatabaseSuccess", { name }), 3000);
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function confirmCreateDatabase() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  const name = createDatabaseName.value.trim();
  if (!name || !node.connectionId) return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const config = connectionStore.getConfig(node.connectionId);
    if (config?.db_type === "mongodb") {
      const plan: AuthorizationPlan = {
        steps: [
          {
            id: "create-database",
            label: `create database ${name}`,
            database: "",
            sql: mongoCreateDatabasePreview(name),
            operation: "createDatabase",
            targetDatabase: name,
          },
        ],
      };
      createDatabaseAuthorizationPlan.value = plan;
      createDatabasePreviewSql.value = authorizationPlanSql(plan);
      createDatabaseAuthorizationResults.value = [];
      showCreateDatabaseDialog.value = false;
      showCreateDatabasePreviewDialog.value = true;
      return;
    }
    const sql = await buildCreateDatabaseSql({
      databaseType: config?.db_type,
      driverProfile: config?.driver_profile,
      target: "database",
      name,
      charset: createDatabaseCharset.value,
      collation: createDatabaseCollation.value,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    });
    const provider = resolveDatabaseUserAdminProviderForConnection(config);
    const plan: AuthorizationPlan = provider
      ? buildCreateDatabaseAuthorizationPlan({ provider, database: name, createSql: sql, users: createDatabaseSelectedUsers.value })
      : { steps: [{ id: "create-database", label: `create database ${name}`, database: "", sql, operation: "createDatabase", targetDatabase: name }] };
    createDatabaseAuthorizationPlan.value = plan;
    createDatabasePreviewSql.value = authorizationPlanSql(plan);
    createDatabaseAuthorizationResults.value = [];
    showCreateDatabaseDialog.value = false;
    showCreateDatabasePreviewDialog.value = true;
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function applyCreateDatabaseAuthorizationPlan() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  const plan = createDatabaseAuthorizationPlan.value;
  const name = createDatabaseName.value.trim();
  if (!node.connectionId || !plan || createDatabaseAuthorizationApplying.value) return;
  createDatabaseAuthorizationApplying.value = true;
  try {
    const config = connectionStore.getConfig(node.connectionId);
    const isMongoDatabaseCreation = config?.db_type === "mongodb";
    const executePlan = () =>
      executeAuthorizationPlan(plan, async (step) => {
        if (isMongoDatabaseCreation && step.operation === "createDatabase") {
          await api.mongoCreateDatabase(node.connectionId!, name);
          return [];
        }
        return api.executeMulti(node.connectionId!, step.database, step.sql, undefined, undefined, { maxRows: 1000, continueOnError: true });
      });
    const results = isMongoDatabaseCreation
      ? await executeWithProductionContextGuard({
          connection: config,
          database: name,
          reviewText: createDatabasePreviewSql.value,
          source: t("production.sourceSidebar"),
          execute: executePlan,
        })
      : await executeWithProductionSqlGuard({
          connection: config,
          database: "",
          sql: createDatabasePreviewSql.value,
          source: t("production.sourceSidebar"),
          execute: executePlan,
        });
    if (!results) return;
    const displayResults = results.map((result) => ({
      ...result,
      message: result.message && result.step.operation === "createDatabase" ? appendCreateDatabaseErrorHint(config?.db_type, result.message, t) : result.message,
    }));
    createDatabaseAuthorizationResults.value = displayResults;
    const created = displayResults.some((result) => result.step.id === "create-database" && result.status === "success");
    const status = authorizationPlanStatus(displayResults);
    if (created) {
      await connectionStore.ensureVisibleDatabase(node.connectionId, name);
      if (isMongoDatabaseCreation) {
        await connectionStore.loadMongoDatabases(node.connectionId);
      } else {
        await connectionStore.loadDatabases(node.connectionId, { force: true });
      }
    }
    toast(t(status === "success" ? "contextMenu.createDatabaseSuccess" : status === "partial" ? "contextMenu.createDatabasePartial" : "contextMenu.createDatabaseFailed", { name }), status === "success" ? 3000 : { persistent: true });
  } catch (error: any) {
    const message = appendCreateDatabaseErrorHint(connectionStore.getConfig(node.connectionId)?.db_type, error?.message || String(error), t);
    toast(t("contextMenu.tableOperationFailed", { message }), { persistent: true });
  } finally {
    createDatabaseAuthorizationApplying.value = false;
  }
}

function createDatabaseAuthorizationStepLabel(result: AuthorizationStepResult): string {
  const step = result.step;
  if (step.operation === "createDatabase") return t("contextMenu.createDatabaseStep", { database: step.targetDatabase });
  if (step.operation === "grantDatabase") return t("contextMenu.createDatabaseGrantStep", { user: step.subject, database: step.targetDatabase });
  if (step.operation === "grantCurrentObjects") {
    return t("userAdmin.stepGrantCurrentObjects", {
      user: step.subject,
      database: step.targetDatabase,
      schema: step.schema,
      scope: createDatabaseAuthorizationScopeLabel(step.objectScope),
    });
  }
  if (step.operation === "grantFutureObjects") {
    return step.owner
      ? t("userAdmin.stepGrantFutureObjectsForOwner", { user: step.subject, database: step.targetDatabase, owner: step.owner, scope: createDatabaseAuthorizationScopeLabel(step.objectScope) })
      : t("userAdmin.stepGrantFutureObjects", { user: step.subject, database: step.targetDatabase, scope: createDatabaseAuthorizationScopeLabel(step.objectScope) });
  }
  return step.label;
}

function createDatabaseAuthorizationScopeLabel(scope: AuthorizationStepResult["step"]["objectScope"]): string {
  if (scope === "schemas") return t("userAdmin.scopeSchemas");
  if (scope === "tables") return t("userAdmin.scopeTables");
  if (scope === "sequences") return t("userAdmin.scopeSequences");
  if (scope === "functions") return t("userAdmin.scopeFunctions");
  return "";
}

function dropDatabase() {
  dropDatabaseCloseExistingConnections.value = supportsDropDatabaseCloseConnections(databaseTypeForNode(activeNode.value));
  void refreshDropDatabasePreviewSql();
  dropDatabaseLoading.value = false;
  showDropDatabaseConfirm.value = true;
}

async function confirmDropDatabase() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  if (node.type === "mongo-db") {
    await confirmDropMongoDatabase();
    return;
  }
  if (node.type === "vector-database") {
    await confirmDropMilvusDatabase();
    return;
  }

  const connectionId = node.connectionId;
  if (!connectionId || dropDatabaseLoading.value || !canDropDatabaseNode(node, connectionStore.getConfig(connectionId))) return false;
  dropDatabaseLoading.value = true;
  try {
    await connectionStore.ensureConnected(connectionId);
    const closeExistingConnections = dropDatabaseCloseExistingConnections.value && supportsDropDatabaseCloseConnections(databaseTypeForNode(node));
    const sql =
      dropDatabasePreviewSql.value ||
      (await buildDropDatabaseSql({
        databaseType: databaseTypeForNode(node),
        name: node.label,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
        closeExistingConnections,
      }));
    const executed = await executeTreeNodeSqlWithProductionGuard(node, sql, {
      database: "",
      beforeExecute: closeExistingConnections ? () => connectionStore.closeDatabaseConnection(connectionId, node.label) : undefined,
    });
    if (!executed) return;
    connectionStore.updateDatabaseVGroupMember(node);
    toast(t("contextMenu.dropDatabaseSuccess", { name: node.label }), 3000);
    try {
      await connectionStore.loadDatabases(connectionId, { force: true });
    } catch {
      // The database was already dropped successfully above; if this refresh
      // itself fails (e.g. a network blip), evict the node directly instead
      // of leaving the deleted database showing in the tree.
      connectionStore.removeTreeNode(node.id);
    }
    showDropDatabaseConfirm.value = false;
    notifyDatabaseBrowserMutation({ connectionId, database: node.database || node.label, operation: "drop-database" });
    queryStore.closeDatabaseTabs(connectionId, node.database || node.label);
  } catch (e: any) {
    const message = e?.message || String(e);
    const otherSessions = dropDatabaseOtherSessionCount(message);
    if (otherSessions === undefined) toast(t("contextMenu.tableOperationFailed", { message }), { persistent: true });
    else toast(otherSessions === null ? t("contextMenu.dropDatabaseInUse", { name: node.label }) : t("contextMenu.dropDatabaseInUseSessions", { name: node.label, count: otherSessions }), { persistent: true });
  } finally {
    dropDatabaseLoading.value = false;
  }
}

function openCreateSchemaDialog() {
  createSchemaName.value = "";
  showCreateSchemaDialog.value = true;
}

async function confirmCreateSchema() {
  const node = sidebarFormTarget.value ?? activeNode.value;
  const name = createSchemaName.value.trim();
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  const isConnectionLevelSchemaCreation = node.type === "connection" && connectionNamespaceCreationTarget(config) === "schema";
  const targetDatabase = isConnectionLevelSchemaCreation ? "" : node.database;
  if (!name || !node.connectionId || (!targetDatabase && !isConnectionLevelSchemaCreation)) return;
  showCreateSchemaDialog.value = false;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    const sql = await buildCreateSchemaSql({
      databaseType: effectiveDatabaseTypeForConnection(config),
      name,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
    });
    await executeTreeNodeSqlWithProductionGuard(node, sql, { database: targetDatabase || "" });
    toast(t("contextMenu.createSchemaSuccess", { name }), 3000);
    if (isConnectionLevelSchemaCreation) {
      await connectionStore.loadDatabases(node.connectionId, { force: true });
    } else if (config?.db_type === "sqlserver") {
      await connectionStore.loadSqlServerDatabaseObjects(node.connectionId, targetDatabase || "", { force: true });
    } else {
      await connectionStore.loadSchemas(node.connectionId, targetDatabase || "", { force: true });
    }
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

function dropSchema() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  if (isXuguSyntheticTreeNode(config?.db_type, node.type, node.schema)) return;
  void refreshDropSchemaPreviewSql();
  showDropSchemaConfirm.value = true;
}

async function confirmDropSchema() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  if (!node.connectionId || !node.database) return;
  try {
    const config = connectionStore.getConfig(node.connectionId);
    if (isXuguSyntheticTreeNode(config?.db_type, node.type, node.schema)) return;
    await connectionStore.ensureConnected(node.connectionId);
    const dbType = effectiveDatabaseTypeForConnection(config);
    let dropExecutionSchema: string | null = null;
    if (dbType === "dameng") {
      dropExecutionSchema = damengDropSchemaExecutionSchema(config?.username, node.label);
      if (!dropExecutionSchema) throw new Error(t("contextMenu.dropDamengSchemaRequiresDifferentDba"));
    }
    const sql =
      dropSchemaPreviewSql.value ||
      (await buildDropSchemaSql({
        databaseType: databaseTypeForNode(node),
        name: node.label,
        identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      }));
    await executeTreeNodeSqlWithProductionGuard(node, sql, { database: node.database, schema: dropExecutionSchema });
    toast(t("contextMenu.dropSchemaSuccess", { name: node.label }), 3000);
    if (config?.db_type === "sqlserver") {
      await connectionStore.loadSqlServerDatabaseObjects(node.connectionId, node.database, { force: true });
    } else if (isSingleDatabase(dbType)) {
      await connectionStore.loadDatabases(node.connectionId, { force: true });
    } else {
      await connectionStore.loadSchemas(node.connectionId, node.database, { force: true });
    }
  } catch (e: any) {
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

function copyAsNewTable(source: TreeNode = activeNode.value) {
  if (!isDuplicateStructureSource(source)) return;
  if (databaseTypeForNode(source) === "victoriametrics") return;
  pasteTableFromClipboard.value = false;
  pasteTableMode.value = defaultPasteTableMode(databaseTypeForNode(source));
  pasteTableEntries.value = [
    {
      sourceName: source.label,
      targetName: `${source.label}_copy`,
      connectionId: source.connectionId,
      database: source.database,
      schema: normalizeTreeClipboardSchema(source.connectionId, source.database, source.schema),
      tableComment: source.comment,
    },
  ];
  showPasteDialog.value = true;
}

function isDuplicateStructureSource(node: TreeNode): node is DuplicateStructureSource {
  return node.type === "table" && !!node.connectionId && !!node.database;
}

function duplicateStructureSuccessMessage(name: string, plan: DuplicateTableStructurePlan) {
  const success = t("contextMenu.duplicateStructureSuccess", { name });
  return plan.commentMetadataIncomplete ? `${success}\n${t("contextMenu.duplicateStructureCommentsUnavailable")}` : success;
}

async function confirmDuplicateStructure() {
  const node = duplicateStructureSource.value || activeNode.value;
  return databaseTypeForNode(node) === "oceanbase-oracle" ? cloneDialog.run(confirmDuplicateStructureImpl) : confirmDuplicateStructureImpl();
}

async function confirmDuplicateStructureImpl() {
  const sourceNode = duplicateStructureSource.value || (isDuplicateStructureSource(activeNode.value) ? activeNode.value : null);
  const node = sourceNode ? { ...sourceNode } : null;
  const newName = duplicateTableName.value.trim();
  if (!newName || !node) return;
  if (databaseTypeForNode(node) === "victoriametrics") return;
  const databaseType = databaseTypeForNode(node);
  let identifierQuote = connectionStore.connectionIdentifierQuote?.(node.connectionId, databaseType === "kingbase" ? node.database : undefined);
  showDuplicateDialog.value = false;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    if (databaseType === "kingbase") identifierQuote = await connectionStore.ensureConnectionIdentifierQuote(node.connectionId, node.database);
    const plan = await buildDuplicateTableStructurePlan({
      connectionId: node.connectionId,
      database: node.database,
      catalog: node.catalog,
      databaseType,
      schema: node.schema,
      sourceName: node.label,
      targetName: newName,
      tableComment: node.comment,
      identifierQuote,
    });
    if (!(await cloneDialog.request([{ plan, scope: [node.connectionId, node.database, node.catalog || ""] }]))) return;
    const clone = plan.oceanbaseClone;
    const execute = clone
      ? (timeoutSecs: number) => executeOceanbaseTableClone(clone, (sql) => api.executeQuery(node.connectionId, node.database, sql, clone.targetSchema, undefined, { timeoutSecs, catalog: node.catalog }))
      : kingbaseDuplicateStructureTransaction(plan, {
          connectionId: node.connectionId,
          database: node.database,
          databaseType,
          schema: node.schema,
          catalog: node.catalog,
        });
    const executed = await executeTreeNodeSqlWithProductionGuard(node, plan.sql, {
      database: node.database,
      schema: node.schema,
      executeAsScript: plan.executeAsScript,
      execute,
    });
    if (!executed) return;
    toast(duplicateStructureSuccessMessage(newName, plan), plan.commentMetadataIncomplete ? 5000 : 3000);
    await refreshTableList(node);
  } catch (e: any) {
    if (e instanceof OceanbaseTableCloneError) {
      const refreshed = await Promise.allSettled([connectionStore.refreshObjectListTreeNode(node.connectionId, node.database, e.targetSchema)]);
      cloneDialog.showFailure(
        e,
        [],
        refreshed.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      );
      return;
    }
    if (databaseType === "oceanbase-oracle") {
      cloneDialog.showFailure(e);
      return;
    }
    toast(t("contextMenu.tableOperationFailed", { message: e?.message || String(e) }), { persistent: true });
  }
}

async function confirmPasteTable() {
  const databaseTypes = pasteTableEntries.value.filter((entry) => entry.targetName.trim()).map((entry) => (entry.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(entry.connectionId)) : undefined));
  if (databaseTypes.includes("oceanbase-oracle")) return cloneDialog.run(confirmPasteTableImpl);
  if (databaseTypes.every((type) => type === "mysql")) return confirmPasteTableImpl();

  const progressToast = toast(`${t("tableCopyTask.title")} · ${t("tableCopyTask.running")}`, { persistent: true, loading: true });
  try {
    await confirmPasteTableImpl();
  } finally {
    if (progressToast !== undefined) dismissToast(progressToast);
  }
}

async function confirmPasteTableImpl() {
  const entries = pasteTableEntries.value
    .filter((entry) => entry.targetName.trim())
    .map((entry) => {
      const databaseType = entry.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(entry.connectionId)) : undefined;
      return { ...entry, databaseType, identifierQuote: connectionStore.connectionIdentifierQuote?.(entry.connectionId, databaseType === "kingbase" ? entry.database : undefined) };
    });
  if (entries.length === 0) return;
  const shouldConsumeTableClipboard = pasteTableFromClipboard.value;
  const clipboardAtPasteStart = shouldConsumeTableClipboard ? connectionStore.treeClipboard : null;
  pasteTableFromClipboard.value = false;
  const mode = pasteTableMode.value;
  const copyData = pasteTableModeCopiesData(mode) && pasteTableDataCopySupported.value;
  showPasteDialog.value = false;
  if (entries.every((entry) => entry.databaseType === "mysql")) {
    const copies = entries.map((entry) => ({ ...entry, connection: { ...connectionStore.getConfig(entry.connectionId)! } }));
    const completed = await useTableCopyTaskStore().run(copies, mode);
    if (completed && shouldConsumeTableClipboard && connectionStore.treeClipboard === clipboardAtPasteStart) connectionStore.treeClipboard = null;
    return;
  }
  let successCount = 0;
  let pasteFailCount = 0;
  let firstPasteError: unknown;
  let refreshFailCount = 0;
  let refreshError: unknown;
  let pasteCancelled = false;
  let hasMutatedTable = false;
  const refreshTargets = new Map<string, { connectionId: string; database: string; schema?: string }>();
  const queueRefreshTarget = (entry: (typeof entries)[number]) => {
    const refreshKey = `${entry.connectionId}:${entry.database}:${entry.schema || ""}`;
    refreshTargets.set(refreshKey, {
      connectionId: entry.connectionId,
      database: entry.database,
      schema: entry.schema,
    });
  };
  const preparedClones = new Map<(typeof entries)[number], DuplicateTableStructurePlan>();
  if (mode !== "data-only") {
    try {
      for (const entry of entries.filter((item) => item.databaseType === "oceanbase-oracle")) {
        await connectionStore.ensureConnected(entry.connectionId);
        preparedClones.set(
          entry,
          await buildDuplicateTableStructurePlan({
            connectionId: entry.connectionId,
            database: entry.database,
            databaseType: entry.databaseType,
            schema: entry.schema,
            sourceName: entry.sourceName,
            targetName: entry.targetName.trim(),
            tableComment: entry.tableComment,
            identifierQuote: entry.identifierQuote,
          }),
        );
      }
      if (!(await cloneDialog.request([...preparedClones].map(([entry, plan]) => ({ plan, scope: [entry.connectionId, entry.database, ""] }))))) return;
    } catch (error) {
      cloneDialog.showFailure(
        error,
        entries.map((entry) => `${entry.schema || ""}.${entry.targetName}`),
      );
      return;
    }
  }
  let cloneFailure: { error: unknown; remaining: string[] } | undefined;
  let commentMetadataIncomplete = false;
  const completedCloneTargets: string[] = [];
  for (const entry of entries) {
    let targetName = entry.targetName.trim();
    let schema = entry.schema;
    let completedClone: OceanbaseTableClone | undefined;
    try {
      await connectionStore.ensureConnected(entry.connectionId);
      const databaseType = entry.databaseType;
      const identifierQuote = databaseType === "kingbase" ? await connectionStore.ensureConnectionIdentifierQuote(entry.connectionId, entry.database) : entry.identifierQuote;
      let sourceColumns: ColumnInfo[] | undefined;
      if (mode === "structure-and-data" || mode === "structure-only") {
        const plan =
          preparedClones.get(entry) ||
          (await buildDuplicateTableStructurePlan({
            connectionId: entry.connectionId,
            database: entry.database,
            databaseType,
            schema: entry.schema,
            sourceName: entry.sourceName,
            targetName,
            tableComment: entry.tableComment,
            identifierQuote,
            copyData,
          }));
        sourceColumns = plan.sourceColumns;
        const clone = plan.oceanbaseClone;
        if (clone) {
          targetName = clone.targetName;
          schema = clone.targetSchema;
        }
        const execute = clone ? (timeoutSecs: number) => executeOceanbaseTableClone(clone, (sql) => api.executeQuery(entry.connectionId, entry.database, sql, clone.targetSchema, undefined, { timeoutSecs })) : kingbaseDuplicateStructureTransaction(plan, entry);
        const structureExecuted = await executeTreeNodeSqlWithProductionGuard(entry, plan.sql, {
          database: entry.database,
          schema: entry.schema,
          executeAsScript: plan.executeAsScript,
          execute,
        });
        if (!structureExecuted) {
          pasteCancelled = true;
          break;
        }
        hasMutatedTable = true;
        commentMetadataIncomplete ||= !!plan.commentMetadataIncomplete;
        completedClone = plan.oceanbaseClone;
        queueRefreshTarget({ ...entry, schema });
      }
      if (copyData) {
        if (!sourceColumns) {
          sourceColumns = await api.getColumns(entry.connectionId, entry.database, entry.schema || "", entry.sourceName);
        }
        const dataCopyColumnOptions = tableDataCopyColumnOptions(databaseType, sourceColumns);
        if (dataCopyColumnOptions.columns.length === 0) {
          throw new Error("No writable columns available for table data copy.");
        }
        const dataSql = await buildCopyTableDataSql({
          databaseType,
          schema,
          sourceName: entry.sourceName,
          targetName,
          normalizeNewTargetName: mode === "structure-and-data" && databaseType !== "oceanbase-oracle",
          identifierQuote,
          ...dataCopyColumnOptions,
        });
        const clone = preparedClones.get(entry)?.oceanbaseClone;
        const dataExecuted = await executeTreeNodeSqlWithProductionGuard(entry, dataSql, {
          database: entry.database,
          schema,
          timeoutSecs: 0,
          execute: clone ? (timeoutSecs) => executeOceanbaseTableCloneData(clone, dataSql, (sql) => api.executeQuery(entry.connectionId, entry.database, sql, schema, undefined, { timeoutSecs })) : undefined,
        });
        if (!dataExecuted) {
          pasteCancelled = true;
          break;
        }
        hasMutatedTable = true;
        queueRefreshTarget(entry);
      }
      successCount++;
      if (preparedClones.has(entry)) completedCloneTargets.push(`${schema}.${targetName}`);
    } catch (caught: any) {
      // 在 catch 开头统一归一化克隆错误，保证块内后续所有引用都能拿到 e
      const e = completedClone && !(caught instanceof OceanbaseTableCloneError) ? oceanbaseCloneDataPreparationError(completedClone, caught) : caught;
      if (preparedClones.has(entry)) {
        queueRefreshTarget({ ...entry, schema: e instanceof OceanbaseTableCloneError ? e.targetSchema : schema });
        cloneFailure = {
          error: e,
          remaining: entries.slice(entries.indexOf(entry) + 1).map((pending) => {
            const clone = preparedClones.get(pending)?.oceanbaseClone;
            return `${clone?.targetSchema || pending.schema || ""}.${clone?.targetName || pending.targetName}`;
          }),
        };
        break;
      }
      pasteFailCount++;
      firstPasteError ??= caught;
      console.error(`Failed to paste table "${entry.sourceName}" -> "${targetName}":`, caught);
    }
  }
  for (const refreshTarget of refreshTargets.values()) {
    try {
      await connectionStore.refreshObjectListTreeNode(refreshTarget.connectionId, refreshTarget.database, refreshTarget.schema);
    } catch (e: any) {
      refreshFailCount++;
      refreshError ??= e;
      console.error(`Failed to refresh pasted tables for "${refreshTarget.database}"${refreshTarget.schema ? ` schema "${refreshTarget.schema}"` : ""}:`, e);
    }
  }
  if (cloneFailure) {
    cloneDialog.showFailure(cloneFailure.error, cloneFailure.remaining, refreshError ? [refreshError] : [], completedCloneTargets);
    return;
  }
  if (pasteCancelled) {
    if (hasMutatedTable && refreshFailCount === 0) {
      const warning = commentMetadataIncomplete ? `\n${t("contextMenu.duplicateStructureCommentsUnavailable")}` : "";
      toast(`${t("contextMenu.pasteTableCancelledAfterPartial")}${warning}`, 5000);
    }
    if (refreshFailCount > 0) {
      const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
      toast(t("contextMenu.pasteTableRefreshFailed", { message: translateBackendError(t, refreshMessage) }), { persistent: true });
    }
    return;
  }
  const pasteFeedback = tablePasteFeedback(successCount, pasteFailCount, firstPasteError);
  if (pasteFailCount === 0) {
    if (shouldConsumeTableClipboard && connectionStore.treeClipboard === clipboardAtPasteStart) {
      connectionStore.treeClipboard = null;
    }
    const success = t("contextMenu.batchPasteSuccess", { count: successCount });
    toast(commentMetadataIncomplete ? `${success}\n${t("contextMenu.duplicateStructureCommentsUnavailable")}` : success, commentMetadataIncomplete ? 5000 : 3000);
  } else {
    const warning = commentMetadataIncomplete ? `\n${t("contextMenu.duplicateStructureCommentsUnavailable")}` : "";
    toast(`${t("contextMenu.batchPastePartialFail", { success: pasteFeedback.successCount, failed: pasteFeedback.failedCount })}\n${t("contextMenu.tableOperationFailed", { message: translateBackendError(t, pasteFeedback.firstError) })}${warning}`, { persistent: true });
  }
  if (refreshFailCount > 0) {
    const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
    toast(t("contextMenu.pasteTableRefreshFailed", { message: translateBackendError(t, refreshMessage) }), { persistent: true });
  }
}

function openPasteTableDialog() {
  const clipboard = connectionStore.treeClipboard;
  if (clipboard?.kind !== "table-copy") {
    toast(t("contextMenu.noTableToPaste"), 2000);
    return;
  }
  if (canTransferTreeClipboardToCurrentNode()) {
    openTransferFromTreeClipboard();
    return;
  }
  if (!canPasteTreeClipboardToCurrentNode()) {
    toast(t("contextMenu.noTableToPaste"), 2000);
    return;
  }
  pasteTableFromClipboard.value = true;
  pasteTableMode.value = defaultPasteTableMode(currentDatabaseType());
  pasteTableEntries.value = clipboard.tables.map((entry) => ({
    sourceName: entry.tableName,
    targetName: `${entry.tableName}_copy`,
    connectionId: entry.connectionId,
    database: entry.database,
    schema: normalizeTreeClipboardSchema(entry.connectionId, entry.database, entry.schema),
    tableComment: entry.tableComment,
  }));
  showPasteDialog.value = true;
}

async function createTable() {
  const node = activeNode.value;
  const { connectionId, database } = node;
  if (!connectionId || database == null || !canCreateTable.value) return;
  const config = connectionStore.getConfig(connectionId);
  if (config?.db_type === "hbase") {
    const tabId = queryStore.createTab(connectionId, database, database, "hbase", undefined, "");
    const tab = queryStore.tabs.find((candidate) => candidate.id === tabId);
    if (tab) tab.hbaseCreateTableOnOpen = true;
    return;
  }
  let schema = node.schema;
  if (isSundbDefaultDatabaseForCreate(node, tableStructureDatabaseTypeForConnection(config)) && !schema?.trim()) {
    schema = config?.default_schema;
    if (!schema?.trim()) {
      try {
        await connectionStore.ensureConnected(connectionId, { verifyHealth: false });
        const revision = connectionStore.connectionStateRevision(connectionId);
        const result = await api.executeQuery(connectionId, database, "SELECT CURRENT_SCHEMA FROM DUAL");
        if (!connectionStore.isCurrentConnectionStateRevision(connectionId, revision)) return;
        const currentSchema = result.rows[0]?.[0];
        if (typeof currentSchema !== "string" || !currentSchema.trim()) throw new Error(t("editor.selectSchema"));
        schema = currentSchema;
      } catch (error) {
        toast(t("contextMenu.tableOperationFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
        return;
      }
    }
  }
  queryStore.openTableStructure(connectionId, database, schema, "");
}

function createTableForSelection(node: TreeNode): boolean {
  activateRuntimeNode(node);
  if (!canCreateTable.value || isXuguSyntheticTreeNode(currentDatabaseType(), node.type, node.schema)) return false;
  void createTable();
  return true;
}

function createView() {
  const node = activeNode.value;
  if (!node.connectionId || !node.database) return;
  connectionStore.activeConnectionId = node.connectionId;
  const viewName = "new_view";
  const tabId = queryStore.createTab(node.connectionId, node.database, t("contextMenu.createView"), "query", node.schema, undefined, node.catalog);
  queryStore.updateSql(
    tabId,
    sidebarViewTemplateSql(connectionStore.getConfig(node.connectionId), node, {
      identifierQuote: connectionStore.connectionIdentifierQuote?.(node.connectionId),
      includeDatabaseName: settingsStore.editorSettings.generateSqlIncludeDatabaseName,
      quoteIdentifiers: settingsStore.editorSettings.generateSqlQuoteIdentifiers,
    }),
  );
  queryStore.setObjectSource(tabId, {
    schema: node.schema,
    name: viewName,
    objectType: "VIEW",
  });
}

function requestDeleteHBaseTable() {
  showHBaseDeleteTableConfirm.value = true;
}

async function confirmDeleteHBaseTable() {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  if (!node.connectionId || !node.database || connectionStore.getConfig(node.connectionId)?.db_type !== "hbase") return;
  try {
    await connectionStore.ensureConnected(node.connectionId);
    await api.hbaseDeleteTable(node.connectionId, node.database, node.label);
    closeDroppedTableObjectTabsForNode(node);
    connectionStore.removePinnedTreeNodes([node]);
    await connectionStore.refreshObjectListTreeNode(node.connectionId, node.database);
    toast(t("hbase.tableDeleted", { table: node.database === "default" ? node.label : `${node.database}:${node.label}` }));
  } catch (error: any) {
    toast(t("contextMenu.tableOperationFailed", { message: error?.message || String(error) }), { persistent: true });
    throw error;
  }
}

function createSidebarObjectTemplate() {
  const node = activeNode.value;
  if (!node.connectionId || !node.database) return;
  const template = sidebarObjectTemplateForGroup(connectionStore.getConfig(node.connectionId), node);
  if (!template) return;
  connectionStore.activeConnectionId = node.connectionId;
  const tabId = queryStore.createTab(node.connectionId, node.database, t(template.titleKey), "query", node.schema, undefined, node.catalog, { schemaQualifiesSql: true });
  queryStore.updateSql(tabId, template.sql);
  // 与「新建视图」保持一致：MySQL 模板建出来的就是该对象的草稿，保存时直接在数据库里创建，
  // 而不是落成 SQL 库里的一个 .sql 文件（issue #16030）。其余方言的模板保持普通查询页。
  const objectSource = sidebarObjectTemplateSource(connectionStore.getConfig(node.connectionId), node, node.schema);
  if (objectSource) queryStore.setObjectSource(tabId, objectSource);
}

function canCreateOracleTriggerAt(node: TreeNode): boolean {
  return !!node.connectionId && !!node.database && !!oracleTriggerReadOptions(databaseTypeForNode(node)) && ["schema", "group-triggers", "table", "view"].includes(node.type) && !!(node.schema || (node.type === "schema" && node.label));
}

function createOracleTrigger() {
  const node = activeNode.value;
  if (!canCreateOracleTriggerAt(node)) return;
  const parent =
    node.type === "group-triggers" && node.tableName
      ? flattenTree(connectionStore.treeNodes)
          .map((item) => item.node)
          .find((item) => item.children?.some((child) => child.id === node.id))
      : node;
  const relation = parent && (parent.type === "table" || parent.type === "view") ? parent : undefined;
  const selection: OracleTriggerSqlBinding = relation ? { scope: relation.type === "view" ? "VIEW" : "TABLE", owner: relation.schema, name: relation.objectName || relation.label } : { scope: "TABLE", ...(node.tableName ? { owner: node.schema, name: node.tableName } : {}) };
  emit(
    "open-object-source",
    { ...node, id: `${node.id}:new-trigger`, type: "trigger", schema: node.schema || node.label, label: "TRG_NEW", objectName: "TRG_NEW", tableName: relation?.objectName || relation?.label || node.tableName, children: undefined, meta: undefined },
    true,
    undefined,
    createSidebarActionRequest(node, connectionStore.selectedTreeNodeIds, selection),
  );
}

const canExpand = computed(() =>
  canSidebarTreeNodeShowExpander(activeNode.value, {
    databaseType: currentDatabaseType(),
    childrenLoaded: connectionStore.isTreeNodeChildrenLoaded?.(activeNode.value.id) ?? false,
    hasActiveChildSearch: Boolean(connectionStore.sidebarTableSearchQueries?.[activeNode.value.id]?.trim()),
  }),
);

const canPin = computed(() => canTreeNodePin(activeNode.value.type));

const canOpenSqlFileExecution = computed(() => {
  return supportsSqlFileExecution(rawDatabaseType());
});

const canExportAllDatabases = computed(() => {
  if (activeNode.value.type !== "connection" || !activeNode.value.connectionId) return false;
  const dbType = connectionStore.getConfig(activeNode.value.connectionId)?.db_type;
  return !["redis", "mongodb", "dynamodb", "elasticsearch", "easysearch", "meilisearch", "solr", "couchdb", "qdrant", "milvus", "weaviate", "chromadb", "etcd", "zookeeper", "consul", "mq", "nacos", "plugin", "salesforce", "neo4j", "nebula"].includes(dbType || "");
});

const canOpenScheduledBackups = computed(() => {
  // Match the backup page/engine, which filter and key off the raw db_type
  // (effectiveDatabaseTypeForConnection maps gbase/mysql-dialect jdbc to "mysql",
  // which would show an entry the backup dialog then can't list).
  return isTauriRuntime() && supportsScheduledDatabaseBackup(rawDatabaseType());
});

const canOpenDiagram = computed(() => {
  return !!activeNode.value.database && supportsSchemaDiagram(currentDatabaseType());
});

const canOpenDataDictionary = computed(() => {
  return !!activeNode.value.connectionId && !!activeNode.value.database && supportsDataDictionary(currentDatabaseType());
});

const canOpenDatabaseSearch = computed(() => {
  return !!activeNode.value.database && supportsDatabaseSearch(currentDatabaseType());
});

const canOpenObjectBrowser = computed(() => {
  return supportsObjectBrowserTreeNode(rawDatabaseType(), activeNode.value.type);
});

const canOpenConnectionDatabaseBrowser = computed(() => {
  return activeNode.value.type === "connection" && supportsConnectionDatabaseBrowser(rawDatabaseType());
});

const canOpenTableImport = computed(() => {
  const node = activeNode.value;
  const supportedNode = node.type === "table" || ((node.type === "database" || node.type === "schema" || node.type === "group-tables") && canCreateTable.value);
  return supportedNode && !isSqlServerLinkedNode(node) && !!node.connectionId && !!node.database && supportsTableImport(currentDatabaseType());
});

const canOpenStructureEditor = computed(() => {
  if (isSchemaIndexNode(activeNode.value)) return supportsSchemaIndexManagement(currentDatabaseType()) && !!schemaIndexNodeIdentity(activeNode.value);
  return sidebarNodeSupportsStructureEdit(activeNode.value, currentTableStructureDatabaseType());
});

const canOpenFieldLineage = computed(() => {
  return activeNode.value.type === "column" && !!activeNode.value.database && !!activeNode.value.tableName && supportsFieldLineage(currentDatabaseType());
});

const hasTypeMenu = computed(() => {
  const t = activeNode.value.type;
  return t === "connection" || t === "database" || t === "schema" || t === "table" || t === "view" || t === "column" || t === "procedure" || t === "function" || t === "trigger" || t === "package" || t === "package-body" || t === "type" || t === "type-body" || isGroupLabel(activeNode.value);
});

const isSelected = computed(() => connectionStore.selectedTreeNodeId === activeNode.value.id);

const isMultiSelected = computed(() => connectionStore.selectedTreeNodeIdsSet.has(activeNode.value.id));

const dangerDialogRoutes: Array<{ flag: { value: boolean }; createRequest: () => SidebarDangerDialogRequest }> = [];
const showHBaseDeleteTableConfirm = shallowRef(false);
const showDeleteSavedSqlConfirm = shallowRef(false);

let stopDangerDialogRouting: (() => void) | null = null;

function routeDangerDialog(flag: { value: boolean }, createRequest: () => SidebarDangerDialogRequest) {
  dangerDialogRoutes.push({ flag, createRequest });
}

function ensureDangerDialogRouting() {
  if (stopDangerDialogRouting) return;
  stopDangerDialogRouting = watch(
    dangerDialogRoutes.map((route) => route.flag),
    (openFlags) => {
      if (sidebarTreeDialogOwner.value !== treeItemDialogOwner) return;
      openFlags.forEach((open, index) => {
        if (!open) return;
        const route = dangerDialogRoutes[index];
        route.flag.value = false;
        emit("open-danger-dialog", route.createRequest());
      });
    },
  );
}

function dangerRequest(request: Omit<SidebarDangerDialogRequest, "target">): SidebarDangerDialogRequest {
  const target = createSidebarActionTarget(activeNode.value);
  const routedRequest = request as SidebarDangerDialogRequest;
  const confirm = request.confirm;
  routedRequest.confirm = async () => {
    activateActionTarget(target);
    return confirm();
  };
  if (request.option?.onChange) {
    const onChange = request.option.onChange;
    request.option.onChange = async (checked) => {
      activateActionTarget(target);
      await onChange(checked);
    };
  }
  for (const option of request.options ?? []) {
    if (!option.onChange) continue;
    const onChange = option.onChange;
    option.onChange = async (checked) => {
      activateActionTarget(target);
      await onChange(checked);
    };
  }
  if (request.select?.onChange) {
    const onChange = request.select.onChange;
    request.select.onChange = async (value) => {
      activateActionTarget(target);
      await onChange(value);
    };
  }
  if (request.textInput?.onInput) {
    const onInput = request.textInput.onInput;
    request.textInput.onInput = async (value) => {
      activateActionTarget(target);
      await onInput(value);
    };
  }
  routedRequest.target = target;
  sidebarDangerTarget.value = routedRequest.target;
  return routedRequest;
}

routeDangerDialog(showDropTableConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmDropTableTitle"),
    message: t("contextMenu.confirmDropTableMessage", { name: activeNode.value.label }),
    get sql() {
      return dropTablePreviewSql.value;
    },
    confirmLabel: t("contextMenu.dropTable"),
    option: canDropTableCascade.value
      ? {
          checked: dropTableCascade.value,
          label: t("contextMenu.dropTableCascade"),
          hint: t("contextMenu.dropTableCascadeHint"),
          async onChange(checked) {
            dropTableCascade.value = checked;
            await refreshDropTablePreviewSql();
          },
        }
      : undefined,
    closeOnConfirm: false,
    cancelRunning: () => sidebarDangerRunningCancel.value?.(),
    confirm: confirmDropTable,
  }),
);

routeDangerDialog(showHBaseDeleteTableConfirm, () => {
  const table = activeNode.value.database && activeNode.value.database !== "default" ? `${activeNode.value.database}:${activeNode.value.label}` : activeNode.value.label;
  return dangerRequest({
    title: t("hbase.deleteTable"),
    message: t("hbase.deleteTableConfirm", { table }),
    details: table,
    confirmLabel: t("common.delete"),
    confirm: confirmDeleteHBaseTable,
  });
});

routeDangerDialog(showDeleteSavedSqlConfirm, () =>
  dangerRequest({
    title: t("savedSql.deleteFile"),
    message: t("savedSql.deleteFileConfirm", { name: activeNode.value.label }),
    confirmLabel: t("dangerDialog.confirm"),
    confirm: confirmDeleteSavedSqlFile,
  }),
);

routeDangerDialog(showCopyConnectionSecretConfirm, () =>
  dangerRequest({
    title: t("contextMenu.copyPasswordConfirmTitle"),
    message: t("contextMenu.copyPasswordConfirmMessage"),
    confirmLabel: t("contextMenu.copyPasswordConfirmAction"),
    confirm: () => {
      const pending = pendingConnectionSecretCopy;
      pendingConnectionSecretCopy = null;
      if (pending) return performConnectionUrlCopy(pending.config, pending.format, pending.databaseOverride);
    },
  }),
);

routeDangerDialog(showEmptyTableConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmEmptyTableTitle"),
    message: t("contextMenu.confirmEmptyTableMessage", { name: activeNode.value.label }),
    get sql() {
      return emptyTablePreviewSql.value;
    },
    confirmLabel: t("contextMenu.emptyTable"),
    closeOnConfirm: false,
    cancelRunning: () => sidebarDangerRunningCancel.value?.(),
    confirm: confirmEmptyTable,
  }),
);

routeDangerDialog(showBatchEmptyConfirm, () =>
  dangerRequest({
    targets: batchEmptyTargets.value.map(createSidebarActionTarget),
    title: batchEmptyConfirmTitle(),
    message: batchEmptyConfirmMessage(),
    get sql() {
      return batchForeignKeyChecksDisplaySql(batchEmptyTargets.value, batchEmptyPreviewSql.value);
    },
    select: batchForeignKeyChecksSelect(batchEmptyTargets.value),
    confirmLabel: batchEmptyConfirmLabel(),
    confirm: confirmBatchEmpty,
  }),
);

routeDangerDialog(showTruncateTableConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmTruncateTableTitle"),
    message: t("contextMenu.confirmTruncateTableMessage", { name: activeNode.value.label }),
    get sql() {
      return truncateTablePreviewSql.value;
    },
    confirmLabel: t("contextMenu.truncateTable"),
    option: canTruncateTableCascade.value
      ? {
          checked: truncateTableCascade.value,
          label: t("contextMenu.truncateTableCascade"),
          hint: t("contextMenu.truncateTableCascadeHint"),
          async onChange(checked) {
            truncateTableCascade.value = checked;
            await refreshTruncateTablePreviewSql();
          },
        }
      : undefined,
    closeOnConfirm: false,
    cancelRunning: () => sidebarDangerRunningCancel.value?.(),
    confirm: confirmTruncateTable,
  }),
);

routeDangerDialog(showVacuumTableConfirm, () =>
  dangerRequest({
    title: t("contextMenu.vacuumTableTitle"),
    message: t("contextMenu.vacuumTableMessage", { name: activeNode.value.label }),
    get detailsText() {
      if (vacuumTableExecuting.value) return t("contextMenu.vacuumTableRunningHint");
      return vacuumTableFull.value ? t("contextMenu.vacuumTableFullRisk") : vacuumTableAnalyze.value ? t("contextMenu.vacuumTableAnalyzeRisk") : t("contextMenu.vacuumTableDefaultRisk");
    },
    get sql() {
      return vacuumTablePreviewSql.value;
    },
    get confirmLabel() {
      return vacuumTableExecuting.value ? t("contextMenu.vacuumTableRunning") : vacuumTableFull.value ? t("contextMenu.vacuumTableFullConfirm") : t("contextMenu.vacuumTable");
    },
    loading: false,
    closeOnConfirm: false,
    options: [
      {
        checked: vacuumTableAnalyze.value,
        label: t("contextMenu.vacuumTableAnalyze"),
        hint: t("contextMenu.vacuumTableAnalyzeHint"),
        compact: true,
        async onChange(checked) {
          vacuumTableAnalyze.value = checked;
          await refreshVacuumPreviewForOptions();
        },
      },
      {
        checked: vacuumTableFull.value,
        label: t("contextMenu.vacuumTableFull"),
        hint: t("contextMenu.vacuumTableFullHint"),
        compact: true,
        danger: true,
        async onChange(checked) {
          vacuumTableFull.value = checked;
          await refreshVacuumPreviewForOptions();
        },
      },
    ],
    confirm: confirmVacuumTable,
  }),
);

routeDangerDialog(showMysqlAutoIncrementConfirm, () =>
  dangerRequest({
    title: t("contextMenu.mysqlAutoIncrementTitle"),
    message: t("contextMenu.mysqlAutoIncrementMessage", { name: activeNode.value.label }),
    detailsText: t("contextMenu.mysqlAutoIncrementNonemptyHint"),
    get sql() {
      return mysqlAutoIncrementPreviewSql.value;
    },
    confirmLabel: t("contextMenu.mysqlAutoIncrement"),
    textInput: {
      value: mysqlAutoIncrementValue.value,
      label: t("contextMenu.mysqlAutoIncrementValue"),
      placeholder: "1",
      inputMode: "numeric",
      async onInput(value) {
        mysqlAutoIncrementValue.value = value;
        if (sidebarDangerTarget.value) activateActionTarget(sidebarDangerTarget.value);
        await refreshMysqlAutoIncrementPreviewSql();
      },
    },
    confirm: confirmMysqlAutoIncrement,
  }),
);

routeDangerDialog(showBatchMysqlAutoIncrementConfirm, () =>
  dangerRequest({
    targets: batchMysqlAutoIncrementTargets.value.map(createSidebarActionTarget),
    title: t("contextMenu.batchMysqlAutoIncrementTitle", { count: batchMysqlAutoIncrementTargets.value.length }),
    message: t("contextMenu.batchMysqlAutoIncrementMessage", { count: batchMysqlAutoIncrementTargets.value.length }),
    detailsText: t("contextMenu.mysqlAutoIncrementNonemptyHint"),
    get sql() {
      return batchMysqlAutoIncrementPreviewSql.value;
    },
    get confirmLabel() {
      return t("contextMenu.batchMysqlAutoIncrement", { count: batchMysqlAutoIncrementTargets.value.length });
    },
    textInput: {
      value: mysqlAutoIncrementValue.value,
      label: t("contextMenu.mysqlAutoIncrementValue"),
      placeholder: "1",
      inputMode: "numeric",
      async onInput(value) {
        mysqlAutoIncrementValue.value = value;
        await refreshBatchMysqlAutoIncrementPreviewSql();
      },
    },
    confirm: confirmBatchMysqlAutoIncrement,
  }),
);

routeDangerDialog(showDropObjectConfirm, () =>
  dangerRequest({
    title: dropObjectConfirmTitle(),
    message: dropObjectConfirmMessage(),
    get sql() {
      return dropObjectPreviewSql.value;
    },
    confirmLabel: dropObjectMenuLabel(),
    confirm: confirmDropObject,
  }),
);

routeDangerDialog(showDropTableChildObjectConfirm, () =>
  dangerRequest({
    title: dropTableChildObjectConfirmTitle(),
    message: dropTableChildObjectConfirmMessage(),
    get sql() {
      return dropTableChildObjectPreviewSql.value;
    },
    confirmLabel: dropTableChildObjectMenuLabel(),
    confirm: confirmDropTableChildObject,
  }),
);

routeDangerDialog(showBatchDropConfirm, () =>
  dangerRequest({
    targets: batchDropTargets.value.map(createSidebarActionTarget),
    title: batchDropConfirmTitle(),
    message: batchDropConfirmMessage(),
    get sql() {
      return batchForeignKeyChecksDisplaySql(batchDropTargets.value, batchDropPreviewSql.value);
    },
    select: batchForeignKeyChecksSelect(batchDropTargets.value),
    get confirmDisabled() {
      return batchDropTargets.value.some((node) => !!exactOracleTriggerNodeMetadata(node)) && (exactBatchDropExecuting.value || exactBatchDropLoading.value || !exactBatchDropPreview.value || !isExactBatchDropPreviewCurrent(exactBatchDropPreview.value) || !!exactBatchDropError.value);
    },
    get detailsText() {
      return (
        exactBatchDropError.value ||
        exactBatchDropPreview.value?.entries
          .map(({ node, trigger }) =>
            trigger
              ? `${trigger.target.owner}.${trigger.target.name}\n${t("oracleTrigger.executionSchema")}: ${trigger.target.executionSchema}\nON ${trigger.before.metadata.parent ? `${trigger.before.metadata.parent.owner}.${trigger.before.metadata.parent.name} · ${trigger.before.metadata.parent.objectType}` : trigger.before.metadata.scope}`
              : `${node.schema ?? ""}.${node.objectName || node.label}`,
          )
          .join("\n\n")
      );
    },
    confirmLabel: batchDropMenuLabel(),
    get progress() {
      return batchDropProgress.value.total > 0 ? batchDropProgress.value : undefined;
    },
    get options() {
      const items: SidebarDangerDialogOption[] = [];
      if (canBatchDropCascade.value) {
        items.push({
          checked: batchDropCascade.value,
          label: t("contextMenu.dropTableCascade"),
          hint: t("contextMenu.dropTableCascadeHint"),
          async onChange(checked) {
            batchDropCascade.value = checked;
            await refreshBatchDropPreviewSql();
          },
        });
      }
      if (batchDropTargets.value.length > 1 && batchDropTargets.value.every((node) => node.type === "table")) {
        items.push({
          checked: batchDropContinueOnError.value,
          label: t("contextMenu.batchDropContinueOnError"),
          hint: t("contextMenu.batchDropContinueOnErrorHint"),
          onChange(checked) {
            batchDropContinueOnError.value = checked;
          },
        });
      }
      return items.length ? items : undefined;
    },
    confirm: confirmBatchDrop,
  }),
);

routeDangerDialog(showBatchTruncateConfirm, () =>
  dangerRequest({
    targets: batchTruncateTargets.value.map(createSidebarActionTarget),
    title: batchTruncateConfirmTitle(),
    message: batchTruncateConfirmMessage(),
    get sql() {
      return batchForeignKeyChecksDisplaySql(batchTruncateTargets.value, batchTruncatePreviewSql.value);
    },
    select: batchForeignKeyChecksSelect(batchTruncateTargets.value),
    confirmLabel: batchTruncateMenuLabel(),
    option: canBatchTruncateCascade.value
      ? {
          checked: batchTruncateCascade.value,
          label: t("contextMenu.truncateTableCascade"),
          hint: t("contextMenu.truncateTableCascadeHint"),
          async onChange(checked) {
            batchTruncateCascade.value = checked;
            await refreshBatchTruncatePreviewSql();
          },
        }
      : undefined,
    confirm: confirmBatchTruncate,
  }),
);

routeDangerDialog(showDropDatabaseConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmDropDatabaseTitle"),
    message: t("contextMenu.confirmDropDatabaseMessage", { name: activeNode.value.label }),
    get sql() {
      return dropDatabasePreviewSql.value;
    },
    option: supportsDropDatabaseCloseConnections(databaseTypeForNode(activeNode.value))
      ? {
          checked: dropDatabaseCloseExistingConnections.value,
          label: t("contextMenu.dropDatabaseCloseConnections"),
          hint: t("contextMenu.dropDatabaseCloseConnectionsHint"),
          async onChange(checked) {
            dropDatabaseCloseExistingConnections.value = checked;
            await refreshDropDatabasePreviewSql();
          },
        }
      : undefined,
    confirmLabel: t("contextMenu.dropDatabase"),
    get loading() {
      return dropDatabaseLoading.value;
    },
    closeOnConfirm: false,
    confirm: confirmDropDatabase,
  }),
);

routeDangerDialog(showDropMongoCollectionConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmDropCollectionTitle"),
    message: t("contextMenu.confirmDropCollectionMessage", { name: activeNode.value.label }),
    confirmLabel: t("contextMenu.dropCollection"),
    get loading() {
      return dropMongoCollectionLoading.value;
    },
    closeOnConfirm: false,
    confirm: () => (activeNode.value.type === "vector-collection" ? confirmDropMilvusCollection() : confirmDropMongoCollection()),
  }),
);

routeDangerDialog(showClearMongoCollectionConfirm, () =>
  dangerRequest({
    title: t("contextMenu.clearCollectionTitle"),
    message: t("contextMenu.clearCollectionMessage", { name: activeNode.value.label }),
    detailsText: t("contextMenu.clearCollectionDetails"),
    confirmLabel: t("contextMenu.clearCollection"),
    get loading() {
      return clearMongoCollectionLoading.value;
    },
    closeOnConfirm: false,
    confirm: confirmClearMongoCollection,
  }),
);

routeDangerDialog(showDropMongoIndexConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmDropIndexTitle"),
    message: t("contextMenu.confirmDropMongoIndexMessage", { name: mongoIndexNameForNode(activeNode.value), collection: activeNode.value.tableName || "" }),
    details: mongoIndexDropPreview(activeNode.value, mongoIndexNameForNode(activeNode.value)),
    confirmLabel: t("contextMenu.dropIndex"),
    get loading() {
      return dropMongoIndexLoading.value;
    },
    closeOnConfirm: false,
    confirm: confirmDropMongoIndex,
  }),
);

routeDangerDialog(showDropAllMongoIndexesConfirm, () =>
  dangerRequest({
    title: t("contextMenu.dropAllIndexes"),
    message: t("contextMenu.confirmDropMongoAllIndexesMessage", { name: activeNode.value.tableName || activeNode.value.label }),
    detailsText: t("contextMenu.confirmDropMongoAllIndexesDetails"),
    sql: mongoDropAllIndexesPreview(activeNode.value),
    confirmLabel: t("contextMenu.dropAllIndexes"),
    get loading() {
      return dropAllMongoIndexesLoading.value;
    },
    closeOnConfirm: false,
    confirm: confirmDropAllMongoIndexes,
  }),
);

routeDangerDialog(showClearElasticsearchIndexConfirm, () => {
  // Pin the label for the life of this dialog. `activeNode` follows the tree
  // selection, which the confirmation must not, and the typed-name gate below
  // has to compare against the index the operator actually opened.
  const index = activeNode.value.label;
  const isPattern = isElasticsearchIndexPattern(index);
  clearElasticsearchIndexTypedName.value = "";
  return dangerRequest({
    title: t("contextMenu.elasticsearchClearIndex"),
    // A grouped node is a wildcard covering many indexes, so it gets its own
    // wording rather than one that reads as a single index.
    message: t(isPattern ? "contextMenu.elasticsearchClearIndexPatternMessage" : "contextMenu.elasticsearchClearIndexMessage", { index }),
    detailsText: t("contextMenu.elasticsearchClearIndexDetails"),
    sql: elasticsearchClearIndexPreview(index),
    confirmLabel: t("contextMenu.elasticsearchClearIndexConfirm"),
    get loading() {
      return clearElasticsearchIndexLoading.value;
    },
    // A wildcard node clears every index it matches, so the pattern has to be
    // typed back before the button unlocks. Concrete index names skip this.
    ...(isPattern
      ? {
          textInput: {
            value: "",
            label: t("contextMenu.elasticsearchClearIndexTypeToConfirm", { index }),
            placeholder: index,
            onInput(value: string) {
              clearElasticsearchIndexTypedName.value = value;
            },
          },
        }
      : {}),
    // Declared directly on this literal, never inside the spread above: object
    // spread evaluates an accessor once and copies the resulting value, which
    // would freeze the gate shut at its construction-time answer. Concrete
    // index names need no gate, and `isElasticsearchClearConfirmed` already
    // returns true for them, so this stays unlocked for them.
    get confirmDisabled() {
      return !isElasticsearchClearConfirmed(index, clearElasticsearchIndexTypedName.value);
    },
    closeOnConfirm: false,
    confirm: confirmClearElasticsearchIndex,
  });
});

routeDangerDialog(showFlushRedisDbConfirm, () => {
  const node = sidebarDangerTarget.value ?? activeNode.value;
  const connectionId = node.connectionId ?? activeNode.value.connectionId;
  const isCluster = connectionId ? connectionStore.getConfig(connectionId)?.redis_connection_mode === "cluster" : false;
  return dangerRequest({
    title: t("redis.flushDb"),
    message: t("redis.flushDbMessage"),
    detailsText: t("redis.flushDbDetails", { db: node.database ?? "" }),
    sql: redisFlushDbPreview(node.database, isCluster),
    confirmLabel: t("redis.flushDbConfirm"),
    confirm: confirmFlushRedisDb,
  });
});

routeDangerDialog(showDropSchemaConfirm, () =>
  dangerRequest({
    title: t("contextMenu.confirmDropSchemaTitle"),
    message: t("contextMenu.confirmDropSchemaMessage", { name: activeNode.value.label }),
    get sql() {
      return dropSchemaPreviewSql.value;
    },
    confirmLabel: t("contextMenu.dropSchema"),
    confirm: confirmDropSchema,
  }),
);

function moveToNewGroup() {
  moveToNewGroupName.value = "";
  showMoveToNewGroupDialog.value = true;
}

function confirmMoveToNewGroup() {
  createGroupAndMoveConnection(moveToNewGroupName.value);
  showMoveToNewGroupDialog.value = false;
}

let treeItemDialogController: Record<string, any> | null = null;

function connectionDialogCapabilities() {
  return {
    showDeleteConfirm,
    connectionDeleteConfirmMessage,
    confirmDelete,
    connectionDeleteMenuLabel,
    showMoveToNewGroupDialog,
    moveToNewGroupName,
    confirmMoveToNewGroup,
    showDeleteGroupConfirm,
    deleteConnectionsWithGroup,
    connectionGroupDeleteConfirmMessage,
    connectionGroupDeleteMenuLabel,
    deletingConnectionGroups,
    confirmDeleteGroup,
  };
}

function objectDialogCapabilities() {
  const renameTarget = computed(() => sidebarFormTarget.value ?? activeNode.value);
  return {
    showRenameObjectDialog,
    renameObjectName,
    renameObjectDialogTitle,
    renameObjectPreviewSql,
    renameObjectError,
    renameObjectWarning,
    viewRenamePlan,
    viewRenameDrafts,
    routineRenamePlan,
    routineRenameDrafts,
    tableRenamePlan,
    tableRenameDrafts,
    packageSaveAsOpen,
    packageSaveAsTarget,
    packageSaveAsName,
    packageSaveAsPlan,
    packageSaveAsDrafts,
    packageSaveAsLoading,
    packageSaveAsExecuting,
    packageSaveAsValidating,
    packageSaveAsError,
    packageSaveAsDiagnostic,
    confirmPackageSaveAs,
    viewRenameLoading,
    viewRenameValidating,
    viewRenameExecuting,
    isOracleViewRename: computed(() => databaseTypeForNode(renameTarget.value) === "oceanbase-oracle" && renameTarget.value.type === "view"),
    isOracleRoutineRename: computed(() => {
      const target = renameTarget.value;
      return (databaseTypeForNode(target) === "oracle" || databaseTypeForNode(target) === "oceanbase-oracle") && (target.type === "procedure" || target.type === "function");
    }),
    isOracleTableRename: computed(() => {
      const target = renameTarget.value;
      return (databaseTypeForNode(target) === "oracle" || databaseTypeForNode(target) === "oceanbase-oracle") && target.type === "table";
    }),
    editSidebarViewRenameDraft,
    editSidebarTableRenameDraft,
    editSidebarRoutineRenameDraft,
    editPackageSaveAsDraft,
    validateSidebarViewRenameDrafts,
    validateSidebarTableRenameDrafts,
    validateSidebarRoutineRenameDrafts,
    validatePackageSaveAsDrafts,
    refreshRenameObjectPreviewSql,
    confirmRenameObject,
    showStructurePreviewDialog,
    structurePreviewTitle,
    isLoadingStructurePreview,
    structurePreviewError,
    structurePreviewSql,
    copyStructurePreview,
    saveStructurePreview,
    showStructureDocCopyDialog,
    structureDocCopyTitle,
    structureDocCopyText,
    selectTextareaContent,
    copyStructureDocText,
    showDuplicateDialog,
    duplicateTableName,
    confirmDuplicateStructure,
    showPasteDialog,
    pasteTableEntries,
    pasteTableMode,
    pasteTableFromClipboard,
    pasteTableDataCopySupported: pasteTableDataCopySupported.value,
    confirmPasteTable,
  };
}

function databaseDialogCapabilities() {
  return {
    showCreateDatabaseDialog,
    createDatabaseName,
    canSetCreateDatabaseCharset: routedCanSetCreateDatabaseCharset(canSetCreateDatabaseCharset.value, canSetCreateDatabaseLocale.value),
    canSetCreatePostgresEncoding: canSetCreatePostgresEncoding.value,
    createDatabaseCharset,
    createDatabaseCharsetOptions,
    createDatabaseCharsetLoading,
    normalizeCreateDatabaseCharset,
    createDatabaseCollation,
    createDatabaseUsers,
    createDatabaseSelectedUsers,
    createDatabaseUsersLoading,
    createDatabaseUserKey,
    createDatabaseUserLabel,
    createDatabaseUserSelected,
    toggleCreateDatabaseUser,
    showCreateDatabasePreviewDialog,
    createDatabasePreviewSql,
    createDatabaseAuthorizationResults,
    createDatabaseAuthorizationApplying,
    applyCreateDatabaseAuthorizationPlan,
    createDatabaseAuthorizationStepLabel,
    createDatabaseCollationOptionsForCharset,
    createDatabaseCollationsByCharset,
    confirmCreateDatabase,
    showEditDatabasePropertiesDialog,
    updateCreateDatabaseCharset,
    canEditDatabaseCharsetCollation: canEditDatabaseCharsetCollation.value,
    updateEditDatabaseCharset,
    editDatabasePropertiesLoading,
    editDatabaseCharset,
    editDatabaseCollation,
    canEditDatabaseComment: canEditDatabaseComment.value,
    editDatabaseCommentText,
    editDatabasePropertiesPreviewSql,
    confirmEditDatabaseProperties,
  };
}

function databaseSpecificDialogCapabilities() {
  return {
    showCreateNacosNamespaceDialog,
    createNacosNamespaceId,
    createNacosNamespaceName,
    createNacosNamespaceDesc,
    createNacosNamespaceLoading,
    confirmCreateNacosNamespace,
    showEditNacosNamespaceDialog,
    editNacosNamespaceName,
    editNacosNamespaceDesc,
    editNacosNamespaceLoading,
    confirmEditNacosNamespace,
    showDeleteNacosNamespaceConfirm,
    deleteNacosNamespaceLoading,
    confirmDeleteNacosNamespace,
    showRenameMongoCollectionDialog,
    renameMongoCollectionName,
    renameMongoCollectionError,
    renameMongoCollectionPreview,
    renameMongoCollectionLoading,
    confirmRenameMongoCollection,
    showCloneMongoCollectionDialog,
    cloneMongoCollectionName,
    cloneMongoCollectionError,
    cloneMongoCollectionLoading,
    confirmCloneMongoCollection,
    showCreateMongoCollectionDialog,
    createMongoCollectionName,
    createMongoCollectionError,
    createMongoCollectionLoading,
    confirmCreateMongoCollection,
    showCreateMongoIndexDialog,
    showCreateMeilisearchIndexDialog,
    meilisearchCreateIndexUid,
    meilisearchCreateIndexPrimaryKey,
    meilisearchCreateIndexError,
    meilisearchCreateIndexLoading,
    confirmCreateMeilisearchIndex,
    mongoCreateIndexForm,
    mongoCreateIndexFieldOptions,
    mongoCreateIndexError,
    mongoCreateIndexLoading,
    mongoIndexKeyTypes,
    mongoCreateIndexCanSubmit,
    mongoCreateIndexCanAddField,
    addMongoCreateIndexField,
    removeMongoCreateIndexField,
    confirmCreateMongoIndex,
    showMongoIndexManagerDialog,
    mongoIndexManagerRows,
    mongoIndexManagerLoading,
    mongoIndexManagerError,
    mongoIndexManagerSelectedName,
    mongoIndexManagerMode,
    mongoIndexManagerSelected,
    mongoIndexManagerCollectionName,
    selectMongoIndexRow,
    startCreateMongoIndexDraft,
    startEditMongoIndexDraft,
    cancelMongoIndexDraft,
    dropSelectedMongoIndexRow,
    canDropSelectedMongoIndexRow,
    canEditSelectedMongoIndexRow,
    confirmEditMongoIndex,
    mongoEditIndexOriginalName,
    loadMongoIndexManagerRows,
    showRedisDatabaseAliasDialog,
    redisDatabaseAliasInput,
    redisDatabaseAliasSaving,
    confirmRedisDatabaseAlias,
    clearRedisDatabaseAlias,
    showCreateSchemaDialog,
    createSchemaName,
    confirmCreateSchema,
    showEditSchemaCommentDialog,
    showCompileErrorDialog,
    compileErrorTitle,
    compileErrorMessage,
    hasTriggerActionFeedback,
    triggerRecoveryBusy,
    refreshTriggerActionFeedback,
    viewTriggerActionSource,
    schemaCommentText,
    schemaCommentLoading,
    schemaCommentPreviewSql,
    confirmEditSchemaComment,
  };
}

function getTreeItemDialogController(): Record<string, any> {
  if (treeItemDialogController) return treeItemDialogController;
  treeItemDialogController = reactive<Record<string, any>>({
    node: createSidebarActionTarget(activeNode.value),
    t,
    highlight,
    ...connectionDialogCapabilities(),
    ...objectDialogCapabilities(),
    ...databaseDialogCapabilities(),
    ...databaseSpecificDialogCapabilities(),
  });
  return treeItemDialogController;
}

const availableGroups = computed(() => connectionGroupDestinationRows(connectionStore.sidebarLayout));

onBeforeUnmount(() => {
  triggerActionHostActive.value = false;
  stopDangerDialogRouting?.();
});

const shortcutCopyName = computed(() => settingsStore.editorSettings.shortcuts.copySidebarSelection);

const shortcutPaste = computed(() => settingsStore.editorSettings.shortcuts.pasteSidebarSelection);

const shortcutOpenDataInNewTab = computed(() => settingsStore.editorSettings.shortcuts.openDataInNewTab);

const shortcutEditConnection = computed(() => settingsStore.editorSettings.shortcuts.editSidebarConnection);

const shortcutDisconnectConnection = computed(() => settingsStore.editorSettings.shortcuts.disconnectSidebarConnection);

function createTableMenuItem(): ContextMenuItem {
  return { sidebarActionId: "contextMenu.createTable", label: t("contextMenu.createTable"), action: createTable, icon: Plus, shortcut: settingsStore.editorSettings.shortcuts.createSidebarTable };
}

const shortcutRename = "F2";

const shortcutRefresh = computed(() => settingsStore.editorSettings.shortcuts.refreshData);

const shortcutDelete = "Delete";

function selectedDataExportTargetCount(): number {
  return sidebarTableDataExportTargets(activeNode.value, connectionStore.treeNodes, acceptedSelectionIds ?? connectionStore.selectedTreeNodeIds).length;
}

function selectedAiTableTargets(): Array<TreeNode & { connectionId: string; database: string }> {
  return resolveSidebarDdlTargets(activeNode.value, connectionStore.treeNodes, acceptedSelectionIds ?? connectionStore.selectedTreeNodeIds).filter((target) => target.type === "table");
}

function addToAiMenuItem(node: TreeNode): ContextMenuItem {
  const tables = node.type === "table" ? selectedAiTableTargets() : [];
  const count = tables.length;
  return {
    sidebarActionId: "contextMenu.addToAi",
    label: count > 1 ? t("contextMenu.addToAiMultiple", { count }) : t("contextMenu.addToAi"),
    action: () => emit("add-to-ai", count > 1 ? tables : node),
    icon: Sparkles,
  };
}

function exportDataSubmenu(includeSqlInsert = true): ContextMenuItem {
  if (sidebarTableDataExportTargets(activeNode.value, connectionStore.treeNodes, acceptedSelectionIds ?? connectionStore.selectedTreeNodeIds).some((target) => mysqlDataCharsetEnabled(connectionStore.getConfig(target.connectionId ?? "")))) includeSqlInsert = false;
  const count = selectedDataExportTargetCount();
  const children: ContextMenuItem[] = [
    { label: "CSV", action: () => exportData("csv") },
    { label: "JSON", action: () => exportData("json") },
  ];
  if (includeSqlInsert) {
    children.push({ label: "SQL INSERT", action: () => exportData("sql", "source") });
    children.push({ sidebarActionId: "contextMenu.standardSqlInsert", label: t("contextMenu.standardSqlInsert"), action: () => exportData("sql", "standard") });
  }
  children.push({ label: "XLSX", action: () => exportDataXlsx() });
  if (count === 1 && (isTauriRuntime() || supportsExportReadBatches(currentDatabaseType()))) {
    const advanced = t("databaseExport.advancedSettings");
    children.push({ label: "", separator: true }, { label: `${t("grid.exportCsv")} (${advanced})`, action: () => exportData("csv", "source", true) }, { label: `${t("grid.exportJson")} (${advanced})`, action: () => exportData("json", "source", true) });
  }
  return {
    sidebarActionId: "contextMenu.exportData",
    label: count > 1 ? t("contextMenu.exportDataMultiple", { count }) : t("contextMenu.exportData"),
    icon: Upload,
    children,
  };
}

function copyStructureAsSubmenu(): ContextMenuItem {
  return {
    sidebarActionId: "contextMenu.copyStructureAs",
    label: t("contextMenu.copyStructureAs"),
    icon: Clipboard,
    children: [
      { sidebarActionId: "contextMenu.copyStructureAsTsv", label: t("contextMenu.copyStructureAsTsv"), action: () => copyStructureAs("tsv") },
      { sidebarActionId: "contextMenu.copyStructureAsMarkdown", label: t("contextMenu.copyStructureAsMarkdown"), action: () => copyStructureAs("markdown") },
    ],
  };
}

function moreActionsSubmenu(children: ContextMenuItem[]): ContextMenuItem {
  return {
    sidebarActionId: "common.more",
    label: t("common.more"),
    icon: ListTree,
    variant: "destructive",
    children,
  };
}

function savedSqlHistoryScopeForNode(node: TreeNode): SavedSqlHistoryScope | null {
  if (!node.connectionId) return null;
  if (node.type === "connection") {
    return { connectionId: node.connectionId };
  }
  if ((node.type === "database" || node.type === "schema") && hasTreeNodeDatabaseContext(node)) {
    return {
      connectionId: node.connectionId,
      catalog: node.catalog ?? null,
      database: node.database,
      schema: node.type === "schema" ? node.schema : undefined,
    };
  }
  if ((node.type === "table" || node.type === "view") && hasTreeNodeDatabaseContext(node)) {
    return {
      connectionId: node.connectionId,
      catalog: node.catalog ?? null,
      database: node.database,
      schema: node.schema,
      tableName: node.label,
    };
  }
  return null;
}

async function openSavedSqlHistoryFile(fileId: string) {
  const file = await savedSqlStore.ensureFileContent(fileId);
  if (!file) return;
  await refreshSavedSqlEditorPositions();
  const tabId = queryStore.openSavedSql(file);
  connectionStore.activeConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? file.connectionId;
  void savedSqlStore.recordFileUsage(file.id);
}

function savedSqlHistorySubmenu(): ContextMenuItem | null {
  const scope = savedSqlHistoryScopeForNode(activeNode.value);
  if (!scope) return null;
  const files = rankSavedSqlHistory(savedSqlStore.allFiles, { ...scope, limit: 10 });
  return {
    sidebarActionId: "contextMenu.sqlHistory",
    label: t("contextMenu.sqlHistory"),
    icon: ScrollText,
    children:
      files.length > 0
        ? files.map((file) => ({
            label: file.name,
            action: () => openSavedSqlHistoryFile(file.id),
            icon: FileCode,
          }))
        : [
            {
              sidebarActionId: "contextMenu.noSqlHistory",
              label: t("contextMenu.noSqlHistory"),
              disabled: true,
            },
          ],
  };
}
interface SidebarMenuFactoryContext {
  node: TreeNode;
  items: ContextMenuItem[];
  deleteMenuLabel: (singleLabel: string) => string;
  deleteMenuAction: (singleAction: () => void) => () => void;
  truncateMenuLabel: (singleLabel: string) => string;
  truncateMenuAction: (singleAction: () => void) => () => void;
  emptyMenuLabel: (singleLabel: string) => string;
  emptyMenuAction: (singleAction: () => void) => () => void;
  batchAutoIncrementCount: number;
  autoIncrementMenuLabel: (singleLabel: string) => string;
  autoIncrementMenuAction: (singleAction: () => void) => () => void;
}

type SidebarMenuFactory = (context: SidebarMenuFactoryContext) => boolean;

const batchTestConnectionIds = ref<string[]>([]);

function addBatchConnectionTestItem(items: ContextMenuItem[], ids: readonly string[]) {
  const targets = [...new Set(ids)].filter((id) => connectionStore.getConfig(id));
  if (targets.length < 2) return;
  items.push({
    sidebarActionId: "connection.batchTestConnections",
    label: t("connection.batchTestConnections", { count: targets.length }),
    action: () => {
      if (!batchTestConnectionIds.value.length) batchTestConnectionIds.value = targets;
    },
    icon: Activity,
  });
}

function buildConnectionSidebarMenu(context: SidebarMenuFactoryContext): boolean {
  const { node, items } = context;
  // 2. Connection
  if (node.type === "connection") {
    items.push({ sidebarActionId: "toolbar.newConnection", label: t("toolbar.newConnection"), action: () => emit("new-connection"), icon: Plus });
    if (isConnecting.value) {
      items.push({ sidebarActionId: "connection.cancelConnecting", label: t("connection.cancelConnecting"), action: cancelConnectionAttempt, icon: X });
    } else if (canDisconnectConnection()) {
      items.push({ sidebarActionId: "contextMenu.disconnectConnection", label: connectionDisconnectMenuLabel(), action: disconnectConnection, icon: Unplug, shortcut: shortcutDisconnectConnection.value });
      const connectionId = node.connectionId;
      if (connectionId && isConnected.value && selectedConnectionDisconnectTargets(node, selectedTreeNodesInVisibleOrder()).length === 1) {
        items.push({ sidebarActionId: "contextMenu.reconnectConnection", label: t("contextMenu.reconnectConnection"), action: () => void reconnectConnection(connectionId), icon: RefreshCw });
      }
      // save_password=false 且本次运行期已输入密码：提供"断开并忘记本次密码"，
      // 清除会话凭据后下次连接需重新输入。
      if (canForgetSessionCredential()) {
        items.push({
          sidebarActionId: "connection.disconnectAndForgetPassword",
          label: t("connection.disconnectAndForgetPassword"),
          action: disconnectAndForgetConnectionPassword,
          icon: Unplug,
        });
      }
    } else if (!isConnected.value) {
      items.push({ sidebarActionId: "contextMenu.openConnection", label: t("contextMenu.openConnection"), action: toggle, icon: Plug });
    }
    addBatchConnectionTestItem(
      items,
      selectedConnectionTestTargets(node, selectedTreeNodesInVisibleOrder()).map((target) => target.connectionId),
    );
    if (node.connectionId && supportsPlDebugRoutine(currentDatabaseType())) {
      items.push({ sidebarActionId: "plDebug.recovery", label: t("plDebug.recovery.title"), action: () => openPlDebugRecovery(node.connectionId!), icon: RefreshCw });
    }
    items.push({ label: "", separator: true });
    items.push(connectionCopyNameMenuItem());
    const connectionUrlCopyMenu = connectionUrlCopyMenuItem();
    if (connectionUrlCopyMenu) items.push(connectionUrlCopyMenu);
    items.push({ label: "", separator: true });
    const supportsQueryActions = supportsConnectionQueryActions(currentDatabaseType());
    const supportsAiContext = supportsAiAssistantContext(currentDatabaseType());
    if (supportsQueryActions) {
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
      items.push({ sidebarActionId: "savedSql.openDefaultQuery", label: t("savedSql.openDefaultQuery"), action: () => newQuery({ reuseQueryTabByScope: true }), icon: TerminalSquare, shortcut: settingsStore.editorSettings.shortcuts.executeSql });
      if (supportsAiContext) {
        items.push(addToAiMenuItem(node));
      }
    }
    const connectionId = node.connectionId;
    if (connectionId && isConnected.value && currentDatabaseType() === "elasticsearch" && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(connectionId))) {
      items.push({ sidebarActionId: "contextMenu.elasticsearchCreateIndex", label: t("contextMenu.elasticsearchCreateIndex"), action: () => emit("create-elasticsearch-index", connectionId), icon: Plus });
    }
    if (canCreateMeilisearchIndex.value) {
      items.push({ sidebarActionId: "meilisearch.createIndex", label: t("meilisearch.createIndex"), action: openCreateMeilisearchIndexDialog, icon: Plus });
    }
    const connectionWorkspace = node.connectionId ? driverProfileDatabaseWorkspace(connectionStore.getConfig(node.connectionId)?.driver_profile) : undefined;
    if (connectionWorkspace?.entryScopes.includes("connection")) {
      items.push({ sidebarActionId: "driver.workspace", label: t(connectionWorkspace.menuLabelKey), action: openProfileConnectionWorkspace, icon: GitBranch });
    }
    if (canOpenConnectionDatabaseBrowser.value) {
      items.push({ sidebarActionId: "contextMenu.openDatabaseBrowser", label: t("contextMenu.viewObjects"), action: openDatabaseBrowser, icon: TableProperties });
    }
    if (currentDatabaseType() === "redis") {
      items.push({ sidebarActionId: "contextMenu.instanceInfo", label: t("contextMenu.instanceInfo"), action: openRedisInstanceInfo, icon: Info });
    }
    if (supportsQueryActions) {
      const sqlHistoryMenu = savedSqlHistorySubmenu();
      if (sqlHistoryMenu) items.push(sqlHistoryMenu);
    }
    if (node.connectionId && connectionSupportsDatabaseUserAdmin(connectionStore.getConfig(node.connectionId))) {
      items.push({ sidebarActionId: "contextMenu.userAdmin", label: t("contextMenu.userAdmin"), action: openUserAdmin, icon: UsersRound });
    }
    if (currentDatabaseType() === "xugu") items.push({ sidebarActionId: "contextMenu.openXuguUserPermissions", label: t("contextMenu.openXuguUserPermissions"), action: openXuguUserPermissions, icon: ShieldCheck });
    if (node.connectionId && connectionSupportsProcessList(connectionStore.getConfig(node.connectionId))) {
      items.push({ sidebarActionId: "contextMenu.processList", label: t(currentDatabaseType() === "xugu" ? "processList.transactionTitle" : "contextMenu.processList"), action: openProcessList, icon: Activity });
    }
    if (currentDatabaseType() === "sqlserver") {
      items.push({ sidebarActionId: "contextMenu.sqlServerTrace", label: t("contextMenu.sqlServerTrace"), action: openSqlServerActivityTrace, icon: Activity });
      items.push({ sidebarActionId: "sqlServerReplicaHealth.title", label: t("sqlServerReplicaHealth.title"), action: openSqlServerReplicaHealth, icon: Activity });
    }
    if (
      node.connectionId &&
      (currentDatabaseType() === "nacos" ||
        currentDatabaseType() === "solr" ||
        connectionSupportsXuguServerDashboard(connectionStore.getConfig(node.connectionId)) ||
        connectionSupportsServerDashboard(connectionStore.getConfig(node.connectionId)) ||
        connectionSupportsPgServerDashboard(connectionStore.getConfig(node.connectionId)))
    ) {
      items.push({ sidebarActionId: "contextMenu.serverDashboard", label: t("contextMenu.serverDashboard"), action: openServerDashboard, icon: Gauge });
    }
    if (node.connectionId && currentDatabaseType() !== "dameng" && nativeJobAdminSupported(connectionStore.getConfig(node.connectionId))) {
      items.push({ sidebarActionId: "nativeJobs.title", label: t("nativeJobs.title"), action: openDatabaseJobAdmin, icon: CalendarClock });
    }
    if (currentDatabaseType() === "dameng") {
      items.push({ sidebarActionId: "contextMenu.damengUsers", label: t("contextMenu.damengUsers"), action: openDamengUsers, icon: UsersRound });
      items.push({ sidebarActionId: "contextMenu.damengRoles", label: t("contextMenu.damengRoles"), action: openDamengRoles, icon: ShieldCheck });
      items.push({ sidebarActionId: "contextMenu.damengJobAdmin", label: t("contextMenu.damengJobAdmin"), action: openDamengJobAdmin, icon: CalendarClock });
    }
    if (canCopyFinalProxyPort.value) {
      items.push({ sidebarActionId: "contextMenu.copyFinalProxyPort", label: t("contextMenu.copyFinalProxyPort"), action: copyFinalProxyPort, icon: Network });
    }
    if (canOpenSqlFileExecution.value) {
      items.push({ sidebarActionId: "sqlFile.title", label: t("sqlFile.title"), action: openSqlFileExecution, icon: FileCode });
    }
    if (canExportAllDatabases.value) {
      items.push({ sidebarActionId: "contextMenu.exportAllDatabases", label: t("contextMenu.exportAllDatabases"), action: openAllDatabasesExport, icon: Upload });
    }
    if (canOpenScheduledBackups.value) {
      items.push({ sidebarActionId: "databaseBackup.title", label: t("databaseBackup.title"), action: openScheduledBackups, icon: CalendarClock });
    }
    if (canCreateDatabase.value) {
      items.push(createDatabaseMenuItem(node));
    }
    if (canCreateNacosNamespace.value) {
      items.push({
        sidebarActionId: "nacos.createNamespace",
        label: t("nacos.createNamespace"),
        action: openCreateNacosNamespaceDialog,
        icon: FolderPlus,
      });
    }
    items.push({ label: "", separator: true });
    const moveTargets = selectedConnectionMoveTargets(node, selectedTreeNodesInVisibleOrder());
    const allMoveTargetsInGroup = (groupId: string | null) => moveTargets.length > 0 && moveTargets.every((target) => connectionStore.groupIdForConnection(target.connectionId) === groupId);
    if (availableGroups.value.length > 0 || !allMoveTargetsInGroup(null)) {
      const groupChildren: ContextMenuItem[] = availableGroups.value.map((group) => ({
        label: group.name,
        title: group.path.join(" / "),
        action: () => moveToGroup(group.id),
        icon: FolderOpen,
        indentLevel: group.depth,
        disabled: allMoveTargetsInGroup(group.id),
      }));
      if (!allMoveTargetsInGroup(null)) {
        groupChildren.push({ label: "", separator: true });
        groupChildren.push({ sidebarActionId: "connectionGroup.ungrouped", label: t("connectionGroup.ungrouped"), action: () => moveToGroup(null) });
      }
      groupChildren.push({ label: "", separator: true });
      groupChildren.push({ sidebarActionId: "connectionGroup.newGroup", label: t("connectionGroup.newGroup"), action: moveToNewGroup, icon: FolderPlus });
      items.push({ sidebarActionId: "connectionGroup.moveToGroup", label: t("connectionGroup.moveToGroup"), icon: FolderInput, children: groupChildren });
    } else {
      items.push({ sidebarActionId: "connectionGroup.moveToNewGroup", label: t("connectionGroup.moveToNewGroup"), action: moveToNewGroup, icon: FolderPlus });
    }
    items.push({
      sidebarActionId: "contextMenu.refreshChildren",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    const visibleFilterMenu = sidebarConnectionVisibleFilterMenu({
      canConfigureVisibleDatabases: canConfigureVisibleDatabases.value,
      canConfigureVisibleSchemas: canConfigureVisibleSchemas.value,
      databaseFilterUsesSchemas: connectionUsesVisibleSchemaFilter(node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined),
    });
    for (const entry of visibleFilterMenu) {
      items.push({
        // Oracle's root namespace filter uses schemas, but shares the primary
        // visible-object filter's preference and ordering with other engines.
        sidebarActionId: entry.target === "visible-databases" ? "contextMenu.configureVisibleObjects" : "visibleSchemas.title",
        label: t(entry.label === "schemas" ? "visibleSchemas.title" : "contextMenu.configureVisibleObjects"),
        action: entry.target === "visible-schemas" ? openVisibleSchemasDialog : openVisibleDatabasesDialog,
        icon: ListFilter,
      });
    }
    if (currentDatabaseType() === "nacos") {
      items.push({
        sidebarActionId: "nacos.nacosVisibleNamespacesTitle",
        label: t("nacos.nacosVisibleNamespacesTitle"),
        action: openVisibleNacosNamespacesDialog,
        icon: ListFilter,
      });
    }
    items.push({ sidebarActionId: "contextMenu.editConnection", label: t("contextMenu.editConnection"), action: editConnection, icon: Pencil, shortcut: shortcutEditConnection.value });
    if (revealConnectionFilePath.value) {
      items.push({
        sidebarActionId: "contextMenu.revealDatabaseFile",
        label: t("contextMenu.revealDatabaseFile"),
        action: revealDatabaseFile,
        icon: FolderOpen,
      });
    }
    if (canBackupSqliteDatabase.value) {
      const config = activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined;
      const usesSsh = (config?.transport_layers || []).some((layer) => layer.enabled !== false && layer.type === "ssh");
      items.push({
        sidebarActionId: "contextMenu.backupSqliteDatabase",
        label: t("contextMenu.backupSqliteDatabase"),
        action: backupSqliteDatabase,
        icon: HardDriveDownload,
      });
      if (usesSsh) {
        items.push({
          sidebarActionId: "contextMenu.restoreSqliteDatabase",
          label: t("contextMenu.restoreSqliteDatabase"),
          action: restoreSqliteDatabase,
          icon: HardDriveDownload,
        });
      }
    }
    items.push({ sidebarActionId: "contextMenu.duplicateConnection", label: connectionDuplicateMenuLabel(), action: duplicateConnection, icon: CopyPlus });
    items.push({ label: "", separator: true });
    items.push({
      sidebarActionId: "contextMenu.deleteConnection",
      label: connectionDeleteMenuLabel(),
      action: deleteConnection,
      icon: Trash2,
      shortcut: shortcutDelete,
      variant: "destructive" as const,
    });
    // Plugin-contributed entries must be appended before this branch returns.
    // treeItemMenuItems() stops at the first factory that reports the node as
    // handled, so a call placed after the factory loop never runs for a
    // connection node.
    appendPluginConnectionMenuItems(items, node);
    return true;
  }

  // 3. Connection Group
  if (node.type === "connection-group") {
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    items.push({ sidebarActionId: "contextMenu.expandAll", label: t("contextMenu.expandAll"), action: () => connectionStore.setConnectionGroupSubtreeExpanded(node.id, true), icon: ChevronsDown });
    items.push({ sidebarActionId: "contextMenu.collapseAll", label: t("contextMenu.collapseAll"), action: () => connectionStore.setConnectionGroupSubtreeExpanded(node.id, false), icon: ChevronsUp });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "toolbar.newConnection", label: t("toolbar.newConnection"), action: newConnectionInGroup, icon: Plus });
    items.push({ sidebarActionId: "connectionGroup.newGroup", label: t("connectionGroup.newGroup"), action: newSubgroup, icon: FolderPlus });
    items.push({
      sidebarActionId: "connectionGroup.openConnections",
      label: connectionGroupConnectMenuLabel(),
      action: connectConnectionGroup,
      icon: Plug,
      disabled: !canConnectConnectionGroup(),
    });
    items.push({
      sidebarActionId: "connectionGroup.closeConnections",
      label: connectionGroupDisconnectMenuLabel(),
      action: disconnectConnectionGroup,
      icon: Unplug,
      disabled: !canDisconnectConnectionGroup(),
      shortcut: shortcutDisconnectConnection.value,
    });
    addBatchConnectionTestItem(items, connectionStore.connectionIdsInGroups([node.id]));
    items.push({ label: "", separator: true });
    items.push({
      sidebarActionId: "connectionGroup.renameGroup",
      label: t("connectionGroup.renameGroup"),
      action: startRenameGroup,
      icon: Pencil,
      shortcut: shortcutRename,
    });
    items.push({
      label: t("connection.color"),
      icon: Palette,
      children: connectionColorOptions.map((color) => ({
        label: t(color.labelKey),
        checked: color.value === (node.sidebarColor || ""),
        icon: Circle,
        iconClass: `rounded-full ${color.class}`,
        action: () => connectionStore.setConnectionGroupColor(node.id, color.value),
      })),
    });
    items.push({ label: "", separator: true });
    items.push({
      sidebarActionId: "connectionGroup.deleteGroup",
      label: connectionGroupDeleteMenuLabel(),
      action: deleteConnectionGroup,
      icon: Trash2,
      shortcut: shortcutDelete,
      variant: "destructive" as const,
    });
    return true;
  }
  return false;
}

function openCreateTableVGroupDialog(node: TreeNode) {
  tableVGroupDialogScope.value = node;
  tableVGroupDialogParentGroupId.value = null;
  tableVGroupDialogTableNames.value = [];
  tableVGroupName.value = "";
  showTableVGroupDialog.value = true;
}

const aliasDialog = ref<{ key: string; name: string; value: string; error: boolean } | null>(null);

function confirmSidebarAlias() {
  const dialog = aliasDialog.value;
  if (!dialog) return;
  try {
    saveSidebarDatabaseAlias(dialog.key, dialog.value);
    aliasDialog.value = null;
  } catch {
    dialog.error = true;
  }
}

function sidebarAliasMenuItem(node: TreeNode): ContextMenuItem {
  return {
    sidebarActionId: "contextMenu.setSidebarAlias",
    label: t("contextMenu.setSidebarAlias"),
    icon: Pencil,
    action: () => {
      const key = sidebarDatabaseAliasKey(node);
      if (key) aliasDialog.value = { key, name: node.label, value: sidebarDatabaseAlias(node) ?? "", error: false };
    },
  };
}

function buildDatabaseSidebarMenu(context: SidebarMenuFactoryContext): boolean {
  const { node, items } = context;
  appendTableVGroupContainerItems(node, items);
  // 4. Database / Schema
  if (node.type === "database" || node.type === "schema") {
    if (isXuguSyntheticTreeNode(currentDatabaseType(), node.type, node.schema)) {
      items.push(copyNameMenuItem());
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "contextMenu.refreshChildren",
        label: t("contextMenu.refreshObjects"),
        action: refresh,
        icon: RefreshCw,
        shortcut: shortcutRefresh.value,
      });
      return true;
    }
    if (sidebarDatabaseAliasKey(node)) items.push(sidebarAliasMenuItem(node));
    if (currentDatabaseType() === "hbase") {
      items.push(copyNameMenuItem());
      if (canCreateTable.value) {
        items.push({ label: "", separator: true });
        items.push(createTableMenuItem());
      }
      items.push({
        sidebarActionId: "contextMenu.refreshChildren",
        label: t("contextMenu.refreshObjects"),
        action: refresh,
        icon: RefreshCw,
        shortcut: shortcutRefresh.value,
      });
      return true;
    }
    if (["neo4j", "nebula"].includes(currentDatabaseType() || "") && node.type === "database") {
      if (canCloseDatabaseConnection.value) items.push({ sidebarActionId: "contextMenu.closeDatabaseConnection", label: t("contextMenu.closeDatabaseConnection"), action: closeDatabaseConnection, icon: Unplug });
      items.push(copyNameMenuItem());
      items.push({ label: "", separator: true });
      if (canOpenObjectBrowser.value) items.push({ sidebarActionId: "contextMenu.openObjectBrowser", label: t("contextMenu.viewObjects"), action: openObjectBrowser, icon: TableProperties });
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
      items.push({ sidebarActionId: "savedSql.openDefaultQuery", label: t("savedSql.openDefaultQuery"), action: () => newQuery({ reuseQueryTabByScope: true }), icon: TerminalSquare });
      if (supportsAiAssistantContext(currentDatabaseType())) items.push(addToAiMenuItem(node));
      const sqlHistoryMenu = savedSqlHistorySubmenu();
      if (sqlHistoryMenu) items.push(sqlHistoryMenu);
      items.push({
        sidebarActionId: isNodeDefaultDatabase.value ? "contextMenu.clearDefaultDatabase" : "contextMenu.setDefaultDatabase",
        label: isNodeDefaultDatabase.value ? t("contextMenu.clearDefaultDatabase") : t("contextMenu.setDefaultDatabase"),
        action: isNodeDefaultDatabase.value ? clearNodeDefaultDatabase : setNodeAsDefaultDatabase,
        icon: Database,
      });
      if (canOpenSqlFileExecution.value) items.push({ sidebarActionId: "sqlFile.title", label: t("sqlFile.title"), action: openSqlFileExecution, icon: FileCode });
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.refreshChildren", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw, shortcut: shortcutRefresh.value });
      return true;
    }
    if (canCloseDatabaseConnection.value) {
      items.unshift({ label: "", separator: true });
      items.unshift({ sidebarActionId: "contextMenu.closeDatabaseConnection", label: t("contextMenu.closeDatabaseConnection"), action: closeDatabaseConnection, icon: Unplug });
    }
    items.push(copyNameMenuItem());
    const databaseUrlCopyMenu = connectionUrlCopyMenuItem(node.database || undefined);
    if (databaseUrlCopyMenu) items.push(databaseUrlCopyMenu);
    items.push({ label: "", separator: true });
    if (canOpenObjectBrowser.value) {
      items.push({ sidebarActionId: "contextMenu.openObjectBrowser", label: t("contextMenu.viewObjects"), action: openObjectBrowser, icon: TableProperties });
    }
    if (node.type === "database" && node.connectionId && hasTreeNodeDatabaseContext(node) && (canOpenObjectBrowser.value || supportsObjectBrowserTreeNode(rawDatabaseType(), "schema")) && sidebarObjectKindsForDatabase(currentDatabaseType()).includes("TABLE")) {
      items.push({ sidebarActionId: "contextMenu.tableNameFilters", label: t("contextMenu.tableNameFilters"), action: () => emit("open-table-name-filters", node), icon: ListFilter });
    }
    if (node.type === "schema" && node.schema && databaseTypeForNode(node) === "postgres") {
      items.push({
        sidebarActionId: "tree.aggregateFunctions",
        label: t("tree.aggregateFunctions"),
        icon: Braces,
        action: async () => {
          if (!node.connectionId) return;
          const requestId = beginNavigationRequest();
          try {
            await connectionStore.ensureConnected(node.connectionId);
            await openPostgresAggregateFunctions(node, requestId);
          } catch (error) {
            if (isCurrentNavigationRequest(requestId)) toastConnectFailed(node.connectionId, error);
          }
        },
      });
    }
    if (currentDatabaseType() === "postgres" && hasTreeNodeDatabaseContext(node)) {
      items.push({ sidebarActionId: "contextMenu.viewPostgresRowLevelSecurity", label: t("contextMenu.viewPostgresRowLevelSecurity"), action: () => openPostgresRowLevelSecurity(node), icon: ShieldCheck });
    }
    if (canCreateOracleTriggerAt(node)) items.push({ sidebarActionId: "contextMenu.createTrigger", label: t("contextMenu.createTrigger"), action: createOracleTrigger, icon: Plus });
    if (supportsConnectionQueryActions(currentDatabaseType())) {
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
      items.push({ sidebarActionId: "savedSql.openDefaultQuery", label: t("savedSql.openDefaultQuery"), action: () => newQuery({ reuseQueryTabByScope: true }), icon: TerminalSquare, shortcut: settingsStore.editorSettings.shortcuts.executeSql });
      if (node.type === "database" && supportsAiAssistantContext(currentDatabaseType())) {
        items.push(addToAiMenuItem(node));
      }
      const sqlHistoryMenu = savedSqlHistorySubmenu();
      if (sqlHistoryMenu) items.push(sqlHistoryMenu);
    }
    const profileWorkspace = node.type === "database" && node.connectionId ? driverProfileDatabaseWorkspace(connectionStore.getConfig(node.connectionId)?.driver_profile) : undefined;
    if (profileWorkspace?.entryScopes.includes("database")) {
      items.push({ sidebarActionId: "driver.workspace", label: t(profileWorkspace.menuLabelKey), action: openProfileDatabaseWorkspace, icon: GitBranch });
    }
    if (canViewDatabaseDdl.value) {
      items.push({ sidebarActionId: "contextMenu.viewDdl", label: t("contextMenu.viewDdl"), action: openDatabaseDdl, icon: FileCode });
    }
    if (node.type === "database" && currentDatabaseType() !== "cloudflare-d1") {
      if (!isNodeDefaultDatabase.value) {
        items.push({ sidebarActionId: "contextMenu.setDefaultDatabase", label: t("contextMenu.setDefaultDatabase"), action: setNodeAsDefaultDatabase, icon: Database });
      } else if (canClearDefaultDatabase(currentDatabaseType())) {
        items.push({ sidebarActionId: "contextMenu.clearDefaultDatabase", label: t("contextMenu.clearDefaultDatabase"), action: clearNodeDefaultDatabase, icon: Database });
      }
    }
    if (node.type === "schema") {
      if (!isNodeDefaultSchema.value) {
        items.push({ sidebarActionId: "contextMenu.setDefaultSchema", label: t("contextMenu.setDefaultSchema"), action: setNodeAsDefaultSchema, icon: Database });
      } else {
        items.push({ sidebarActionId: "contextMenu.clearDefaultSchema", label: t("contextMenu.clearDefaultSchema"), action: clearNodeDefaultSchema, icon: Database });
      }
    }
    if (canEditDatabaseProperties.value) {
      items.push({ sidebarActionId: "contextMenu.editDatabaseProperties", label: t("contextMenu.editDatabaseProperties"), action: openEditDatabasePropertiesDialog, icon: SquarePen });
    }
    if (canRenameDatabase.value) {
      items.push({
        sidebarActionId: "contextMenu.renameDatabase",
        label: t("contextMenu.renameDatabase"),
        action: openRenameDatabaseDialog,
        icon: Pencil,
        shortcut: shortcutRename,
      });
    }
    if (canCreateTable.value) {
      items.push(createTableMenuItem());
    }
    if (canCreateDatabaseFromNode(node)) items.push(createDatabaseMenuItem(node));
    if (node.type === "schema" && node.connectionId) {
      const objectTemplate = sidebarObjectTemplateForGroup(connectionStore.getConfig(node.connectionId), node);
      if (objectTemplate) items.push({ label: t(objectTemplate.titleKey), action: createSidebarObjectTemplate, icon: Plus });
    }
    const isSimpleDisplay = sidebarNavigationSettings(settingsStore.editorSettings, node.connectionId).sidebarObjectDisplay === "simple";
    if (canCreateTable.value && isSimpleDisplay && isTableVGroupContainerNode(node) && !node.children?.some(isGroupLabel)) {
      items.push({
        sidebarActionId: "contextMenu.createGroup",
        label: t("connectionGroup.createGroup"),
        action: () => openCreateTableVGroupDialog(node),
        icon: FolderPlus,
      });
    }
    if (canOpenTableImport.value) {
      items.push({ sidebarActionId: "contextMenu.importData", label: t("contextMenu.importData"), action: openTableImport, icon: Download });
    }
    if (canCreateSchema.value) {
      items.push({ sidebarActionId: "contextMenu.createSchema", label: t("contextMenu.createSchema"), action: openCreateSchemaDialog, icon: Plus });
    }
    if (canRenamePostgresSchema(node)) {
      items.push(postgresSchemaRenameMenuItem(node));
    }
    if (canEditSchemaComment.value) {
      items.push({ sidebarActionId: "contextMenu.editSchemaComment", label: t("contextMenu.editSchemaComment"), action: openEditSchemaCommentDialog, icon: SquarePen });
    }
    if (canOpenSqlFileExecution.value) {
      items.push({ sidebarActionId: "sqlFile.title", label: t("sqlFile.title"), action: openSqlFileExecution, icon: FileCode });
    }
    if (canOpenDiagram.value) {
      items.push({ sidebarActionId: "diagram.open", label: t("diagram.open"), action: openDiagram, icon: objectContextMenuIcons.diagram });
      items.push({ sidebarActionId: "docs.title", label: t("docs.title"), action: openDocs, icon: BookOpen });
    }
    if (canOpenDatabaseSearch.value) {
      items.push({ sidebarActionId: "databaseSearch.open", label: t("databaseSearch.open"), action: openDatabaseSearch, icon: Search });
    }
    items.push({
      sidebarActionId: "contextMenu.refreshChildren",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    if (canConfigureVisibleSchemas.value) {
      items.push({
        sidebarActionId: "visibleSchemas.title",
        label: t("visibleSchemas.title"),
        action: openVisibleSchemasDialog,
        icon: ListFilter,
      });
    }
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "transfer.dataTransfer", label: t("transfer.dataTransfer"), action: openTransfer, icon: ArrowRightLeft });
    items.push({ sidebarActionId: "diff.title", label: t("diff.title"), action: openSchemaDiff, icon: ArrowRightLeft });
    items.push({ sidebarActionId: "dataCompare.title", label: t("dataCompare.title"), action: openDataCompare, icon: ArrowRightLeft });
    items.push({ sidebarActionId: "contextMenu.exportDatabase", label: t("contextMenu.exportDatabase"), action: openDatabaseExport, icon: objectContextMenuIcons.exportDatabase });
    // Native dexp/dimp (.dmp) shortcut — Dameng only; the dialog guides the user
    // to the client bin-dir setting when the tools are not installed.
    if (currentDatabaseType() === "dameng") {
      items.push({ sidebarActionId: "damengDump.menuExport", label: t("damengDump.menuExport"), action: () => openDamengDump("export"), icon: Package });
      items.push({ sidebarActionId: "damengDump.menuImport", label: t("damengDump.menuImport"), action: () => openDamengDump("import"), icon: PackageOpen });
    }
    // Oracle 数据泵经 agent 在服务器端执行（DBMS_DATAPUMP），
    // 本机无需安装 Oracle 客户端；.dmp 落在所选 DIRECTORY 对象里。
    if (currentDatabaseType() === "oracle") {
      items.push({ sidebarActionId: "oracleDatapump.menuExport", label: t("oracleDatapump.menuExport"), action: () => openOracleDatapump("export"), icon: Package });
      items.push({ sidebarActionId: "oracleDatapump.menuImport", label: t("oracleDatapump.menuImport"), action: () => openOracleDatapump("import"), icon: PackageOpen });
    }
    if (canOpenDataDictionary.value) {
      items.push({ sidebarActionId: "dataDictionary.title", label: t("dataDictionary.title"), action: openDataDictionary, icon: FileText });
    }
    const destructiveActions: ContextMenuItem[] = [];
    if (canEmptyDatabaseTables(node, node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined)) {
      destructiveActions.push({ sidebarActionId: "databaseEmpty.menu", label: t("databaseEmpty.menu"), action: () => void requestEmptyDatabaseTables(node), icon: Eraser, variant: "destructive" as const });
    }
    if (canDropDatabaseTables(node, node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined)) {
      destructiveActions.push({ sidebarActionId: "databaseDrop.menu", label: t("databaseDrop.menu"), action: () => void requestDropDatabaseTables(node), icon: Trash2, variant: "destructive" as const });
    }
    if (canDropDatabase.value) {
      destructiveActions.push({
        sidebarActionId: "contextMenu.dropDatabase",
        label: t("contextMenu.dropDatabase"),
        action: dropDatabase,
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    if (destructiveActions.length > 0) {
      items.push({ label: "", separator: true });
      items.push(moreActionsSubmenu(destructiveActions));
    }
    if (canDropSchema.value) {
      items.push({ label: "", separator: true });
    }
    if (canDropSchema.value) {
      items.push({
        sidebarActionId: "contextMenu.dropSchema",
        label: t("contextMenu.dropSchema"),
        action: dropSchema,
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    return true;
  }
  return false;
}

function buildSpecialSidebarMenu(context: SidebarMenuFactoryContext): boolean {
  const { node, items } = context;

  if (node.type === "saved-sql-root" || node.type === "saved-sql-folder") {
    if (supportsConnectionQueryActions(currentDatabaseType())) {
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
      items.push({ sidebarActionId: "savedSql.openDefaultQuery", label: t("savedSql.openDefaultQuery"), action: () => newQuery({ reuseQueryTabByScope: true }), icon: TerminalSquare });
      items.push({ label: "", separator: true });
    }
    items.push({
      sidebarActionId: "savedSql.pasteFile",
      label: t("savedSql.pasteFile"),
      action: () => requestPasteTreeClipboard(),
      icon: Clipboard,
      shortcut: shortcutPaste.value,
      disabled: connectionStore.treeClipboard?.kind !== "saved-sql-copy" || !savedSqlPasteTargetForNode(node),
    });
    return true;
  }

  if (node.type === "saved-sql-file") {
    items.push({ sidebarActionId: "savedSql.open", label: t("savedSql.open"), action: openSavedSqlFile, icon: FileCode });
    if (supportsConnectionQueryActions(currentDatabaseType())) {
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
    }
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "savedSql.copyFile", label: t("savedSql.copyFile"), action: copySavedSqlFiles, icon: Copy, shortcut: shortcutCopyName.value });
    items.push({
      sidebarActionId: "savedSql.pasteFile",
      label: t("savedSql.pasteFile"),
      action: () => requestPasteTreeClipboard(),
      icon: Clipboard,
      shortcut: shortcutPaste.value,
      disabled: connectionStore.treeClipboard?.kind !== "saved-sql-copy" || !savedSqlPasteTargetForNode(node),
    });
    items.push({ sidebarActionId: "sqlLibrary.exportFile", label: t("sqlLibrary.exportFile"), action: exportSavedSqlFile, icon: Upload });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "savedSql.renameFile", label: t("savedSql.renameFile"), action: renameSavedSqlFile, icon: Pencil, shortcut: shortcutRename });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "savedSql.deleteFile", label: t("savedSql.deleteFile"), action: deleteSavedSqlFile, icon: Trash2, shortcut: shortcutDelete, variant: "destructive" as const });
    return true;
  }
  // 5. Redis DB / Mongo DB
  if (currentDatabaseType() === "hbase" && node.type === "group-tables") {
    if (canCreateTable.value) {
      items.push(createTableMenuItem());
    }
    if (isTableVGroupContainerNode(node)) {
      items.push({
        sidebarActionId: "contextMenu.createGroup",
        label: t("connectionGroup.createGroup"),
        action: () => openCreateTableVGroupDialog(node),
        icon: FolderPlus,
      });
    }
    if (canCreateTable.value || isTableVGroupContainerNode(node)) {
      items.push({ label: "", separator: true });
    }
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    items.push({
      sidebarActionId: "contextMenu.refreshObjects",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    return true;
  }

  if (currentDatabaseType() === "hbase" && node.type === "table") {
    items.push(copyNameMenuItem());
    // HBase 表行走本特化分支（先于 buildObjectSidebarMenu 的统一注入短路），分组移动入口需在此补齐。
    if (isTableVGroupGroupableRowType(node.type) && !!tableVGroupScopeKey(resolveTableVGroupScopeFromNode(connectionStore.treeNodes, node))) {
      const vgroupMoveItems = buildTableVGroupMoveMenuItems(node);
      if (vgroupMoveItems.length) items.push({ sidebarActionId: "tableVGroup.moveToGroup", label: t("tableVGroup.moveToGroup"), icon: FolderInput, children: vgroupMoveItems });
    }
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: openDataImmediately, icon: TableProperties });
    items.push({
      sidebarActionId: "contextMenu.openInNewDataTab",
      label: t("contextMenu.openInNewDataTab"),
      action: openDataInNewTabImmediately,
      icon: PanelTopOpen,
      shortcut: shortcutOpenDataInNewTab.value,
    });
    items.push({
      sidebarActionId: "contextMenu.refreshChildren",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    if (!connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId || ""))) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "hbase.deleteTable",
        label: t("hbase.deleteTable"),
        action: requestDeleteHBaseTable,
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    appendPluginTableMenuItems(items, node);
    return true;
  }

  if (node.type === "nacos-access-control" || node.type === "zookeeper-root" || node.type === "consul-root" || node.type === "consul-overview") {
    items.push({ sidebarActionId: "contextMenu.openConnection", label: t("contextMenu.openConnection"), action: toggle, icon: Database });
    return true;
  }

  if (node.type === "user-admin") {
    items.push({ sidebarActionId: "contextMenu.openUserAdmin", label: t("contextMenu.openUserAdmin"), action: openUserAdmin, icon: UsersRound });
    return true;
  }

  if (node.type === "xugu-user-admin") {
    items.push({ sidebarActionId: "contextMenu.openXuguUserPermissions", label: t("contextMenu.openXuguUserPermissions"), action: openXuguUserPermissions, icon: ShieldCheck });
    return true;
  }

  if (node.type === "dameng-job-admin") {
    items.push({ label: t("contextMenu.openDamengJobAdmin"), action: openDamengJobAdmin, icon: CalendarClock });
    return true;
  }
  if (node.type === "database-job-admin") {
    items.push({ sidebarActionId: "nativeJobs.title", label: t("nativeJobs.title"), action: () => openDatabaseJobAdmin(), icon: CalendarClock });
    return true;
  }
  if (node.type === "oracle-db-links" || node.type === "oracle-db-link") {
    if (node.type === "oracle-db-links") items.push({ sidebarActionId: "databaseLinks.manage", label: t("databaseLinks.manage"), action: () => sidebarTreeContext?.openOracleDatabaseLinks?.(activeNode.value), icon: TableProperties });
    if (node.type === "oracle-db-links" && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId || "")))
      items.push({ sidebarActionId: "databaseLinks.create", label: t("databaseLinks.create"), action: () => sidebarTreeContext?.openOracleDatabaseLinks?.(node, "create"), icon: Plus });
    items.push({ sidebarActionId: "tree.openList", label: t("tree.openList"), action: () => sidebarTreeContext?.openOracleDatabaseLinks?.(node), icon: TableProperties });
    items.push({ sidebarActionId: "contextMenu.refreshObjects", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw });
    return true;
  }
  if (node.type === "native-job-scheduler" && node.connectionId && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId))) {
    const targets = (node.children ?? []).flatMap((child) => (child.nativeJobPage ? [{ ...child.nativeJobPage, database: child.database || "" }] : []));
    if (targets.length) items.push({ sidebarActionId: "damengJobAdmin.newJob", label: t("damengJobAdmin.newJob"), action: () => queryStore.openDatabaseJobCreation(node.connectionId!, targets), icon: Plus });
    return true;
  }
  if (node.type === "native-job-group" || node.type === "native-job") {
    if (node.type === "native-job-group" && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId || ""))) items.push({ sidebarActionId: "damengJobAdmin.newJob", label: t("damengJobAdmin.newJob"), action: () => openDatabaseJobAdmin(activeNode.value, true), icon: Plus });
    items.push({ sidebarActionId: "tree.openList", label: t("tree.openList"), action: () => openDatabaseJobAdmin(), icon: CalendarClock });
    items.push({ sidebarActionId: "contextMenu.refreshObjects", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw });
    return true;
  }

  if (node.type === "redis-db" || node.type === "mongo-db" || node.type === "vector-database") {
    items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
    if (canCreateMongoCollection.value) {
      items.push({ sidebarActionId: "contextMenu.createCollection", label: t("contextMenu.createCollection"), action: prepareCreateMongoCollectionDialog, icon: Plus });
    }
    if (node.type !== "mongo-db" && canCreateDatabaseFromNode(node)) items.push(createDatabaseMenuItem(node));
    if (node.type === "mongo-db" && canOpenObjectBrowser.value) {
      items.push({ sidebarActionId: "contextMenu.viewObjects", label: t("contextMenu.viewObjects"), action: openObjectBrowser, icon: TableProperties });
    }
    if (!isNodeDefaultDatabase.value) {
      items.push({ sidebarActionId: "contextMenu.setDefaultDatabase", label: t("contextMenu.setDefaultDatabase"), action: setNodeAsDefaultDatabase, icon: Database });
    } else {
      items.push({ sidebarActionId: "contextMenu.clearDefaultDatabase", label: t("contextMenu.clearDefaultDatabase"), action: clearNodeDefaultDatabase, icon: Database });
    }
    if (node.type === "mongo-db") {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "transfer.dataTransfer", label: t("transfer.dataTransfer"), action: openTransfer, icon: ArrowRightLeft });
      items.push({ sidebarActionId: "mongoDump.menuDump", label: t("mongoDump.menuDump"), action: () => openMongoDatabaseDump("dump"), icon: Upload });
      items.push({ sidebarActionId: "mongoDump.menuRestore", label: t("mongoDump.menuRestore"), action: () => openMongoDatabaseDump("restore"), icon: Download });
    }
    if (node.type === "redis-db") {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "redis.setDatabaseAlias", label: t("redis.setDatabaseAlias"), action: openRedisDatabaseAliasDialog, icon: Pencil });
      items.push({ sidebarActionId: "redis.flushDb", label: t("redis.flushDb"), action: flushRedisDb, icon: Eraser, variant: "destructive" as const });
    }
    if (canDropMongoDatabase.value || canDropMilvusDatabase.value) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "contextMenu.dropDatabase",
        label: t("contextMenu.dropDatabase"),
        action: dropDatabase,
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    return true;
  }

  if (node.type === "nacos-namespace") {
    items.push({ sidebarActionId: "contextMenu.openConnection", label: t("contextMenu.openConnection"), action: toggle, icon: FolderOpen });
    if (canEditNacosNamespace.value) {
      items.push({ sidebarActionId: "nacos.editNamespace", label: t("nacos.editNamespace"), action: openEditNacosNamespaceDialog, icon: Pencil });
    }
    items.push({
      sidebarActionId: "contextMenu.refreshObjects",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    if (canDeleteNacosNamespace.value) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "nacos.deleteNamespace",
        label: t("nacos.deleteNamespace"),
        action: openDeleteNacosNamespaceConfirm,
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    return true;
  }

  if (node.type === "dynamodb-table") {
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: toggle, icon: TableProperties });
    return true;
  }

  if (node.type === "mongo-collection") {
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: () => openMongoTreeData(node), icon: TableProperties });
    items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
    // Creating and dropping indexes stay on the Indexes group node; the collection
    // only opens the manager panel, which offers creation from inside itself.
    if (canManageMongoIndexes.value) {
      items.push({ sidebarActionId: "contextMenu.manageMongoIndexes", label: t("contextMenu.manageMongoIndexes"), action: openMongoIndexManagerDialog, icon: PencilRuler });
    }
    if (canRenameMongoCollection.value) {
      items.push({
        sidebarActionId: "contextMenu.renameObject",
        label: t("contextMenu.renameObject"),
        action: openRenameMongoCollectionDialog,
        icon: Pencil,
        shortcut: shortcutRename,
      });
    }
    if (canCloneMongoCollection.value) {
      items.push({ sidebarActionId: "contextMenu.cloneCollection", label: t("contextMenu.cloneCollection"), action: openCloneMongoCollectionDialog, icon: CopyPlus });
    }
    items.push({ sidebarActionId: "contextMenu.importData", label: t("contextMenu.importData"), action: openMongoImport, icon: Download });
    items.push({
      sidebarActionId: "contextMenu.exportData",
      label: t("contextMenu.exportData"),
      icon: Upload,
      children: [
        { label: "CSV", action: () => void exportMongoCollection("csv") },
        { label: "NDJSON", action: () => void exportMongoCollection("ndjson") },
        { label: "JavaScript (mongosh)", action: () => void exportMongoCollection("js") },
        { label: "BSON dump", action: () => void exportMongoCollection("bson") },
        { label: "BSON dump (gzip)", action: () => void exportMongoCollection("bsonGzip") },
      ],
    });
    const mongoDestructiveActions: ContextMenuItem[] = [];
    if (canClearMongoCollection?.value) {
      mongoDestructiveActions.push({ sidebarActionId: "contextMenu.clearCollection", label: t("contextMenu.clearCollection"), action: clearMongoCollection, icon: Eraser, variant: "destructive" as const });
    }
    if (canDropMongoCollection.value) {
      mongoDestructiveActions.push({ sidebarActionId: "contextMenu.dropCollection", label: t("contextMenu.dropCollection"), action: dropMongoCollection, icon: Trash2, shortcut: shortcutDelete, variant: "destructive" as const });
    }
    if (mongoDestructiveActions.length > 0) {
      items.push({ label: "", separator: true });
      items.push(moreActionsSubmenu(mongoDestructiveActions));
    }
    return true;
  }

  if (node.type === "elasticsearch-index" || node.type === "vector-collection") {
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    // Meilisearch indexes open through their dedicated search workspace; the
    // generic data/query actions are not valid for this connection type.
    const isMeilisearchIndex = currentDatabaseType() === "meilisearch";
    const hasAdditionalIndexActions = canRenameMongoCollection.value || canManageElasticsearchIndex.value || canDropMilvusCollection.value;
    if (!isMeilisearchIndex || hasAdditionalIndexActions) {
      items.push({ label: "", separator: true });
    }
    if (!isMeilisearchIndex) {
      items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: toggle, icon: TableProperties });
      if (canManageElasticsearchIndex.value && node.searchAliases?.length) {
        items.push({
          sidebarActionId: "contextMenu.elasticsearchViewByAlias",
          label: t("contextMenu.elasticsearchViewByAlias"),
          icon: TableProperties,
          children: node.searchAliases.map((alias) => ({ label: alias, action: () => openElasticsearchAlias(node, alias) })),
        });
      }
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
    }
    if (canRenameMongoCollection.value) {
      items.push({ sidebarActionId: "contextMenu.renameObject", label: t("contextMenu.renameObject"), action: openRenameMongoCollectionDialog, icon: Pencil, shortcut: shortcutRename });
    }
    if (canManageElasticsearchIndex.value) {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.elasticsearchViewMapping", label: t("contextMenu.elasticsearchViewMapping"), action: () => openElasticsearchIndexMetadata("mapping"), icon: Braces });
      items.push({ sidebarActionId: "contextMenu.elasticsearchViewSettings", label: t("contextMenu.elasticsearchViewSettings"), action: () => openElasticsearchIndexMetadata("settings"), icon: Settings2 });
      items.push({ sidebarActionId: "contextMenu.elasticsearchViewStats", label: t("contextMenu.elasticsearchViewStats"), action: () => openElasticsearchIndexMetadata("stats"), icon: BarChart3 });
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.elasticsearchClearIndex", label: t("contextMenu.elasticsearchClearIndex"), action: clearElasticsearchIndex, icon: Eraser, variant: "destructive" as const });
      const { connectionId, label: index } = node;
      if (connectionId && currentDatabaseType() === "elasticsearch" && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(connectionId)) && isElasticsearchIndexRequestName(index)) {
        items.push({
          sidebarActionId: "contextMenu.elasticsearchDeleteIndexRequest",
          label: t("contextMenu.elasticsearchDeleteIndexRequest"),
          action: () => queryStore.createTab(connectionId, "default", `DELETE /${index}`, "query", undefined, `DELETE /${index}`, undefined, { forceNew: true }),
          icon: Trash2,
          variant: "destructive",
        });
      }
    }
    if (canDropMilvusCollection.value) {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.dropCollection", label: t("contextMenu.dropCollection"), action: dropMilvusCollection, icon: Trash2, shortcut: shortcutDelete, variant: "destructive" as const });
    }
    return true;
  }

  // 8.5 Extension
  if (node.type === "extension") {
    items.push({ sidebarActionId: "extension.viewDetails", label: t("extension.viewDetails"), action: () => emit("open-extension-details", node), icon: Info });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    return true;
  }
  if (node.type === "event-trigger") {
    items.push({ sidebarActionId: "eventTrigger.viewDetails", label: t("eventTrigger.viewDetails"), action: () => emit("open-event-trigger-details", node), icon: Info });
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    return true;
  }
  return false;
}

function buildObjectSidebarMenu(context: SidebarMenuFactoryContext): boolean {
  const { node, items, deleteMenuLabel, deleteMenuAction, truncateMenuLabel, truncateMenuAction, emptyMenuLabel, emptyMenuAction, batchAutoIncrementCount, autoIncrementMenuLabel, autoIncrementMenuAction } = context;
  const sourceTarget = objectSourceTargetForTreeNode(node);
  const { connectionId, database, catalog } = node;
  const isPackageMember = (node.type === "procedure" || node.type === "function") && node.parentType === "package" && !!node.parentName;
  if (connectionId && database && sourceTarget && !isPackageMember && supportsOracleObjectExport(databaseTypeForNode(node), sourceTarget.objectType)) {
    items.push({
      sidebarActionId: "contextMenu.exportObjectDdl",
      label: t("contextMenu.exportObjectDdl"),
      icon: FileCode,
      action: async () => {
        try {
          const saved = await exportOracleObjectDdl({ ...sourceTarget, connectionId, database, catalog, schema: sourceTarget.schema || database });
          if (saved === "saved") toast(t("grid.exported"));
        } catch (error) {
          toast(t("grid.exportFailed", { message: translateBackendError(t, error) }), 5000);
        }
      },
    });
  }
  // 虚拟分组移动入口：对所有可分组行类型统一注入（含 procedure/function/trigger/
  // sequence/event/synonym/job/package/type 等专属分支——它们各自 return true，
  // 若只在 table/view/mv 分支注入，这些行将没有任何分组入口）。表行保持原行为
  // （simple 模式也能经「移动到新分组」建组）；其余行须已处于同类别分组容器内，
  // 否则解析不出 scope，菜单只会静默失败。
  if (isTableVGroupGroupableRowType(node.type) && (node.type === "table" || !!tableVGroupScopeKey(resolveTableVGroupScopeFromNode(connectionStore.treeNodes, node)))) {
    const vgroupMoveItems = buildTableVGroupMoveMenuItems(node);
    if (vgroupMoveItems.length) items.push({ sidebarActionId: "tableVGroup.moveToGroup", label: t("tableVGroup.moveToGroup"), icon: FolderInput, children: vgroupMoveItems });
  }
  // 6. Table / View / Materialized View
  if (node.type === "table" || node.type === "view" || node.type === "materialized_view") {
    if (currentDatabaseType() === "victoriametrics" && node.type === "table") {
      items.push(copyNameMenuItem());
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: openDataImmediately, icon: TableProperties });
      items.push({ sidebarActionId: "contextMenu.openInNewDataTab", label: t("contextMenu.openInNewDataTab"), action: openDataInNewTabImmediately, icon: PanelTopOpen });
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
      if (supportsAiAssistantContext(currentDatabaseType())) {
        items.push(addToAiMenuItem(node));
      }
      items.push({ label: "", separator: true });
      items.push(exportDataSubmenu(false));
      items.push({ sidebarActionId: "contextMenu.refreshChildren", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw, shortcut: shortcutRefresh.value });
      appendPluginTableMenuItems(items, node);
      return true;
    }
    if (["neo4j", "nebula"].includes(currentDatabaseType() || "")) {
      items.push(copyNameMenuItem());
      items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
      if (supportsAiAssistantContext(currentDatabaseType())) items.push(addToAiMenuItem(node));
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: openDataImmediately, icon: TableProperties });
      items.push({ sidebarActionId: "contextMenu.openInNewDataTab", label: t("contextMenu.openInNewDataTab"), action: openDataInNewTabImmediately, icon: PanelTopOpen, shortcut: shortcutOpenDataInNewTab.value });
      if (currentDatabaseType() === "nebula") items.push({ sidebarActionId: "contextMenu.viewDdl", label: t("contextMenu.viewDdl"), action: openDdl, icon: FileCode });
      if (currentDatabaseType() === "neo4j") items.push(exportDataSubmenu(false));
      const sqlHistoryMenu = savedSqlHistorySubmenu();
      if (sqlHistoryMenu) items.push(sqlHistoryMenu);
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.refreshChildren", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw, shortcut: shortcutRefresh.value });
      appendPluginTableMenuItems(items, node);
      return true;
    }
    const destructiveActions: ContextMenuItem[] = [];
    items.push(copyNameMenuItem());
    items.push({ sidebarActionId: "contextMenu.newQuery", label: t("contextMenu.newQuery"), action: newQuery, icon: FilePlus2, shortcut: settingsStore.editorSettings.shortcuts.newQuery });
    if (node.type === "table" && supportsAiAssistantContext(currentDatabaseType())) {
      items.push(addToAiMenuItem(node));
    }
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: openDataImmediately, icon: TableProperties });
    items.push({
      sidebarActionId: "contextMenu.openInNewDataTab",
      label: t("contextMenu.openInNewDataTab"),
      action: openDataInNewTabImmediately,
      icon: PanelTopOpen,
      shortcut: shortcutOpenDataInNewTab.value,
    });
    if (node.type === "table") {
      items.push({
        sidebarActionId: "contextMenu.viewDdl",
        label: t("contextMenu.viewDdl"),
        action: openDdl,
        icon: FileCode,
      });
      // Read-only column preview: the only structure entry below opens the full
      // editor, which is a write surface users avoid when they just want to look.
      items.push({
        sidebarActionId: "contextMenu.peekStructure",
        label: t("contextMenu.peekStructure"),
        action: openStructurePeek,
        icon: Columns3,
      });
    }
    if (canViewDatabaseObjectDependencies(currentDatabaseType(), node)) {
      items.push({ sidebarActionId: "contextMenu.viewDependencies", label: t("contextMenu.viewDependencies"), action: openDatabaseObjectDependencies, icon: Network });
    }
    if (node.type === "table" && currentDatabaseType() === "oracle" && node.connectionId && node.database && node.schema) {
      const connectionId = node.connectionId;
      const schema = node.schema;
      const config = connectionStore.getConfig(connectionId);
      const database = config && connectionUsesVisibleSchemaFilter(config) ? config.database || node.database : node.database;
      const target = { connectionId, database, schema, tableName: node.objectName || node.label, catalog: node.catalog };
      items.push({
        sidebarActionId: "oracleSecurity.tableGrants",
        label: t("oracleSecurity.tableGrants"),
        action: () => {
          oracleTableGrantsTarget.value = target;
        },
        icon: UsersRound,
      });
    }
    if (node.type === "view" || node.type === "materialized_view") {
      items.push({ sidebarActionId: "contextMenu.editView", label: t("contextMenu.editView"), action: () => openObjectSourceDialog(true), icon: Pencil });
      items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
      if (node.type === "view" && currentDatabaseType() === "dameng" && buildDamengCompileViewSql({ schema: node.schema, name: node.objectName || node.label })) {
        items.push({ sidebarActionId: "contextMenu.compileObject", label: t("contextMenu.compileObject"), action: compileDamengView, icon: Wrench });
      }
      items.push({
        sidebarActionId: "contextMenu.viewDdl",
        label: t("contextMenu.viewDdl"),
        action: openDdl,
        icon: FileCode,
      });
      items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
    }
    if (canOpenStructureEditor.value) {
      items.push({ sidebarActionId: "contextMenu.editStructure", label: t("contextMenu.editStructure"), action: openStructureEditor, icon: PencilRuler });
    }
    if (canCreateOracleTriggerAt(node)) items.push({ sidebarActionId: "contextMenu.createTrigger", label: t("contextMenu.createTrigger"), action: createOracleTrigger, icon: Plus });
    if (canRenameObject.value) {
      items.push({
        sidebarActionId: "contextMenu.renameObject",
        label: t("contextMenu.renameObject"),
        action: openRenameObjectDialog,
        icon: Pencil,
        shortcut: shortcutRename,
      });
    }
    if (node.type === "view" || node.type === "materialized_view") {
      destructiveActions.push({
        sidebarActionId: "contextMenu.dropView",
        label: deleteMenuLabel(t("contextMenu.dropView")),
        action: deleteMenuAction(requestDropObject),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    if (node.type === "table") items.push({ sidebarActionId: "modelGeneration.title", label: t("modelGeneration.title"), action: openModelGeneration, icon: Code2 });
    items.push(
      { sidebarActionId: "contextMenu.generateSql", label: t("contextMenu.generateSql"), icon: FilePlus, children: generatedSqlMenuItems(isTableNotView.value, "editor") },
      { sidebarActionId: "contextMenu.copyGeneratedSql", label: t("contextMenu.copyGeneratedSql"), icon: ClipboardCopy, children: generatedSqlMenuItems(isTableNotView.value, "clipboard") },
    );
    const sqlHistoryMenu = savedSqlHistorySubmenu();
    if (sqlHistoryMenu) items.push(sqlHistoryMenu);
    if (canOpenDiagram.value) {
      items.push({ sidebarActionId: "diagram.open", label: t("diagram.open"), action: openDiagram, icon: objectContextMenuIcons.diagram });
    }
    if (canOpenTableImport.value) {
      items.push({ sidebarActionId: "contextMenu.importData", label: t("contextMenu.importData"), action: openTableImport, icon: Download });
    }
    if (isTableNotView.value) {
      items.push({ sidebarActionId: "dataCompare.title", label: t("dataCompare.title"), action: openDataCompare, icon: ArrowRightLeft });
    }
    items.push({ label: "", separator: true });
    items.push(exportDataSubmenu());
    items.push({ sidebarActionId: "contextMenu.exportDatabase", label: t("contextMenu.exportDatabase"), action: openDatabaseExport, icon: objectContextMenuIcons.exportDatabase });
    items.push({ sidebarActionId: "contextMenu.exportStructure", label: t("contextMenu.exportStructure"), action: exportStructure, icon: objectContextMenuIcons.exportStructure });
    if (canOpenDataDictionary.value) {
      items.push({ sidebarActionId: "dataDictionary.title", label: t("dataDictionary.title"), action: openDataDictionary, icon: FileText });
    }
    items.push(copyStructureAsSubmenu());
    if (isTableNotView.value) {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.duplicateStructure", label: t("contextMenu.duplicateStructure"), action: copyAsNewTable, icon: CopyPlus });
      // Keep menu copy aligned with keyboard copy so frozen multi-selection and single-row fallback stay compatible.
      items.push(...treeTableClipboardMenuItems(node));
      if (supportsVacuum.value) {
        destructiveActions.push({ sidebarActionId: "contextMenu.vacuumTable", label: t("contextMenu.vacuumTable"), action: vacuumTable, icon: Activity, variant: "destructive" as const });
      }
      if (supportsMysqlAutoIncrement.value || batchAutoIncrementCount > 1) {
        items.push({ sidebarActionId: "contextMenu.mysqlAutoIncrement", label: autoIncrementMenuLabel(t("contextMenu.mysqlAutoIncrement")), action: autoIncrementMenuAction(mysqlAutoIncrement), icon: Gauge });
      }
      if (supportsMysqlTableMaintenance.value) {
        items.push({
          sidebarActionId: "contextMenu.mysqlTableMaintenance",
          label: t("contextMenu.mysqlTableMaintenance.title"),
          icon: Wrench,
          children: MYSQL_TABLE_MAINTENANCE_OPERATIONS.map((operation) => ({ label: t(`contextMenu.mysqlTableMaintenance.${operation}`), action: () => mysqlTableMaintenance(operation) })),
        });
      }
      if (supportsTruncate.value) {
        destructiveActions.push({
          sidebarActionId: "contextMenu.truncateTable",
          label: truncateMenuLabel(t("contextMenu.truncateTable")),
          action: truncateMenuAction(truncateTable),
          icon: Scissors,
          variant: "destructive" as const,
        });
      }
      destructiveActions.push({
        sidebarActionId: "contextMenu.emptyTable",
        label: emptyMenuLabel(t("contextMenu.emptyTable")),
        action: emptyMenuAction(emptyTable),
        icon: Eraser,
        variant: "destructive" as const,
      });
      destructiveActions.push({
        sidebarActionId: "contextMenu.dropTable",
        label: deleteMenuLabel(t("contextMenu.dropTable")),
        action: deleteMenuAction(dropTable),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    if (destructiveActions.length > 0) {
      items.push({ label: "", separator: true });
      items.push(moreActionsSubmenu(destructiveActions));
    }
    items.push({ label: "", separator: true });
    items.push({
      sidebarActionId: "contextMenu.refreshChildren",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    appendPluginTableMenuItems(items, node);
    return true;
  }

  // 7. Column
  if (node.type === "column") {
    items.push(copyNameMenuItem());
    const columnActions: ContextMenuItem[] = [];
    columnActions.push({ sidebarActionId: "contextMenu.viewDdl", label: t("contextMenu.viewDdl"), action: openColumnDdl, icon: FileCode });
    if (canOpenStructureEditor.value) {
      columnActions.push({ sidebarActionId: "contextMenu.editColumn", label: t("contextMenu.editColumn"), action: openStructureEditor, icon: PencilRuler });
    }
    if (canOpenFieldLineage.value) {
      columnActions.push({ sidebarActionId: "lineage.open", label: t("lineage.open"), action: openFieldLineage, icon: Network });
    }
    if (columnActions.length > 0) {
      items.push({ label: "", separator: true });
      items.push(...columnActions);
    }
    if (canDropTableChildObject.value) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "contextMenu.dropColumn",
        label: deleteMenuLabel(dropTableChildObjectMenuLabel()),
        action: deleteMenuAction(requestDropTableChildObject),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    return true;
  }

  const exactTrigger = exactOracleTriggerNodeMetadata(node);
  if (exactTrigger) {
    items.push(copyNameMenuItem());
    items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
    items.push({ sidebarActionId: "contextMenu.editObject", label: t("contextMenu.editObject"), action: () => openObjectSourceDialog(true), icon: Pencil });
    items.push(...triggerToggleMenuItems(node));
    if (!oracleCompileUnsupportedReason(exactTrigger.engine === "dm" ? "dameng" : exactTrigger.engine, "TRIGGER", { triggerProfile: exactTrigger }))
      items.push({ sidebarActionId: "processList.oracleInvalidObjects.compile", label: t("processList.oracleInvalidObjects.compile"), action: () => runExactTriggerNodeAction(node, "compile"), icon: Wrench });
    if (canViewDatabaseObjectDependencies(currentDatabaseType(), node)) items.push({ sidebarActionId: "contextMenu.viewDependencies", label: t("contextMenu.viewDependencies"), action: openDatabaseObjectDependencies, icon: Network });
    if (exactTrigger.parent)
      items.push({
        sidebarActionId: "contextMenu.viewTriggerParent",
        label: `${t("contextMenu.viewObject")} · ${exactTrigger.parent.owner}.${exactTrigger.parent.name}`,
        action: () => {
          const parent = exactTrigger.parent!;
          openDataInNewTabImmediately({
            ...node,
            id: JSON.stringify([node.connectionId, node.database, node.catalog, parent.owner, parent.name, parent.objectType]),
            type: parent.objectType === "VIEW" ? "view" : "table",
            label: parent.name,
            objectName: parent.name,
            schema: parent.owner,
            tableName: undefined,
            meta: undefined,
          });
        },
        icon: TableProperties,
      });
    items.push({
      sidebarActionId: "contextMenu.dropTrigger",
      label: deleteMenuLabel(t("contextMenu.dropTrigger")),
      action: deleteMenuAction(() => {
        void runExactTriggerNodeAction(node, "delete");
      }),
      icon: Trash2,
      shortcut: shortcutDelete,
      variant: "destructive" as const,
    });
    items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
    return true;
  }
  if (isSchemaIndexNode(node)) {
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    if (!schemaIndexNodeIdentity(node)) items.push({ sidebarActionId: "schemaIndex.parentUnavailable", label: t("schemaIndex.parentUnavailable"), disabled: true });
    if (schemaIndexNodeIdentity(node) && supportsSchemaIndexManagement(currentDatabaseType())) {
      items.push({ sidebarActionId: "contextMenu.viewObject", label: t("contextMenu.viewObject"), action: () => openSchemaIndexInfo(node), icon: Eye });
    }
    if (canEditSchemaIndex(node)) {
      items.push({ sidebarActionId: "contextMenu.editIndex", label: t("contextMenu.editIndex"), action: openStructureEditor, icon: PencilRuler });
      items.push({ sidebarActionId: "contextMenu.dropIndex", label: deleteMenuLabel(t("contextMenu.dropIndex")), action: deleteMenuAction(() => requestSchemaIndexDelete(node)), icon: Trash2, shortcut: shortcutDelete, variant: "destructive" as const });
    }
    items.push({ sidebarActionId: "contextMenu.refreshObjects", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw, shortcut: shortcutRefresh.value });
    return true;
  }

  if (node.type === "index" || node.type === "fkey" || node.type === "constraint" || (node.type === "trigger" && !!node.tableName)) {
    items.push(node.type === "trigger" || node.type === "index" ? copyNameMenuItem() : { sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    if (node.type === "trigger") {
      items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
      items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
      const toggleItems = triggerToggleMenuItems(node);
      if (toggleItems.length > 0) {
        items.push({ label: "", separator: true });
        items.push(...toggleItems);
      }
    }
    if (currentDatabaseType() === "xugu" && buildXuguCompileSql({ objectType: node.type, schema: node.schema, name: node.objectName || node.label })) {
      items.push({ sidebarActionId: "contextMenu.compileObject", label: t("contextMenu.compileObject"), action: compileXuguObject, icon: Wrench });
    }
    if (canViewDatabaseObjectDependencies(currentDatabaseType(), node)) {
      items.push({ sidebarActionId: "contextMenu.viewDependencies", label: t("contextMenu.viewDependencies"), action: openDatabaseObjectDependencies, icon: Network });
    }
    if (node.type === "index" && canOpenStructureEditor.value) {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.editIndex", label: t("contextMenu.editIndex"), action: openStructureEditor, icon: PencilRuler });
    }
    if (node.type === "constraint" && canOpenStructureEditor.value) {
      items.push({ label: "", separator: true });
      items.push({ label: t("contextMenu.editStructure"), action: openStructureEditor, icon: PencilRuler });
    }
    if (node.type === "index" && canDropMongoIndex.value) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "contextMenu.dropIndex",
        label: deleteMenuLabel(t("contextMenu.dropIndex")),
        action: deleteMenuAction(dropMongoIndex),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    } else if (canDropTableChildObject.value) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: node.type === "fkey" ? "contextMenu.dropForeignKey" : node.type === "index" ? "contextMenu.dropIndex" : "contextMenu.dropTrigger",
        label: deleteMenuLabel(dropTableChildObjectMenuLabel()),
        action: deleteMenuAction(requestDropTableChildObject),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    return true;
  }

  // 8. Procedure / Function / Package
  if (node.type === "procedure" || node.type === "function") {
    if (node.connectionId && node.database && supportsPlDebugRoutine(currentDatabaseType())) {
      const target = {
        connectionId: node.connectionId,
        database: node.database,
        databaseType: currentDatabaseType(),
        schema: node.schema,
        objectType: node.type === "procedure" ? "PROCEDURE" : "FUNCTION",
        objectName: node.objectName || node.label,
        packageName: isPackageMember ? node.parentName : undefined,
        valid: node.valid,
      };
      items.push({
        sidebarActionId: "plDebug.start.title",
        label: t(node.type === "function" ? "menuCustomization.debugFunction" : "menuCustomization.debugProcedure"),
        action: () => {
          void launchPlDebug(target);
        },
        icon: BugPlay,
      });
    }
    if ((node.type === "procedure" && !isPackageMember) || ((currentDatabaseType() === "oracle" || currentDatabaseType() === "oceanbase-oracle") && (connectionStore.getConfig(node.connectionId ?? "")?.driver_profile ?? "").trim().toLowerCase() !== "oci")) {
      const executeAction = node.type === "function" ? "routineExecution.functionTitle" : "contextMenu.executeProcedure";
      items.push({ sidebarActionId: executeAction, label: t(executeAction), action: openProcedureExecution, icon: Play });
    }
    if (!isPackageMember && currentDatabaseType() === "xugu" && buildXuguCompileSql({ objectType: node.type, schema: node.schema, name: node.objectName || node.label })) {
      items.push({ sidebarActionId: "contextMenu.compileObject", label: t("contextMenu.compileObject"), action: compileXuguObject, icon: Wrench });
    }
    if (!isPackageMember) {
      items.push({ sidebarActionId: "contextMenu.editObject", label: t("contextMenu.editObject"), action: () => openObjectSourceDialog(true), icon: Pencil });
    }
    items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
    if (!isPackageMember) {
      items.push({ sidebarActionId: "diff.title", label: t("diff.title"), action: openSchemaDiffForRoutine, icon: ArrowRightLeft });
    }
    if (canViewDatabaseObjectDependencies(currentDatabaseType(), node)) {
      items.push({ sidebarActionId: "contextMenu.viewDependencies", label: t("contextMenu.viewDependencies"), action: openDatabaseObjectDependencies, icon: Network });
    }
    items.push(copyNameMenuItem());
    if (!isPackageMember && canRenameObject.value) {
      items.push({
        sidebarActionId: "contextMenu.renameObject",
        label: t("contextMenu.renameObject"),
        action: openRenameObjectDialog,
        icon: Pencil,
        shortcut: shortcutRename,
      });
    }
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
    items.push({
      sidebarActionId: "contextMenu.refreshObjects",
      label: t("contextMenu.refreshObjects"),
      action: refresh,
      icon: RefreshCw,
      shortcut: shortcutRefresh.value,
    });
    if (!isPackageMember) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: node.type === "procedure" ? "contextMenu.dropProcedure" : "contextMenu.dropFunction",
        label: deleteMenuLabel(node.type === "procedure" ? t("contextMenu.dropProcedure") : t("contextMenu.dropFunction")),
        action: deleteMenuAction(requestDropObject),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    appendPluginRoutineMenuItems(items, node);
    return true;
  }

  if (node.type === "event") {
    // Event definitions use the dedicated editor hosted by ObjectBrowser.
    // Open that surface from the tree instead of routing through the generic source dialog.
    items.push({ sidebarActionId: "contextMenu.editObject", label: t("contextMenu.editObject"), action: () => openObjectBrowser(false, true), icon: Pencil });
    items.push({ sidebarActionId: "contextMenu.viewObject", label: t("contextMenu.viewObject"), action: () => openObjectBrowser(true, true), icon: Eye });
    items.push(copyNameMenuItem());
    items.push({ sidebarActionId: "contextMenu.dropObject", label: t("contextMenu.dropObject"), action: deleteMenuAction(requestDropObject), icon: Trash2, shortcut: shortcutDelete, variant: "destructive" as const });
    items.push({ sidebarActionId: "contextMenu.refreshObjects", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw, shortcut: shortcutRefresh.value });
    return true;
  }

  if (node.type === "sequence" || (node.type === "synonym" && supportsOracleObjectExport(databaseTypeForNode(node), "SYNONYM"))) {
    if (canOpenSundbSequence(node)) {
      const target = createSidebarActionTarget(node);
      items.push({ sidebarActionId: "postgresSequence.title", label: t("postgresSequence.title"), action: () => emit("open-sundb-sequence", target), icon: Pencil });
      items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => emit("open-sundb-sequence", target, true), icon: Code2 });
    } else {
      items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
    }
    if (node.type === "sequence" && connectionStore.getConfig(node.connectionId || "")?.db_type === "postgres") {
      const sequenceTarget = createSidebarActionTarget(node);
      const canOpenProperties = canOpenPostgresSequenceProperties(sequenceTarget);
      items.push({
        sidebarActionId: "postgresSequence.title",
        label: t("postgresSequence.title"),
        action: () => {
          if (canOpenProperties) emit("open-postgres-sequence", sequenceTarget);
        },
        icon: Pencil,
        disabled: !canOpenProperties,
      });
    }
    if (currentDatabaseType() === "oceanbase-oracle") {
      items.push({ sidebarActionId: "contextMenu.editObject", label: t("contextMenu.editObject"), action: () => openObjectSourceDialog(true), icon: Pencil });
    }
    items.push(copyNameMenuItem());
    items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
    if (node.type === "sequence" && canDropTreeNode(node)) {
      items.push({ label: "", separator: true });
      items.push({
        sidebarActionId: "contextMenu.dropObject",
        label: deleteMenuLabel(t("contextMenu.dropObject")),
        action: deleteMenuAction(requestDropObject),
        icon: Trash2,
        shortcut: shortcutDelete,
        variant: "destructive" as const,
      });
    }
    return true;
  }

  if (node.type === "job") {
    const nativeJobs = nativeJobAdminSupported(connectionStore.getConfig(node.connectionId || ""));
    items.push({ sidebarActionId: "contextMenu.viewSource", label: t(nativeJobs ? "nativeJobs.title" : "contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: nativeJobs ? CalendarClock : Code2 });
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
    if (currentDatabaseType() === "xugu") {
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "xuguSchedulerJob.enable", label: t("xuguSchedulerJob.enable"), action: () => executeXuguSchedulerJobAction("enable"), icon: Play });
      items.push({ sidebarActionId: "xuguSchedulerJob.disable", label: t("xuguSchedulerJob.disable"), action: () => executeXuguSchedulerJobAction("disable"), icon: Wrench });
      items.push({ sidebarActionId: "xuguSchedulerJob.run", label: t("xuguSchedulerJob.run"), action: () => executeXuguSchedulerJobAction("run"), icon: Play });
      items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "xuguSchedulerJob.drop", label: t("xuguSchedulerJob.drop"), action: () => executeXuguSchedulerJobAction("drop"), icon: Trash2, variant: "destructive" as const });
    }
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.refreshObjects", label: t("contextMenu.refreshObjects"), action: refresh, icon: RefreshCw, shortcut: shortcutRefresh.value });
    return true;
  }

  if (node.type === "trigger" || node.type === "package" || node.type === "package-body") {
    if ((databaseTypeForNode(node) === "oracle" || databaseTypeForNode(node) === "oceanbase-oracle") && (node.type === "package" || node.type === "package-body")) {
      items.push({ sidebarActionId: "objects.packageSaveAsTitle", label: t("objects.packageSaveAsTitle"), action: () => openPackageSaveAsDialog(node), icon: CopyPlus });
    }
    if (currentDatabaseType() === "xugu" && buildXuguCompileSql({ objectType: node.type, schema: node.schema, name: node.objectName || node.label })) {
      items.push({ sidebarActionId: "contextMenu.compileObject", label: t("contextMenu.compileObject"), action: compileXuguObject, icon: Wrench });
    }
    if (node.type === "package" || node.type === "package-body") {
      items.push({ sidebarActionId: "contextMenu.editObject", label: t("contextMenu.editObject"), action: () => openObjectSourceDialog(true), icon: Pencil });
    }
    items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
    if (canViewDatabaseObjectDependencies(currentDatabaseType(), node)) {
      items.push({ sidebarActionId: "contextMenu.viewDependencies", label: t("contextMenu.viewDependencies"), action: openDatabaseObjectDependencies, icon: Network });
    }
    if (node.type === "trigger") {
      const toggleItems = triggerToggleMenuItems(node);
      if (toggleItems.length > 0) {
        items.push({ label: "", separator: true });
        items.push(...toggleItems);
      }
    }
    if (node.type === "package" && currentDatabaseType() === "xugu" && node.xuguPackageBodyAvailable === true) {
      items.push({
        sidebarActionId: "contextMenu.viewPackageBodySource",
        label: `${t("contextMenu.viewSource")} (${t("objects.packageBody")})`,
        action: () => openObjectSourceDialog(false, true),
        icon: Code2,
      });
    }
    items.push(copyNameMenuItem());
    items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
    return true;
  }

  // Oracle-family and Xugu types expose their source; PostgreSQL-family types
  // keep the existing DDL copy action.
  if (node.type === "type" || node.type === "type-body") {
    if (supportsTypeObjectSource(currentDatabaseType())) {
      items.push({ sidebarActionId: "contextMenu.viewSource", label: t("contextMenu.viewSource"), action: () => openObjectSourceDialog(false), icon: Code2 });
      if (supportsOracleFamilyTypeManagement(currentDatabaseType())) {
        items.push({ sidebarActionId: "contextMenu.editObject", label: t("contextMenu.editObject"), action: () => openObjectSourceDialog(true), icon: Pencil });
        items.push({ sidebarActionId: "contextMenu.dropObject", label: deleteMenuLabel(t("contextMenu.dropObject")), action: deleteMenuAction(requestDropObject), icon: Trash2, shortcut: shortcutDelete, variant: "destructive" });
      }
      items.push(copyNameMenuItem());
      if (currentDatabaseType() === "xugu") {
        items.push({ sidebarActionId: "contextMenu.changeOpenMode", label: t("contextMenu.changeOpenMode"), action: () => emit("open-settings", "navigation"), icon: Settings2 });
      }
      return true;
    }
    if (customTypeCapabilities(currentDatabaseType()).ddl) {
      items.push({ sidebarActionId: "contextMenu.copyDdl", label: t("contextMenu.copyDdl"), action: copyCustomTypeDdl, icon: Copy });
      items.push({ label: "", separator: true });
    }
    items.push(copyNameMenuItem());
    return true;
  }
  return false;
}

function treeTableClipboardMenuItems(node: TreeNode): ContextMenuItem[] {
  if (currentDatabaseType() === "victoriametrics") return [];
  const copyItem: ContextMenuItem = { sidebarActionId: "contextMenu.copyTable", label: t("contextMenu.copyTable"), action: copySelectedNames, icon: objectContextMenuIcons.copyTable };
  if (!node.connectionId || !node.database) return [copyItem];
  const state = tableClipboardMenuState(
    normalizedTreeClipboardTableEntries(),
    {
      connectionId: node.connectionId,
      database: node.database,
      schema: normalizeTreeClipboardSchema(node.connectionId, node.database, node.schema),
      tableName: node.label,
    },
    canTransferTreeClipboardToCurrentNode(),
  );
  if (state === "copy") return [copyItem];
  const pasteItem: ContextMenuItem = { sidebarActionId: "contextMenu.pasteTable", label: t("contextMenu.pasteTable"), action: openPasteTableDialog, icon: Clipboard };
  return state === "paste" ? [pasteItem] : [copyItem, pasteItem];
}

function buildObjectGroupSidebarMenu(context: SidebarMenuFactoryContext): boolean {
  const { node, items } = context;
  appendTableVGroupContainerItems(node, items);
  // 9. Group Labels (group-columns, group-tables, etc.)
  if (isGroupLabel(node)) {
    const objectFilter = objectBrowserFilterForGroupNode(node.type, node.tableName);
    if (objectFilter && hasTreeNodeDatabaseContext(node) && supportsObjectBrowserTreeNode(rawDatabaseType(), node.schema != null ? "schema" : "database")) {
      items.push({ sidebarActionId: "contextMenu.openObjectBrowser", label: t("contextMenu.openObjectBrowser"), action: () => openObjectBrowser(false, false, false, objectFilter), icon: TableProperties });
    }
    const objectTemplate = node.connectionId ? sidebarObjectTemplateForGroup(connectionStore.getConfig(node.connectionId), node) : null;
    const hasMongoCreateIndexAction = node.type === "group-indexes" && canCreateMongoIndex.value;
    const hasMongoDropAllIndexesAction = node.type === "group-indexes" && canDropAllMongoIndexes.value;
    const canCreateGroupView = node.type === "group-views" && !!node.connectionId && !!node.database && !["neo4j", "nebula"].includes(currentDatabaseType() || "");
    const canCreateTableGroup = isTableVGroupContainerNode(node);
    const canCreateTrigger = canCreateOracleTriggerAt(node);
    const canCreateSchemaIndex = node.type === "group-database-indexes" && supportsSchemaIndexManagement(currentDatabaseType()) && !connectionIsEffectivelyReadOnly(connectionStore.getConfig(node.connectionId || ""));
    const hasGroupAction = (node.type === "group-tables" && canCreateTable.value) || canCreateTableGroup || canCreateGroupView || canCreateTrigger || !!objectTemplate || hasMongoCreateIndexAction || hasMongoDropAllIndexesAction || canCreateSchemaIndex;
    const canLoadAllObjectGroup = node.type === "group-tables" || node.type === "group-dolt-system-tables" || node.type === "group-views" || node.type === "group-materialized-views";
    if (node.type === "group-tables" && canCreateTable.value) {
      items.push(createTableMenuItem());
    }
    if (canCreateGroupView) {
      items.push({ sidebarActionId: "contextMenu.createView", label: t("contextMenu.createView"), action: createView, icon: Plus });
    }
    if (canCreateSchemaIndex) {
      items.push({ sidebarActionId: "structureEditor.addIndex", label: t("structureEditor.addIndex"), action: openSchemaIndexCreate, icon: Plus });
    }
    if (node.type === "group-events" && node.connectionId && node.database) {
      items.push({ sidebarActionId: "contextMenu.createEvent", label: t("contextMenu.createEvent"), action: openMysqlEventCreateEditor, icon: Plus });
    }
    if (objectTemplate) {
      items.push({ sidebarActionId: objectTemplate.titleKey, label: t(objectTemplate.titleKey), action: createSidebarObjectTemplate, icon: Plus });
    }
    if (canCreateTrigger) items.push({ sidebarActionId: "contextMenu.createTrigger", label: t("contextMenu.createTrigger"), action: createOracleTrigger, icon: Plus });
    if (canCreateTableGroup) {
      items.push({
        sidebarActionId: "contextMenu.createGroup",
        label: t("connectionGroup.createGroup"),
        action: () => openCreateTableVGroupDialog(node),
        icon: FolderPlus,
      });
    }
    if (node.type === "group-tables" && canCreateTable.value) {
      if (canOpenTableImport.value) {
        items.push({ sidebarActionId: "contextMenu.importData", label: t("contextMenu.importData"), action: openTableImport, icon: Upload });
      }
      if (canPasteTreeClipboardToCurrentNode() || canTransferTreeClipboardToCurrentNode()) {
        items.push({ sidebarActionId: "contextMenu.pasteTable", label: t("contextMenu.pasteTable"), action: openPasteTableDialog, icon: Clipboard });
      }
    }
    if (hasMongoCreateIndexAction) {
      items.push({ sidebarActionId: "contextMenu.createMongoIndex", label: t("contextMenu.createMongoIndex"), action: openCreateMongoIndexDialog, icon: Plus });
    }
    if (hasMongoDropAllIndexesAction) {
      if (hasMongoCreateIndexAction) items.push({ label: "", separator: true });
      items.push({ sidebarActionId: "contextMenu.dropAllIndexes", label: t("contextMenu.dropAllIndexes"), action: dropAllMongoIndexes, icon: Trash2, variant: "destructive" as const });
    }
    if (hasGroupAction) {
      items.push({ label: "", separator: true });
    }
    if (node.type === "group-extensions") {
      items.push({
        sidebarActionId: "contextMenu.manageExtension",
        label: t("contextMenu.manageExtension"),
        action: () => openInstallExtensionDialog(node),
        icon: Plus,
      });
      items.push({ label: "", separator: true });
    }
    if (canLoadAllObjectGroup) {
      items.push({
        sidebarActionId: "contextMenu.expandAll",
        label: t("contextMenu.expandAll"),
        action: loadAllObjectGroupChildren,
        icon: ChevronsDown,
        disabled: node.isLoading,
      });
    }
    if (supportsSidebarObjectNameFilter(node)) {
      items.push({
        sidebarActionId: "contextMenu.tableNameFilters",
        label: t("contextMenu.tableNameFilters"),
        action: () => emit("open-table-name-filters", node),
        icon: ListFilter,
      });
    }
    if (node.type !== "group-partitions") {
      items.push({
        sidebarActionId: "contextMenu.refreshObjects",
        label: t("contextMenu.refreshObjects"),
        action: refresh,
        icon: RefreshCw,
        shortcut: shortcutRefresh.value,
      });
    }
    return true;
  }
  return false;
}

function buildTableVGroupMoveMenuItems(node: TreeNode): ContextMenuItem[] {
  const databaseScope = resolveDatabaseVGroupScope(connectionStore.treeNodes, node);
  const scopeNode = databaseScope ? { ...node, ...databaseScope } : node;
  const layout = connectionStore.tableVGroupLayoutFor(scopeNode);
  // Database selection remains single-row; don't reinterpret table selection as a database batch.
  const targets = databaseScope ? [node] : selectedTableVGroupMoveTargets(node, selectedTreeNodesInVisibleOrder());
  const targetNames = targets.map((target) => vgroupMemberName(target, databaseScope?.objectType));
  const targetRowType = targets[0]?.type;
  const targetsInGroup = (groupId: string) => targetNames.every((name) => tableVGroupPathForTable(layout, name, targetRowType).includes(groupId));
  const items: ContextMenuItem[] = tableVGroupDestinationRows(layout).map((row) => ({
    label: row.name,
    title: row.path.join(" / "),
    disabled: targetNames.length > 0 && targetsInGroup(row.id),
    action: () => {
      for (const name of targetNames) connectionStore.moveTableToVGroup(scopeNode, name, row.id, targetRowType);
    },
  }));
  if (targetNames.some((name) => tableVGroupPathForTable(layout, name, targetRowType).length > 0)) {
    items.push({
      sidebarActionId: "tableVGroup.removeFromGroup",
      label: t("tableVGroup.removeFromGroup"),
      action: () => {
        for (const name of targetNames) connectionStore.moveTableToVGroup(scopeNode, name, null, targetRowType);
      },
    });
  }
  items.push({ label: "", separator: true });
  items.push({
    sidebarActionId: "tableVGroup.moveToNewGroup",
    label: t("tableVGroup.moveToNewGroup"),
    action: () => {
      tableVGroupDialogScope.value = scopeNode;
      tableVGroupDialogParentGroupId.value = null;
      tableVGroupDialogTableNames.value = targetNames;
      tableVGroupName.value = "";
      showTableVGroupDialog.value = true;
    },
    icon: FolderPlus,
  });
  return items;
}

function appendTableVGroupContainerItems(node: TreeNode, items: ContextMenuItem[]) {
  if (!isTableVGroupContainerNode(node)) return;
  const layout = connectionStore.tableVGroupLayoutFor(node);
  if (!hasTableVGroupEntries(layout)) return;
  const enabled = tableVGroupsEnabled(layout);
  items.push({
    sidebarActionId: "tableVGroup.toggleGroups",
    label: enabled ? t("tableVGroup.disableGroups") : t("tableVGroup.enableGroups"),
    action: () => connectionStore.setTableVGroupsEnabled(node, !enabled),
    icon: FolderInput,
  });
  items.push({ label: "", separator: true });
}

function buildTableVGroupSidebarMenu(context: SidebarMenuFactoryContext): boolean {
  const { node, items } = context;
  if (node.type !== "table-vgroup" || !node.vgroupId) return false;
  const groupId = node.vgroupId;
  items.push({
    sidebarActionId: "tableVGroup.newSubgroup",
    label: t("tableVGroup.newSubgroup"),
    action: () => {
      tableVGroupDialogScope.value = node;
      tableVGroupDialogParentGroupId.value = groupId;
      tableVGroupDialogTableNames.value = [];
      tableVGroupName.value = "";
      showTableVGroupDialog.value = true;
    },
    icon: FolderPlus,
  });
  items.push({ sidebarActionId: "connectionGroup.renameGroup", label: t("connectionGroup.renameGroup"), action: () => emit("request-group-rename", node.id), icon: Pencil, shortcut: shortcutRename });
  items.push({
    sidebarActionId: "tableVGroup.deleteGroup",
    label: t("tableVGroup.deleteGroup"),
    action: () => requestTableVGroupDelete(node),
    icon: Trash2,
    variant: "destructive" as const,
    shortcut: shortcutDelete,
  });
  return true;
}

/** Open the shared confirmation before removing a group (its tables stay). */
function requestTableVGroupDelete(node: TreeNode) {
  if (node.type !== "table-vgroup" || !node.vgroupId) return;
  tableVGroupDeleteTarget.value = { scope: node, groupId: node.vgroupId, name: node.label };
  showTableVGroupDeleteConfirm.value = true;
}

const sidebarMenuFactories: readonly SidebarMenuFactory[] = [buildConnectionSidebarMenu, buildDatabaseSidebarMenu, buildSpecialSidebarMenu, buildTableVGroupSidebarMenu, buildObjectSidebarMenu, buildObjectGroupSidebarMenu];

function treeItemMenuItems(): ContextMenuItem[] {
  const node = activeNode.value;
  const viewClipboardItem = viewClipboardMenuItem(node);
  const items: ContextMenuItem[] = viewClipboardItem ? [viewClipboardItem] : [];
  const batchDropCount = selectedBatchDropTargets().length;
  const batchEmptyCount = selectedBatchEmptyTargets().length;
  const batchTruncateCount = selectedBatchTruncateTargets().length;
  const batchAutoIncrementCount = selectedBatchMysqlAutoIncrementTargets().length;
  const individualIndexes = hasSchemaIndexBatchSelection();
  const deleteMenuLabel = (singleLabel: string) => (individualIndexes ? t("schemaIndex.editIndividually") : batchDropCount > 1 ? batchDropMenuLabel() : singleLabel);
  const deleteMenuAction = (singleAction: () => void) => (individualIndexes ? explainIndividualIndexEditing : batchDropCount > 1 ? requestBatchDrop : singleAction);
  const truncateMenuLabel = (singleLabel: string) => (batchTruncateCount > 1 ? batchTruncateMenuLabel() : singleLabel);
  const truncateMenuAction = (singleAction: () => void) => (batchTruncateCount > 1 ? requestBatchTruncate : singleAction);
  const emptyMenuLabel = (singleLabel: string) => (batchEmptyCount > 1 ? batchEmptyMenuLabel() : singleLabel);
  const emptyMenuAction = (singleAction: () => void) => (batchEmptyCount > 1 ? requestBatchEmpty : singleAction);
  const autoIncrementMenuLabel = (singleLabel: string) => (batchAutoIncrementCount > 1 ? batchMysqlAutoIncrementMenuLabel() : singleLabel);
  const autoIncrementMenuAction = (singleAction: () => void) => (batchAutoIncrementCount > 1 ? requestBatchMysqlAutoIncrement : singleAction);

  const databaseGroupItems: ContextMenuItem[] = [];
  const databaseGroupScope = resolveDatabaseVGroupScope(connectionStore.treeNodes, node, connectionStore.tableVGroupLayouts);
  if (databaseGroupScope && node.type !== "table-vgroup") {
    if (isDatabaseVGroupMember(node)) {
      databaseGroupItems.push({ sidebarActionId: "databaseVGroup.moveToGroup", label: t("tableVGroup.moveToGroup"), icon: FolderInput, children: buildTableVGroupMoveMenuItems(node) });
    } else {
      const scopeNode = { ...node, ...databaseGroupScope };
      databaseGroupItems.push({ sidebarActionId: "databaseVGroup.createGroup", label: t("connectionGroup.createGroup"), icon: FolderPlus, action: () => openCreateTableVGroupDialog(scopeNode) });
      const layout = connectionStore.tableVGroupLayoutFor(databaseGroupScope);
      if (hasTableVGroupEntries(layout)) {
        const enabled = tableVGroupsEnabled(layout);
        databaseGroupItems.push({ sidebarActionId: "databaseVGroup.toggleGroups", label: t(enabled ? "tableVGroup.disableGroups" : "tableVGroup.enableGroups"), icon: FolderInput, action: () => connectionStore.setTableVGroupsEnabled(databaseGroupScope, !enabled) });
      }
    }
  }

  // Keep navigation/query actions first in full menus. Grouped menus still
  // classify these entries by their stable action IDs under Organize.
  const withDatabaseGroupItems = () => {
    if (!databaseGroupItems.length) return items;
    const refreshIndex = items.findIndex((item) => item.action === refresh);
    const dangerIndex = items.findIndex((item) => item.variant === "destructive");
    const index = refreshIndex >= 0 ? refreshIndex : dangerIndex >= 0 ? dangerIndex : items.length;
    const entries: ContextMenuItem[] = [...databaseGroupItems];
    if (index > 0 && !items[index - 1].separator) entries.unshift({ label: "", separator: true });
    if (index < items.length && !items[index].separator) entries.push({ label: "", separator: true });
    items.splice(index, 0, ...entries);
    return items;
  };

  // 1. Pin toggle
  if (canPin.value) {
    items.push({
      sidebarActionId: "sidebar.togglePinnedObject",
      label: isPinned.value ? t("contextMenu.unpin") : t("contextMenu.pin"),
      action: togglePin,
      icon: Pin,
    });
    if (hasTypeMenu.value || node.type === "saved-sql-root" || node.type === "oracle-db-links") items.push({ label: "", separator: true });
  }
  const factoryContext: SidebarMenuFactoryContext = {
    node,
    items,
    deleteMenuLabel,
    deleteMenuAction,
    truncateMenuLabel,
    truncateMenuAction,
    emptyMenuLabel,
    emptyMenuAction,
    batchAutoIncrementCount,
    autoIncrementMenuLabel,
    autoIncrementMenuAction,
  };
  for (const factory of sidebarMenuFactories) {
    if (factory(factoryContext)) return withDatabaseGroupItems();
  }

  // 10. Universal Copy Name (for all types except connection)
  if (hasTypeMenu.value) {
    items.push({ label: "", separator: true });
    items.push({ sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: copyName, icon: Copy, shortcut: shortcutCopyName.value });
  }

  return withDatabaseGroupItems();
}

function activateSidebarPluginContextMenuItem(pluginId: string, contribution: PluginContextMenuContribution, invocation: PluginContextMenuInvocation) {
  void activatePluginContextMenuItem(pluginId, contribution, invocation, {
    findWorkbench: (ownerPluginId, workbenchId) => !!sidebarPluginRegistry.value.findWorkbench(ownerPluginId, workbenchId),
    openWorkbench: (ownerPluginId, workbenchId, options) => queryStore.openPluginWorkbench(ownerPluginId, workbenchId, options),
    invokePlugin: (ownerPluginId, method, params) => api.invokePlugin(ownerPluginId, method, params),
    toast,
  });
}

/** Plugin-contributed native menu entries for saved connections. */
function appendPluginConnectionMenuItems(items: ContextMenuItem[], node: TreeNode) {
  if (node.type !== "connection") return;
  const pluginItems = sidebarPluginRegistry.value.listContextMenuItems("connection");
  if (pluginItems.length === 0) return;
  const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  if (!config) return;
  const menuItems = pluginItems
    .filter(({ contribution }) => !contribution.dynamic)
    .flatMap(({ plugin, contribution }) => {
      const invocation = buildPluginConnectionContextMenuInvocation(contribution.id, config);
      if (!invocation) return [];
      return [
        {
          menuOrigin: "plugin" as const,
          sidebarActionId: `plugin:${encodeURIComponent(plugin.manifest.id)}:${encodeURIComponent(contribution.id)}`,
          label: contribution.label,
          icon: PlugZap,
          action: () => activateSidebarPluginContextMenuItem(plugin.manifest.id, contribution, invocation),
        },
      ];
    });
  if (menuItems.length === 0) return;
  if (items.length) items.push({ label: "", separator: true });
  items.push(...menuItems);
}

/** Plugin-contributed native menu entries for canonical table nodes. */
function appendPluginTableMenuItems(items: ContextMenuItem[], node: TreeNode) {
  if (node.type !== "table") return;
  const pluginItems = sidebarPluginRegistry.value.listContextMenuItems("table");
  if (pluginItems.length === 0) return;

  const tableItems: ContextMenuItem[] = [];
  for (const { plugin, contribution } of pluginItems) {
    if (contribution.dynamic) continue;
    const invocation = buildPluginTableContextMenuInvocation(contribution.id, node);
    if (!invocation) continue;
    tableItems.push({
      menuOrigin: "plugin" as const,
      sidebarActionId: `plugin:${encodeURIComponent(plugin.manifest.id)}:${encodeURIComponent(contribution.id)}`,
      label: contribution.label,
      icon: PlugZap,
      action: () => activateSidebarPluginContextMenuItem(plugin.manifest.id, contribution, invocation),
    });
  }
  if (tableItems.length === 0) return;
  items.push({ label: "", separator: true }, ...tableItems);
}

/** Plugin-contributed native menu entries for canonical routine (procedure/function) nodes. */
function appendPluginRoutineMenuItems(items: ContextMenuItem[], node: TreeNode) {
  if (node.type !== "procedure" && node.type !== "function") return;
  const pluginItems = sidebarPluginRegistry.value.listContextMenuItems("routine");
  if (pluginItems.length === 0) return;

  const dbType = databaseTypeForNode(node);
  const routineItems: ContextMenuItem[] = [];
  for (const { plugin, contribution } of pluginItems) {
    if (contribution.dynamic) continue;
    const invocation = buildPluginRoutineContextMenuInvocation(contribution.id, node, dbType);
    if (!invocation) continue;
    routineItems.push({
      label: contribution.label,
      icon: PlugZap,
      action: () => activateSidebarPluginContextMenuItem(plugin.manifest.id, contribution, invocation),
    });
  }
  if (routineItems.length === 0) return;
  items.push({ label: "", separator: true }, ...routineItems);
}

/** Resolve opt-in contributions only for the row being opened. A failing plugin cannot hold the menu open. */
function resolveContextMenu(node: TreeNode, staticItems: ContextMenuItem[]): Promise<ContextMenuItem[]> | ContextMenuItem[] {
  const menuTarget = node.type === "connection" ? "connection" : node.type === "table" ? "table" : node.type === "procedure" || node.type === "function" ? "routine" : null;
  if (!menuTarget) return staticItems;
  const entries = sidebarPluginRegistry.value.listContextMenuItems(menuTarget).filter(({ contribution }) => contribution.dynamic);
  if (entries.length === 0) return staticItems;
  const connectionConfig = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
  const requests = entries.map(async ({ plugin, contribution }) => {
    const target =
      menuTarget === "connection"
        ? connectionConfig
          ? buildPluginConnectionContextMenuInvocation(contribution.id, connectionConfig)
          : null
        : menuTarget === "table"
          ? buildPluginTableContextMenuInvocation(contribution.id, node)
          : buildPluginRoutineContextMenuInvocation(contribution.id, node, databaseTypeForNode(node));
    if (!target) return [];
    try {
      const ownerPluginId = menuTarget === "connection" ? connectionConfig?.plugin_id : undefined;
      const response = await api.invokePlugin(
        plugin.manifest.id,
        `contextMenu/resolve/${contribution.id}`,
        {
          ...target.params,
          locale: appLocale.value,
          ...(ownerPluginId ? { ownerPluginId } : {}),
        },
        500,
      );
      const resolved = parseDynamicMenuResponse(response);
      if (!resolved) return [];
      const activate = (action: DynamicMenuAction, label: string) => {
        if (action.type === "open-workbench") {
          if (action.presentation === "dialog") {
            const workbench = sidebarPluginRegistry.value.findWorkbench(plugin.manifest.id, action.workbench);
            if (!workbench) {
              toast(`Plugin workbench '${plugin.manifest.id}/${action.workbench}' is unavailable`, 5000);
              return;
            }
            pluginDialog.value = { ...workbench, context: target.context, title: label };
            return;
          }
          activateSidebarPluginContextMenuItem(plugin.manifest.id, { ...contribution, label, action }, target);
          return;
        }
        const invoke = () => api.invokePlugin(plugin.manifest.id, target.method, { ...target.params, itemId: action.id });
        void invoke()
          .catch(async (error: unknown) => {
            if (!action.reopenConnectionOnMissing || node.type !== "connection" || !target.connectionId || !String((error as Error)?.message || error).includes("Connection is not active")) throw error;
            await connectionStore.reopenPluginConnection(target.connectionId, plugin.manifest.id);
            return invoke();
          })
          .then((result) => {
            const message = (result as { message?: unknown } | null)?.message;
            if (typeof message === "string" && message.trim()) toast(message, 4000);
          })
          .catch((error: unknown) => toast(String((error as Error)?.message || error), 5000));
      };
      return renderDynamicMenuEntries(resolved, activate).map((item) => ({ ...item, icon: PlugZap, menuOrigin: "plugin" as const }));
    } catch {
      return [];
    }
  });
  return Promise.all(requests).then((groups) => {
    const dynamicItems = groups.flat();
    if (!dynamicItems.length) return staticItems;
    return [...staticItems, { label: "", separator: true }, ...dynamicItems];
  });
}

// Dialog-hosted workbenches navigate away from the modal surface the same way
// the tab path does (PluginWorkbenchTab): open-workbench swaps the dialog for a
// workbench tab via queryStore.openPluginWorkbench; open-filesystem opens the
// declared provider tab. The bridge already scopes both to the owner plugin.
function openWorkbench(pluginId: string, contributionId: string, context?: PluginWorkbenchContext, options?: { forceNew?: boolean }) {
  const target = sidebarPluginRegistry.value.findWorkbench(pluginId, contributionId);
  const contextConnectionId = typeof context?.connectionId === "string" ? context.connectionId : "";
  const connectionName = contextConnectionId ? connectionStore.getConfig(contextConnectionId)?.name : undefined;
  pluginDialog.value = null;
  queryStore.openPluginWorkbench(pluginId, contributionId, { title: connectionName || target?.contribution.label || contributionId, context, forceNew: options?.forceNew === true });
}

function openFilesystem(pluginId: string, providerId: string, context?: PluginWorkbenchContext) {
  const target = sidebarPluginRegistry.value.listFilesystemProviders().find((entry) => entry.plugin.manifest.id === pluginId && entry.contribution.id === providerId);
  if (!target) throw new Error(t("pluginPlatform.filesystemUnavailable", { pluginId, providerId }));
  pluginDialog.value = null;
  queryStore.openPluginFilesystem(pluginId, providerId, {
    title: target.contribution.label,
    connectionId: typeof context?.connectionId === "string" ? context.connectionId : undefined,
    rootUri: target.contribution.root_uri,
    currentUri: typeof context?.uri === "string" ? context.uri : undefined,
  });
}

function activateRuntimeNode(node: TreeNode) {
  activeNode.value = node;
}

// Async loaders can rebuild a connection node while awaiting the backend. Keep
// the live node active for later actions, but publish the rendered node so the
// tree owner can synchronize display projections without losing the toggle.
function emitNodeToggled(node: TreeNode, wasExpanded: boolean, expandedOverride?: boolean) {
  const liveNode = findSidebarActionTarget(connectionStore.treeNodes, createSidebarActionTarget(node)) ?? sidebarTreeContext?.findSearchDetailNode?.(node) ?? node;
  activeNode.value = liveNode;
  const isExpanded = expandedOverride ?? !wasExpanded;
  if (canTreeNodeExpand(node.type)) {
    node.isExpanded = isExpanded;
    liveNode.isExpanded = isExpanded;
  }
  if (!isExpanded) {
    collapseSubtreeDescendants(node);
    if (liveNode !== node) {
      collapseSubtreeDescendants(liveNode);
    }
  }
  emit("node-toggled", node, isExpanded);
}

function activateActionTarget(target: SidebarActionTarget) {
  activeNode.value = findSidebarActionTarget(connectionStore.treeNodes, target) ?? target;
}

let acceptedSelectionOwner: symbol | null = null;

function bindMenuTarget(items: ContextMenuItem[], target: SidebarActionTarget, selectionIds: readonly string[]): ContextMenuItem[] {
  return items.map((item) => ({
    ...item,
    action: item.action
      ? () => {
          const owner = Symbol("sidebar-menu-action");
          acceptedSelectionOwner = owner;
          acceptedSelectionIds = selectionIds;
          activateActionTarget(target);
          const result = item.action?.() as unknown;
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            return Promise.resolve(result).finally(() => {
              if (acceptedSelectionOwner !== owner) return;
              acceptedSelectionOwner = null;
              acceptedSelectionIds = null;
            });
          }
          if (acceptedSelectionOwner === owner) {
            acceptedSelectionOwner = null;
            acceptedSelectionIds = null;
          }
          return undefined;
        }
      : undefined,
    children: item.children ? bindMenuTarget(item.children, target, selectionIds) : undefined,
  }));
}

function postgresSchemaRenameMenuItem(node: TreeNode): ContextMenuItem {
  const target = capturePostgresSchemaRenameTarget(node);
  return { sidebarActionId: "contextMenu.renameSchema", label: t("contextMenu.renameSchema"), action: () => openPostgresSchemaRenameDialog(target), icon: Pencil, shortcut: shortcutRename };
}

function buildContextMenu(node: TreeNode): ContextMenuItem[] {
  if (node.type === "relational-scope") {
    const config = node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined;
    const targets = postgresScopeRenameTargets(node, connectionStore.treeNodes, config);
    const aliases = sidebarScopeAliasTargets(node);
    const items: ContextMenuItem[] = [];
    if (node.relationalNavigationSelection?.kind === "named") {
      if (aliases.length === 1) items.push(sidebarAliasMenuItem(aliases[0]));
      if (targets.length === 1) items.push(postgresSchemaRenameMenuItem(targets[0]));
    } else {
      if (aliases.length) items.push({ sidebarActionId: "contextMenu.setSidebarAlias", label: t("contextMenu.setSidebarAlias"), icon: Pencil, children: aliases.map((range) => ({ ...sidebarAliasMenuItem(range), label: range.label })) });
      if (targets.length) items.push({ sidebarActionId: "contextMenu.renameSchema", label: t("contextMenu.renameSchema"), icon: Pencil, children: targets.map((schema) => ({ ...postgresSchemaRenameMenuItem(schema), label: schema.label, shortcut: undefined })) });
    }
    return items;
  }
  if (node.relationalNavigationSources) {
    const sources = connectionStore.relationalNavigationSourceNodes(node);
    if (sources.length === 1 && node.relationalNavigationSelection?.kind !== "all") return buildContextMenu(sources[0]);
    if (node.type === "group-tables" && node.connectionId) {
      const config = connectionStore.getConfig(node.connectionId);
      const targets = sources.filter((source) => !!source.database && !isSqlServerLinkedNode(source) && supportsTableStructureEditing(tableStructureDatabaseTypeForConnection(config))).map((source) => ({ database: source.database!, schema: source.schema, catalog: source.catalog }));
      return [...(targets.length ? [{ label: t("contextMenu.createTable"), action: () => queryStore.openTableCreation(node.connectionId!, targets) }] : []), { label: t("contextMenu.refreshObjects"), action: () => connectionStore.loadRelationalNavigationGroup(node, true) }];
    }
    if (node.connectionId) {
      const config = connectionStore.getConfig(node.connectionId);
      const targets = sources
        .filter((source) => !!source.database && !isSqlServerLinkedNode(source) && (source.type === "group-views" ? !["neo4j", "nebula"].includes(effectiveDatabaseTypeForConnection(config) ?? "") : !!sidebarObjectTemplateForGroup(config, source)))
        .map((source) => ({ database: source.database!, schema: source.schema, catalog: source.catalog, nodeType: source.type }));
      if (targets.length)
        return [
          { label: t(node.type === "group-views" ? "contextMenu.createView" : sidebarObjectTemplateForGroup(config, sources[0])!.titleKey), action: () => queryStore.openObjectTemplateCreation(node.connectionId!, targets) },
          { label: t("contextMenu.refreshObjects"), action: () => connectionStore.loadRelationalNavigationGroup(node, true) },
        ];
    }
    return [{ label: t("contextMenu.refreshObjects"), action: () => connectionStore.loadRelationalNavigationGroup(node, true) }];
  }
  const previousNode = activeNode.value;
  const menuContext = createSidebarMenuContext(node, connectionStore.selectedTreeNodeIds, databaseTypeForNode(node));
  acceptedSelectionIds = menuContext.selectedNodeIds;
  activateRuntimeNode(node);
  claimTreeItemDialogOwnership();
  ensureDangerDialogRouting();
  routeTreeItemDialogController();
  let rawItems: ContextMenuItem[];
  try {
    rawItems = treeItemMenuItems();
  } finally {
    acceptedSelectionIds = null;
  }
  // Normalization is intentionally evaluated only when a menu opens. Besides
  // parity tests, it provides deterministic action identifiers for diagnostics.
  normalizeSidebarMenuDescriptors(menuContext, rawItems);
  const items = bindMenuTarget(rawItems, menuContext.target, menuContext.selectedNodeIds);
  activateRuntimeNode(previousNode);
  return items;
}

function handleRowClick(node: TreeNode, clickDetail: number, tableClickNavigation = false) {
  activateRuntimeNode(node);
  // Only pointer clicks opt into this policy; search Enter keeps its existing action.
  const tableClickPolicy = tableClickNavigation && node.type === "table" ? sidebarTablePointerClickPolicy(settingsStore.editorSettings.sidebarTableDoubleClickAction) : "default";
  if (tableClickPolicy === "locate-only") {
    if (clickDetail > 1 || !hasNodeDatabaseContext(node)) return;
    const existing = findExistingTableDataTab(node);
    supersedeSidebarDataNavigation(node.id);
    beginNavigationRequest();
    if (existing) queryStore.switchTab(existing.id);
    return;
  }
  runRowClickAction(clickDetail);
}

function handleRowDoubleClick(node: TreeNode, event: MouseEvent) {
  // Direct-navigation rows already handle every click in the click sequence.
  // Starting a new request for their trailing dblclick would invalidate the
  // still-pending single-click navigation without providing a replacement in
  // single-click activation mode.
  if (isDirectNavigationTreeNode(node.type)) {
    activateRuntimeNode(node);
    return;
  }
  activateRuntimeNode(node);
  onDoubleClick(event);
}

function handleRowKeydown(node: TreeNode, event: KeyboardEvent) {
  beginNavigationRequest();
  activateRuntimeNode(node);
  onKeydown(event);
}

function openPrimaryVisibleFilter(node: TreeNode) {
  activateRuntimeNode(node);
  if (currentDatabaseType() === "nacos") {
    openVisibleNacosNamespacesDialog();
    return;
  }
  openVisibleDatabasesDialog();
}

function openVisibleNacosNamespacesDialog() {
  const node = activeNode.value;
  if (node.type !== "connection" || !node.connectionId || connectionStore.getConfig(node.connectionId)?.db_type !== "nacos") return;
  emit("open-visible-nacos-namespaces", node);
}

function openDataInNewTab(node: TreeNode) {
  activateRuntimeNode(node);
  openDataInNewTabImmediately(node);
}

function requestPaste(node: TreeNode): boolean {
  activateRuntimeNode(node);
  return requestPasteTreeClipboard();
}

function toggleNode(node: TreeNode) {
  activateRuntimeNode(node);
  if (node.type === "redis-db" && node.children?.length) {
    // The chevron and arrow keys open the saved queries. Activating the row
    // itself still opens the Redis key browser.
    emit("search-toggle", node);
    emitNodeToggled(node, !!node.isExpanded);
    return;
  }
  void toggle(beginNavigationRequest());
}

defineExpose({
  buildContextMenu,
  resolveContextMenu,
  handleRowClick,
  handleRowDoubleClick,
  handleRowKeydown,
  openPrimaryVisibleFilter,
  openDataInNewTab,
  openDdlForSelection,
  openStructureEditorForSelection,
  createTableForSelection,
  createDatabaseForSelection,
  refreshNode,
  requestPaste,
  toggleNode,
});
</script>

<template>
  <DangerConfirmDialog
    v-model:open="cloneDialogOpen"
    :title="t(cloneDialogState?.failure ? 'oceanbaseCloneDialog.failed' : 'oceanbaseCloneDialog.title')"
    :message="t(cloneDialogState?.failure ? 'oceanbaseCloneDialog.failedMessage' : 'oceanbaseCloneDialog.message')"
    :details-text="cloneDialogState?.summary"
    :details="cloneDialogState?.details"
    :details-label="t('oceanbaseCloneDialog.details')"
    :show-cancel="!cloneDialogState?.failure"
    :confirm-label="cloneDialogState?.failure ? t('oceanbaseCloneDialog.close') : undefined"
    :close-on-confirm="false"
    @confirm="cloneDialog.confirm"
  />
  <SidebarBatchConnectionTestDialog v-if="batchTestConnectionIds.length" :connection-ids="batchTestConnectionIds" @close="batchTestConnectionIds = []" />
  <MongoCreateCollectionDialog v-if="mongoCreateCollectionTarget" v-model:open="mongoCreateCollectionOpen" :connection-id="mongoCreateCollectionTarget.connectionId" :database="mongoCreateCollectionTarget.database" />
  <ModelGenerateDialog v-if="modelGenerationTarget" :key="modelGenerationTarget.id" :target="modelGenerationTarget" @close="modelGenerationTarget = null" />
  <SqlTemplateInsertRowsDialog v-model:open="insertTemplateRowsOpen" @confirm="confirmInsertTemplateRows" />
  <OracleTableGrantsDialog v-if="oracleTableGrantsTarget" :target="oracleTableGrantsTarget" @close="oracleTableGrantsTarget = null" />
  <SqlServerReplicaHealthDialog v-if="replicaHealthConnection" :key="replicaHealthConnection.id" :connection-id="replicaHealthConnection.id" :connection-name="replicaHealthConnection.name" @close="replicaHealthConnection = null" />
  <Dialog
    :open="!!aliasDialog"
    @update:open="
      (open) => {
        if (!open) aliasDialog = null;
      }
    "
  >
    <DialogContent v-if="aliasDialog" class="max-w-md">
      <DialogHeader>
        <DialogTitle class="break-all">{{ t("contextMenu.setSidebarAlias") }} · {{ aliasDialog.name }}</DialogTitle>
        <DialogDescription>{{ t("contextMenu.sidebarAliasHint") }}</DialogDescription>
      </DialogHeader>
      <form class="space-y-4" @submit.prevent="confirmSidebarAlias">
        <Input v-model="aliasDialog.value" :aria-label="t('contextMenu.setSidebarAlias')" @input="aliasDialog.error = false" />
        <p v-if="aliasDialog.error" role="alert" class="text-sm text-destructive">{{ t("contextMenu.sidebarAliasSaveFailed") }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" @click="aliasDialog = null">{{ t("common.cancel") }}</Button>
          <Button type="submit">{{ t("common.save") }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
  <Dialog
    :open="!!pluginDialog"
    @update:open="
      (open) => {
        if (!open) pluginDialog = null;
      }
    "
  >
    <DialogContent class="h-[min(82vh,780px)] max-w-[min(1080px,calc(100vw-2rem))] gap-0 p-0">
      <DialogTitle class="sr-only">{{ pluginDialog?.title }}</DialogTitle>
      <PluginWorkbenchHost
        v-if="pluginDialog"
        class="min-h-0 size-full overflow-hidden rounded-lg"
        :plugin="pluginDialog.plugin"
        :contribution="pluginDialog.contribution"
        :context="pluginDialog.context"
        @open-workbench="openWorkbench"
        @open-filesystem="openFilesystem"
        @close-tab="pluginDialog = null"
      />
    </DialogContent>
  </Dialog>
</template>
